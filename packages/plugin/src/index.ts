import { readFileSync } from 'node:fs'
import path from 'node:path'
import { decode, encode } from '@jridgewell/sourcemap-codec'
import type { SourceMapInput } from '@jridgewell/trace-mapping'
import { instrument, type FileMeta } from 'oxc-instrument'
import picomatch from 'picomatch'
import { createUnplugin, type UnpluginFactory } from 'unplugin'
import { findTemplateLines, remapMeta } from './remap.ts'

export { findTemplateLines, remapMeta } from './remap.ts'
export type { RemapOptions } from './remap.ts'

/** 文件匹配规则：正则，或相对 `process.cwd()` 的 glob（同 Vite `createFilter`） */
export type FilterPattern = string | RegExp | readonly (string | RegExp)[]

export type CoverageOptions = {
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
  /** 仅 Vite：只在 `vite dev`（`'serve'`）或 `vite build`（`'build'`）时启用，默认两者都启用 */
  apply?: 'serve' | 'build'
  /** 总开关，默认 true；常用 `enabled: process.env.COVERAGE === 'true'` */
  enabled?: boolean
  /** 插桩完成回调，可收集每个文件映射回源码后的 FileMeta（如落盘基线元数据） */
  onInstrumented?: (meta: FileMeta) => void
}

const NAME = 'oxc-instrument-plugin'
const DEFAULT_INCLUDE = /\.(?:vue|[cm]?[jt]sx?)$/
const DEFAULT_EXCLUDE = [/[\\/]node_modules[\\/]/, /\.(?:test|spec)\.[cm]?[jt]sx?$/]
/** Vue SFC 子模块中只处理 script / template，跳过 style、自定义块以及 `?raw` 等资源查询 */
const VUE_CODE_QUERY_RE = /(?:^|&)type=(script|template)(?:&|$)/
const META_LITERAL_RE = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/g

function toMatcher(pattern: FilterPattern): (file: string) => boolean {
  const matchers = (Array.isArray(pattern) ? pattern : [pattern]).map((item: string | RegExp) => {
    if (item instanceof RegExp) return (file: string) => item.test(file)
    const glob = path.isAbsolute(item) || item.startsWith('**') ? item : path.resolve(item)
    return picomatch(glob.replace(/\\/g, '/'), { dot: true })
  })
  return (file) => matchers.some((match) => match(file.replace(/\\/g, '/')))
}

/** 与 Vite `createFilter` 语义一致：先排除，再要求命中 include */
export function createFilter(include: FilterPattern, exclude: FilterPattern) {
  const included = toMatcher(include)
  const excluded = toMatcher(exclude)
  return (file: string) => !excluded(file) && included(file)
}

/**
 * 用映射回源码的 FileMeta 替换插桩产物中内联的元信息字面量，并修正 sourcemap 中同一行后续片段的列偏移。
 */
