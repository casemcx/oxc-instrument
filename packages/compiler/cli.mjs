#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { buildProject, compile } from './index.js'

const MAIN_HELP = `用法: oxc-instrument-compiler [command] [options]

基于 Oxc + napi-rs 的纯 Rust JS/TS 编译插桩器

命令:
  build [options]          多核并行编译并插桩整个 Node.js / TypeScript 项目（默认）
  compile <file> [options] 单文件 Oxc 编译（单次解析 + 可选 AST 级插桩）

全局选项:
  -h, --help               显示帮助信息
  -v, -V, --version        显示版本号

使用 "oxc-instrument-compiler <command> --help" 查看子命令详细参数。
`

const BUILD_HELP = `用法: oxc-instrument-compiler [build] [options]

多核并行编译并插桩整个 Node.js / TypeScript 项目

选项:
      --cwd <dir>                   项目工作目录（默认 "."）
      --tsconfig <path>             tsconfig.json 路径
  -o, --out-dir <dir>               输出目录（默认跟随 tsconfig outDir 或 dist-cov）
      --root-dir <dir>              源码根目录
      --target <target>             目标 ECMAScript 版本（如 es2021 / es2022 / esnext）
      --include <glob>              参与编译的文件 glob（可重复传入）
      --exclude <glob>              排除编译的文件 glob（可重复传入）
      --instrument-include <glob>   参与插桩的文件 glob（可重复传入）
      --instrument-exclude <glob>   排除插桩的文件 glob（可重复传入）
      --no-instrument               仅编译不插桩
      --runtime <specifier>         计数器运行时模块说明符（如 oxc-instrument-traffic）
      --register-import <name>      运行时导出的注册函数名
      --global-register <name>      全局注册函数名（与 --runtime 互斥）
      --sourcemap <mode>            Sourcemap 输出模式：external | inline | none
      --no-resolve-imports          禁用导入路径自动改写
      --no-copy-assets              禁用非脚本静态资源复制
      --meta-out <path>             将所有已插桩文件的 FileMeta 汇总写入指定 JSON 路径
  -h, --help                        显示帮助信息
`

const COMPILE_HELP = `用法: oxc-instrument-compiler compile <file> [options]

单文件 Oxc 编译（单次解析 + 可选 AST 级插桩）

参数:
  <file>                            输入源文件路径

选项:
  -o, --out <path>                  输出文件路径（不传则输出到 stdout）
      --target <target>             目标 ECMAScript 版本（默认 "es2021"）
      --jsx <mode>                  JSX 转换模式：automatic | classic | preserve
      --no-instrument               仅编译不插桩
      --runtime <specifier>         计数器运行时模块说明符
      --register-import <name>      运行时导出的注册函数名
      --global-register <name>      全局注册函数名（与 --runtime 互斥）
      --map-out <path>              Sourcemap 输出路径
      --meta-out <path>             FileMeta JSON 输出路径
  -h, --help                        显示帮助信息
`

function getVersion() {
  const pkgPath = new URL('./package.json', import.meta.url)
  return JSON.parse(readFileSync(pkgPath, 'utf8')).version
}

