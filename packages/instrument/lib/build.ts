import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { compile, instrument as runInstrument } from './binding.ts'
import {
  loadConfig,
  type BuildError,
  type BuildHooks,
  type BuildResult,
  type UserConfig,
} from './config.ts'
import { matchesAnyGlob } from './glob.ts'
import type { CompileOptions, FileMeta, InstrumentOptions } from './types.ts'

export type { BuildError, BuildHooks, BuildResult }

export type BuildOptions = {
  /** 直接传入配置；不传时按 `configFile` 或默认文件名加载 */
  config?: UserConfig
  /** 显式指定的配置文件路径（相对 `cwd`） */
  configFile?: string
  /** 构建工作目录，默认 `process.cwd()` */
  cwd?: string
  /** 附加构建回调（与 `config.hooks` 合并，均会触发） */
  hooks?: BuildHooks
}

/** 支持编译与插桩的 ESM 脚本扩展名 */
const SCRIPT_EXTS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs']
/** 类型声明文件（仅编译期使用，不输出运行时代码） */
const DECLARATION_RE = /\.d\.[cm]?ts$/
/** CommonJS 源文件（当前仅支持 ESM，会跳过并告警） */
const CJS_RE = /\.c[jt]s$/
const DEFAULT_OUT_DIR = 'dist-cov'
/** tsconfig 解析时 "files 为空" / "No inputs were found"，由我们自己的 include 兜底 */
const TS_NO_INPUTS = [18002, 18003]

/** 将平台路径分隔符统一转换为 POSIX `/` 风格（用于 glob 匹配、sourcemap 与 ESM 导入说明符） */
const toPosix = (p: string) => p.split(path.sep).join('/')

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
}

/** 解析 tsconfig.json（含 extends 继承与文件列表展开） */
function parseTsconfig(file: string): ts.ParsedCommandLine {
  const host: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(`tsconfig 解析失败：${formatDiagnostic(d)}`)
    },
  }
  const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, host)
  if (!parsed) throw new Error(`tsconfig 解析失败：${file}`)
  const errors = parsed.errors.filter((d) => !TS_NO_INPUTS.includes(d.code))
  if (errors.length) {
    throw new Error(`tsconfig 解析失败：\n${errors.map(formatDiagnostic).join('\n')}`)
  }
  return parsed
}

/** 将 TypeScript ScriptTarget 枚举映射为 Oxc 识别的 target 字符串 */
function targetName(target: ts.ScriptTarget | undefined, warnings: string[]): string {
  // 默认 es2021，确保产物直接兼容 Node >= 16
  if (target === undefined) return 'es2021'
  if (target === ts.ScriptTarget.ESNext) return 'esnext'
  if (target < ts.ScriptTarget.ES2015) {
    warnings.push(`target ${ts.ScriptTarget[target]} 低于 ES2015，按 es2015 输出`)
    return 'es2015'
  }
  return ts.ScriptTarget[target]!.toLowerCase()
}

/** 将 tsconfig `compilerOptions` 转换为 Rust 侧 `CompileOptions` */
export function toCompileOptions(
  options: ts.CompilerOptions,
  warnings: string[] = [],
): CompileOptions {
  const { module } = options
  if (
    module === ts.ModuleKind.CommonJS ||
    module === ts.ModuleKind.AMD ||
    module === ts.ModuleKind.UMD
  ) {
    warnings.push(`仅支持 ESM 输出，忽略 module: ${ts.ModuleKind[module]}`)
  }
  const target = targetName(options.target, warnings)
  const jsxModes: Partial<Record<ts.JsxEmit, CompileOptions['jsx']>> = {
    [ts.JsxEmit.Preserve]: 'preserve',
    [ts.JsxEmit.ReactNative]: 'preserve',
    [ts.JsxEmit.React]: 'classic',
    [ts.JsxEmit.ReactJSX]: 'automatic',
    [ts.JsxEmit.ReactJSXDev]: 'automatic',
  }
  return {
    target,
    jsx: options.jsx === undefined ? undefined : jsxModes[options.jsx],
    jsxDevelopment: options.jsx === ts.JsxEmit.ReactJSXDev,
    jsxImportSource: options.jsxImportSource,
    jsxFactory: options.jsxFactory,
    jsxFragmentFactory: options.jsxFragmentFactory,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
    // 与 tsc 一致：未设置时 target >= ES2022 为 true；Node >= 16 默认 es2021 为 false
    useDefineForClassFields:
      options.useDefineForClassFields ??
      (options.target !== undefined && options.target >= ts.ScriptTarget.ES2022),
    verbatimModuleSyntax: options.verbatimModuleSyntax,
    rewriteRelativeImportExtensions: options.rewriteRelativeImportExtensions,
  }
}

