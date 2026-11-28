import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import type { TrafficRuntime } from './runtime.ts'
import type { CoverageMapData, TrafficContext } from './types.ts'

/** 默认暴露的覆盖率查询/重置 HTTP 端点路径 */
export const DEFAULT_ENDPOINT = '/__traffic_coverage__'

export type HttpHookOptions = {
  /** 覆盖率查询端点路径（默认 `'/__traffic_coverage__'`，传 `false` 禁用） */
  endpoint?: string | false
  /** summary 中文件路径相对目录，默认 `process.cwd()` */
  cwd?: string
}

/** 单文件覆盖率汇总统计（用于 `?summary=1` 精简输出） */
export type FileSummary = {
  file: string
  statements: { hit: number; total: number }
  functions: { hit: number; total: number }
  branches: { hit: number; total: number }
}

/** 标记原型或函数已被 monkey-patch，保证 `installHttpHooks` 幂等、避免重复包装 */
const PATCHED = Symbol.for('oxc-instrument-traffic.http-hooked')

type HookState = {
  runtime: TrafficRuntime<TrafficContext>
  endpoint: string | false
  cwd: string
}

/** 当前生效的 Hook 配置（重复调用 `installHttpHooks` 时原地热更新，无需重新 patch） */
let activeState: HookState | undefined

/** 将 `URLSearchParams` 转为 `Record<string, string | string[]>`，同名参数保留数组 */
function searchParamsToRecord(params: URLSearchParams): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  for (const [key, value] of params.entries()) {
    const existing = result[key]
    if (existing === undefined) {
      result[key] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      result[key] = [existing, value]
    }
  }
  return result
}

/** 规范化端点路径：补齐前导 `/`；传 `false` 或空字符串时禁用端点 */
function normalizeEndpoint(endpoint: string | false | undefined): string | false {
  if (endpoint === false) return false
  const value = endpoint ?? DEFAULT_ENDPOINT
  if (!value) return false
  return value.startsWith('/') ? value : `/${value}`
}

/** 将标准 `CoverageMapData` 聚合为按文件排序的命中数摘要（过滤完全未命中的文件） */
export function summarizeCoverageMap(covMap: CoverageMapData, cwd = process.cwd()): FileSummary[] {
  const rows: FileSummary[] = []
  for (const [filePath, data] of Object.entries(covMap)) {
    const sVals = Object.values(data.s)
    const fVals = Object.values(data.f)
    const bVals = Object.values(data.b).flat()

    const sHit = sVals.filter((n) => n > 0).length
    const fHit = fVals.filter((n) => n > 0).length
    const bHit = bVals.filter((n) => n > 0).length

    if (sHit === 0 && fHit === 0 && bHit === 0) continue

    rows.push({
      file: path.relative(cwd, filePath) || filePath,
      statements: { hit: sHit, total: sVals.length },
      functions: { hit: fHit, total: fVals.length },
      branches: { hit: bHit, total: bVals.length },
    })
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file))
}

type EndpointResponse = {
  status: number
  contentType: string
  body: string
}

function jsonResponse(status: number, body: unknown): EndpointResponse {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(body),
  }
}

/**
 * 处理内置覆盖率查询与重置端点，非端点请求返回 `undefined` 交由业务继续处理：
 * - `GET <endpoint>[?color=...][&summary=1]`：导出完整 Istanbul JSON 或摘要
 * - `DELETE <endpoint>[?color=...]` 或 `<endpoint>/reset[?color=...]`：清空对应颜色/全部计数
 */
function handleEndpoint(
  state: HookState,
  method: string,
  url: URL,
): EndpointResponse | undefined {
  const ep = state.endpoint
  if (!ep) return undefined
  const isBase = url.pathname === ep
  const isReset = url.pathname === `${ep}/reset`
  if (!isBase && !isReset) return undefined

  const upper = method.toUpperCase()
  const color = url.searchParams.get('color') ?? undefined

  if (isReset || upper === 'DELETE') {
    state.runtime.resetCoverage(color)
    return jsonResponse(200, {
      ok: true,
      reset: color ?? 'all',
      colors: state.runtime.getColors(),
    })
  }

  if (upper !== 'GET') {
    return jsonResponse(405, { error: 'Method Not Allowed' })
  }

  const summary = url.searchParams.get('summary')
  const wantSummary = summary === '1' || summary === 'true'

  if (color) {
    const cov = state.runtime.getCoverage(color)
    if (wantSummary) {
      return jsonResponse(200, {
        globalVar: state.runtime.getGlobalVar(),
        color,
        files: summarizeCoverageMap(cov, state.cwd),
      })
    }
    return jsonResponse(200, cov)
  }

  const all = state.runtime.getAllCoverage()
  if (wantSummary) {
    const byColor: Record<string, FileSummary[]> = {}
    for (const [c, map] of Object.entries(all)) {
      byColor[c] = summarizeCoverageMap(map, state.cwd)
    }
    return jsonResponse(200, {
      globalVar: state.runtime.getGlobalVar(),
      colors: Object.keys(all).sort(),
      summary: byColor,
    })
  }

  return jsonResponse(200, all)
}

