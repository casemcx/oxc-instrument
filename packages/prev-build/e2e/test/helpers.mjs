import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const testDir = fileURLToPath(new URL('.', import.meta.url))
export const e2eRoot = path.resolve(testDir, '..')
export const prevBuildRoot = path.resolve(e2eRoot, '..')
export const repoRoot = path.resolve(prevBuildRoot, '../..')

export const paths = {
  nodejs: path.join(e2eRoot, 'nodejs'),
  appServer: path.join(e2eRoot, 'app/server'),
  appVue: path.join(e2eRoot, 'app/vue-project'),
  appsServer1: path.join(e2eRoot, 'apps/server1'),
  appsServer2: path.join(e2eRoot, 'apps/server2'),
  references: path.join(e2eRoot, 'references'),
  vueEmit: path.join(e2eRoot, 'vue-emit'),
  fixtures: {
    incremental: path.join(e2eRoot, 'fixtures/incremental'),
    compileError: path.join(e2eRoot, 'fixtures/compile-error'),
    inlineSourcemap: path.join(e2eRoot, 'fixtures/inline-sourcemap'),
    extendsChain: path.join(e2eRoot, 'fixtures/extends-chain'),
    declarationOnly: path.join(e2eRoot, 'fixtures/declaration-only'),
    moduleExtensions: path.join(e2eRoot, 'fixtures/module-extensions'),
    plainJs: path.join(e2eRoot, 'fixtures/plain-js'),
  },
}

export const tscBin = path.join(
  repoRoot,
  'node_modules/.bin',
  process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
)

export const vueTscBin = path.join(
  paths.vueEmit,
  'node_modules/.bin',
  process.platform === 'win32' ? 'vue-tsc.cmd' : 'vue-tsc',
)

export function resolvePrevSh() {
  const candidates = [
    process.env.FCOV_PREV_SH,
    path.join(prevBuildRoot, 'scripts/prev.sh'),
    path.join(prevBuildRoot, 'prev.sh'),
  ].filter(Boolean)

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate)
    if (existsSync(resolved)) {
      return resolved
    }
  }
  return null
}

export function cleanPaths(targetPaths) {
  for (const target of targetPaths) {
    rmSync(target, { recursive: true, force: true })
  }
}

export function withTempWorkdir(run) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'prev-build-e2e-')))
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

