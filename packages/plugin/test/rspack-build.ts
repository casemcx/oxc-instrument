import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { rspack, type Configuration, type Stats } from '@rspack/core'
import { VueLoaderPlugin } from 'vue-loader'
import coverage from '../src/rspack.ts'
import { collector } from './helpers.ts'

export const root = path.join(import.meta.dirname, 'fixtures/basic')
export const COUNTER = path.join(root, 'src/Counter.vue')

/**
 * 用 rspack + vue-loader + builtin:swc-loader 打包 `<script setup lang="ts">` 的 Counter.vue。
 * vue-loader 按文件缓存 SFC 描述符，development / production 构建不能在同一进程中混用，因此分成两个测试文件。
 */
export async function buildWithRspack(config: Configuration) {
  const { metas, onInstrumented } = collector()
  const out = mkdtempSync(path.join(tmpdir(), 'oxc-rspack-'))
  const compiler = rspack({
    context: root,
    // builtin:swc-loader 运行在 Rust 侧，只有开启 devtool 时才会保留 sourcemap
    devtool: 'hidden-source-map',
    entry: COUNTER,
    output: { path: out, filename: 'counter.mjs', module: true, library: { type: 'module' } },
    optimization: { minimize: false },
    externalsType: 'module',
    externals: { vue: 'vue', 'oxc-instrument-traffic/browser': 'oxc-instrument-traffic/browser' },
    module: {
      rules: [
        {
          test: /\.vue$/,
          loader: 'vue-loader',
          options: { experimentalInlineMatchResource: true },
        },
        {
          test: /\.ts$/,
          loader: 'builtin:swc-loader',
          options: { jsc: { parser: { syntax: 'typescript' } } },
          type: 'javascript/auto',
        },
      ],
    },
    plugins: [new VueLoaderPlugin() as never, coverage({ onInstrumented })],
    ...config,
  })
  try {
    const stats = await new Promise<Stats>((resolve, reject) =>
      compiler.run((err, result) => (err ? reject(err) : resolve(result!))),
    )
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }))
    const warnings = stats.toJson({ all: false, warnings: true }).warnings ?? []
    return {
      metas,
      warnings: warnings.map((w) => w.message),
      code: readFileSync(path.join(out, 'counter.mjs'), 'utf8'),
    }
  } finally {
    await new Promise((resolve) => compiler.close(resolve))
    rmSync(out, { recursive: true, force: true })
  }
}
