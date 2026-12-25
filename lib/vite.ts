import type { Plugin } from 'vite'
import { instrument, type InstrumentOptions } from './instrument.js'

type SourceMapJson = {
  version: number
  mappings: string
  sources: Array<string | null>
  names: string[]
}

export type ViteInstrumentOptions = {
  /** 总开关，默认 true */
  enabled?: boolean
  /** 仅在 `vite dev` 或 `vite build` 时启用；默认两者都启用 */
  apply?: 'serve' | 'build'
  /** 是否插桩 SSR 产物，默认 false */
  ssr?: boolean
  /** 计数器运行时模块；不传则使用 Istanbul 内联计数 */
  runtime?: string
  registerImport?: string
  globalRegister?: string
  statements?: boolean
  functions?: boolean
  branches?: boolean
  /** 每个模块插桩完成后回调，参数为映射后的 FileMeta JSON 与模块 id */
  onInstrumented?: (meta: string, id: string) => void
}

const SCRIPT_RE = /\.[cm]?[jt]sx?$/
const VUE_PART_RE = /(?:^|&)type=(script|template)(?:&|$)/
const SKIP_QUERY_RE = /(?:^|&)(?:raw|url|inline|worker|sharedworker)(?:&|=|$)/

function cleanId(id: string): string {
  return id.split('?')[0] ?? id
}

function queryOf(id: string): string {
  const index = id.indexOf('?')
  return index < 0 ? '' : id.slice(index + 1)
}

function ignored(file: string): boolean {
  return (
    file.includes('/node_modules/') ||
    file.includes('\\node_modules\\') ||
    /\.d\.[cm]?ts$/.test(file) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  )
}

function instrumentOptions(options: ViteInstrumentOptions): InstrumentOptions {
  return {
    runtime: options.runtime,
    registerImport: options.registerImport,
    globalRegister: options.globalRegister,
    statements: options.statements,
    functions: options.functions,
    branches: options.branches,
  }
}

function hasCounters(metaJson: string): boolean {
  const meta = JSON.parse(metaJson) as {
    statementMap: Record<string, unknown>
    fnMap: Record<string, unknown>
    branchMap: Record<string, unknown>
  }
  return (
    Object.keys(meta.statementMap).length +
      Object.keys(meta.fnMap).length +
      Object.keys(meta.branchMap).length >
    0
  )
}

function combinedMap(ctx: { getCombinedSourcemap?: () => unknown }): string | undefined {
  const map = ctx.getCombinedSourcemap?.()
  if (!map || typeof map !== 'object') return undefined
  const raw = map as { mappings?: string; version?: number }
  if (!raw.mappings || raw.version == null) return undefined
  return JSON.stringify(map)
}

/** Vite 覆盖率插桩插件：JS/TS 在编译前插桩，Vue SFC 在 plugin-vue 编译后插桩并回映到 `.vue` */
export function oxcInstrumentVite(options: ViteInstrumentOptions = {}): Plugin[] {
  const enabled = options.enabled !== false
  const base = instrumentOptions(options)
  let warnedNoMap = false

  const scriptPlugin: Plugin = {
    name: 'oxc-instrument',
    enforce: 'pre',
    apply: enabled ? options.apply : () => false,
    transform: {
      filter: { id: SCRIPT_RE },
      handler(code, id, transformOptions) {
        if (transformOptions?.ssr && !options.ssr) return null
        if (id.startsWith('\0')) return null
        const file = cleanId(id)
        const query = queryOf(id)
        if ((query && SKIP_QUERY_RE.test(query)) || ignored(file) || !SCRIPT_RE.test(file))
          return null
        const output = instrument(code, file, base)
        options.onInstrumented?.(output.meta, id)
        return { code: output.code, map: JSON.parse(output.map) as SourceMapJson }
      },
    },
  }

  const vuePlugin: Plugin = {
    name: 'oxc-instrument:vue',
    enforce: 'post',
    apply: enabled ? options.apply : () => false,
    transform: {
      filter: { id: /\.vue(?:$|\?)/ },
      handler(code, id, transformOptions) {
        if (transformOptions?.ssr && !options.ssr) return null
        const file = cleanId(id)
        if (!file.endsWith('.vue') || ignored(file)) return null
        const query = queryOf(id)
        if (query && SKIP_QUERY_RE.test(query)) return null
        const part = query ? VUE_PART_RE.exec(query)?.[1] : undefined
        if (query && !part) return null

        const map = combinedMap(this as { getCombinedSourcemap?: () => unknown })
        if (!map) {
          if (!warnedNoMap) {
            warnedNoMap = true
            this.warn(
              `[oxc-instrument] ${id} 缺少 sourcemap，已跳过 Vue 插桩；请开启 build.sourcemap`,
            )
          }
          return null
        }

        const output = instrument(code, file, {
          ...base,
          inputSourceMap: map,
          coveragePath: part ? `${file}?${part}` : file,
        })
        if (!hasCounters(output.meta)) return null
        options.onInstrumented?.(output.meta, id)
        return { code: output.code, map: JSON.parse(output.map) as SourceMapJson }
      },
    },
  }

  return [scriptPlugin, vuePlugin]
}

export default oxcInstrumentVite
