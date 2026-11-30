import { readFileSync } from 'node:fs'
import { decode, encode } from '@jridgewell/sourcemap-codec'
import type { SourceMapInput } from '@jridgewell/trace-mapping'
import { instrument, type FileMeta } from 'oxc-instrument'
import { createFilter, type FilterPattern, type Plugin } from 'vite'
import { findTemplateLines, remapMeta } from './remap.ts'

export { findTemplateLines, remapMeta } from './remap.ts'
export type { RemapOptions } from './remap.ts'

export type VueCoverageOptions = {
  /** 参与插桩的文件（匹配去掉 query 后的绝对路径），默认 `.vue` 与 JS/TS 源码 */
  include?: FilterPattern
  /** 排除的文件，默认 `node_modules` 与单测文件 */
  exclude?: FilterPattern
  /** 计数器运行时模块说明符，默认 `'oxc-instrument-traffic/browser'` */
  runtime?: string
  /** 运行时模块导出的注册函数名，默认 `'register'` */
  registerImport?: string
  /** 统计语句，默认 true */
  statements?: boolean
  /** 统计函数，默认 true */
  functions?: boolean
  /** 统计分支，默认 true */
  branches?: boolean
  /** 是否统计 `<template>` 中的逻辑（`v-if` / `v-for` / 事件 / 表达式），默认 true */
  template?: boolean
  /** 仅在 `vite dev`（`'serve'`）或 `vite build`（`'build'`）时启用，默认两者都启用 */
  apply?: 'serve' | 'build'
  /** 总开关，默认 true；常用 `enabled: process.env.COVERAGE === 'true'` */
  enabled?: boolean
  /** 插桩完成回调，可收集每个文件映射回源码后的 FileMeta（如落盘基线元数据） */
  onInstrumented?: (meta: FileMeta) => void
}

const DEFAULT_INCLUDE = /\.(?:vue|[cm]?[jt]sx?)$/
const DEFAULT_EXCLUDE = [/[\\/]node_modules[\\/]/, /\.(?:test|spec)\.[cm]?[jt]sx?$/]
/** Vue SFC 子模块中只处理 script / template，跳过 style、自定义块以及 `?raw` 等资源查询 */
const VUE_CODE_QUERY_RE = /(?:^|&)type=(?:script|template)(?:&|$)/
const META_LITERAL_RE = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/g

/**
 * 用映射回源码的 FileMeta 替换插桩产物中内联的元信息字面量，并修正 sourcemap 中同一行后续片段的列偏移。
 */
function replaceMeta(code: string, map: string, coverageVar: string, meta: FileMeta) {
  const anchor = code.indexOf(`const ${coverageVar} =`)
  META_LITERAL_RE.lastIndex = anchor < 0 ? 0 : anchor
  const match = META_LITERAL_RE.exec(code)
  if (!match) throw new Error(`[oxc-instrument-vue] 未找到 ${coverageVar} 的元信息字面量`)
  const literal = match[1]!
  const start = match.index + 'JSON.parse('.length
  const end = start + literal.length
  const replacement = JSON.stringify(JSON.stringify(meta))
  const delta = replacement.length - literal.length

  const line = code.slice(0, start).split('\n').length - 1
  const parsed = JSON.parse(map) as { mappings: string }
  const mappings = decode(parsed.mappings)
  for (const segment of mappings[line] ?? []) if (segment[0] >= end) segment[0] += delta
  parsed.mappings = encode(mappings)

  return { code: code.slice(0, start) + replacement + code.slice(end), map: parsed }
}

/** Vue（及同项目 JS/TS）覆盖率插桩 Vite 插件：在 `@vitejs/plugin-vue` 编译之后插桩，并把位置映射回 `.vue` 源码 */
export default function vueCoverage(options: VueCoverageOptions = {}): Plugin {
  const filter = createFilter(
    options.include ?? DEFAULT_INCLUDE,
    options.exclude ?? DEFAULT_EXCLUDE,
  )
  const instrumentOptions = {
    runtime: options.runtime ?? 'oxc-instrument-traffic/browser',
    registerImport: options.registerImport,
    statements: options.statements,
    functions: options.functions,
    branches: options.branches,
  }

  return {
    name: 'oxc-instrument-vue',
    enforce: 'post',
    apply: options.enabled === false ? () => false : options.apply,
    configResolved(config) {
      // plugin-vue 在 `build.sourcemap` 关闭时不生成 sourcemap，而模板/脚本位置回映依赖它，这里强制开启（只影响中间产物）
      const api = config.plugins.find((plugin) => plugin.name === 'vite:vue')?.api as
        { options?: { sourceMap?: boolean } } | undefined
      if (api?.options && !api.options.sourceMap) api.options = { ...api.options, sourceMap: true }
    },
    transform(code, id, transformOptions) {
      // 浏览器端运行时不适用于 SSR 产物
      if (transformOptions?.ssr || id.startsWith('\0')) return null
      const queryIndex = id.indexOf('?')
      const file = queryIndex < 0 ? id : id.slice(0, queryIndex)
      const query = queryIndex < 0 ? '' : id.slice(queryIndex + 1)
      if (query && !VUE_CODE_QUERY_RE.test(query)) return null
      if (!filter(file)) return null

      const map = this.getCombinedSourcemap() as unknown as SourceMapInput & {
        sourcesContent?: (string | null)[]
      }
      const excludeLines: [number, number][] = []
      if (options.template === false && file.endsWith('.vue')) {
        const lines = findTemplateLines(
          map.sourcesContent?.find(Boolean) ?? readFileSync(file, 'utf8'),
        )
        if (lines) excludeLines.push(lines)
      }

      const output = instrument(code, file, instrumentOptions)
      const meta = remapMeta(output.meta, { code, map, file, excludeLines })
      // 模块中没有任何属于用户源码的计数点（如 plugin-vue 的入口代理模块），保持原样
      if (!meta) return null
      options.onInstrumented?.(meta)
      return replaceMeta(output.code, output.map, output.coverageVar, meta)
    },
  }
}

export { vueCoverage }
