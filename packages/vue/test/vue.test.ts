import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import type { FileMeta, Range } from 'oxc-instrument'
import { build, createServer, type Rollup } from 'vite'
import vueCoverage, { findTemplateLines, type VueCoverageOptions } from '../src/index.ts'

const root = path.join(import.meta.dirname, 'fixtures/basic')
const COUNTER = path.join(root, 'src/Counter.vue')
const MAIN = path.join(root, 'src/main.ts')

type Collected = Record<string, FileMeta>

async function buildFixture(options: VueCoverageOptions = {}) {
  const metas: Collected = {}
  const result = (await build({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [
      vue(),
      vueCoverage({ ...options, onInstrumented: (meta) => (metas[meta.path] = meta) }),
    ],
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

const lineOf = (range: Range) => range.start.line
const branchesAt = (meta: FileMeta, line: number) =>
  Object.values(meta.branchMap).filter((b) => b.loc.start.line === line)

function assertWithinFile(meta: FileMeta, lines: number) {
  const ranges = [
    ...Object.values(meta.statementMap),
    ...Object.values(meta.fnMap).flatMap((f) => [f.loc, f.decl]),
    ...Object.values(meta.branchMap).flatMap((b) => [b.loc, ...b.locations]),
  ]
  for (const r of ranges) assert.ok(r.start.line >= 1 && r.end.line <= lines, JSON.stringify(r))
}

test('build：script 与 template 计数点映射回 .vue 源码，过滤编译器生成代码', async () => {
  const { metas, code } = await buildFixture()
  const meta = metas[COUNTER]!
  assert.ok(meta, '应收集到 Counter.vue 的元信息')
  assertWithinFile(meta, 26)

  // <script setup>
  assert.deepEqual(
    branchesAt(meta, 8).map((b) => b.type),
    ['if'],
  )
  assert.ok(Object.values(meta.fnMap).some((f) => f.name === 'inc' && lineOf(f.loc) === 7))
  assert.ok(Object.values(meta.statementMap).some((s) => s.start.line === 9))

  // v-if / v-else-if / v-else：两层三元，分支分别落到 16/17/18 行的 <p> 元素
  const [vIf] = branchesAt(meta, 16)
  assert.equal(vIf?.type, 'cond-expr')
  assert.deepEqual(vIf!.locations.map(lineOf), [16, 17])
  assert.deepEqual(branchesAt(meta, 17)[0]!.locations.map(lineOf), [17, 18])
  assert.deepEqual(vIf!.locations[0]!.start, { line: 16, column: 4 })

  // :class="count > 1 && 'big'" 与 {{ count > 0 ? 'pos' : 'zero' }}
  assert.deepEqual(
    branchesAt(meta, 19)
      .map((b) => b.type)
      .sort(),
    ['binary-expr', 'cond-expr'],
  )

  // v-for 回调与两个 @click 处理函数
  const fnLines = Object.values(meta.fnMap).map((f) => lineOf(f.loc))
  for (const line of [21, 23, 24]) assert.ok(fnLines.includes(line), `第 ${line} 行应有函数计数点`)

  // `_cache[0] || (...)` 事件缓存不应成为分支；setup / render 包装函数不应计入
  assert.equal(branchesAt(meta, 23).length + branchesAt(meta, 24).length, 0)
  assert.equal(Object.values(meta.fnMap).filter((f) => f.name === 'setup').length, 0)

  assert.match(code, /from "oxc-instrument-traffic\/browser"/)
  assert.ok(
    code.includes(JSON.stringify(JSON.stringify(meta))),
    '产物内联的应是映射回源码后的元信息',
  )
})

test('template: false 时只统计 <script>', async () => {
  const { metas } = await buildFixture({ template: false })
  const meta = metas[COUNTER]!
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
  const metas: Collected = {}
  const server = await createServer({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [vue(), vueCoverage({ onInstrumented: (meta) => (metas[meta.path] = meta) })],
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
  const meta = metas[COUNTER]!
  assertWithinFile(meta, 26)
  assert.deepEqual(branchesAt(meta, 16)[0]!.locations.map(lineOf), [16, 17])
  assert.equal(Object.keys(metas[MAIN]!.statementMap).length, 1)
  assert.equal(lineOf(Object.values(metas[MAIN]!.fnMap)[0]!.loc), 4)
})

type TestNode = {
  tag: string
  text: string
  children: TestNode[]
  props: Record<string, unknown>
  parent?: TestNode
}

test('端到端：组件真实渲染 + 浏览器运行时按 Cookie 染色分桶计数', async (t) => {
  const { code } = await buildFixture()
  const dir = mkdtempSync(path.join(tmpdir(), 'oxc-vue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'counter.mjs')
  writeFileSync(
    file,
    code
      .replaceAll('from "vue"', `from ${JSON.stringify(import.meta.resolve('vue'))}`)
      .replaceAll(
        'from "oxc-instrument-traffic/browser"',
        `from ${JSON.stringify(import.meta.resolve('oxc-instrument-traffic/browser'))}`,
      ),
  )

  const g = globalThis as Record<string, unknown>
  g.document = { cookie: 'x-dye-color=red' }
  t.after(() => delete g.document)
  const traffic = await import('oxc-instrument-traffic/browser')
  traffic.setColor(undefined)
  traffic.refreshContext()

  const { createRenderer, h, nextTick } = await import('vue')
  const create = (tag: string, text = ''): TestNode => ({ tag, text, children: [], props: {} })
  const { createApp } = createRenderer<TestNode, TestNode>({
    createElement: (tag) => create(tag),
    createText: (text) => create('#text', text),
    createComment: (text) => create('#comment', text),
    setText: (node, text) => void (node.text = text),
    setElementText: (node, text) =>
      void ((node.children = [create('#text', text)]), (node.text = text)),
    insert(child, parent, anchor) {
      child.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      if (index < 0) parent.children.push(child)
      else parent.children.splice(index, 0, child)
    },
    remove: (child) => void child.parent?.children.splice(child.parent.children.indexOf(child), 1),
    parentNode: (node) => node.parent ?? null,
    nextSibling: (node) => {
      const siblings = node.parent?.children ?? []
      return siblings[siblings.indexOf(node) + 1] ?? null
    },
    patchProp: (el, key, _prev, next) => void (el.props[key] = next),
  })

  const Counter = (await import(pathToFileURL(file).href)).default
  const container = create('root')
  createApp({ render: () => h(Counter, { mode: 'b', items: ['x', 'y'] }) }).mount(container)
  const buttons: TestNode[] = []
  const walk = (node: TestNode) => {
    if (node.tag === 'button') buttons.push(node)
    node.children.forEach(walk)
  }
  walk(container)
  ;(buttons[0]!.props.onClick as (e: unknown) => void)({})
  await nextTick()

  const cov = traffic.getCoverage('red')[COUNTER]!
  assert.ok(cov, 'red 颜色下应有 Counter.vue 覆盖率')
  const branchHits = (line: number) =>
    Object.entries(cov.branchMap)
      .filter(([, b]) => b.loc.start.line === line)
      .map(([id]) => cov.b[id])
  // mode = 'b'：v-if 走 else（两次渲染），v-else-if 走 then
  assert.deepEqual(branchHits(16), [[0, 2]])
  assert.deepEqual(branchHits(17), [[2, 0]])
  const fnHits = (line: number) =>
    Object.entries(cov.fnMap)
      .filter(([, f]) => f.loc.start.line === line)
      .map(([id]) => cov.f[id])
  assert.deepEqual(fnHits(23), [1])
  assert.deepEqual(fnHits(24), [0])
  assert.deepEqual(fnHits(21), [4])
  // inc(1) 进入了 if 分支
  assert.deepEqual(branchHits(8), [[1, 0]])
  // 计数只写入元信息中存在的 key，保持 istanbul 结构合法
  assert.deepEqual(Object.keys(cov.s).sort(), Object.keys(cov.statementMap).sort())
  assert.deepEqual(Object.keys(cov.f).sort(), Object.keys(cov.fnMap).sort())
  assert.deepEqual(traffic.getColors(), ['red'])
  assert.equal(
    (globalThis as Record<string, unknown>).__traffic_coverage__,
    traffic.getAllCoverage(),
  )
})
