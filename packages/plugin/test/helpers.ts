import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { FileMeta, Range } from 'oxc-instrument'

/** fixture 中 Counter.vue 的总行数 */
export const COUNTER_LINES = 26

/** 按 path 收集插桩元信息；同一文件的多个分片（webpack 下的 script / template 子模块）分别保存 */
export type Collected = Record<string, FileMeta[]>

export function collector() {
  const metas: Collected = {}
  return {
    metas,
    onInstrumented: (meta: FileMeta) => void (metas[meta.path] ??= []).push(meta),
  }
}

/** 把同一文件的所有分片拍平为一个 FileMeta，便于按行断言（key 加分片前缀避免冲突） */
export function flatten(list: FileMeta[] | undefined): FileMeta {
  assert.ok(list?.length, '应收集到元信息')
  const merged: FileMeta = { ...list[0]!, statementMap: {}, fnMap: {}, branchMap: {} }
  list.forEach((meta, i) => {
    for (const [k, v] of Object.entries(meta.statementMap)) merged.statementMap[`${i}:${k}`] = v
    for (const [k, v] of Object.entries(meta.fnMap)) merged.fnMap[`${i}:${k}`] = v
    for (const [k, v] of Object.entries(meta.branchMap)) merged.branchMap[`${i}:${k}`] = v
  })
  return merged
}

export const lineOf = (range: Range) => range.start.line
export const branchesAt = (meta: FileMeta, line: number) =>
  Object.values(meta.branchMap).filter((b) => b.loc.start.line === line)

export function assertWithinFile(meta: FileMeta, lines: number) {
  const ranges = [
    ...Object.values(meta.statementMap),
    ...Object.values(meta.fnMap).flatMap((f) => [f.loc, f.decl]),
    ...Object.values(meta.branchMap).flatMap((b) => [b.loc, ...b.locations]),
  ]
  for (const r of ranges) assert.ok(r.start.line >= 1 && r.end.line <= lines, JSON.stringify(r))
}

/** Counter.vue 的 script 与 template 计数点都应映射回源码，且过滤编译器生成代码 */
export function assertCounterMeta(meta: FileMeta) {
  assertWithinFile(meta, COUNTER_LINES)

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
}

type TestNode = {
  tag: string
  text: string
  children: TestNode[]
  props: Record<string, unknown>
  parent?: TestNode
}

/**
 * 端到端：加载打包产物中的 Counter 组件，用自定义渲染器真实渲染并点击一次 `+`，
 * 断言浏览器运行时按 Cookie 染色后写入 red 分桶的计数。
 */
export async function assertCounterRuntime(t: TestContext, code: string, counterPath: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxc-plugin-'))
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

  // 先于伪造的 document 加载 vue，避免 runtime-dom 初始化时把它当成真实 DOM
  const { createRenderer, h, nextTick } = await import('vue')
  const g = globalThis as Record<string, unknown>
  g.document = { cookie: 'x-dye-color=red' }
  t.after(() => delete g.document)
  const traffic = await import('oxc-instrument-traffic/browser')
  traffic.resetCoverage()
  traffic.setColor(undefined)
  traffic.refreshContext()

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

  const cov = traffic.getCoverage('red')[counterPath]!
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
}
