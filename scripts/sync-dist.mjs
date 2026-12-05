#!/usr/bin/env node
/**
 * 将根目录 dist/ 同步到所有 npm/<platform>/dist/，使每个平台子包既可作为主包的原生依赖，
 * 也可独立安装并直接提供 JS API、TS 类型与 CLI 入口。
 */

import { chmodSync, cpSync, existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DIST_DIR = path.join(ROOT, 'dist')
const NPM_DIR = path.join(ROOT, 'npm')

if (!existsSync(DIST_DIR)) {
  throw new Error(`未找到构建产物目录：${DIST_DIR}，请先执行 tsc 编译`)
}

const rootCli = path.join(DIST_DIR, 'cli.js')
if (process.platform !== 'win32' && existsSync(rootCli)) {
  chmodSync(rootCli, 0o755)
}

if (existsSync(NPM_DIR)) {
  for (const entry of readdirSync(NPM_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const subDir = path.join(NPM_DIR, entry.name)
    if (!existsSync(path.join(subDir, 'package.json'))) continue

    const targetDist = path.join(subDir, 'dist')
    rmSync(targetDist, { recursive: true, force: true })
    cpSync(DIST_DIR, targetDist, { recursive: true })

    const subCli = path.join(targetDist, 'cli.js')
    if (process.platform !== 'win32' && existsSync(subCli)) {
      chmodSync(subCli, 0o755)
    }
  }
}
