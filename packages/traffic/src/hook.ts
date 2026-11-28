import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import type { TrafficRuntime } from './runtime.ts'
import type { CoverageMapData, TrafficContext } from './types.ts'

export const DEFAULT_ENDPOINT = '/__traffic_coverage__'

export type HttpHookOptions = {
  /** 覆盖率查询端点路径（默认 `'/__traffic_coverage__'`，传 `false` 禁用） */
  endpoint?: string | false
  /** summary 中文件路径相对目录，默认 `process.cwd()` */
  cwd?: string
}

export type FileSummary = {
  file: string
  statements: { hit: number; total: number }
  functions: { hit: number; total: number }
  branches: { hit: number; total: number }
}

const PATCHED = Symbol.for('oxc-instrument-traffic.http-hooked')

type HookState = {
  runtime: TrafficRuntime<TrafficContext>
  endpoint: string | false
  cwd: string
}

let activeState: HookState | undefined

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

function normalizeEndpoint(endpoint: string | false | undefined): string | false {
  if (endpoint === false) return false
  const value = endpoint ?? DEFAULT_ENDPOINT
  if (!value) return false
  return value.startsWith('/') ? value : `/${value}`
}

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

function handleEndpoint(
  state: HookState,
  method: string,
  url: URL,
): { status: number; body: unknown } | undefined {
  const ep = state.endpoint
  if (!ep) return undefined
  const isBase = url.pathname === ep
  const isReset = url.pathname === `${ep}/reset`
  if (!isBase && !isReset) return undefined

  const upper = method.toUpperCase()
  const color = url.searchParams.get('color') ?? undefined

  if (isReset || upper === 'DELETE') {
    state.runtime.resetCoverage(color)
    return {
      status: 200,
      body: { ok: true, reset: color ?? 'all', colors: state.runtime.getColors() },
    }
  }

  if (upper !== 'GET') {
    return { status: 405, body: { error: 'Method Not Allowed' } }
  }

  const summary = url.searchParams.get('summary')
  const wantSummary = summary === '1' || summary === 'true'

  if (color) {
    const cov = state.runtime.getCoverage(color)
    if (wantSummary) {
      return {
        status: 200,
        body: {
          globalVar: state.runtime.getGlobalVar(),
          color,
          files: summarizeCoverageMap(cov, state.cwd),
        },
      }
    }
    return { status: 200, body: cov }
  }

  const all = state.runtime.getAllCoverage()
  if (wantSummary) {
    const byColor: Record<string, FileSummary[]> = {}
    for (const [c, map] of Object.entries(all)) {
      byColor[c] = summarizeCoverageMap(map, state.cwd)
    }
    return {
      status: 200,
      body: {
        globalVar: state.runtime.getGlobalVar(),
        colors: Object.keys(all).sort(),
        summary: byColor,
      },
    }
  }

  return { status: 200, body: all }
}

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

      const endpointRes = handleEndpoint(state, req.method ?? 'GET', parsedUrl)
      if (endpointRes) {
        const json = JSON.stringify(endpointRes.body)
        res.statusCode = endpointRes.status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(json)
        return true
      }

      const ctx: TrafficContext = {
        headers: req.headers,
        query: searchParamsToRecord(parsedUrl.searchParams),
        path: parsedUrl.pathname,
      }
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
          return new Response(JSON.stringify(endpointRes.body), {
            status: endpointRes.status,
            headers: { 'content-type': 'application/json; charset=utf-8' },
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