function replaceMeta(code: string, map: string, coverageVar: string, meta: FileMeta) {
  const anchor = code.indexOf(`const ${coverageVar} =`)
  META_LITERAL_RE.lastIndex = anchor < 0 ? 0 : anchor
  const match = META_LITERAL_RE.exec(code)
  if (!match) throw new Error(`[${NAME}] 未找到 ${coverageVar} 的元信息字面量`)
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

type LoaderItem = { ident?: string; options?: unknown }

/**
 * vue-loader 的 pitcher 会把匹配到的 loader（含本插件）内联进 `?vue&type=...` 子请求，
 * 而 `enforce: 'post'` 规则仍会再次追加本插件，导致同一模块被插桩两次。
 * normal 阶段 loader 从后往前执行，这里只让最先执行（下标最大）的那一个生效。
 */
function isFirstPass(ctx: { loaders: LoaderItem[]; loaderIndex: number }) {
  for (let i = ctx.loaders.length - 1; i > ctx.loaderIndex; i--) {
    const loader = ctx.loaders[i]!
    if (
      loader.ident === NAME ||
      (loader.options as { plugin?: { name?: string } } | undefined)?.plugin?.name === NAME
    )
      return false
  }
  return true
}

type InputMap = SourceMapInput & { sourcesContent?: (string | null)[] }
type LoaderContextLike = { resourcePath: string; sourceMap: boolean }
type CompilerLike = {
  hooks: { compilation: { tap(name: string, fn: (compilation: unknown) => void): void } }
  webpack: {
    NormalModule: {
      getCompilationHooks(compilation: unknown): {
        loader: { tap(name: string, fn: (loaderContext: LoaderContextLike) => void): void }
      }
    }
  }
}

export const unpluginFactory: UnpluginFactory<CoverageOptions | undefined> = (options = {}) => {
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
  const enabled = options.enabled !== false
  let warnedNoSourceMap = false

  /**
   * webpack / rspack：未开启 `devtool` 时 loader 不产出 sourcemap，而位置回映依赖它。
   * 这里只对参与插桩的模块打开 `loaderContext.sourceMap`，不影响最终产物是否输出 sourcemap。
   */
  const forceLoaderSourceMap = (compiler: CompilerLike) => {
    if (!enabled) return
    compiler.hooks.compilation.tap(NAME, (compilation) => {
      compiler.webpack.NormalModule.getCompilationHooks(compilation).loader.tap(NAME, (ctx) => {
        if (filter(ctx.resourcePath)) ctx.sourceMap = true
      })
    })
  }

  return {
    name: NAME,
    enforce: 'post',
    transform(code, id, transformOptions?: { ssr?: boolean }) {
      // 浏览器端运行时不适用于 SSR 产物
      if (!enabled || transformOptions?.ssr || id.startsWith('\0')) return null
      const queryIndex = id.indexOf('?')
      const file = queryIndex < 0 ? id : id.slice(0, queryIndex)
      const query = queryIndex < 0 ? '' : id.slice(queryIndex + 1)
      const part = query ? VUE_CODE_QUERY_RE.exec(query)?.[1] : undefined
      if (query && !part) return null
      if (!filter(file)) return null

      const native = this.getNativeBuildContext?.()
      let map: InputMap | undefined
      if (native?.framework === 'webpack' || native?.framework === 'rspack') {
        const ctx = native.loaderContext
        if (
          ctx &&
          (ctx.target === 'node' ||
            !isFirstPass(ctx as unknown as Parameters<typeof isFirstPass>[0]))
        )
          return null
        map = native.inputSourceMap as InputMap | undefined
      } else {
        map = (this as unknown as { getCombinedSourcemap(): InputMap }).getCombinedSourcemap()
      }

      const isVue = file.endsWith('.vue')
      const output = instrument(code, file, instrumentOptions)
      // 没有 sourcemap 时只有未经任何转换的源码才能直接使用插桩位置；
      // vue-loader 的入口 / 代理模块（只有 import / export）无需插桩，其余情况多半是 Rust 侧 loader
      // （如 rspack builtin:swc-loader）在未开启 devtool 时丢弃了 sourcemap
      if (!map && (isVue || code !== readFileSync(file, 'utf8'))) {
        const userCode = (!isVue || part) && Object.keys(output.meta.statementMap).length > 0
        if (userCode && !warnedNoSourceMap) {
          warnedNoSourceMap = true
          this.warn(
            `[${NAME}] ${id} 缺少 sourcemap，已跳过插桩；请开启 devtool（如 'hidden-source-map'）`,
          )
        }
        return null
      }
      const excludeLines: [number, number][] = []
      if (options.template === false && isVue) {
        const lines = findTemplateLines(
          map?.sourcesContent?.find(Boolean) ?? readFileSync(file, 'utf8'),
        )
        if (lines) excludeLines.push(lines)
      }

      const remapped = map ? remapMeta(output.meta, { code, map, file, excludeLines }) : output.meta
      // 模块中没有任何属于用户源码的计数点（如 plugin-vue 的入口代理模块），保持原样
      if (!remapped) return null
      // `?vue&type=script|template` 子模块与同一 `.vue` 的其他子模块由运行时按分片合并
      const fileMeta = part ? { ...remapped, part } : remapped
      options.onInstrumented?.(fileMeta)
      return replaceMeta(output.code, output.map, output.coverageVar, fileMeta)
    },
    vite: {
      apply: enabled ? options.apply : () => false,
      configResolved(config) {
        // plugin-vue 在 `build.sourcemap` 关闭时不生成 sourcemap，而模板/脚本位置回映依赖它，这里强制开启（只影响中间产物）
        const api = config.plugins.find((plugin) => plugin.name === 'vite:vue')?.api as
          { options?: { sourceMap?: boolean } } | undefined
        if (api?.options && !api.options.sourceMap)
          api.options = { ...api.options, sourceMap: true }
      },
    },
    webpack: (compiler) => forceLoaderSourceMap(compiler as unknown as CompilerLike),
    rspack: (compiler) => forceLoaderSourceMap(compiler as unknown as CompilerLike),
  }
}

/** 覆盖率插桩 unplugin 实例：`.vite()` / `.webpack()` / `.rspack()` 等分别得到对应打包工具的插件 */
export const unplugin = /* #__PURE__ */ createUnplugin(unpluginFactory)

export default unplugin
