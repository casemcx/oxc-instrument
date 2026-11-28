import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import {
  DEFAULT_COLOR,
  allOf,
  anyOf,
  createTrafficRuntime,
  installHttpHooks,
  matchField,
  matchHeader,
  matchTag,
  type CoverageMapData,
  type FileMeta,
  type HitEvent,
} from '../src/index.ts'

const DEMO_META: FileMeta = {
  path: '/app/src/service.ts',
  hash: 'abc123',
  statementMap: {
    '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
    '1': { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
  },
  fnMap: {
    '0': {
      name: 'handle',
      decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 6 } },
      loc: { start: { line: 1, column: 0 }, end: { line: 3, column: 1 } },
      line: 1,
    },
  },
  branchMap: {
    '0': {
      type: 'if',
      loc: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
      locations: [
        { start: { line: 2, column: 0 }, end: { line: 2, column: 5 } },
        { start: { line: 2, column: 6 }, end: { line: 2, column: 10 } },
      ],
      line: 2,
    },
  },
}

test('染色条件：matchHeader / matchTag / matchField / allOf / anyOf 与优先级', () => {
  const rt = createTrafficRuntime()

  rt.addCondition({
    ...matchHeader('x-dye-color'),
    priority: 10,
  })
  rt.addCondition({
    ...matchHeader('x-env', { gray: 'gray-lane', canary: 'canary-lane' }),
    priority: 5,
  })
  rt.addCondition({
    ...allOf('vip-beta', matchTag('vip', true), matchField((c) => c.region, 'cn', 'cn')),
    priority: 20,
  })
  rt.addCondition(
    anyOf('qa-any', matchHeader('x-qa', /^true$/i), matchTag('qa', true)),
  )

  // 大小写不敏感的请求头透传
  assert.equal(rt.resolveColor({ headers: { 'X-Dye-Color': 'red' } }), 'red')
  // 映射表染色
  assert.equal(rt.resolveColor({ headers: { 'x-env': 'canary' } }), 'canary-lane')
  // 优先级 20 高于优先级 10
  assert.equal(
    rt.resolveColor({
      headers: { 'x-dye-color': 'red' },
      tags: { vip: true },
      region: 'cn',
    }),
    'vip-beta',
  )
  // OR 组合命中
  assert.equal(rt.resolveColor({ tags: { qa: true } }), 'qa-any')
  // 未命中返回默认颜色
  assert.equal(rt.resolveColor({ headers: {} }), DEFAULT_COLOR)
})

test('unmatchedPolicy = "ignore" 时只统计命中染色条件的流量', () => {
  const rt = createTrafficRuntime({
    unmatchedPolicy: 'ignore',
    conditions: [matchHeader('x-color')],
  })
  const counter = rt.register(DEMO_META)

  // 无上下文或未命中条件 -> 忽略
  counter.s(0)
  rt.runWithContext({ headers: {} }, () => {
    counter.f(0)
    counter.b(0, 0)
  })
  assert.deepEqual(rt.getColors(), [])

  // 命中染色条件 -> 记录
  rt.runWithContext({ headers: { 'x-color': 'canary' } }, () => {
    counter.f(0)
    counter.s(0)
    counter.b(0, 1)
  })
  assert.deepEqual(rt.getColors(), ['canary'])
  const cov = rt.getCoverage('canary')[DEMO_META.path]!
  assert.deepEqual(cov.f, { 0: 1 })
  assert.deepEqual(cov.s, { 0: 1, 1: 0 })
  assert.deepEqual(cov.b, { 0: [0, 1] })
})

test('AsyncLocalStorage 跨异步并发隔离 + onHit / onRegister 回调', async () => {
  const registered: string[] = []
  const hits: HitEvent[] = []

  const rt = createTrafficRuntime({
    conditions: [matchHeader('x-lane')],
    onRegister: (meta) => registered.push(meta.path),
  })
  const offHit = rt.onHit((event) => hits.push(event))
  const counter = rt.register(DEMO_META)

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

  await Promise.all([
    rt.runWithContext({ headers: { 'x-lane': 'blue' } }, async () => {
      counter.f(0)
      await delay(15)
      counter.b(0, 0)
    }),
    rt.runWithContext({ headers: { 'x-lane': 'green' } }, async () => {
      counter.f(0)
      await delay(5)
      counter.b(0, 1)
      await delay(15)
      counter.s(1)
    }),
  ])

  offHit()
  // 取消订阅后不再触发 onHit，但计数仍继续
  rt.runWithColor('blue', () => counter.s(0))

  assert.deepEqual(registered, [DEMO_META.path])
  assert.equal(hits.length, 5)
  assert.equal(hits.filter((h) => h.color === 'blue').length, 2)
  assert.equal(hits.filter((h) => h.color === 'green').length, 3)

  const all = rt.getAllCoverage()
  assert.deepEqual(Object.keys(all).sort(), ['blue', 'green'])
  assert.deepEqual(all.blue![DEMO_META.path]!.b, { 0: [1, 0] })
  assert.deepEqual(all.blue![DEMO_META.path]!.s, { 0: 1, 1: 0 })
  assert.deepEqual(all.green![DEMO_META.path]!.b, { 0: [0, 1] })
  assert.deepEqual(all.green![DEMO_META.path]!.s, { 0: 0, 1: 1 })

  rt.resetCoverage('blue')
  assert.deepEqual(rt.getColors(), ['green'])
  rt.resetCoverage()
  assert.deepEqual(rt.getColors(), [])
})

