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
  configFile?: string
  cwd?: string
  /** 附加构建回调（与 `config.hooks` 合并，均会触发） */
  hooks?: BuildHooks
}

const SCRIPT_EXTS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs']
const DECLARATION_RE = /\.d\.[cm]?ts$/
const CJS_RE = /\.c[jt]s$/
const DEFAULT_OUT_DIR = 'dist-cov'
/** tsconfig 解析时 "files 为空" / "No inputs were found"，由我们自己的 include 兜底 */
const TS_NO_INPUTS = [18002, 18003]

const toPosix = (p: string) => p.split(path.sep).join('/')

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
}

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

/** tsconfig compilerOptions -> Rust 编译选项 */
export function toCompileOptions(options: ts.CompilerOptions, warnings: string[] = []): CompileOptions {
  const { module } = options
  if (module === ts.ModuleKind.CommonJS || module === ts.ModuleKind.AMD || module === ts.ModuleKind.UMD) {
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
  for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
    if (specifier in map) continue
    const resolved = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys).resolvedModule
    const target =
      resolved && !resolved.isExternalLibraryImport
        ? path.resolve(resolved.resolvedFileName)
        : specifier.startsWith('.')
          ? path.resolve(path.dirname(file), specifier)
          : undefined
    if (!target || !targets.has(target)) continue
    const next = relativeSpecifier(outFile, outOf(target))
    if (next !== specifier) map[specifier] = next
  }
  return map
}

function relativeSpecifier(fromFile: string, toFile: string): string {
  const rel = toPosix(path.relative(path.dirname(fromFile), toFile))
  return rel.startsWith('.') ? rel : `./${rel}`
}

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

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const { config, configDir } = options.config
    ? { config: options.config, configDir: cwd }
    : await loadConfig(options.configFile, cwd)
  const hooks = mergeHooks(config.hooks, options.hooks)
  const resolve = (p: string) => path.resolve(configDir, p)
  const warnings: string[] = []

  // 1. tsconfig
  const tsconfigPath = config.tsconfig ? resolve(config.tsconfig) : resolve('tsconfig.json')
  if (config.tsconfig && !existsSync(tsconfigPath)) {
    throw new Error(`tsconfig 不存在：${tsconfigPath}`)
  }
  const parsed = existsSync(tsconfigPath) ? parseTsconfig(tsconfigPath) : undefined
  const compilerOptions = parsed?.options ?? {}
  const compileOptions = toCompileOptions(compilerOptions, warnings)

  const outDir = config.outDir ? resolve(config.outDir) : (compilerOptions.outDir ?? resolve(DEFAULT_OUT_DIR))
  const sourceMap =
    config.sourceMap ??
    (compilerOptions.inlineSourceMap ? 'inline' : (compilerOptions.sourceMap ?? true))

  // 2. 文件列表：配置里的 include 优先，否则使用 tsconfig 解析结果
  const exclude = config.exclude ?? ['node_modules']
  const candidates = config.include
    ? ts.sys.readDirectory(configDir, undefined, exclude, config.include).map((f) => path.resolve(f))
    : (parsed?.fileNames ?? []).map((f) => path.resolve(f))
  const files = [...new Set(candidates)].filter(
    (f) => !f.startsWith(outDir + path.sep) && !f.split(path.sep).includes('node_modules'),
  )
  if (!files.length) {
    throw new Error(
      '没有找到需要编译的文件：请在配置中设置 include，或指向包含 include/files 的 tsconfig（引用型 tsconfig 的 files 为空）',
    )
  }

  const scripts = files.filter((f) => SCRIPT_EXTS.includes(path.extname(f)) && !DECLARATION_RE.test(f))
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

  // 3. 插桩范围与运行时
  const instrumentConfig = config.instrument === false ? undefined : (config.instrument ?? {})
  const runtime = config.runtime && config.runtime !== 'istanbul' ? config.runtime : undefined
  const isRelativeRuntime = Boolean(runtime && /^\.\.?\//.test(runtime))
  const isAbsoluteRuntime = Boolean(runtime && path.isAbsolute(runtime))
  const runtimeFile =
    runtime && (isRelativeRuntime || isAbsoluteRuntime) ? resolve(runtime) : undefined
  const runtimeFor = (outFile: string) => {
    if (!runtimeFile) return runtime
    if (scripts.includes(runtimeFile)) return relativeSpecifier(outFile, outOf(runtimeFile))
    return isAbsoluteRuntime ? pathToFileURL(runtimeFile).href : relativeSpecifier(outFile, runtimeFile)
  }

  const shouldInstrumentByPath = (file: string) => {
    if (!instrumentConfig || file === runtimeFile) return false
    const rel = toPosix(path.relative(configDir, file))
    return (
      (!instrumentConfig.include || matchesAnyGlob(rel, instrumentConfig.include)) &&
      !matchesAnyGlob(rel, instrumentConfig.exclude ?? [])
    )
  }

  // 4. 编译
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
          const modified = await hooks.beforeCompile({ file, outFile, code: source, willInstrument })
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

  for (const list of [result.compiled, result.instrumented, result.copied]) list.sort()
  await hooks.onBuildEnd?.(result)
  return result
}