/** 计算多个文件路径的最长公共父目录，用于在未指定 `rootDir` 时推导目录层级 */
function commonDir(files: string[]): string {
  const dirs = files.map((f) => path.dirname(f).split(path.sep))
  const first = dirs[0] ?? []
  let length = first.length
  for (const parts of dirs) {
    let i = 0
    while (i < length && parts[i] === first[i]) i++
    length = i
  }
  return first.slice(0, length).join(path.sep) || path.sep
}

/** 计算源文件映射到 `outDir` 后的产物路径及扩展名（`.ts` -> `.js`、`.mts` -> `.mjs` 等） */
function outputPath(file: string, rootDir: string, outDir: string, preserveJsx: boolean): string {
  const rel = path.relative(rootDir, file)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`文件不在 rootDir（${rootDir}）下：${file}`)
  }
  const ext = path.extname(file)
  const outExt = ['.mts', '.mjs'].includes(ext)
    ? '.mjs'
    : ['.tsx', '.jsx'].includes(ext) && preserveJsx
      ? '.jsx'
      : SCRIPT_EXTS.includes(ext)
        ? '.js'
        : ext
  return path.join(outDir, rel.slice(0, rel.length - ext.length) + outExt)
}

/** 按 tsconfig 的模块解析规则，把指向参与编译文件的导入改写为产物中的相对路径 */
function resolveImportMap(
  source: string,
  file: string,
  compilerOptions: ts.CompilerOptions,
  targets: Set<string>,
  outOf: (file: string) => string,
): Record<string, string> {
  const outFile = outOf(file)
  const map: Record<string, string> = {}
  // 使用 TypeScript 轻量预处理器提取所有静态/动态导入说明符
  for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
    if (specifier in map) continue
    const resolved = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys).resolvedModule
    // 优先使用 tsconfig 解析结果（支持 paths 别名与目录 index）；非脚本相对资源则直接拼路径
    const target =
      resolved && !resolved.isExternalLibraryImport
        ? path.resolve(resolved.resolvedFileName)
        : specifier.startsWith('.')
          ? path.resolve(path.dirname(file), specifier)
          : undefined
    // 仅改写落在本次构建输出集合内的模块，外部依赖保持原样
    if (!target || !targets.has(target)) continue
    const next = relativeSpecifier(outFile, outOf(target))
    if (next !== specifier) map[specifier] = next
  }
  return map
}

/** 生成从 `fromFile` 指向 `toFile` 的合法 ESM 相对导入说明符（始终带 `./` 或 `../` 前缀） */
function relativeSpecifier(fromFile: string, toFile: string): string {
  const rel = toPosix(path.relative(path.dirname(fromFile), toFile))
  return rel.startsWith('.') ? rel : `./${rel}`
}

/** 合并配置文件与调用参数两处的生命周期钩子，按 `a -> b` 顺序串联执行 */
function mergeHooks(a?: BuildHooks, b?: BuildHooks): BuildHooks {
  if (!a) return b ?? {}
  if (!b) return a
  return {
    async beforeCompile(ctx) {
      let code = (await a.beforeCompile?.(ctx)) ?? ctx.code
      code = (await b.beforeCompile?.({ ...ctx, code })) ?? code
      return code
    },
    async onInstrumented(ctx) {
      let code = (await a.onInstrumented?.(ctx)) ?? ctx.code
      code = (await b.onInstrumented?.({ ...ctx, code })) ?? code
      return code
    },
    async onCompiled(ctx) {
      let code = (await a.onCompiled?.(ctx)) ?? ctx.code
      code = (await b.onCompiled?.({ ...ctx, code })) ?? code
      return code
    },
    async onError(err) {
      await a.onError?.(err)
      await b.onError?.(err)
    },
    async onBuildEnd(result) {
      await a.onBuildEnd?.(result)
      await b.onBuildEnd?.(result)
    },
  }
}

/**
 * 执行项目级离线构建：
 * 1. 加载配置与 tsconfig
 * 2. 扫描待编译脚本与静态资源
 * 3. 判定插桩范围并解析自定义运行时路径
 * 4. 并发执行插桩、编译、导入改写、sourcemap 输出与资源复制
 */
