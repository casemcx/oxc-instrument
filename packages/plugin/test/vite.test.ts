import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { build, createServer, type Rollup } from 'vite'
import { findTemplateLines, type CoverageOptions } from '../src/index.ts'
import vueCoverage from '../src/vite.ts'
import {
  assertCounterMeta,
  assertCounterRuntime,
  assertWithinFile,
  branchesAt,
  collector,
  COUNTER_LINES,
  flatten,
  lineOf,
} from './helpers.ts'

const root = path.join(import.meta.dirname, 'fixtures/basic')
const COUNTER = path.join(root, 'src/Counter.vue')
const MAIN = path.join(root, 'src/main.ts')

async function buildFixture(options: CoverageOptions = {}) {
  const { metas, onInstrumented } = collector()
  const result = (await build({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [vue(), vueCoverage({ ...options, onInstrumented })],
    build: {
      write: false,
      minify: false,
      lib: { entry: COUNTER, formats: ['es'], fileName: 'counter' },
      rollupOptions: { external: [/^vue$/, /^oxc-instrument-traffic/] },
    },
  })) as Rollup.RollupOutput | Rollup.RollupOutput[]
  const output = (Array.isArray(result) ? result[0]! : result).output
  const chunk = output.find((item): item is Rollup.OutputChunk => item.type === 'chunk')!
  return { metas, code: chunk.code }
}

test('build：script 与 template 计数点映射回 .vue 源码，过滤编译器生成代码', async () => {
  const { metas, code } = await buildFixture()
  assert.equal(metas[COUNTER]?.length, 1, 'Vite 下 Counter.vue 编译为单个模块')
  const meta = metas[COUNTER]![0]!
  assertCounterMeta(meta)
  assert.match(code, /from "oxc-instrument-traffic\/browser"/)
  assert.ok(
    code.includes(JSON.stringify(JSON.stringify(meta))),
    '产物内联的应是映射回源码后的元信息',
  )
})

test('template: false 时只统计 <script>', async () => {
  const { metas } = await buildFixture({ template: false })
  const meta = flatten(metas[COUNTER])
  const [from, to] = findTemplateLines(
    `<script>\n</script>\n\n<template>\n  <div/>\n</template>\n`,
  )!
  assert.deepEqual([from, to], [4, 6])
  const lines = [
    ...Object.values(meta.statementMap).map(lineOf),
    ...Object.values(meta.fnMap).map((f) => lineOf(f.loc)),
    ...Object.values(meta.branchMap).map((b) => lineOf(b.loc)),
  ]
  assert.ok(lines.length > 0)
  assert.ok(
    lines.every((line) => line < 14),
    `不应包含模板行：${lines}`,
  )
})

test('enabled: false 时不插桩', async () => {
  const { metas, code } = await buildFixture({ enabled: false })
  assert.deepEqual(metas, {})
  assert.doesNotMatch(code, /oxc-instrument-traffic/)
})

test('dev server：.vue 与 .ts 模块均被插桩，HMR 等生成代码被过滤', async () => {
  const { metas, onInstrumented } = collector()
  const server = await createServer({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [vue(), vueCoverage({ onInstrumented })],
    server: { middlewareMode: true, hmr: false },
  })
  try {
    const vueResult = await server.transformRequest('/src/Counter.vue')
    const tsResult = await server.transformRequest('/src/main.ts')
    assert.match(vueResult!.code, /__oxc_cov_register/)
    assert.match(tsResult!.code, /__oxc_cov_register/)
  } finally {
    await server.close()
  }
  const meta = flatten(metas[COUNTER])
  assertWithinFile(meta, COUNTER_LINES)
  assert.deepEqual(branchesAt(meta, 16)[0]!.locations.map(lineOf), [16, 17])
  const main = flatten(metas[MAIN])
  assert.equal(Object.keys(main.statementMap).length, 1)
  assert.equal(lineOf(Object.values(main.fnMap)[0]!.loc), 4)
})

test('端到端：组件真实渲染 + 浏览器运行时按 Cookie 染色分桶计数', async (t) => {
  const { code } = await buildFixture()
  await assertCounterRuntime(t, code, COUNTER)
})