function writeFileEnsuringDir(filePath, content) {
  const dir = path.dirname(filePath)
  if (dir && dir !== '.') {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(filePath, content)
}

function buildInstrumentOptions(values) {
  const opts = {}
  if (values.runtime !== undefined) opts.runtime = values.runtime
  if (values['register-import'] !== undefined) opts.registerImport = values['register-import']
  if (values['global-register'] !== undefined) opts.globalRegister = values['global-register']
  return opts
}

function runBuild(args) {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      cwd: { type: 'string' },
      tsconfig: { type: 'string' },
      'out-dir': { type: 'string', short: 'o' },
      'root-dir': { type: 'string' },
      target: { type: 'string' },
      include: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      'instrument-include': { type: 'string', multiple: true },
      'instrument-exclude': { type: 'string', multiple: true },
      'no-instrument': { type: 'boolean', default: false },
      runtime: { type: 'string' },
      'register-import': { type: 'string' },
      'global-register': { type: 'string' },
      sourcemap: { type: 'string' },
      'no-resolve-imports': { type: 'boolean', default: false },
      'no-copy-assets': { type: 'boolean', default: false },
      'meta-out': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    process.stdout.write(BUILD_HELP)
    return 0
  }

  if (positionals.length > 0) {
    throw new Error(`多余的位置参数：${positionals.join(' ')}`)
  }

  const options = {
    cwd: values.cwd ?? '.',
    resolveImports: !values['no-resolve-imports'],
    copyAssets: !values['no-copy-assets'],
    instrumentEnabled: !values['no-instrument'],
  }

  if (values.tsconfig !== undefined) options.tsconfig = values.tsconfig
  if (values['out-dir'] !== undefined) options.outDir = values['out-dir']
  if (values['root-dir'] !== undefined) options.rootDir = values['root-dir']
  if (values.target !== undefined) options.target = values.target
  if (values.include?.length) options.include = values.include
  if (values.exclude?.length) options.exclude = values.exclude
  if (values['instrument-include']?.length) options.instrumentInclude = values['instrument-include']
  if (values['instrument-exclude']?.length) options.instrumentExclude = values['instrument-exclude']
  if (values.sourcemap !== undefined) options.sourceMap = values.sourcemap
  if (values['meta-out'] !== undefined) options.metaOut = values['meta-out']

  const instrument = buildInstrumentOptions(values)
  if (Object.keys(instrument).length > 0) {
    options.instrument = instrument
  }

  const res = buildProject(options)
  for (const w of res.warnings) {
    process.stderr.write(`warning: ${w}\n`)
  }
  for (const e of res.errors) {
    process.stderr.write(`error [${e.file}]: ${e.message}\n`)
  }
  process.stdout.write(
    `编译 ${res.compiled.length} 个文件（插桩 ${res.instrumented.length}），复制 ${res.copied.length} 个文件 -> ${res.outDir}\n`,
  )
  if (res.errors.length > 0) {
    throw new Error(`${res.errors.length} 个文件编译失败`)
  }
  return 0
}

function runCompile(args) {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      target: { type: 'string', default: 'es2021' },
      jsx: { type: 'string' },
      'no-instrument': { type: 'boolean', default: false },
      runtime: { type: 'string' },
      'register-import': { type: 'string' },
      'global-register': { type: 'string' },
      'map-out': { type: 'string' },
      'meta-out': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    process.stdout.write(COMPILE_HELP)
    return 0
  }

  if (positionals.length === 0) {
    throw new Error('缺少输入文件路径，请运行 "oxc-instrument-compiler compile --help" 查看用法')
  }
  if (positionals.length > 1) {
    throw new Error(`多余的位置参数：${positionals.slice(1).join(' ')}`)
  }

  const file = positionals[0]
  let source
  try {
    source = readFileSync(file, 'utf8')
  } catch (err) {
    throw new Error(`无法读取 ${file}：${err instanceof Error ? err.message : String(err)}`)
  }

  const options = {
    target: values.target,
    sourceMap: values['map-out'] !== undefined,
  }
  if (values.jsx !== undefined) options.jsx = values.jsx
  if (!values['no-instrument']) {
    options.instrument = buildInstrumentOptions(values)
  }

  const result = compile(source, file, options)

  if (values['map-out'] !== undefined && result.map !== undefined) {
    writeFileEnsuringDir(values['map-out'], result.map)
  }
  if (values['meta-out'] !== undefined && result.meta !== undefined) {
    writeFileEnsuringDir(values['meta-out'], result.meta)
  }
  if (values.out !== undefined) {
    writeFileEnsuringDir(values.out, result.code)
  } else {
    process.stdout.write(result.code)
  }
  return 0
}

function main(argv) {
  const [first, ...rest] = argv

  if (first === '-h' || first === '--help' || first === 'help') {
    if (first === 'help' && rest[0] === 'build') {
      process.stdout.write(BUILD_HELP)
    } else if (first === 'help' && rest[0] === 'compile') {
      process.stdout.write(COMPILE_HELP)
    } else {
      process.stdout.write(MAIN_HELP)
    }
    return 0
  }

  if (first === '-v' || first === '-V' || first === '--version') {
    process.stdout.write(`oxc-instrument-compiler ${getVersion()}\n`)
    return 0
  }

  if (first === 'build') {
    return runBuild(rest)
  }

  if (first === 'compile') {
    return runCompile(rest)
  }

  if (first === undefined || first.startsWith('-')) {
    return runBuild(argv)
  }

  throw new Error(`未知子命令：${first}（运行 "oxc-instrument-compiler --help" 查看可用命令）`)
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (err) {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
}
