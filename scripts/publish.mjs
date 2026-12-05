#!/usr/bin/env node
/**
 * 多平台原生容器分步发布脚本：
 *
 * 1. 各平台容器内编译完后发布本平台子包（同步 bin/<binary>.node 与 dist/ 到 npm/<platform>/）：
 *    node scripts/publish.mjs platform [--platform <name>] [--dry-run] [--tag <tag>] [--registry <url>]
 *
 * 2. 所有平台子包发布完成后，在任意机器发布主包（将 optionalDependencies 版本替换为实际发布版本）：
 *    node scripts/publish.mjs main [--dry-run] [--tag <tag>] [--registry <url>]
 *
 * 3. 统一升级版本号（同步更新 Cargo.toml、主包 package.json 与所有平台子包）：
 *    node scripts/publish.mjs version <x.y.z>
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACKAGES = [ROOT]
const REQUIRED_DIST_FILES = [
  'dist/binding.js',
  'dist/binding.d.ts',
  'dist/native.d.ts',
  'dist/index.js',
  'dist/cli.js',
]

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

function parseFlags(args) {
  let dryRun = false
  let tag
  let registry
  let platform
  const requireValue = (flag, val) => {
    if (!val || val.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少取值`)
    }
    return val
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      continue
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--tag') {
      tag = requireValue('--tag', args[++i])
    } else if (arg.startsWith('--tag=')) {
      tag = requireValue('--tag', arg.slice('--tag='.length))
    } else if (arg === '--registry') {
      registry = requireValue('--registry', args[++i])
    } else if (arg.startsWith('--registry=')) {
      registry = requireValue('--registry', arg.slice('--registry='.length))
    } else if (arg === '--platform') {
      platform = requireValue('--platform', args[++i])
    } else if (arg.startsWith('--platform=')) {
      platform = requireValue('--platform', arg.slice('--platform='.length))
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { dryRun, tag, registry, platform }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

function assertDistReady(pkgDir) {
  for (const file of REQUIRED_DIST_FILES) {
    if (!existsSync(path.join(pkgDir, file))) {
      throw new Error(`缺少 ${path.join(pkgDir, file)}，请先运行 pnpm build`)
    }
  }
}

function npmPublish(cwd, { dryRun, tag, registry }) {
  const isWin = process.platform === 'win32'
  const npmCmd = isWin ? 'npm.cmd' : 'npm'
  const args = ['publish', '--access', 'public']
  if (tag) args.push('--tag', tag)
  if (registry) args.push('--registry', registry)
  if (dryRun) args.push('--dry-run')
  console.log(`\n> (${path.relative(ROOT, cwd) || '.'}) ${npmCmd} ${args.join(' ')}`)
  // Node.js v18.20.2+ / v20.12.2+ / v22+（CVE-2024-27980）要求 Windows 执行 `.cmd` 时启用 shell
  execFileSync(npmCmd, args, { cwd, stdio: 'inherit', shell: isWin })
}

/** 步骤 1：在当前平台容器内，将 bin/<binary>.node 与 dist/ 同步进 npm/<platform>/ 并发布该平台子包 */
function publishPlatform(flags) {
  let published = 0
  for (const pkgDir of PACKAGES) {
    const mainPkg = readJson(path.join(pkgDir, 'package.json'))
    const binaryName = mainPkg.napi?.binaryName
    if (!binaryName) {
      throw new Error(`${pkgDir}/package.json 缺少 napi.binaryName`)
    }
    assertDistReady(pkgDir)

    const platform = flags.platform ?? detectHostPlatform()
    const subDir = path.join(pkgDir, 'npm', platform)
    const subPkgPath = path.join(subDir, 'package.json')
    if (!existsSync(subPkgPath)) {
      throw new Error(`未找到平台子包目录：${subDir}，请确认 npm/${platform} 存在`)
    }

    const nodeFileName = `${binaryName}.node`
    const srcNode = path.join(pkgDir, 'bin', nodeFileName)
    const destBinDir = path.join(subDir, 'bin')
    const destNode = path.join(destBinDir, nodeFileName)
    const hadDestNode = existsSync(destNode)

    if (!existsSync(srcNode) && !hadDestNode) {
      throw new Error(`未找到 ${srcNode} 或 ${destNode}，请先执行 pnpm build`)
    }

    const srcDist = path.join(pkgDir, 'dist')
    const destDist = path.join(subDir, 'dist')
    const hadDestDist = existsSync(destDist)

    const rawSubPkg = readFileSync(subPkgPath, 'utf8')
    try {
      const subPkg = JSON.parse(rawSubPkg)
      subPkg.version = mainPkg.version
      writeJson(subPkgPath, subPkg)

      if (existsSync(srcNode)) {
        mkdirSync(destBinDir, { recursive: true })
        copyFileSync(srcNode, destNode)
      }

      rmSync(destDist, { recursive: true, force: true })
      cpSync(srcDist, destDist, { recursive: true })
      const subCli = path.join(destDist, 'cli.js')
      if (process.platform !== 'win32' && existsSync(subCli)) {
        chmodSync(subCli, 0o755)
      }

      npmPublish(subDir, flags)
      published++
    } finally {
      if (flags.dryRun) {
        if (!hadDestNode) {
          rmSync(destNode, { force: true })
        }
        if (!hadDestDist) {
          rmSync(destDist, { recursive: true, force: true })
        }
        writeFileSync(subPkgPath, rawSubPkg)
      }
    }
  }
  console.log(`\n完成：共${flags.dryRun ? '预演' : '发布'} ${published} 个平台子包`)
}

