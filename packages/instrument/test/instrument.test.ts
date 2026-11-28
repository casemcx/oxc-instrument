import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { attachGlobalRegister, instrument } from '../lib/binding.ts'
import type { CallbackHitEvent, FileMeta } from '../lib/types.ts'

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
  return { code, map: JSON.parse(map), meta, coverageVar, result, coverage }
}

test('统计语句、函数调用次数并返回结构化 FileMeta', () => {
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

test('if / else 分支，包括缺省的 else', () => {
  const { coverage } = run(`
function check(n) {
  if (n > 0) return 'pos'
  else if (n < 0) return 'neg'
  if (n === 0) n = 1
  return n
}
check(1); check(-1); check(0)
`)
  const ifs = Object.entries(coverage.branchMap).filter(([, b]) => b.type === 'if')
  assert.deepEqual(
    ifs.map(([id]) => coverage.b[id]),
    [
      [1, 2],
      [1, 1],
      [1, 0],
    ],
  )
})

test('三元、逻辑表达式和 switch 分支', () => {
  const { coverage, result } = run(`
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
;[pick(1), pick(0), fallback(null), fallback(1), kind(1), kind(2), kind(9)].join(',')
`)
  assert.equal(result, 'a,b,default,1,one,few,many')
  const byType = (type: string) =>
    Object.entries(coverage.branchMap)
      .filter(([, b]) => b.type === type)
      .map(([id]) => coverage.b[id])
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

test('运行时模块模式：支持默认与自定义 registerImport', () => {
  const { code } = instrument('export const f = (v) => v ? 1 : 2', '/src/rt.js', {
    runtime: 'oxc-instrument-traffic',
  })
  assert.match(
    code,
    /^import \{ register as __oxc_cov_register \} from "oxc-instrument-traffic";const (cov_\w+) = __oxc_cov_register\(/,
  )
  assert.match(code, /cov_\w+\.s\(0\);/)
  assert.match(code, /cov_\w+\.f\(0\)/)
  assert.match(code, /cov_\w+\.b\(0, 1\)/)
  assert.doesNotMatch(code, /__coverage__/)

  const custom = instrument('export const x = 1', '/src/rt2.js', {
    runtime: './my-rt.js',
    registerImport: 'createCounter',
  })
  assert.match(custom.code, /^import \{ createCounter as __oxc_cov_register \} from "\.\/my-rt\.js";/)

  assert.throws(
    () =>
      instrument('const a = 1', '/src/conflict.js', {
        runtime: 'oxc-instrument-traffic',
        globalRegister: '__cov',
      }),
    /cannot specify both/,
  )
})

test('globalRegister + attachGlobalRegister：运行期回调函数实时触发', () => {
  const registered: FileMeta[] = []
  const hits: CallbackHitEvent[] = []
  const branchHits: Array<[number, number]> = []

  const contextObj: Record<string, unknown> = {}
  const detach = attachGlobalRegister(
    '__testCovRegister',
    {
      onRegister: (meta) => registered.push(meta),
      onHit: (event) => hits.push(event),
      onBranch: (id, branch) => branchHits.push([id, branch]),
    },
    contextObj,
  )

  const { code } = instrument(
    `
function sign(n) {
  return n > 0 ? 'pos' : 'neg'
}
sign(5) + ':' + sign(-1)
`,
    '/src/cb.js',
    { globalRegister: '__testCovRegister' },
  )

  const context = vm.createContext(contextObj)
  const result = vm.runInContext(code, context)
  detach()

  assert.equal(result, 'pos:neg')
  assert.equal(registered.length, 1)
  assert.equal(registered[0]!.path, '/src/cb.js')
  assert.equal(
    hits.filter((h) => h.kind === 'f').length,
    2,
  )
  assert.deepEqual(branchHits, [
    [0, 0],
    [0, 1],
  ])
  assert.equal('__testCovRegister' in contextObj, false)
})

test('插桩期回调：beforeInstrument 与 onInstrumented 可检查并改写代码', () => {
  let capturedMeta: FileMeta | undefined
  const out = instrument('const a = 1\na', '/src/hook.js', {
    beforeInstrument: ({ code }) => `${code}\nconst b = 2`,
    onInstrumented: ({ code, meta }) => {
      capturedMeta = meta
      return { code: `/* instrumented */\n${code}` }
    },
  })
  assert.ok(capturedMeta)
  assert.equal(Object.keys(capturedMeta!.statementMap).length, 3)
  assert.ok(out.code.startsWith('/* instrumented */\n'))
})

test('goc 风格 blockMap：覆盖 class 定义行、类字段初始化、嵌套回调镂空，并跳过纯 TS 类型声明', () => {
  const source = `import type { Foo } from './foo'
export type Bar = { x: number }
export interface Baz { y: string }

export class Demo {
  value = 1
  constructor() {
    this.value = 2
  }
  make() {
    return (n: number) => {
      if (n > 0) {
        return this.value + n
      }
      return 0
    }
  }
}
`
  const { meta } = instrument(source, '/src/demo.ts', { runtime: 'oxc-instrument-traffic' })
  assert.ok(meta.blockMap)

  const blocks = Object.values(meta.blockMap!)
  // class 定义头（第 5 行）单独成块，不吞并整个类体
  assert.ok(blocks.some((b) => b.loc.start.line === 5 && b.loc.end.line === 5 && b.stmts === 1))
  // 类字段初始化（第 6 行）被插桩
  assert.ok(blocks.some((b) => b.loc.start.line === 6 && b.loc.end.line === 6 && b.stmts === 1))
  // constructor 方法体（第 7–9 行）
  assert.ok(blocks.some((b) => b.loc.start.line === 7 && b.loc.end.line === 9 && b.stmts === 1))
  // fnMap.decl 精确指向方法名而非整个方法体
  assert.equal(meta.fnMap[0]!.name, 'constructor')
  assert.equal(meta.fnMap[0]!.decl.start.line, 7)
  assert.equal(meta.fnMap[0]!.decl.end.line, 7)
  // 纯 TS type/interface（第 2–3 行）不计入语句或块
  assert.ok(blocks.every((b) => b.loc.start.line !== 2 && b.loc.start.line !== 3))
  // 内层箭头回调（第 11–16 行）与外层 make() 互不重叠：第 12–15 行仅归属于内层块
  const lines12To15 = blocks.filter((b) => b.loc.start.line <= 12 && b.loc.end.line >= 15)
  assert.equal(lines12To15.length, 0)
  // if 条件块（第 11–12 行）、if 命中块（第 12–14 行）、else 后 return 0（第 15–16 行）独立切分
  assert.ok(blocks.some((b) => b.loc.start.line === 11 && b.loc.end.line === 12))
  assert.ok(blocks.some((b) => b.loc.start.line === 12 && b.loc.end.line === 14))
  assert.ok(blocks.some((b) => b.loc.start.line === 15 && b.loc.end.line === 16))
})
