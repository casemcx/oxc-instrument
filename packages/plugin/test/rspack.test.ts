import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertCounterMeta, assertCounterRuntime, flatten } from './helpers.ts'
import { buildWithRspack, COUNTER } from './rspack-build.ts'

test('rspack（development）：<script setup lang="ts"> 与 template 子模块映射回 .vue 源码', async () => {
  const { metas } = await buildWithRspack({ mode: 'development' })
  assert.deepEqual(metas[COUNTER]!.map((meta) => meta.part).sort(), ['script', 'template'])
  assertCounterMeta(flatten(metas[COUNTER]))
})

test('rspack（development）端到端：script / template 分片在运行时按文件合并计数', async (t) => {
  const { code } = await buildWithRspack({ mode: 'development' })
  await assertCounterRuntime(t, code, COUNTER)
})

test('rspack：未开启 devtool 时 swc-loader 丢弃 sourcemap，跳过插桩并给出警告', async () => {
  const { metas, warnings } = await buildWithRspack({ mode: 'development', devtool: false })
  assert.equal(metas[COUNTER], undefined)
  assert.ok(
    warnings.some((message) => message.includes('缺少 sourcemap')),
    warnings.join('\n'),
  )
})