/** 步骤 2：所有平台子包发布完成后，注入精确 optionalDependencies 版本号并发布主包 */
function publishMain(flags) {
  for (const pkgDir of PACKAGES) {
    const pkgPath = path.join(pkgDir, 'package.json')
    const rawOriginal = readFileSync(pkgPath, 'utf8')
    const mainPkg = JSON.parse(rawOriginal)
    const npmRoot = path.join(pkgDir, 'npm')

    if (!existsSync(npmRoot)) {
      throw new Error(`缺少 ${npmRoot}`)
    }
    assertDistReady(pkgDir)

    const optionalDependencies = {}
    const platforms = readdirSync(npmRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()

    for (const platform of platforms) {
      const subPkgPath = path.join(npmRoot, platform, 'package.json')
      if (!existsSync(subPkgPath)) continue
      const subPkg = readJson(subPkgPath)
      optionalDependencies[subPkg.name] = mainPkg.version
    }

    try {
      mainPkg.optionalDependencies = optionalDependencies
      writeJson(pkgPath, mainPkg)
      npmPublish(pkgDir, flags)
    } finally {
      // 还原工作区 package.json 中的 workspace:* 引用
      writeFileSync(pkgPath, rawOriginal)
    }
  }
  console.log(`\n完成：共${flags.dryRun ? '预演' : '发布'} ${PACKAGES.length} 个主包`)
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

  for (const pkgDir of PACKAGES) {
    const pkgPath = path.join(pkgDir, 'package.json')
    const pkg = readJson(pkgPath)
    pkg.version = nextVersion
    writeJson(pkgPath, pkg)

    const npmRoot = path.join(pkgDir, 'npm')
    if (existsSync(npmRoot)) {
      for (const entry of readdirSync(npmRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const subPkgPath = path.join(npmRoot, entry.name, 'package.json')
        if (!existsSync(subPkgPath)) continue
        const subPkg = readJson(subPkgPath)
        subPkg.version = nextVersion
        writeJson(subPkgPath, subPkg)
      }
    }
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
  pnpm release:platform [-- --platform darwin-arm64] [-- --dry-run] [-- --tag next] [-- --registry <url>]
  pnpm release:main     [-- --dry-run] [-- --tag next] [-- --registry <url>]
  pnpm release:version  <x.y.z>`)
    process.exit(cmd ? 1 : 0)
}