export function runShell(command, { cwd = repoRoot, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-euo', 'pipefail', '-c', command], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

const ENV_START = '__FCOV_ENV_START__'
const ENV_END = '__FCOV_ENV_END__'

export function envDumpSnippet() {
  return [
    `printf '\\n${ENV_START}\\n'`,
    `printf 'FCOV_FILES_MANIFEST=%s\\n' "\${FCOV_FILES_MANIFEST-}"`,
    `printf 'NODE_OPTIONS=%s\\n' "\${NODE_OPTIONS-}"`,
    `printf '${ENV_END}\\n'`,
  ].join('\n')
}

export function parseEnvDump(stdout) {
  const start = stdout.indexOf(ENV_START)
  const end = stdout.indexOf(ENV_END)
  assert.ok(start !== -1 && end !== -1 && end > start, `未能从输出中解析环境变量:\n${stdout}`)
  const block = stdout.slice(start + ENV_START.length, end).trim()
  const result = {}
  for (const line of block.split('\n')) {
    const eq = line.indexOf('=')
    if (eq === -1) continue
    result[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return result
}

function tokenizeNodeOptions(nodeOptions) {
  const tokens = []
  let current = ''
  let quote = null
  let hasToken = false

  for (let i = 0; i < nodeOptions.length; i += 1) {
    const ch = nodeOptions[i]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < nodeOptions.length) {
        current += nodeOptions[++i]
      } else if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
    } else if (ch === '\\' && i + 1 < nodeOptions.length) {
      current += nodeOptions[++i]
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
    } else {
      current += ch
      hasToken = true
    }
  }

  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

function isHookFile(requireTarget) {
  const base = requireTarget.split(/[\\/]/).pop()
  return base === 'build-hooks.js' || base === 'build-hooks.cjs'
}

export function countHookRequires(nodeOptions = '') {
  const tokens = tokenizeNodeOptions(nodeOptions)
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.startsWith('--require=')) {
      if (isHookFile(token.slice('--require='.length))) {
        count += 1
      }
    } else if (token === '--require' && i + 1 < tokens.length) {
      if (isHookFile(tokens[++i])) {
        count += 1
      }
    }
  }
  return count
}

export function readManifest(manifestPath) {
  if (!existsSync(manifestPath)) return null
  const raw = readFileSync(manifestPath, 'utf8').trim()
  assert.ok(raw.length > 0, `files.json 不应为空文件: ${manifestPath}`)
  const parsed = JSON.parse(raw)
  assert.ok(Array.isArray(parsed), `files.json 必须是数组: ${manifestPath}`)
  return parsed
}

export function normalizePath(filePath) {
  const resolved = path.resolve(filePath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function assertNoManifest(manifestPath) {
  assert.ok(!existsSync(manifestPath), `无产物场景不应生成 files.json: ${manifestPath}`)
}

export function assertManifestEquals(manifest, expectedFiles, manifestPath) {
  assert.ok(Array.isArray(manifest), `未生成 files.json: ${manifestPath}`)

  const rawSeen = new Set()
  for (const entry of manifest) {
    assert.ok(
      typeof entry === 'string' && entry.length > 0,
      `files.json 存在非法条目: ${JSON.stringify(entry)}`,
    )
    assert.ok(
      path.isAbsolute(entry),
      `files.json 条目必须是绝对路径: ${JSON.stringify(entry)}`,
    )
    assert.ok(
      !rawSeen.has(entry),
      `files.json 存在重复条目: ${entry}\n实际内容: ${JSON.stringify(manifest, null, 2)}`,
    )
    rawSeen.add(entry)
  }

  const normalizedActual = manifest.map((entry) => normalizePath(entry))
  const actualSet = new Set(normalizedActual)
  assert.equal(
    actualSet.size,
    normalizedActual.length,
    `files.json 规范化后存在重复路径\n实际内容: ${JSON.stringify(manifest, null, 2)}`,
  )

  const expectedSet = new Set(expectedFiles.map((file) => normalizePath(file)))
  const missing = [...expectedSet].filter((file) => !actualSet.has(file))
  const unexpected = [...actualSet].filter((file) => !expectedSet.has(file))
  assert.ok(
    missing.length === 0 && unexpected.length === 0,
    [
      `files.json 与预期产物不匹配: ${manifestPath}`,
      missing.length ? `缺少: ${JSON.stringify(missing, null, 2)}` : '',
      unexpected.length ? `多出: ${JSON.stringify(unexpected, null, 2)}` : '',
      `实际: ${JSON.stringify(manifest, null, 2)}`,
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

function resolveSourceFile(mapBaseDir, sourceRoot, source) {
  if (source.startsWith('file://')) {
    return fileURLToPath(source)
  }
  const baseDir =
    typeof sourceRoot === 'string' && sourceRoot.length > 0
      ? path.resolve(mapBaseDir, sourceRoot)
      : mapBaseDir
  return path.resolve(baseDir, source)
}

export function assertValidSourceMapObject(map, mapBaseDir, label) {
  assert.ok(map && typeof map === 'object', `${label}: sourcemap 不是合法 JSON 对象`)
  assert.ok(Array.isArray(map.sources) && map.sources.length > 0, `${label}: 缺少 sources`)
  assert.ok(typeof map.mappings === 'string' && map.mappings.length > 0, `${label}: 缺少 mappings`)

  const hasSourcesContent = Array.isArray(map.sourcesContent)
  for (let i = 0; i < map.sources.length; i += 1) {
    const source = map.sources[i]
    assert.ok(typeof source === 'string' && source.length > 0, `${label}: sources[${i}] 无效`)
    const embedded = hasSourcesContent ? map.sourcesContent[i] : undefined
    if (typeof embedded === 'string' && embedded.length > 0) {
      continue
    }
    const sourcePath = resolveSourceFile(mapBaseDir, map.sourceRoot, source)
    assert.ok(
      existsSync(sourcePath),
      `${label}: 缺少 sourcesContent[${i}]，且源码不可读: ${sourcePath}`,
    )
    assert.ok(
      readFileSync(sourcePath, 'utf8').length > 0,
      `${label}: 缺少 sourcesContent[${i}]，且源码为空: ${sourcePath}`,
    )
  }
}

export function assertExternalSourceMap(jsPath) {
  assert.ok(existsSync(jsPath), `编译产物不存在: ${jsPath}`)
  const mapPath = `${jsPath}.map`
  assert.ok(existsSync(mapPath), `缺少 sourcemap 文件: ${mapPath}`)
  const map = JSON.parse(readFileSync(mapPath, 'utf8'))
  assertValidSourceMapObject(map, path.dirname(mapPath), mapPath)
}

export function extractInlineSourceMap(jsPath) {
  assert.ok(existsSync(jsPath), `编译产物不存在: ${jsPath}`)
  const content = readFileSync(jsPath, 'utf8')
  const match = content.match(
    /sourceMappingURL=data:application\/json(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)/,
  )
  if (!match) return null
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'))
}

export function assertInlineSourceMap(jsPath) {
  const mapPath = `${jsPath}.map`
  assert.ok(!existsSync(mapPath), `inlineSourceMap 场景不应生成外部 .map: ${mapPath}`)
  const map = extractInlineSourceMap(jsPath)
  assert.ok(map, `缺少内联 sourcemap: ${jsPath}`)
  assertValidSourceMapObject(map, path.dirname(jsPath), jsPath)
}

export function assertNoSourceMap(jsPath) {
  assert.ok(existsSync(jsPath), `编译产物不存在: ${jsPath}`)
  assert.ok(!existsSync(`${jsPath}.map`), `不应生成外部 sourcemap: ${jsPath}.map`)
  assert.equal(extractInlineSourceMap(jsPath), null, `不应包含内联 sourcemap: ${jsPath}`)
}

export function listFilesRecursive(dir) {
  if (!existsSync(dir)) return []
  const result = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      result.push(...listFilesRecursive(full))
    } else {
      result.push(full)
    }
  }
  return result
}
