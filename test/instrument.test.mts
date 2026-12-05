import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { instrument } from '../dist/index.js'

type FileCoverage = {
  s: Record<string, number>
  f: Record<string, number>
  b: Record<string, number[]>
  fnMap: Record<string, { name: string }>
  branchMap: Record<string, { type: string }>
}

function run(source: string, filename = '/src/demo.js') {
  const { code, map, meta, coverageVar } = instrument(source, filename)
  const context = vm.createContext({})
  const result = vm.runInContext(code, context)
  const coverages = (context as { __coverage__: Record<string, FileCoverage> }).__coverage__
  const coverage: FileCoverage = JSON.parse(JSON.stringify(coverages[filename]))
  return {
    code,
    map: JSON.parse(map),
    meta: JSON.parse(meta),
    coverageVar,
    result,
    coverage,
  }
}

test('单文件插桩：统计语句、函数调用次数并返回 FileMeta', () => {
  const { coverage, result, meta } = run(`
function add(a, b) { return a + b }
const double = (x) => x * 2
add(1, 2); add(3, 4)
double(add(1, 1))
`)
  assert.equal(result, 4)
  assert.deepEqual(
    Object.values(coverage.fnMap).map((f) => f.name),
    ['add', 'double'],
  )
  assert.deepEqual(coverage.f, { 0: 3, 1: 1 })
  assert.ok(Object.values(coverage.s).every((n) => n > 0))
  assert.equal(meta.path, '/src/demo.js')
  assert.equal(Object.keys(meta.fnMap).length, 2)
})

test('分支统计：if/else（含缺省 else）、三元、逻辑与 switch', () => {
  const { coverage, result } = run(`
function check(n) {
  if (n > 0) return 'pos'
  else if (n < 0) return 'neg'
  if (n === 0) n = 1
  return n
}
const pick = (v) => v ? 'a' : 'b'
const fallback = (v) => v ?? 'default'
function kind(x) {
  switch (x) {
    case 1: return 'one'
    case 2:
    case 3: return 'few'
    default: return 'many'
  }
}
check(1); check(-1); check(0)
;[pick(1), pick(0), fallback(null), fallback(1), kind(1), kind(2), kind(9)].join(',')
`)
  assert.equal(result, 'a,b,default,1,one,few,many')
  const byType = (type: string) =>
    Object.entries(coverage.branchMap)
      .filter(([, b]) => b.type === type)
      .map(([id]) => coverage.b[id])
  assert.deepEqual(byType('if'), [
    [1, 2],
    [1, 1],
    [1, 0],
  ])
  assert.deepEqual(byType('cond-expr'), [[1, 1]])
  assert.deepEqual(byType('binary-expr'), [[2, 1]])
  assert.deepEqual(byType('switch'), [[1, 1, 1, 1]])
})

test('保留指令、hashbang 与 sourcemap，语法错误时抛出异常', () => {
  const { code, result } = run(`'use strict'
let sum = 0
for (let i = 0; i < 3; i++) sum += i
const make = () => ({ sum })
make().sum
`)
  assert.equal(result, 3)
  assert.ok(code.startsWith(`'use strict';var cov_`))

  const hb = run('#!/usr/bin/env node\n1 + 1')
  assert.equal(hb.result, 2)

  const { map } = run('const a = 1\na')
  assert.equal(map.version, 3)
  assert.deepEqual(map.sources, ['/src/demo.js'])
  assert.throws(() => instrument('const = 1', '/src/bad.js'), /failed to parse/)
})

test('运行时模块模式与 globalRegister 模式', () => {
  const rt = instrument('export const f = (v) => v ? 1 : 2', '/src/rt.js', {
    runtime: 'oxc-instrument-traffic',
  })
  assert.match(
    rt.code,
    /^import \{ register as __oxc_cov_register \} from "oxc-instrument-traffic";const (cov_\w+) = __oxc_cov_register\(/,
  )
  assert.match(rt.code, /cov_\w+\.s\(0\);/)

  const custom = instrument('export const x = 1', '/src/rt2.js', {
    runtime: './my-rt.js',
    registerImport: 'createCounter',
  })
  assert.match(
    custom.code,
    /^import \{ createCounter as __oxc_cov_register \} from "\.\/my-rt\.js";/,
  )

  const hits: string[] = []
  const g = instrument('function hi(x) { return x > 0 ? 1 : 0 } hi(2) + hi(-1)', '/src/g.js', {
    globalRegister: '__myCov',
  })
  const ctx = vm.createContext({
    __myCov: () => ({
      s: (id: number) => hits.push(`s:${id}`),
      f: (id: number) => hits.push(`f:${id}`),
      b: (id: number, br: number) => hits.push(`b:${id}:${br}`),
    }),
  })
  assert.equal(vm.runInContext(g.code, ctx), 1)
  assert.ok(hits.includes('f:0'))
  assert.ok(hits.includes('b:0:0'))
  assert.ok(hits.includes('b:0:1'))

  assert.throws(
    () =>
      instrument('const a = 1', '/src/conflict.js', {
        runtime: 'oxc-instrument-traffic',
        globalRegister: '__cov',
      }),
    /cannot specify both/,
  )
})