/** 拦截 Node.js `http.Server` / `https.Server` 的 `'request'` 事件派发，自动建立流量上下文 */
function patchNodeServer(ServerCtor: { prototype: { emit: (...args: unknown[]) => boolean } }): void {
  const proto = ServerCtor.prototype as unknown as Record<PropertyKey, unknown>
  if (proto[PATCHED]) return
  const origEmit = ServerCtor.prototype.emit
  proto[PATCHED] = true

  ServerCtor.prototype.emit = function patchedEmit(this: unknown, ...args: unknown[]): boolean {
    const state = activeState
    if (state && args[0] === 'request' && args.length >= 3) {
      const req = args[1] as IncomingMessage
      const res = args[2] as ServerResponse
      const host = req.headers.host || 'localhost'
      let parsedUrl: URL
      try {
        parsedUrl = new URL(req.url ?? '/', `http://${host}`)
      } catch {
        parsedUrl = new URL('/', 'http://localhost')
      }

      // 命中覆盖率内置端点时直接响应，不进入业务处理链路
      const endpointRes = handleEndpoint(state, req.method ?? 'GET', parsedUrl)
      if (endpointRes) {
        res.statusCode = endpointRes.status
        res.setHeader('content-type', endpointRes.contentType)
        res.end(endpointRes.body)
        return true
      }

      const ctx: TrafficContext = {
        headers: req.headers,
        query: searchParamsToRecord(parsedUrl.searchParams),
        path: parsedUrl.pathname,
      }
      // 在 AsyncLocalStorage 上下文中触发原始 request 监听链，实现整条异步链路透明染色
      return state.runtime.runWithContext(ctx, () => origEmit.apply(this, args))
    }
    return origEmit.apply(this, args)
  }
}

type BunLike = {
  serve?: ((options: Record<string, unknown>, ...rest: unknown[]) => unknown) & {
    [PATCHED]?: boolean
  }
}

/** 拦截 Bun 运行时的 `Bun.serve({ fetch })`，在每次请求进入 `fetch` 前注入流量上下文 */
function patchBunServe(): void {
  const bun = (globalThis as unknown as { Bun?: BunLike }).Bun
  if (!bun || typeof bun.serve !== 'function' || bun.serve[PATCHED]) return

  const origServe = bun.serve
  const patchedServe = function (
    this: unknown,
    serveOptions: Record<string, unknown>,
    ...rest: unknown[]
  ): unknown {
    if (
      serveOptions &&
      typeof serveOptions === 'object' &&
      typeof serveOptions.fetch === 'function'
    ) {
      const origFetch = serveOptions.fetch as (
        this: unknown,
        req: Request,
        ...args: unknown[]
      ) => unknown
      const wrappedFetch = function (
        this: unknown,
        req: Request,
        ...fetchArgs: unknown[]
      ): unknown {
        const state = activeState
        if (!state) return origFetch.call(serveOptions, req, ...fetchArgs)

        let parsedUrl: URL
        try {
          parsedUrl = new URL(req.url)
        } catch {
          parsedUrl = new URL('/', 'http://localhost')
        }

        const endpointRes = handleEndpoint(state, req.method ?? 'GET', parsedUrl)
        if (endpointRes) {
          return new Response(endpointRes.body, {
            status: endpointRes.status,
            headers: { 'content-type': endpointRes.contentType },
          })
        }

        const headers: Record<string, string> = {}
        req.headers.forEach((value, key) => {
          headers[key] = value
        })
        const ctx: TrafficContext = {
          headers,
          query: searchParamsToRecord(parsedUrl.searchParams),
          path: parsedUrl.pathname,
        }
        return state.runtime.runWithContext(ctx, () => origFetch.call(serveOptions, req, ...fetchArgs))
      }

      // 浅拷贝 options 并保留原型链，避免修改调用方传入的原始对象
      const nextOptions = Object.assign(
        Object.create(Object.getPrototypeOf(serveOptions) as object | null),
        serveOptions,
        { fetch: wrappedFetch },
      ) as Record<string, unknown>

      return origServe.call(this, nextOptions, ...rest)
    }
    return origServe.call(this, serveOptions, ...rest)
  }

  ;(patchedServe as unknown as Record<PropertyKey, unknown>)[PATCHED] = true
  bun.serve = patchedServe
}

/**
 * 安装 HTTP 自动染色 Hook（同时支持 Node.js `http`/`https` 与 `Bun.serve`）。
 * 业务无需手写任何中间件或 `runWithContext`。
 */
export function installHttpHooks(
  runtime: TrafficRuntime<TrafficContext>,
  options: HttpHookOptions = {},
): void {
  activeState = {
    runtime,
    endpoint: normalizeEndpoint(options.endpoint),
    cwd: options.cwd ?? process.cwd(),
  }
  patchNodeServer(http.Server as unknown as { prototype: { emit: (...args: unknown[]) => boolean } })
  patchNodeServer(
    https.Server as unknown as { prototype: { emit: (...args: unknown[]) => boolean } },
  )
  patchBunServe()
}
