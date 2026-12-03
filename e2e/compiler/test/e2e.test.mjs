import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const binName =
  process.platform === 'win32' ? 'oxc-instrument-compiler.cmd' : 'oxc-instrument-compiler'
const binPath = path.join(projectRoot, 'node_modules/.bin', binName)

function runCli(args) {
  return execFileSync(binPath, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
}

test('CLI 整个项目编译插桩：编译 TS、解析 paths 别名、复制资源并采集覆盖率', async () => {
  const outDir = path.join(projectRoot, 'dist-cov')
  rmSync(outDir, { recursive: true, force: true })

  const stdout = runCli(['build', '--out-dir', 'dist-cov', '--meta-out', 'dist-cov/meta.json'])
  assert.match(stdout, /编译 4 个文件（插桩 4），复制 1 个文件/)
  assert.ok(existsSync(path.join(outDir, 'config.json')))
  assert.ok(existsSync(path.join(outDir, 'meta.json')))
  assert.ok(existsSync(path.join(outDir, 'services/order.js.map')))

  const orderJs = readFileSync(path.join(outDir, 'services/order.js'), 'utf8')
  assert.match(orderJs, /from "\.\.\/utils\/index\.js"/)
  assert.doesNotMatch(orderJs, /interface |OrderInput/)

  const entryUrl = `${pathToFileURL(path.join(outDir, 'index.js')).href}?t=${Date.now()}`
  const mod = await import(entryUrl)
  const summaries = mod.run()
  assert.deepEqual(summaries, [
    { finalAmount: 160, currency: 'CNY', discounted: true },
    { finalAmount: 50, currency: 'USD', discounted: false },
    { finalAmount: 0, currency: 'CNY', discounted: false },
  ])

  const coverage = globalThis.__coverage__
  assert.ok(coverage, '应写入 globalThis.__coverage__')

  const orderFile = path.join(projectRoot, 'src/services/order.ts')
  const mathFile = path.join(projectRoot, 'src/utils/math.ts')
  const indexFile = path.join(projectRoot, 'src/index.ts')

  assert.equal(coverage[orderFile]?.f['0'], 3)
  assert.ok(coverage[mathFile]?.f['0'] >= 3)
  assert.ok(coverage[indexFile]?.f['1'] >= 1)
  assert.ok(Object.values(coverage[orderFile].s).every((n) => n > 0))
})

test('CLI 无插桩纯编译：--no-instrument 与 --sourcemap inline', () => {
  const outDir = path.join(projectRoot, 'dist-cov-plain')
  try {
    const stdout = runCli([
      'build',
      '--out-dir',
      'dist-cov-plain',
      '--sourcemap',
      'inline',
      '--no-instrument',
    ])
    assert.match(stdout, /编译 4 个文件（插桩 0），复制 1 个文件/)

    const orderJs = readFileSync(path.join(outDir, 'services/order.js'), 'utf8')
    assert.doesNotMatch(orderJs, /cov_\w+/)
    assert.match(orderJs, /sourceMappingURL=data:application\/json;charset=utf-8;base64,/)
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})
