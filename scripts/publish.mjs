#!/usr/bin/env node
/**
 * 多平台原生容器分步发布脚本（适配 5 台原生机器/容器方案 A）：
 *
 * 1. 各平台容器内编译完后发布本平台子包：
 *    node scripts/publish.mjs platform [--dry-run] [--tag <tag>] [--registry <url>]
 *
 * 2. 5 个平台子包全部发布完成后，在任意机器发布主包（自动注入 optionalDependencies）：
 *    node scripts/publish.mjs main [--dry-run] [--tag <tag>] [--registry <url>]
 *
 * 3. 统一升级版本号（同步更新 Cargo.toml、主包 package.json 与所有平台子包）：
 *    node scripts/publish.mjs version <x.y.z>
 */

import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACKAGES = ['packages/instrument', 'packages/compiler'].map((p) => path.join(ROOT, p))

const [, , cmd, ...rest] = process.argv

function parseFlags(args) {
  let dryRun = false
  let tag
  let registry
  const requireValue = (flag, val) => {
    if (!val || val.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少取值`)
    }
    return val
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--tag') {
      tag = requireValue('--tag', args[++i])
    } else if (arg.startsWith('--tag=')) {
      tag = requireValue('--tag', arg.slice('--tag='.length))
    } else if (arg === '--registry') {
      registry = requireValue('--registry', args[++i])
    } else if (arg.startsWith('--registry=')) {
      registry = requireValue('--registry', arg.slice('--registry='.length))
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { dryRun, tag, registry }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

function npmPublish(cwd, { dryRun, tag, registry }) {
  const isWin = process.platform === 'win32'
  const npmCmd = isWin ? 'npm.cmd' : 'npm'
  const args = ['publish', '--access', 'public']
  if (tag) args.push('--tag', tag)
  if (registry) args.push('--registry', registry)
  if (dryRun) args.push('--dry-run')
  console.log(`\n> (${path.relative(ROOT, cwd)}) ${npmCmd} ${args.join(' ')}`)
  // Node.js v18.20.2+ / v20.12.2+ / v22+（CVE-2024-27980）要求 Windows 执行 `.cmd` 时启用 shell
  execFileSync(npmCmd, args, { cwd, stdio: 'inherit', shell: isWin })
}

/** 步骤 1：在当前平台容器内，将本机编出的 *.node 归档进对应 npm/<platform>/ 并只发本平台子包 */
function publishPlatform(flags) {
  let published = 0
  for (const pkgDir of PACKAGES) {
    const mainPkg = readJson(path.join(pkgDir, 'package.json'))
    const binaryName = mainPkg.napi?.binaryName
    if (!binaryName) {
      throw new Error(`${pkgDir}/package.json 缺少 napi.binaryName`)
    }

    const prefix = `${binaryName}.`
    const nodeFiles = readdirSync(pkgDir).filter((f) => f.startsWith(prefix) && f.endsWith('.node'))
    if (nodeFiles.length === 0) {
      throw new Error(`${pkgDir} 未找到 ${binaryName}.<platform>.node，请先执行 pnpm build`)
    }

    for (const nodeFile of nodeFiles) {
      const platform = nodeFile.slice(prefix.length, -'.node'.length)
      const subDir = path.join(pkgDir, 'npm', platform)
      const subPkgPath = path.join(subDir, 'package.json')
      if (!existsSync(subPkgPath)) {
        throw new Error(`未找到平台子包目录：${subDir}，请确认 napi.targets 已包含该平台`)
      }

      const rawSubPkg = readFileSync(subPkgPath, 'utf8')
      const destNode = path.join(subDir, nodeFile)
      try {
        // 同步主包版本号并拷贝 .node 到子包目录
        const subPkg = JSON.parse(rawSubPkg)
        subPkg.version = mainPkg.version
        writeJson(subPkgPath, subPkg)
        copyFileSync(path.join(pkgDir, nodeFile), destNode)

        npmPublish(subDir, flags)
        published++
      } finally {
        if (flags.dryRun) {
          rmSync(destNode, { force: true })
          writeFileSync(subPkgPath, rawSubPkg)
        }
      }
    }
  }
  console.log(`\n完成：共${flags.dryRun ? '预演' : '发布'} ${published} 个平台子包`)
}

/** 步骤 2：所有平台子包发布完成后，自动注入 optionalDependencies 并发布主包 */
function publishMain(flags) {
  for (const pkgDir of PACKAGES) {
    const pkgPath = path.join(pkgDir, 'package.json')
    const rawOriginal = readFileSync(pkgPath, 'utf8')
    const mainPkg = JSON.parse(rawOriginal)
    const npmRoot = path.join(pkgDir, 'npm')

    if (!existsSync(npmRoot)) {
      throw new Error(`缺少 ${npmRoot}，请先运行 pnpm create-npm-dirs`)
    }
    for (const file of ['index.js', 'index.d.ts']) {
      if (!existsSync(path.join(pkgDir, file))) {
        throw new Error(`缺少 ${path.join(pkgDir, file)}，请先运行 pnpm build`)
      }
    }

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
      // 还原工作区 package.json，避免本地 pnpm install 在发版前拉取未发布子包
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

  // 1. 根目录 Cargo.toml [workspace.package]
  const cargoPath = path.join(ROOT, 'Cargo.toml')
  const cargoToml = readFileSync(cargoPath, 'utf8')
  const updatedCargo = cargoToml.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${nextVersion}$2`,
  )
  writeFileSync(cargoPath, updatedCargo)

  // 2. 主包与所有平台子包 package.json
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
  pnpm release:platform [-- --dry-run] [-- --tag next] [-- --registry <url>]
  pnpm release:main     [-- --dry-run] [-- --tag next] [-- --registry <url>]
  pnpm release:version  <x.y.z>`)
    process.exit(cmd ? 1 : 0)
}