export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const { config, configDir } = options.config
    ? { config: options.config, configDir: cwd }
    : await loadConfig(options.configFile, cwd)
  const hooks = mergeHooks(config.hooks, options.hooks)
  const resolve = (p: string) => path.resolve(configDir, p)
  const warnings: string[] = []

  // 1. 解析 tsconfig 并推导输出目录与 sourcemap 模式
  const tsconfigPath = config.tsconfig ? resolve(config.tsconfig) : resolve('tsconfig.json')
  if (config.tsconfig && !existsSync(tsconfigPath)) {
    throw new Error(`tsconfig 不存在：${tsconfigPath}`)
  }
  const parsed = existsSync(tsconfigPath) ? parseTsconfig(tsconfigPath) : undefined
  const compilerOptions = parsed?.options ?? {}
  const compileOptions = toCompileOptions(compilerOptions, warnings)

  const outDir = config.outDir
    ? resolve(config.outDir)
    : (compilerOptions.outDir ?? resolve(DEFAULT_OUT_DIR))
  const sourceMap =
    config.sourceMap ??
    (compilerOptions.inlineSourceMap ? 'inline' : (compilerOptions.sourceMap ?? true))

  // 2. 收集输入文件：配置里的 include 优先，否则使用 tsconfig 解析结果；过滤掉 outDir 与 node_modules
  const exclude = config.exclude ?? ['node_modules']
  const candidates = config.include
    ? ts.sys
        .readDirectory(configDir, undefined, exclude, config.include)
        .map((f) => path.resolve(f))
    : (parsed?.fileNames ?? []).map((f) => path.resolve(f))
  const files = [...new Set(candidates)].filter(
    (f) => !f.startsWith(outDir + path.sep) && !f.split(path.sep).includes('node_modules'),
  )
  if (!files.length) {
    throw new Error(
      '没有找到需要编译的文件：请在配置中设置 include，或指向包含 include/files 的 tsconfig（引用型 tsconfig 的 files 为空）',
    )
  }

  // 将输入文件拆分为可编译 ESM 脚本与非脚本静态资源，并忽略 `.d.ts` / `.cjs` / `.cts`
  const scripts = files.filter(
    (f) => SCRIPT_EXTS.includes(path.extname(f)) && !DECLARATION_RE.test(f),
  )
  const assets = files.filter(
    (f) => !SCRIPT_EXTS.includes(path.extname(f)) && !DECLARATION_RE.test(f) && !CJS_RE.test(f),
  )
  for (const f of files.filter((f) => CJS_RE.test(f) && !DECLARATION_RE.test(f))) {
    warnings.push(`仅支持 ESM，跳过 ${path.relative(configDir, f)}`)
  }

  const rootDir = config.rootDir
    ? resolve(config.rootDir)
    : (compilerOptions.rootDir ?? commonDir(scripts.length ? scripts : files))
  const preserveJsx = compileOptions.jsx === 'preserve'
  const outOf = (file: string) => outputPath(file, rootDir, outDir, preserveJsx)

  // 3. 计算插桩范围与自定义运行时模块的导入路径
  const instrumentConfig = config.instrument === false ? undefined : (config.instrument ?? {})
  const runtime = config.runtime && config.runtime !== 'istanbul' ? config.runtime : undefined
  const isRelativeRuntime = Boolean(runtime && /^\.\.?\//.test(runtime))
  const isAbsoluteRuntime = Boolean(runtime && path.isAbsolute(runtime))
  const runtimeFile =
    runtime && (isRelativeRuntime || isAbsoluteRuntime) ? resolve(runtime) : undefined
  // 若 runtime 是本地文件且也参与编译，则指向其编译产物；否则按相对路径或 file:// URL 引用
  const runtimeFor = (outFile: string) => {
    if (!runtimeFile) return runtime
    if (scripts.includes(runtimeFile)) return relativeSpecifier(outFile, outOf(runtimeFile))
    return isAbsoluteRuntime
      ? pathToFileURL(runtimeFile).href
      : relativeSpecifier(outFile, runtimeFile)
  }

  const shouldInstrumentByPath = (file: string) => {
    // 自定义运行时文件本身不能被插桩，否则会产生模块初始化循环递归
    if (!instrumentConfig || file === runtimeFile) return false
    const rel = toPosix(path.relative(configDir, file))
    return (
      (!instrumentConfig.include || matchesAnyGlob(rel, instrumentConfig.include)) &&
      !matchesAnyGlob(rel, instrumentConfig.exclude ?? [])
    )
  }

  // 4. 并发编译所有脚本文件
  const importTargets = new Set([...scripts, ...(config.copyAssets === false ? [] : assets)])
  const resolveOptions: ts.CompilerOptions = {
    ...compilerOptions,
    moduleResolution: compilerOptions.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
    module: compilerOptions.module ?? ts.ModuleKind.ESNext,
    allowJs: true,
    resolveJsonModule: true,
    allowImportingTsExtensions: true,
  }
  const result: BuildResult = {
    outDir,
    compiled: [],
    instrumented: [],
    copied: [],
    metaMap: {},
    warnings,
    errors: [],
  }

  await Promise.all(
    scripts.map(async (file) => {
      try {
        const outFile = outOf(file)
        let source = await readFile(file, 'utf8')
        let willInstrument = shouldInstrumentByPath(file)
        if (willInstrument && instrumentConfig?.filter) {
          willInstrument = Boolean(await instrumentConfig.filter(file, source))
        }

        if (hooks.beforeCompile) {
          const modified = await hooks.beforeCompile({
            file,
            outFile,
            code: source,
            willInstrument,
          })
          if (typeof modified === 'string') source = modified
        }

        const instrumentOpts: InstrumentOptions | undefined =
          instrumentConfig && willInstrument
            ? {
                runtime: runtimeFor(outFile),
                registerImport: config.registerImport,
                globalRegister: config.globalRegister,
                statements: instrumentConfig.statements,
                functions: instrumentConfig.functions,
                branches: instrumentConfig.branches,
              }
            : undefined

        const importMap =
          config.resolveImports === false
            ? undefined
            : resolveImportMap(source, file, resolveOptions, importTargets, outOf)

        let code: string
        let rawMap: string | undefined
        let meta: FileMeta | undefined
        let coverageVar: string | undefined

        if (instrumentOpts && hooks.onInstrumented) {
          // 存在异步 onInstrumented 钩子时，拆分为「先插桩 -> 触发钩子 -> 再编译」
          const ins = runInstrument(source, file, instrumentOpts)
          const modified = await hooks.onInstrumented({
            file,
            outFile,
            code: ins.code,
            map: ins.map,
            meta: ins.meta,
            coverageVar: ins.coverageVar,
          })
          const insCode = typeof modified === 'string' ? modified : ins.code
          const compiled = compile(insCode, file, {
            ...compileOptions,
            importMap,
            instrument: undefined,
            sourceMap: sourceMap !== false,
          })
          code = compiled.code
          rawMap = compiled.map
          meta = ins.meta
          coverageVar = ins.coverageVar
        } else {
          const output = compile(source, file, {
            ...compileOptions,
            importMap,
            instrument: instrumentOpts,
            sourceMap: sourceMap !== false,
          })
          code = output.code
          rawMap = output.map
          meta = output.meta
          coverageVar = output.coverageVar
        }

        if (hooks.onCompiled) {
          const modified = await hooks.onCompiled({
            file,
            outFile,
            code,
            map: rawMap,
            instrumented: Boolean(instrumentOpts),
            meta,
            coverageVar,
          })
          if (typeof modified === 'string') code = modified
        }

        // 修正 sourcemap 中的 file 与 sources 相对路径，再按模式写入独立 .map 或 base64 内联注释
        if (rawMap) {
          const map = JSON.parse(rawMap) as { file?: string; sources: string[] }
          map.file = path.basename(outFile)
          map.sources = [toPosix(path.relative(path.dirname(outFile), file))]
          const json = JSON.stringify(map)
          if (sourceMap === 'inline') {
            code += `\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(json).toString('base64')}\n`
          } else {
            code += `\n//# sourceMappingURL=${path.basename(outFile)}.map\n`
            await mkdir(path.dirname(outFile), { recursive: true })
            await writeFile(`${outFile}.map`, json)
          }
        }
        await mkdir(path.dirname(outFile), { recursive: true })
        await writeFile(outFile, code)
        result.compiled.push(file)
        if (instrumentOpts) {
          result.instrumented.push(file)
          if (meta) result.metaMap[file] = meta
        }
      } catch (error) {
        const buildError: BuildError = { file, message: (error as Error).message }
        result.errors.push(buildError)
        await hooks.onError?.(buildError)
      }
    }),
  )

  // 5. 复制非脚本静态资源（如 .json）
  if (config.copyAssets !== false) {
    await Promise.all(
      assets.map(async (file) => {
        try {
          const outFile = outOf(file)
          await mkdir(path.dirname(outFile), { recursive: true })
          await copyFile(file, outFile)
          result.copied.push(file)
        } catch (error) {
          const buildError: BuildError = { file, message: (error as Error).message }
          result.errors.push(buildError)
          await hooks.onError?.(buildError)
        }
      }),
    )
  }

  // 对并发写入的文件列表排序，保证构建结果确定性
  for (const list of [result.compiled, result.instrumented, result.copied]) list.sort()
  await hooks.onBuildEnd?.(result)
  return result
}
