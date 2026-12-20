#!/usr/bin/env node
/**
 * 构建原生 napi 扩展：
 *
 *   node scripts/build-native.mjs [--release] [--target <triple>]... [其它 napi build 参数]
 *
 * - 不传 --target：按当前主机平台构建，产物写入 `bin/instrument.node`，并同步到 `npm/<host-platform>/bin/`
 * - 传入一个或多个 --target：逐个 target 构建，产物只写入对应 `npm/<platform>/bin/`，不动根目录 `bin/`，
 *   避免交叉编译 / 容器内构建的产物覆盖本地开发用的二进制（容器与宿主机共享源码目录）
 * - 生成的类型声明统一移至 `dist/native.d.ts`
 * - 其它参数（如 --use-napi-cross、--cross-compile）原样透传给 `napi build`
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BIN_DIR = path.join(ROOT, 'bin')
const DIST_DIR = path.join(ROOT, 'dist')
const STAGING_DIR = path.join(ROOT, 'target', 'napi-out')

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
const targets = []
const passthrough = []

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]
  if (arg === '--target' || arg === '-t') {
    const value = rawArgs[++i]
    if (!value || value.startsWith('-')) throw new Error(`参数 ${arg} 缺少取值`)
    targets.push(value)
  } else if (arg.startsWith('--target=')) {
    targets.push(arg.slice('--target='.length))
  } else {
    passthrough.push(arg)
  }
}

for (const triple of targets) {
  if (!TARGET_TO_PLATFORM[triple]) {
    throw new Error(
      `不支持的 target：${triple}，可选：${Object.keys(TARGET_TO_PLATFORM).join(', ')}`,
    )
  }
}

const mainPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const binaryName = mainPkg.napi?.binaryName || 'instrument'
const nodeFileName = `${binaryName}.node`
const hostPlatform = detectHostPlatform()

const isWin = process.platform === 'win32'
const napiBin = path.join(ROOT, 'node_modules', '.bin', isWin ? 'napi.cmd' : 'napi')
const [napiCmd, napiBaseArgs] = existsSync(napiBin)
  ? [napiBin, ['build']]
  : [isWin ? 'pnpm.cmd' : 'pnpm', ['exec', 'napi', 'build']]

mkdirSync(DIST_DIR, { recursive: true })

/** 构建单个 target（triple 为空表示主机平台），返回 { platform, builtNode } */
function buildOne(triple) {
  const platform = triple ? TARGET_TO_PLATFORM[triple] : hostPlatform
  // 显式 target 先输出到暂存目录，避免覆盖根目录 bin/ 中的本机二进制
  const outDir = triple ? path.join(STAGING_DIR, platform) : BIN_DIR
  rmSync(path.join(outDir, nodeFileName), { force: true })
  mkdirSync(outDir, { recursive: true })

  const args = [...napiBaseArgs, '--output-dir', outDir, '--dts', 'native.d.ts', ...passthrough]
  if (triple) args.push('--target', triple)

  console.log(`\n> napi build ${triple ? `(${triple})` : '(host)'}`)
  execFileSync(napiCmd, args, { cwd: ROOT, stdio: 'inherit', shell: isWin })

  const builtNode = path.join(outDir, nodeFileName)
  if (!existsSync(builtNode)) {
    throw new Error(`未找到构建产物：${builtNode}`)
  }

  for (const dts of [path.join(outDir, 'native.d.ts'), path.join(ROOT, 'native.d.ts')]) {
    if (existsSync(dts)) {
      renameSync(dts, path.join(DIST_DIR, 'native.d.ts'))
      break
    }
  }
  return { platform, builtNode }
}

function copyToPlatformPackage(platform, builtNode) {
  if (!platform) return
  const subDir = path.join(ROOT, 'npm', platform)
  if (!existsSync(path.join(subDir, 'package.json'))) {
    console.warn(`跳过同步：未找到平台子包 npm/${platform}`)
    return
  }
  const subBinDir = path.join(subDir, 'bin')
  mkdirSync(subBinDir, { recursive: true })
  copyFileSync(builtNode, path.join(subBinDir, nodeFileName))
  console.log(`已同步 ${path.relative(ROOT, builtNode)} -> npm/${platform}/bin/${nodeFileName}`)
}

if (targets.length === 0) {
  const { platform, builtNode } = buildOne(undefined)
  copyToPlatformPackage(platform, builtNode)
} else {
  for (const triple of targets) {
    const { platform, builtNode } = buildOne(triple)
    copyToPlatformPackage(platform, builtNode)
  }
}
