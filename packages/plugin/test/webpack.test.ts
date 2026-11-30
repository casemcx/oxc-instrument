import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { VueLoaderPlugin } from 'vue-loader'
import webpack, { type Configuration } from 'webpack'
import type { CoverageOptions } from '../src/index.ts'
import coverage from '../src/webpack.ts'
import { assertCounterMeta, assertCounterRuntime, collector, flatten } from './helpers.ts'

// webpack 下 vue-loader 不处理 TS，使用 JS 版本的同结构 fixture（行号与 basic/Counter.vue 一致）
const root = path.join(import.meta.dirname, 'fixtures/webpack')
const COUNTER = path.join(root, 'src/Counter.vue')

async function buildFixture(config: Configuration = {}, options: CoverageOptions = {}) {
  const { metas, onInstrumented } = collector()
  const out = mkdtempSync(path.join(tmpdir(), 'oxc-webpack-'))
  const compiler = webpack({
    context: root,
    mode: 'development',
    // 不开启 devtool：验证插件会为参与插桩的模块强制生成中间 sourcemap
    devtool: false,
    entry: COUNTER,
    output: { path: out, filename: 'counter.mjs', module: true, library: { type: 'module' } },
    experiments: { outputModule: true },
    externalsType: 'module',
    externals: { vue: 'vue', 'oxc-instrument-traffic/browser': 'oxc-instrument-traffic/browser' },
    module: { rules: [{ test: /\.vue$/, loader: 'vue-loader' }] },
    plugins: [new VueLoaderPlugin(), coverage({ ...options, onInstrumented })],
    ...config,
  })
  try {
    const stats = await new Promise<webpack.Stats>((resolve, reject) =>
      compiler.run((err, result) => (err ? reject(err) : resolve(result!))),
    )
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }))
    return { metas, code: readFileSync(path.join(out, 'counter.mjs'), 'utf8') }
  } finally {
    await new Promise((resolve) => compiler.close(resolve))
    rmSync(out, { recursive: true, force: true })
  }
}

test('webpack：script / template 子模块分别插桩并映射回 .vue 源码', async () => {
  const { metas, code } = await buildFixture()
  const parts = metas[COUNTER]!
  assert.deepEqual(parts.map((meta) => meta.part).sort(), ['script', 'template'])
  assertCounterMeta(flatten(parts))
  // vue-loader pitcher 内联 loader 与 post 规则不应导致重复插桩
  assert.equal(code.match(/const cov_\w+ = /g)?.length, 2)
})

test('webpack：enabled: false 时不插桩', async () => {
  const { metas, code } = await buildFixture({}, { enabled: false })
  assert.deepEqual(metas, {})
  assert.doesNotMatch(code, /__oxc_cov_register/)
})

test('webpack 端到端：script / template 分片在运行时按文件合并计数', async (t) => {
  const { code } = await buildFixture()
  await assertCounterRuntime(t, code, COUNTER)
})
