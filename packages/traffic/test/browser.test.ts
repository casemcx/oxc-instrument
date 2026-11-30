import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BrowserTrafficRuntime,
  matchCookie,
  matchStorage,
  parseCookies,
  readPageContext,
  type FileMeta,
} from '../src/browser.ts'

const META: FileMeta = {
  path: '/app/src/App.vue',
  hash: 'h1',
  statementMap: {
    '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
    '2': { start: { line: 3, column: 0 }, end: { line: 3, column: 5 } },
  },
  fnMap: {},
  branchMap: {},
}

type Globals = Record<string, unknown>
const g = globalThis as unknown as Globals

function withPageGlobals<T>(values: Globals, fn: () => T): T {
  const keys = Object.keys(values)
  const prev = keys.map((key) => Object.getOwnPropertyDescriptor(g, key))
  for (const key of keys) {
    Object.defineProperty(g, key, { value: values[key], configurable: true, writable: true })
  }
  try {
    return fn()
  } finally {
    keys.forEach((key, i) => {
      const desc = prev[i]
      if (desc) Object.defineProperty(g, key, desc)
      else delete g[key]
    })
  }
}

function fakeStorage(data: Record<string, string>) {
  const keys = Object.keys(data)
  return {
    length: keys.length,
    key: (i: number) => keys[i] ?? null,
    getItem: (k: string) => data[k] ?? null,
  }
}

test('parseCookies / readPageContext 解析 cookie、query、localStorage', () => {
  assert.deepEqual(parseCookies('a=1; x-dye-color=red%20x; bad; a=2'), {
    a: '1',
    'x-dye-color': 'red x',
  })
  const ctx = withPageGlobals(
    {
      document: { cookie: 'x-dye-color=blue' },
      location: { search: '?lane=gray&lane=x', pathname: '/home' },
      localStorage: fakeStorage({ k: 'v' }),
    },
    readPageContext,
  )
  assert.deepEqual(ctx, {
    cookies: { 'x-dye-color': 'blue' },
    query: { lane: 'gray' },
    path: '/home',
    storage: { k: 'v' },
  })
})

test('默认浏览器配置：URL 参数 > Cookie > localStorage，并支持 setColor 强制覆盖', async () => {
  const { defaultBrowserTrafficConfig } = await import('../src/browser.ts')
  let ctx: Record<string, unknown> = {}
  const rt = new BrowserTrafficRuntime({ contextTtl: 0, contextProvider: () => ctx })
  rt.configure(defaultBrowserTrafficConfig)
  const counter = rt.register(META)

  ctx = {
    storage: { 'x-dye-color': 's' },
    cookies: { 'x-dye-color': 'c' },
    query: { 'x-dye-color': 'q' },
  }
  counter.s(0)
  ctx = { storage: { 'x-dye-color': 's' }, cookies: { 'x-dye-color': 'c' } }
  counter.s(0)
  ctx = { storage: { 'x-dye-color': 's' } }
  counter.s(0)
  ctx = {}
  counter.s(0)
  rt.setColor('forced')
  counter.s(0)

  for (const color of ['q', 'c', 's', 'default', 'forced']) {
    assert.equal(rt.getCoverage(color)[META.path]!.s[0], 1, color)
  }
  assert.equal(rt.getGlobalVar(), '__traffic_coverage__')
})

test('上下文按 TTL 缓存，refreshContext / 规则变更会立即失效', () => {
  let reads = 0
  let cookie = 'red'
  const rt = new BrowserTrafficRuntime({
    contextTtl: 60_000,
    conditions: [matchCookie('dye')],
    unmatchedPolicy: 'ignore',
    contextProvider: () => {
      reads++
      return { cookies: { dye: cookie } }
    },
  })
  const counter = rt.register(META)
  counter.s(0)
  counter.s(0)
  assert.equal(reads, 1)
  cookie = 'blue'
  counter.s(0)
  assert.equal(rt.getCoverage('red')[META.path]!.s[0], 3)
  rt.refreshContext()
  counter.s(0)
  assert.equal(rt.getCoverage('blue')[META.path]!.s[0], 1)
  rt.setConditions([matchStorage('dye')])
  counter.s(0)
  assert.equal(reads, 3)
  assert.deepEqual(rt.getColors().sort(), ['blue', 'red'])
})

test('setTags 合并进上下文；元信息中不存在的计数点被忽略', () => {
  const rt = new BrowserTrafficRuntime({
    contextTtl: 0,
    contextProvider: () => ({ tags: { a: 1 } }),
    conditions: [(ctx) => (ctx.tags?.lane as string | undefined) ?? null],
  })
  rt.setTags({ lane: 'qa' })
  assert.deepEqual(rt.getContext().tags, { a: 1, lane: 'qa' })
  const counter = rt.register(META)
  counter.s(1)
  counter.s(2)
  const cov = rt.getCoverage('qa')[META.path]!
  assert.deepEqual(cov.s, { '0': 0, '2': 1 })
})
