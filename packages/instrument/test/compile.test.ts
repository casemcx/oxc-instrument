import assert from 'node:assert/strict'
import { SourceMap } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import { compile } from '../lib/binding.ts'

const TS_SOURCE = `import type { Foo } from './types.ts'
import { helper } from './helper.ts'
interface Point { x: number }
enum Kind { A, B }
export function pick(p: Point | null): number {
  return p?.x ?? -1
}
export const marker: string = 'MARKER'
export { helper, Kind }
`

test('TS 转 ESM：去掉类型、保留 enum、改写导入扩展名、按 target 降级', () => {
  const { code } = compile(TS_SOURCE, '/src/a.ts', {
    target: 'es2019',
    rewriteRelativeImportExtensions: true,
  })
  assert.doesNotMatch(code, /interface|: number|import type/)
  assert.match(code, /from "\.\/helper\.js"/)
  assert.match(code, /Kind\[Kind\["A"\] = 0\] = "A"/)
  assert.doesNotMatch(code, /\?\.|\?\?/)
})

test('只编译不插桩时不注入计数器也不返回 meta', () => {
  const { code, map, meta, coverageVar } = compile('const a: number = 1', '/src/a.ts')
  assert.doesNotMatch(code, /cov_/)
  assert.equal(map, undefined)
  assert.equal(meta, undefined)
  assert.equal(coverageVar, undefined)
})

test('插桩 + 编译：sourcemap 映射回原始 TS 位置并返回 meta', () => {
  const { code, map, meta, coverageVar } = compile(TS_SOURCE, '/src/a.ts', {
    instrument: {},
    sourceMap: true,
  })
  assert.match(code, /cov_\w+\.s\[\d+\]\+\+/)
  assert.ok(meta)
  assert.equal(meta.path, '/src/a.ts')
  assert.ok(coverageVar?.startsWith('cov_'))

  const lines = code.split('\n')
  const line = lines.findIndex((l) => l.includes("'MARKER'") || l.includes('"MARKER"'))
  const column = lines[line]!.search(/['"]MARKER/)
  const entry = new SourceMap(JSON.parse(map!)).findEntry(line, column) as {
    originalLine: number
    originalColumn: number
    originalSource: string
  }
  assert.equal(entry.originalLine, 7)
  assert.equal(entry.originalColumn, TS_SOURCE.split('\n')[7]!.indexOf("'MARKER'"))
  assert.equal(entry.originalSource, '/src/a.ts')
})

test('插桩后的 TS 编译产物可以正确执行', () => {
  const source = `const enum Mode { On = 1 }
function run(flag: boolean): number { return flag ? Mode.On : 0 }
run(true) + run(false)`
  const { code } = compile(source, '/src/run.ts', { instrument: {} })
  const context = vm.createContext({})
  assert.equal(vm.runInContext(code, context), 1)
})

test('compile 支持 beforeCompile、instrument.onInstrumented 与 onCompiled 回调', () => {
  const stages: string[] = []
  const out = compile('export const val: number = 10', '/src/cb.ts', {
    beforeCompile: ({ code }) => {
      stages.push('beforeCompile')
      return `${code}\nexport const extra: number = 20`
    },
    instrument: {
      onInstrumented: ({ meta }) => {
        stages.push(`onInstrumented:${Object.keys(meta.statementMap).length}`)
      },
    },
    onCompiled: ({ code, meta }) => {
      stages.push(`onCompiled:${Boolean(meta)}`)
      return { code: `/* banner */\n${code}` }
    },
  })
  assert.deepEqual(stages, ['beforeCompile', 'onInstrumented:2', 'onCompiled:true'])
  assert.ok(out.code.startsWith('/* banner */\n'))
  assert.ok(out.meta)
})

test('语法错误时抛出异常', () => {
  assert.throws(() => compile('const = 1', '/src/bad.ts'), /failed to parse/)
})
