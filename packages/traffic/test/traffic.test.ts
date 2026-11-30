import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_COLOR,
  TrafficRuntime,
  allOf,
  anyOf,
  createTrafficRuntime,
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
    ...allOf(
      'vip-beta',
      matchTag('vip', true),
      matchField((c) => c.region, 'cn', 'cn'),
    ),
    priority: 20,
  })
  rt.addCondition(anyOf('qa-any', matchHeader('x-qa', /^true$/i), matchTag('qa', true)))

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
        all: [{ path: '/home' }, { header: 'x-vip', match: '1' }],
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

test('分桶存储：新颜色补齐已注册文件、未命中颜色返回快照、热重载重建计数', () => {
  const rt = createTrafficRuntime()
  const other: FileMeta = { ...DEMO_META, path: '/app/src/other.ts' }
  const counter = rt.register(DEMO_META)
  rt.register(other)

  // 尚未命中的颜色返回 0 计数快照，且不污染存储
  const snapshot = rt.getCoverage('red')
  assert.deepEqual(Object.keys(snapshot).sort(), [DEMO_META.path, other.path].sort())
  assert.deepEqual(rt.getColors(), [])

  // 首次命中新颜色时，为所有已注册文件补齐 0 计数
  rt.runWithColor('red', () => counter.s(0))
  const red = rt.getCoverage('red')
  assert.equal(red[DEMO_META.path]!.s[0], 1)
  assert.deepEqual(red[other.path]!.s, { 0: 0, 1: 0 })

  // 相同 hash 重复注册保留计数；hash 变化时在已有分桶中重建
  rt.register(DEMO_META)
  assert.equal(rt.getCoverage('red')[DEMO_META.path]!.s[0], 1)
  rt.register({ ...DEMO_META, hash: 'changed' })
  assert.equal(rt.getCoverage('red')[DEMO_META.path]!.s[0], 0)
  assert.equal(rt.getCoverage('red')[DEMO_META.path]!.hash, 'changed')
  assert.equal(rt.getRegisteredFiles().length, 2)
})

test('同一文件的多个分片（如 vue-loader script / template 子模块）按 path 合并计数', () => {
  const rt = createTrafficRuntime()
  const script = rt.register({ ...DEMO_META, part: 'script' })
  rt.runWithColor('red', () => script.s(0))
  const template = rt.register({ ...DEMO_META, hash: 'tpl', part: 'template' })
  rt.runWithColor('red', () => {
    template.s(0)
    template.b(0, 1)
  })

  const file = rt.getCoverage('red')[DEMO_META.path]!
  assert.equal(rt.getRegisteredFiles().length, 1)
  assert.equal(file.hash, 'abc123+tpl')
  assert.equal('part' in file, false)
  assert.deepEqual(file.s, { 0: 1, 1: 0, 1000000: 1, 1000001: 0 })
  assert.deepEqual(file.b, { 0: [0, 0], 1000000: [0, 1] })
  assert.equal(Object.keys(file.fnMap).length, 2)

  // 模板分片热更新：只重建该分片计数，script 分片计数保留
  const next = rt.register({ ...DEMO_META, hash: 'tpl2', part: 'template' })
  rt.runWithColor('red', () => next.s(1))
  const updated = rt.getCoverage('red')[DEMO_META.path]!
  assert.deepEqual(updated.s, { 0: 1, 1: 0, 1000000: 0, 1000001: 1 })
})

test('监听器与解析器异常隔离，不影响计数与其他监听器', () => {
  const hits: HitEvent[] = []
  const rt = createTrafficRuntime({
    colorResolver: () => {
      throw new Error('resolver boom')
    },
    onHit: () => {
      throw new Error('listener boom')
    },
  })
  rt.onHit((event) => hits.push(event))
  const counter = rt.register(DEMO_META)

  assert.doesNotThrow(() => counter.b(0, 1))
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0]!.branch, 1)
  assert.equal(hits[0]!.color, DEFAULT_COLOR)
  assert.deepEqual(rt.getCoverage()[DEMO_META.path]!.b, { 0: [0, 1] })
})

test('TrafficRuntime 实例方法可解构后脱离实例调用', () => {
  const rt = new TrafficRuntime({ conditions: [matchHeader('x-lane')] })
  const { register, runWithContext, getCoverage, resetCoverage, getColors } = rt
  const counter = register(DEMO_META)
  runWithContext({ headers: { 'x-lane': 'blue' } }, () => counter.s(1))
  assert.equal(getCoverage('blue')[DEMO_META.path]!.s[1], 1)
  resetCoverage()
  assert.deepEqual(getColors(), [])
  assert.ok(createTrafficRuntime() instanceof TrafficRuntime)
})

test('defaultRuntime 使用构建期 traffic.config.ts 作为初始配置', async () => {
  const { defaultRuntime, defaultTrafficConfig } = await import('../src/index.ts')
  assert.equal(defaultRuntime.getGlobalVar(), defaultTrafficConfig.globalVar)
  assert.equal(
    defaultRuntime.resolveColor({}),
    defaultTrafficConfig.unmatched === 'ignore' ? undefined : defaultTrafficConfig.defaultColor,
  )
})
