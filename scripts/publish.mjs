#!/usr/bin/env node
/**
 * 多平台分步发布脚本：
 *
 * 1. 发布平台子包（二进制取自 npm/<platform>/bin/<binary>.node，由 build-native.mjs 生成；dist/ 从根目录同步）：
 *    node scripts/publish.mjs platform [--platform <a,b,...>] [--dry-run] [--tag <tag>] [--registry <url>]
 *    不传 --platform 时发布当前主机平台；--platform 可逗号分隔或重复传入
 *
 * 2. 平台子包全部发布后，发布主包（optionalDependencies 替换为实际发布版本）：
 *    node scripts/publish.mjs main [--platforms <a,b,...>] [--skip-check] [--dry-run] [--tag <tag>] [--registry <url>]
 *    --platforms 限定写入 optionalDependencies 的平台（默认 npm/ 下全部平台）；
 *    发布前会用 `npm view` 校验这些子包当前版本已在 registry 上，--skip-check 可跳过
 *
 * 3. 统一升级版本号（同步更新 Cargo.toml、主包 package.json 与所有平台子包）：
 *    node scripts/publish.mjs version <x.y.z>
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NPM_ROOT = path.join(ROOT, 'npm')
const REQUIRED_DIST_FILES = [
  'dist/binding.js',
  'dist/binding.d.ts',
  'dist/native.d.ts',
  'dist/index.js',
  'dist/cli.js',
  'dist/vite.js',
  'dist/vite.d.ts',
]
const isWin = process.platform === 'win32'
const NPM_CMD = isWin ? 'npm.cmd' : 'npm'

const [, , cmd, ...rest] = process.argv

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
  throw new Error(`无法识别当前平台：${platform}-${arch}，请通过 --platform 显式指定`)
}

function splitList(value) {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseFlags(args) {
  const flags = {
    dryRun: false,
    skipCheck: false,
    tag: undefined,
    registry: undefined,
    platforms: [],
  }
  const requireValue = (flag, val) => {
    if (!val || val.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少取值`)
    }
    return val
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const [name, inlineValue] =
      arg.startsWith('--') && arg.includes('=') ? arg.split(/=(.*)/s) : [arg]
    const takeValue = () => requireValue(name, inlineValue ?? args[++i])
    switch (name) {
      case '--':
        break
      case '--dry-run':
        flags.dryRun = true
        break
      case '--skip-check':
        flags.skipCheck = true
        break
      case '--tag':
        flags.tag = takeValue()
        break
      case '--registry':
        flags.registry = takeValue()
        break
      case '--platform':
      case '--platforms':
        flags.platforms.push(...splitList(takeValue()))
        break
      default:
        throw new Error(`未知参数：${arg}`)
    }
  }
  // 允许通过环境变量配置（便于 docker compose 传参），命令行参数优先
  flags.tag ??= process.env.NPM_TAG || undefined
  flags.registry ??= process.env.NPM_REGISTRY || undefined
  return flags
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

function assertDistReady() {
  for (const file of REQUIRED_DIST_FILES) {
    if (!existsSync(path.join(ROOT, file))) {
      throw new Error(`缺少 ${file}，请先运行 pnpm build:ts`)
    }
  }
}

/** 列出 npm/ 下所有平台子包目录名 */
function listPlatforms() {
  if (!existsSync(NPM_ROOT)) throw new Error(`缺少 ${NPM_ROOT}`)
  return readdirSync(NPM_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(NPM_ROOT, d.name, 'package.json')))
    .map((d) => d.name)
    .sort()
}

function assertKnownPlatforms(platforms) {
  const known = listPlatforms()
  for (const p of platforms) {
    if (!known.includes(p)) {
      throw new Error(`未知平台：${p}，可选：${known.join(', ')}`)
    }
  }
}

function npmPublish(cwd, { dryRun, tag, registry }) {
  const args = ['publish', '--access', 'public']
  if (tag) args.push('--tag', tag)
  if (registry) args.push('--registry', registry)
  if (dryRun) args.push('--dry-run')
  console.log(`\n> (${path.relative(ROOT, cwd) || '.'}) npm ${args.join(' ')}`)
  // Node.js v18.20.2+ / v20.12.2+ / v22+（CVE-2024-27980）要求 Windows 执行 `.cmd` 时启用 shell
  execFileSync(NPM_CMD, args, { cwd, stdio: 'inherit', shell: isWin })
}

/** 判断某个包的指定版本是否已发布到 registry */
function isPublished(name, version, registry) {
  const args = ['view', `${name}@${version}`, 'version']
  if (registry) args.push('--registry', registry)
  try {
    const out = execFileSync(NPM_CMD, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: isWin,
    })
    return out.trim() === version
  } catch {
    return false
  }
}

