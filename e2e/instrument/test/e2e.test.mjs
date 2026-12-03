import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { instrument } from '@oxc-instrument/instrument'
import { instrumentSingleFile, sourceFile } from '../scripts/build.mjs'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))

test('单文件 JS 编译插桩：输出产物、sourcemap 与运行期覆盖率统计', async () => {
  const outDir = path.join(projectRoot, 'dist-cov')
  rmSync(outDir, { recursive: true, force: true })

  const { output } = instrumentSingleFile('dist-cov')
  assert.ok(output.coverageVar.startsWith('cov_'))
  assert.ok(existsSync(path.join(outDir, 'index.js')))
  assert.ok(existsSync(path.join(outDir, 'index.js.map')))
  assert.ok(existsSync(path.join(outDir, 'meta.json')))

  const map = JSON.parse(output.map)
  assert.equal(map.version, 3)
  assert.deepEqual(map.sources, [sourceFile])

  const entryUrl = `${pathToFileURL(path.join(outDir, 'index.js')).href}?t=${Date.now()}`
  const mod = await import(entryUrl)
  const summary = mod.run()
  assert.deepEqual(summary, {
    total: 4,
    passed: 2,
    passRate: 0.5,
    grades: ['A', 'B', 'C', 'C'],
  })

  const cov = globalThis.__coverage__?.[sourceFile]
  assert.ok(cov, '应写入 globalThis.__coverage__')
  assert.equal(cov.f['0'], 4)
  assert.equal(cov.f['1'], 1)
  assert.equal(cov.f['2'], 1)
  assert.ok(Object.values(cov.b).some((counts) => counts[0] > 0 && counts[1] > 0))
})

test('单文件 JS globalRegister 模式：自定义回调采集命中事件', async () => {
  const outDir = path.join(projectRoot, 'dist-cov-global')
  const hits = []
  globalThis.__e2eSingleFileRegister = () => ({
    s: (id) => hits.push(`s:${id}`),
    f: (id) => hits.push(`f:${id}`),
    b: (id, br) => hits.push(`b:${id}:${br}`),
  })
  try {
    const source = readFileSync(sourceFile, 'utf8')
    const { code, meta } = instrument(source, sourceFile, {
      globalRegister: '__e2eSingleFileRegister',
    })
    assert.equal(JSON.parse(meta).path, sourceFile)

    mkdirSync(outDir, { recursive: true })
    const outFile = path.join(outDir, 'index.js')
    writeFileSync(outFile, code)

    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
    assert.equal(mod.classifyScore(95), 'A')
    assert.equal(mod.classifyScore(50), 'C')
    assert.ok(hits.includes('f:0'))
    assert.ok(hits.includes('b:0:0'))
    assert.ok(hits.includes('b:0:1'))
  } finally {
    delete globalThis.__e2eSingleFileRegister
    rmSync(outDir, { recursive: true, force: true })
  }
})
