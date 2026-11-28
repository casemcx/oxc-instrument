import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'oxc-instrument'
import * as traffic from '../dist/index.js'

const TRAFFIC_DIST = fileURLToPath(new URL('../dist/index.js', import.meta.url))
let dir: string | undefined

after(() => {
  traffic.clearConditions()
  traffic.setColorResolver(undefined)
  traffic.setUnmatchedPolicy('default')
  traffic.resetCoverage()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('端到端：oxc-instrument (WASM) 编译插桩 + oxc-instrument-traffic 染色条件与运行期回调', async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'oxc-instrument-e2e-'))
  const writeFiles = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      const f = path.join(dir!, name)
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, content)
    }
  }

  writeFiles({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2020',
        module: 'NodeNext',
        sourceMap: true,
      },
      include: ['src'],
    }),
    'src/pricing.ts': `export function calcDiscount(amount: number, isVip: boolean): number {
  if (isVip) {
    return amount >= 100 ? amount * 0.8 : amount * 0.9
  }
  return amount
}
`,
    'src/app.ts': `import { calcDiscount } from './pricing.ts'
export async function handleOrder(amount: number, isVip: boolean): Promise<number> {
  await Promise.resolve()
  return calcDiscount(amount, isVip)
}
`,
  })

  // 1. 构建期：通过 oxc-instrument（纯 WASM）编译并插桩，指向 oxc-instrument-traffic
  const compiledFiles: string[] = []
  const built = await build({
    cwd: dir,
    config: {
      outDir: 'out',
      runtime: TRAFFIC_DIST,
    },
    hooks: {
      onCompiled: ({ file, instrumented }) => {
        if (instrumented) compiledFiles.push(path.basename(file))
      },
    },
  })

  assert.deepEqual(built.errors, [])
  assert.deepEqual(compiledFiles.sort(), ['app.ts', 'pricing.ts'])
  assert.equal(Object.keys(built.metaMap).length, 2)

  // 2. 运行期：在业务进程中配置染色条件 + 实时命中回调
  traffic.resetCoverage()
  traffic.setUnmatchedPolicy('ignore')
  traffic.setConditions([
    traffic.matchHeader('x-dye-color'),
    traffic.matchHeader('x-env', { canary: 'canary' }),
  ])

  const liveHits: Array<{ color: string; kind: string; file: string }> = []
  const offHit = traffic.onHit((e) => {
    liveHits.push({ color: e.color, kind: e.kind, file: path.basename(e.file) })
  })

  const app = (await import(pathToFileURL(path.join(dir, 'out/app.js')).href)) as {
    handleOrder: (amount: number, isVip: boolean) => Promise<number>
  }

  // 未染色流量 -> 被忽略
  const plainRes = await traffic.runWithContext({ headers: {} }, () => app.handleOrder(50, false))
  assert.equal(plainRes, 50)
  assert.deepEqual(traffic.getColors(), [])

  // 并发两条不同染色条件的异步请求
  const [redRes, canaryRes] = await Promise.all([
    traffic.runWithContext({ headers: { 'X-Dye-Color': 'red' } }, () => app.handleOrder(200, true)),
    traffic.runWithContext({ headers: { 'x-env': 'canary' } }, () => app.handleOrder(80, false)),
  ])
  offHit()

  assert.equal(redRes, 160)
  assert.equal(canaryRes, 80)
  assert.deepEqual(traffic.getColors().sort(), ['canary', 'red'])

  const pricingPath = path.join(dir, 'src/pricing.ts')
  const redPricing = traffic.getCoverage('red')[pricingPath]!
  const canaryPricing = traffic.getCoverage('canary')[pricingPath]!

  // red 走了 isVip = true 且 amount >= 100
  assert.deepEqual(redPricing.f, { 0: 1 })
  assert.deepEqual(redPricing.b, { 0: [1, 0], 1: [1, 0] })
  // canary 走了 isVip = false（没进三元分支）
  assert.deepEqual(canaryPricing.f, { 0: 1 })
  assert.deepEqual(canaryPricing.b, { 0: [0, 1], 1: [0, 0] })
  // 覆盖率源码位置直接映射回 TS 源文件
  assert.equal(redPricing.fnMap[0]!.name, 'calcDiscount')
  assert.equal(redPricing.fnMap[0]!.line, 1)

  // 验证运行期 onHit 回调同时捕获到了 red 和 canary 的命中事件
  assert.ok(liveHits.some((h) => h.color === 'red' && h.file === 'pricing.ts' && h.kind === 'b'))
  assert.ok(liveHits.some((h) => h.color === 'canary' && h.file === 'pricing.ts' && h.kind === 'f'))
})