/** 步骤 1：同步 dist/ 与版本号到 npm/<platform>/ 并发布（二进制须已由 build-native.mjs 写入 npm/<platform>/bin） */
function publishPlatform(flags) {
  const mainPkg = readJson(path.join(ROOT, 'package.json'))
  const binaryName = mainPkg.napi?.binaryName
  if (!binaryName) throw new Error('package.json 缺少 napi.binaryName')
  assertDistReady()

  const platforms = flags.platforms.length > 0 ? flags.platforms : [detectHostPlatform()]
  assertKnownPlatforms(platforms)

  // 先整体校验二进制都已就绪，避免发布一半才发现缺产物
  for (const platform of platforms) {
    const node = path.join(NPM_ROOT, platform, 'bin', `${binaryName}.node`)
    if (!existsSync(node)) {
      throw new Error(`未找到 ${path.relative(ROOT, node)}，请先执行对应平台的原生构建`)
    }
  }

  for (const platform of platforms) {
    const subDir = path.join(NPM_ROOT, platform)
    const subPkgPath = path.join(subDir, 'package.json')
    const rawSubPkg = readFileSync(subPkgPath, 'utf8')
    try {
      const subPkg = JSON.parse(rawSubPkg)
      subPkg.version = mainPkg.version
      writeJson(subPkgPath, subPkg)

      const destDist = path.join(subDir, 'dist')
      rmSync(destDist, { recursive: true, force: true })
      cpSync(path.join(ROOT, 'dist'), destDist, { recursive: true })
      if (!isWin) chmodSync(path.join(destDist, 'cli.js'), 0o755)

      npmPublish(subDir, flags)
    } finally {
      if (flags.dryRun) writeFileSync(subPkgPath, rawSubPkg)
    }
  }
  console.log(
    `\n完成：共${flags.dryRun ? '预演' : '发布'} ${platforms.length} 个平台子包：${platforms.join(', ')}`,
  )
}

/** 步骤 2：所有平台子包发布完成后，注入精确 optionalDependencies 版本号并发布主包 */
function publishMain(flags) {
  const pkgPath = path.join(ROOT, 'package.json')
  const rawOriginal = readFileSync(pkgPath, 'utf8')
  const mainPkg = JSON.parse(rawOriginal)
  assertDistReady()

  const platforms = flags.platforms.length > 0 ? flags.platforms : listPlatforms()
  assertKnownPlatforms(platforms)

  const optionalDependencies = {}
  const missing = []
  for (const platform of platforms) {
    const { name } = readJson(path.join(NPM_ROOT, platform, 'package.json'))
    optionalDependencies[name] = mainPkg.version
    if (!flags.skipCheck && !isPublished(name, mainPkg.version, flags.registry)) {
      missing.push(`${name}@${mainPkg.version}`)
    }
  }
  if (missing.length > 0) {
    const msg = `以下平台子包尚未发布：\n  - ${missing.join('\n  - ')}`
    if (!flags.dryRun)
      throw new Error(`${msg}\n请先发布子包，或用 --platforms 限定平台 / --skip-check 跳过校验`)
    console.warn(`[dry-run] ${msg}`)
  }

  try {
    mainPkg.optionalDependencies = optionalDependencies
    writeJson(pkgPath, mainPkg)
    if (!isWin) chmodSync(path.join(ROOT, 'dist', 'cli.js'), 0o755)
    npmPublish(ROOT, flags)
  } finally {
    // 还原工作区 package.json 中的 workspace:* 引用
    writeFileSync(pkgPath, rawOriginal)
  }
  console.log(
    `\n完成：${flags.dryRun ? '预演' : '发布'}主包 ${mainPkg.name}@${mainPkg.version}（平台：${platforms.join(', ')}）`,
  )
}

/** 统一升级 workspace 版本号 */
function bumpVersion(nextVersion) {
  if (!nextVersion || !/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(nextVersion)) {
    throw new Error('请传入合法语义化版本号，例如：pnpm release:version 0.2.0')
  }

  const cargoPath = path.join(ROOT, 'Cargo.toml')
  const cargoToml = readFileSync(cargoPath, 'utf8')
  const updatedCargo = cargoToml.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${nextVersion}$2`,
  )
  writeFileSync(cargoPath, updatedCargo)

  const pkgPath = path.join(ROOT, 'package.json')
  const pkg = readJson(pkgPath)
  pkg.version = nextVersion
  writeJson(pkgPath, pkg)

  for (const platform of listPlatforms()) {
    const subPkgPath = path.join(NPM_ROOT, platform, 'package.json')
    const subPkg = readJson(subPkgPath)
    subPkg.version = nextVersion
    writeJson(subPkgPath, subPkg)
  }
  console.log(`已将 Cargo workspace、主包及所有平台子包版本号统一更新为 ${nextVersion}`)
}

switch (cmd) {
  case 'platform':
    publishPlatform(parseFlags(rest))
    break
  case 'main':
    publishMain(parseFlags(rest))
    break
  case 'version':
    bumpVersion(rest[0])
    break
  default:
    console.log(`用法：
  pnpm release:platform [--platform darwin-arm64,darwin-x64] [--dry-run] [--tag next] [--registry <url>]
  pnpm release:main     [--platforms <a,b>] [--skip-check] [--dry-run] [--tag next] [--registry <url>]
  pnpm release:version  <x.y.z>`)
    process.exit(cmd ? 1 : 0)
}
