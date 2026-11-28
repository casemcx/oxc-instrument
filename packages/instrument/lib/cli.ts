#!/usr/bin/env node
/**
 * `oxc-instrument` 命令行入口：解析参数并触发离线编译插桩构建。
 */
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { build } from './build.ts'

const HELP = `用法：oxc-instrument [build] [options]

基于 Oxc WASM，按 tsconfig 与 oxc-instrument.config.* 编译为 ESM 并插桩覆盖率计数器。

选项：
  -c, --config <file>  配置文件路径（默认查找 oxc-instrument.config.{ts,mts,js,mjs,json}）
      --cwd <dir>      工作目录（默认当前目录）
  -h, --help           显示帮助
`

/** 轻量参数解析（兼容 Node >= 16，避免依赖 Node 18.3+ 的 `util.parseArgs`） */
function parseCliArgs(argv: string[]): {
  config?: string
  cwd?: string
  help: boolean
  command?: string
} {
  let config: string | undefined
  let cwd: string | undefined
  let help = false
  let command: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '-c' || arg === '--config') {
      config = argv[++i]
    } else if (arg.startsWith('--config=')) {
      config = arg.slice('--config='.length)
    } else if (arg === '--cwd') {
      cwd = argv[++i]
    } else if (arg.startsWith('--cwd=')) {
      cwd = arg.slice('--cwd='.length)
    } else if (!arg.startsWith('-') && command === undefined) {
      command = arg
    }
  }
  return { config, cwd, help, command }
}

const args = parseCliArgs(process.argv.slice(2))

if (args.help || (args.command && args.command !== 'build')) {
  console.log(HELP)
  process.exit(args.help ? 0 : 1)
}

const cwd = path.resolve(args.cwd ?? process.cwd())
const start = performance.now()
try {
  const result = await build({ configFile: args.config, cwd })
  for (const warning of result.warnings) console.warn(`warn: ${warning}`)
  for (const { file, message } of result.errors) {
    console.error(`error: ${path.relative(cwd, file)}\n  ${message}`)
  }
  console.log(
    `编译 ${result.compiled.length} 个文件（插桩 ${result.instrumented.length}），复制 ${result.copied.length} 个文件` +
      ` -> ${path.relative(cwd, result.outDir) || '.'}（${Math.round(performance.now() - start)}ms）`,
  )
  if (result.errors.length) process.exitCode = 1
} catch (error) {
  console.error(`error: ${(error as Error).message}`)
  process.exitCode = 1
}
