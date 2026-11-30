import { existsSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { compile } from './binding.ts'
import type { FileMeta } from './types.ts'

export type InstrumentConfig = {
  /** 需要插桩的文件（glob，相对配置文件目录），默认所有参与编译的文件 */
  include?: string[]
  /** 不插桩的文件（glob），这些文件仍会被编译 */
  exclude?: string[]
  /** 动态过滤回调，返回 false 时跳过插桩（仍会编译） */
  filter?: (file: string, source: string) => boolean | Promise<boolean>
  /** 统计语句，默认 true */
  statements?: boolean
  /** 统计函数，默认 true */
  functions?: boolean
  /** 统计分支，默认 true */
  branches?: boolean
}

/** `beforeCompile` 钩子上下文 */
export type BuildFileContext = {
  /** 源文件绝对路径 */
  file: string
  /** 产物文件绝对路径 */
  outFile: string
  /** 待编译源码 */
  code: string
  /** 本文件是否会进行插桩 */
  willInstrument: boolean
}

/** `onInstrumented` 钩子上下文 */
export type BuildInstrumentedContext = {
  file: string
  outFile: string
  /** 插桩后的源码（尚未进行 TS -> JS 转换） */
  code: string
  /** 插桩阶段生成的 sourcemap JSON */
  map: string
  /** 文件覆盖率元信息 */
  meta: FileMeta
  /** 该文件使用的覆盖率变量名 */
  coverageVar: string
}

/** `onCompiled` 钩子上下文 */
export type BuildCompiledContext = {
  file: string
  outFile: string
  /** 编译后的最终 JS 代码 */
  code: string
  /** 最终 sourcemap JSON（未开启 sourcemap 时为 undefined） */
  map?: string
  /** 本文件是否已插桩 */
  instrumented: boolean
  meta?: FileMeta
  coverageVar?: string
}

/** 单文件构建错误信息 */
export type BuildError = { file: string; message: string }

/** `build()` 返回的完整构建摘要 */
export type BuildResult = {
  /** 产物输出根目录（绝对路径） */
  outDir: string
  /** 成功编译的源文件路径列表（已排序） */
  compiled: string[]
  /** 其中已插桩的源文件路径列表（已排序） */
  instrumented: string[]
  /** 复制的静态资源文件路径列表（已排序） */
  copied: string[]
  /** 已插桩文件的元信息映射（key 为源文件路径） */
  metaMap: Record<string, FileMeta>
  /** 构建过程产生的告警信息 */
  warnings: string[]
  /** 构建失败的文件及错误原因列表 */
  errors: BuildError[]
}

/** 构建期生命周期回调 */
export type BuildHooks = {
  /** 编译单文件前回调，返回字符串可替换源码 */
  beforeCompile?: (ctx: BuildFileContext) => string | void | Promise<string | void>
  /** 插桩完成后回调（位于 TS -> JS 转换之前），返回字符串可替换插桩代码 */
  onInstrumented?: (ctx: BuildInstrumentedContext) => string | void | Promise<string | void>
  /** 编译完成后回调（写入磁盘之前），返回字符串可替换输出代码 */
  onCompiled?: (ctx: BuildCompiledContext) => string | void | Promise<string | void>
  /** 单文件出错时回调 */
  onError?: (error: BuildError) => void | Promise<void>
  /** 整个构建结束时回调 */
  onBuildEnd?: (result: BuildResult) => void | Promise<void>
}

export type UserConfig = {
  /** tsconfig 路径，用于读取 compilerOptions 及默认的 include / exclude，默认 `tsconfig.json`（存在时） */
  tsconfig?: string
  /** 参与编译的文件，语法同 tsconfig `include`；不填时使用 tsconfig 解析出的文件 */
  include?: string[]
  /** 排除的文件，语法同 tsconfig `exclude` */
  exclude?: string[]
  /** 源码根目录，默认 tsconfig `rootDir`，否则为所有源文件的公共目录 */
  rootDir?: string
  /** 输出目录，默认 tsconfig `outDir`，否则为 `dist-cov` */
  outDir?: string
  /** 是否输出 sourcemap，默认跟随 tsconfig（`sourceMap` / `inlineSourceMap`），否则为 true */
  sourceMap?: boolean | 'inline'
  /**
   * 是否按 tsconfig 的模块解析规则（paths 别名、无扩展名、目录 index）把指向参与编译文件的导入
   * 改写为产物中的相对路径（带扩展名），使产物可以直接被 Node 运行。默认 true
   */
  resolveImports?: boolean
  /** 是否复制非 JS/TS 文件（如 json），默认 true */
  copyAssets?: boolean
  /** 插桩配置，`false` 表示只编译不插桩 */
  instrument?: InstrumentConfig | false
  /**
   * 计数器运行时：
   * - `'istanbul'`（默认）：内联计数，写入 `globalThis.__coverage__`
   * - 相对路径（如 `./src/coverage-runtime.ts`）或包名（如 `oxc-instrument-traffic`）：自定义运行时模块
   */
  runtime?: string
  /** 自定义运行时模块导出的注册函数名，默认 `'register'` */
  registerImport?: string
  /** 全局注册函数名（挂在 `globalThis[name]` 上），与 `runtime` 互斥 */
  globalRegister?: string
  /** 构建期生命周期回调 */
  hooks?: BuildHooks
}

/** 类型辅助函数，为配置文件提供完整的 TypeScript 智能提示 */
export function defineConfig(config: UserConfig): UserConfig {
  return config
}

/** 自动查找的默认配置文件名列表（按优先级从高到低） */
export const CONFIG_FILES = [
  'oxc-instrument.config.ts',
  'oxc-instrument.config.mts',
  'oxc-instrument.config.js',
  'oxc-instrument.config.mjs',
  'oxc-instrument.config.json',
]

/** 配置文件加载结果 */
export type LoadedConfig = {
  config: UserConfig
  /** 配置中的相对路径都基于该目录解析 */
  configDir: string
  /** 命中的配置文件绝对路径（未找到配置文件时为 undefined） */
  configPath?: string
}

/** 加载 `.ts` / `.mts` 配置文件：优先原生导入，旧版 Node 自动用内置 Oxc WASM 编译为临时 `.mjs` 后加载 */
async function importTsConfig(configPath: string): Promise<UserConfig> {
  // Node >= 22.18 原生支持 .ts；旧版本 Node (>= 16) 回退到用自身 Oxc WASM 编译后加载
  try {
    const mod = (await import(pathToFileURL(configPath).href)) as { default?: UserConfig }
    return mod.default ?? {}
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (
      code !== 'ERR_UNKNOWN_FILE_EXTENSION' &&
      code !== 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING'
    ) {
      throw err
    }
  }

  const source = await readFile(configPath, 'utf8')
  const compiled = compile(source, configPath, { target: 'es2020' })
  // 临时文件放在配置文件同级目录，确保配置内部对相对路径与 node_modules 的模块解析一致
  const tempFile = path.join(
    path.dirname(configPath),
    `.oxc-instrument-config-${process.pid}-${Date.now()}.mjs`,
  )
  await writeFile(tempFile, compiled.code, 'utf8')
  try {
    const mod = (await import(pathToFileURL(tempFile).href)) as { default?: UserConfig }
    return mod.default ?? {}
  } finally {
    await unlink(tempFile).catch(() => {})
  }
}

/** 加载配置文件；支持 `.js` / `.mjs` / `.json` 以及 `.ts` / `.mts`（兼容 Node >= 16） */
export async function loadConfig(configFile?: string, cwd = process.cwd()): Promise<LoadedConfig> {
  const configPath = configFile
    ? path.resolve(cwd, configFile)
    : CONFIG_FILES.map((name) => path.join(cwd, name)).find((file) => existsSync(file))
  if (!configPath) return { config: {}, configDir: cwd }
  if (!existsSync(configPath)) throw new Error(`配置文件不存在：${configPath}`)

  let config: UserConfig
  if (configPath.endsWith('.json')) {
    config = JSON.parse(await readFile(configPath, 'utf8')) as UserConfig
  } else if (configPath.endsWith('.ts') || configPath.endsWith('.mts')) {
    config = await importTsConfig(configPath)
  } else {
    const mod = (await import(pathToFileURL(configPath).href)) as { default?: UserConfig }
    config = mod.default ?? {}
  }

  return { config, configDir: path.dirname(configPath), configPath }
}
