import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  assertInlineSourceMap,
  assertManifestEquals,
  assertNoManifest,
  assertNoSourceMap,
  assertValidSourceMapObject,
  cleanPaths,
  countHookRequires,
  extractInlineSourceMap,
  listFilesRecursive,
  paths,
  runShell,
  shellQuote,
  tscBin,
  vueTscBin,
  withTempWorkdir,
} from './helpers.mjs'

const nodeProjects = [
  ['nodejs', paths.nodejs],
  ['app/server', paths.appServer],
  ['apps/server1', paths.appsServer1],
  ['apps/server2', paths.appsServer2],
]

for (const [name, dir] of nodeProjects) {
  test(`baseline: ${name} 默认 tsc 编译不生成 sourcemap`, async () => {
    const dist = path.join(dir, 'dist')
    cleanPaths([dist])
    const res = await runShell(shellQuote(tscBin), { cwd: dir })
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoSourceMap(path.join(dist, 'index.js'))
  })
}

test('baseline: nodejs -p tsconfig.build.json 默认不生成 sourcemap', async () => {
  const dist = path.join(paths.nodejs, 'dist-build')
  cleanPaths([dist])
  const res = await runShell(`${shellQuote(tscBin)} -p tsconfig.build.json`, {
    cwd: paths.nodejs,
  })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertNoSourceMap(path.join(dist, 'index.js'))
})

test('baseline: references 支持 tsc -b 且默认不生成 sourcemap', async () => {
  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  const res = await runShell(`${shellQuote(tscBin)} -b`, { cwd: paths.references })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertNoSourceMap(path.join(sharedDist, 'index.js'))
  assertNoSourceMap(path.join(serverDist, 'index.js'))
})

test('baseline: references 混合配置（shared 内联、server 无映射）支持 tsc -b', async () => {
  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.inline.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.mixed.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  const res = await runShell(`${shellQuote(tscBin)} -b tsconfig.mixed.json`, {
    cwd: paths.references,
  })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertInlineSourceMap(path.join(sharedDist, 'index.js'))
  assertNoSourceMap(path.join(serverDist, 'index.js'))
})

test('baseline: vue-emit 支持 vue-tsc 输出 JS 且默认不生成 sourcemap', async () => {
  const dist = path.join(paths.vueEmit, 'dist')
  cleanPaths([dist])
  const res = await runShell(`${shellQuote(vueTscBin)} -p tsconfig.json`, {
    cwd: paths.vueEmit,
  })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertNoSourceMap(path.join(dist, 'helper.js'))
  assertNoSourceMap(path.join(dist, 'Counter.vue.js'))
})

test('baseline: app/vue-project 通过 vue-tsc --build 与 Vite 构建', async () => {
  const dist = path.join(paths.appVue, 'dist')
  cleanPaths([dist])
  const res = await runShell('pnpm build', { cwd: paths.appVue })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  const assetJs = listFilesRecursive(path.join(dist, 'assets')).filter((f) => f.endsWith('.js'))
  assert.ok(assetJs.length > 0, 'Vite 应产出 dist/assets/*.js')
})

test('baseline: fixtures/incremental 支持连续增量编译', async () => {
  const dir = paths.fixtures.incremental
  const dist = path.join(dir, 'dist')
  const buildInfo = path.join(dir, '.tsbuildinfo')
  cleanPaths([dist, buildInfo])

  const first = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(first.code, 0, first.stderr || first.stdout)
  assert.ok(existsSync(buildInfo), '应生成 .tsbuildinfo')
  assertNoSourceMap(path.join(dist, 'a.js'))
  assertNoSourceMap(path.join(dist, 'b.js'))

  const second = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(second.code, 0, second.stderr || second.stdout)
})

test('baseline: fixtures/compile-error 编译失败但仍产出 broken.js', async () => {
  const dir = paths.fixtures.compileError
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  const res = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.notEqual(res.code, 0, '预期编译失败')
  assert.ok(existsSync(path.join(dist, 'broken.js')), 'noEmitOnError: false 时应仍输出 broken.js')
})

test('baseline: fixtures/inline-sourcemap 默认生成内联 sourcemap', async () => {
  const dir = paths.fixtures.inlineSourcemap
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  const res = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  const js = path.join(dist, 'index.js')
  assert.ok(!existsSync(`${js}.map`), '不应生成外部 .js.map')
  assert.ok(extractInlineSourceMap(js), '应包含内联 sourcemap')
})