test('动态移除条件与异常条件隔离', () => {
  const rt = createTrafficRuntime()
  rt.addCondition({
    name: 'broken-rule',
    priority: 100,
    test() {
      throw new Error('boom')
    },
  })
  const removeRule = rt.addCondition(matchTag('env', 'staging', 'staging-color'))

  // 异常规则被安全跳过，后续规则正常命中
  assert.equal(rt.resolveColor({ tags: { env: 'staging' } }), 'staging-color')

  removeRule()
  assert.equal(rt.resolveColor({ tags: { env: 'staging' } }), DEFAULT_COLOR)
})

test('声明式规则 configure() + 全局变量实时存储 globalThis[globalVar]', () => {
  const varName = '__test_traffic_cov__'
  const rt = createTrafficRuntime()
  rt.configure({
    globalVar: varName,
    unmatched: 'ignore',
    rules: [
      { header: 'x-dye-color', priority: 10 },
      { header: 'x-env', map: { canary: 'canary-lane' }, priority: 5 },
      { query: 'lane', match: '/^qa_/', color: 'qa', priority: 8 },
      {
        all: [
          { path: '/home' },
          { header: 'x-vip', match: '1' },
        ],
        color: 'vip-home',
        priority: 20,
      },
    ],
  })

  const counter = rt.register(DEMO_META)

  rt.runWithContext({ headers: { 'X-Dye-Color': 'red' } }, () => counter.s(0))
  rt.runWithContext({ headers: { 'x-env': 'canary' } }, () => counter.f(0))
  rt.runWithContext({ query: { lane: 'qa_01' } }, () => counter.b(0, 1))
  rt.runWithContext({ path: '/home/12345', headers: { 'x-vip': '1' } }, () => counter.s(1))
  rt.runWithContext({ headers: {} }, () => counter.s(0))

  const globalStore = (globalThis as Record<string, unknown>)[varName] as Record<
    string,
    CoverageMapData
  >
  assert.ok(globalStore)
  assert.deepEqual(Object.keys(globalStore).sort(), ['canary-lane', 'qa', 'red', 'vip-home'])
  assert.equal(globalStore.red![DEMO_META.path]!.s[0], 1)
  assert.equal(globalStore['canary-lane']![DEMO_META.path]!.f[0], 1)
  assert.deepEqual(globalStore.qa![DEMO_META.path]!.b[0], [0, 1])
  assert.equal(globalStore['vip-home']![DEMO_META.path]!.s[1], 1)

  rt.resetCoverage()
  assert.deepEqual(Object.keys(globalStore), [])
  rt.setGlobalVar(false)
  assert.equal((globalThis as Record<string, unknown>)[varName], undefined)
})

test('installHttpHooks：自动拦截 node:http 提取 Header 并提供覆盖率查询端点', async () => {
  const varName = '__test_http_traffic_cov__'
  const rt = createTrafficRuntime()
  rt.configure({
    globalVar: varName,
    unmatched: 'ignore',
    rules: [{ header: 'x-dye-color' }],
  })
  installHttpHooks(rt, { endpoint: '/__cov__' })
  const counter = rt.register(DEMO_META)

  const server = http.createServer(async (req, res) => {
    counter.f(0)
    await new Promise((r) => setTimeout(r, 10))
    if (req.url === '/ok') {
      counter.b(0, 0)
      counter.s(0)
    } else {
      counter.b(0, 1)
      counter.s(1)
    }
    res.end('ok')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  const base = `http://127.0.0.1:${addr.port}`

  try {
    await Promise.all([
      fetch(`${base}/ok`, { headers: { 'X-Dye-Color': 'red' } }),
      fetch(`${base}/other`, { headers: { 'x-dye-color': 'blue' } }),
      fetch(`${base}/ok`),
    ])

    const allRes = await fetch(`${base}/__cov__`)
    const all = (await allRes.json()) as Record<string, CoverageMapData>
    assert.deepEqual(Object.keys(all).sort(), ['blue', 'red'])
    assert.deepEqual(all.red![DEMO_META.path]!.b[0], [1, 0])
    assert.deepEqual(all.blue![DEMO_META.path]!.b[0], [0, 1])

    const delRes = await fetch(`${base}/__cov__`, { method: 'DELETE' })
    const delJson = (await delRes.json()) as { ok: boolean; colors: string[] }
    assert.equal(delJson.ok, true)
    assert.deepEqual(delJson.colors, [])
  } finally {
    server.close()
    rt.setGlobalVar(false)
  }
})
