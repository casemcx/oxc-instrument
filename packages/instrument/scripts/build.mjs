/**
 * `oxc-instrument` 包构建脚本：
 * - `--wasm-only`：仅编译 Rust -> `wasm/oxc-instrument.wasm`
 * - `--ts-only`：仅编译 TypeScript -> `dist/`
 * - 默认依次执行 WASM 构建与 TS 编译
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)

const args = new Set(process.argv.slice(2))
const wasmOnly = args.has('--wasm-only')
const tsOnly = args.has('--ts-only')

/** 通过 `@napi-rs/cli` 编译单线程 `wasm32-wasip1` release 产物，并提取纯净 `.wasm` 文件到 `wasm/` 目录 */
function buildWasm() {
  const cliPkgPath = require.resolve('@napi-rs/cli/package.json')
  const napiBin = path.resolve(path.dirname(cliPkgPath), 'dist/cli.js')
  // 使用临时目录承载 napi-rs 生成的中间胶水文件，最终只保留 `.wasm` 产物
  const tmpOut = mkdtempSync(path.join(tmpdir(), 'oxc-instrument-wasm-'))
  try {
    execFileSync(
      process.execPath,
      [
        napiBin,
        'build',
        '--platform',
        '--release',
        '--target',
        'wasm32-wasip1',
        '--output-dir',
        tmpOut,
        '--no-dts-header',
      ],
      { cwd: root, stdio: 'inherit' },
    )
    const builtWasm = path.join(tmpOut, 'oxc-instrument.wasm32-wasip1.wasm')
    if (!existsSync(builtWasm)) {
      throw new Error(`未找到构建产物：${builtWasm}`)
    }
    const wasmDir = path.join(root, 'wasm')
    rmSync(wasmDir, { recursive: true, force: true })
    mkdirSync(wasmDir, { recursive: true })
    const dest = path.join(wasmDir, 'oxc-instrument.wasm')
    copyFileSync(builtWasm, dest)
    console.log(`built wasm/oxc-instrument.wasm`)
  } finally {
    rmSync(tmpOut, { recursive: true, force: true })
  }
}

/** 编译 `lib/` 下 TypeScript 源码到 `dist/`，并为 CLI 入口添加可执行权限 */
function buildTs() {
  const tsc = require.resolve('typescript/bin/tsc')
  const distDir = path.join(root, 'dist')
  rmSync(distDir, { recursive: true, force: true })
  execFileSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.json')], {
    cwd: root,
    stdio: 'inherit',
  })
  const cliFile = path.join(distDir, 'cli.js')
  if (existsSync(cliFile)) {
    chmodSync(cliFile, 0o755)
  }
  console.log('built dist/')
}

if (!tsOnly) buildWasm()
if (!wasmOnly) buildTs()