test('baseline: fixtures/extends-chain 默认不生成 sourcemap，inline 配置生成内联 sourcemap', async () => {
  const dir = paths.fixtures.extendsChain
  const dist = path.join(dir, 'dist')
  const distInline = path.join(dir, 'dist-inline')
  cleanPaths([dist, distInline])

  const res1 = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(res1.code, 0, res1.stderr || res1.stdout)
  assertNoSourceMap(path.join(dist, 'index.js'))

  const res2 = await runShell(`${shellQuote(tscBin)} -p tsconfig.inline.json`, { cwd: dir })
  assert.equal(res2.code, 0, res2.stderr || res2.stdout)
  const inlineJs = path.join(distInline, 'index.js')
  assert.ok(!existsSync(`${inlineJs}.map`))
  assert.ok(extractInlineSourceMap(inlineJs))
})

test('baseline: fixtures/declaration-only 仅输出 .d.ts', async () => {
  const dir = paths.fixtures.declarationOnly
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  const res = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assert.ok(existsSync(path.join(dist, 'index.d.ts')))
  assert.ok(!existsSync(path.join(dist, 'index.js')))
})

test('baseline: fixtures/module-extensions 输出 .mjs 与 .cjs', async () => {
  const dir = paths.fixtures.moduleExtensions
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  const res = await runShell(shellQuote(tscBin), { cwd: dir })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertNoSourceMap(path.join(dist, 'esm.mjs'))
  assertNoSourceMap(path.join(dist, 'cjs.cjs'))
})

test('baseline: fixtures/plain-js 复制纯 JS 产物', async () => {
  const dir = paths.fixtures.plainJs
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  const res = await runShell('node build.mjs', { cwd: dir })
  assert.equal(res.code, 0, res.stderr || res.stdout)
  assertNoSourceMap(path.join(dist, 'index.js'))
})

test('baseline: helpers 校验 countHookRequires、sourcemap 回退与严格 manifest 断言', async () => {
  assert.equal(countHookRequires('--require=/tmp/fcov/build-hooks.js'), 1)
  assert.equal(countHookRequires('--require=/tmp/fcov/build-hooks.cjs'), 1)
  assert.equal(countHookRequires('--require "/tmp/my hooks/build-hooks.js"'), 1)
  assert.equal(countHookRequires("--require='/tmp/my hooks/build-hooks.cjs'"), 1)
  assert.equal(countHookRequires('--require="/tmp/my hooks/build-hooks.js"'), 1)
  assert.equal(countHookRequires('"--require=/tmp/my hooks/build-hooks.cjs"'), 1)
  assert.equal(countHookRequires('--require=/tmp/my\\ hooks/build-hooks.js'), 1)
  assert.equal(
    countHookRequires(
      '--max-old-space-size=2048 --require="/tmp/a b/build-hooks.js" --require=/tmp/c/build-hooks.cjs',
    ),
    2,
  )
  assert.equal(countHookRequires('--require=/tmp/other-build-hooks.js'), 0)
  assert.equal(countHookRequires('--require=/tmp/build-hooks.js.bak'), 0)

  await withTempWorkdir(async (workDir) => {
    const srcDir = path.join(workDir, 'src')
    const distDir = path.join(workDir, 'dist')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(distDir, { recursive: true })
    writeFileSync(path.join(srcDir, 'index.ts'), 'export const x = 1\n', 'utf8')

    assertValidSourceMapObject(
      { version: 3, sourceRoot: '../src', sources: ['index.ts'], mappings: 'AAAA' },
      distDir,
      'fallback-map',
    )
    assert.throws(() =>
      assertValidSourceMapObject(
        { version: 3, sourceRoot: '../src', sources: ['missing.ts'], mappings: 'AAAA' },
        distDir,
        'missing-source-map',
      ),
    )

    const outJs = path.join(distDir, 'index.js')
    writeFileSync(outJs, 'export const x = 1\n', 'utf8')
    const manifestPath = path.join(workDir, 'files.json')
    assertNoManifest(manifestPath)
    assertManifestEquals([outJs], [outJs], manifestPath)
    assert.throws(() => assertManifestEquals(['dist/index.js'], [outJs], manifestPath))
    assert.throws(() => assertManifestEquals([outJs, outJs], [outJs], manifestPath))
    assert.throws(() => assertManifestEquals([outJs, path.join(distDir, 'extra.js')], [outJs], manifestPath))
    writeFileSync(manifestPath, '[]', 'utf8')
    assert.throws(() => assertNoManifest(manifestPath))
  })
})
