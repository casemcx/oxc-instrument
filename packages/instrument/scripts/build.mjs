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

function buildWasm() {
  const cliPkgPath = require.resolve('@napi-rs/cli/package.json')
  const napiBin = path.resolve(path.dirname(cliPkgPath), 'dist/cli.js')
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
