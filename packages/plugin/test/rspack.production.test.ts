import { test } from 'node:test'
import { assertCounterMeta, assertCounterRuntime, flatten } from './helpers.ts'
import { buildWithRspack, COUNTER } from './rspack-build.ts'

test('rspack（production）：模板内联进 script 后同样映射回 .vue 源码', async () => {
  const { metas } = await buildWithRspack({ mode: 'production' })
  assertCounterMeta(flatten(metas[COUNTER]))
})

test('rspack（production）端到端：组件渲染后按 Cookie 染色分桶计数', async (t) => {
  const { code } = await buildWithRspack({ mode: 'production' })
  await assertCounterRuntime(t, code, COUNTER)
})
