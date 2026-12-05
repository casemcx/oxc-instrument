#!/usr/bin/env node
/**
 * 构建原生 napi 扩展：
 * 1. 不带 --platform 调用 `napi build -o bin --dts native.d.ts`，产物固定为 `bin/instrument.node`（去掉平台名）
 * 2. 将生成的类型声明移至 `dist/native.d.ts`
 * 3. 同步拷贝一份到对应平台子包 `npm/<platform>/bin/instrument.node`，供 workspace 本地联调与分包发布使用
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BIN_DIR = path.join(ROOT, 'bin')
const DIST_DIR = path.join(ROOT, 'dist')

const TARGET_TO_PLATFORM = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
  'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
  'x86_64-pc-windows-msvc': 'win32-x64-msvc',
}

function isMusl() {
  if (process.platform !== 'linux') return false
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    return false
  }
}

function detectHostPlatform() {
  const { platform, arch } = process
  if (platform === 'darwin') {
    if (arch === 'arm64' || arch === 'x64') return `darwin-${arch}`
  } else if (platform === 'linux') {
    const libc = isMusl() ? 'musl' : 'gnu'
    if (arch === 'x64' || arch === 'arm64') return `linux-${arch}-${libc}`
  } else if (platform === 'win32') {
    if (arch === 'x64' || arch === 'arm64' || arch === 'ia32') return `win32-${arch}-msvc`
  }
  return null
}

const rawArgs = process.argv.slice(2)
let targetTriple
const napiArgs = []

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]
  if (arg === '--target' || arg === '-t') {
    targetTriple = rawArgs[++i]
    napiArgs.push(arg, targetTriple)
  } else if (arg.startsWith('--target=')) {
    targetTriple = arg.slice('--target='.length)
    napiArgs.push(arg)
  } else {
    napiArgs.push(arg)
  }
}

mkdirSync(BIN_DIR, { recursive: true })
mkdirSync(DIST_DIR, { recursive: true })

const isWin = process.platform === 'win32'
const napiBin = path.join(ROOT, 'node_modules', '.bin', isWin ? 'napi.cmd' : 'napi')
const cmd = existsSync(napiBin) ? napiBin : isWin ? 'pnpm.cmd' : 'pnpm'
const baseArgs = existsSync(napiBin) ? ['build'] : ['exec', 'napi', 'build']

execFileSync(cmd, [...baseArgs, '--output-dir', 'bin', '--dts', 'native.d.ts', ...napiArgs], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: isWin,
})

const generatedDts = path.join(BIN_DIR, 'native.d.ts')
if (existsSync(generatedDts)) {
  renameSync(generatedDts, path.join(DIST_DIR, 'native.d.ts'))
}

const mainPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const binaryName = mainPkg.napi?.binaryName || 'instrument'
const nodeFileName = `${binaryName}.node`
const builtNode = path.join(BIN_DIR, nodeFileName)

if (!existsSync(builtNode)) {
  throw new Error(`未找到构建产物：${builtNode}`)
}

const platform = targetTriple ? TARGET_TO_PLATFORM[targetTriple] : detectHostPlatform()
if (platform) {
  const subDir = path.join(ROOT, 'npm', platform)
  if (existsSync(path.join(subDir, 'package.json'))) {
    const subBinDir = path.join(subDir, 'bin')
    mkdirSync(subBinDir, { recursive: true })
    copyFileSync(builtNode, path.join(subBinDir, nodeFileName))
  }
}
