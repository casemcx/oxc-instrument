import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { build, createServer } from 'vite'
import { oxcInstrumentVite as oxcInstrument } from '../dist/vite.js'

function writeFixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'oxc-vite-'))
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

test('Vite build：TS 模块插桩后可执行并写入 __coverage__', async () => {
  const root = writeFixture({
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': `export function pick(n: number) {\n  if (n > 0) return 'pos'\n  return 'neg'\n}\npick(1)\n`,
  })
  try {
    await build({
      root,
      logLevel: 'silent',
      configFile: false,
      plugins: [oxcInstrument()],
      build: {
        write: true,
        minify: false,
        lib: { entry: path.join(root, 'src/main.ts'), formats: ['es'], fileName: 'main' },
        outDir: 'dist',
      },
    })
    const emitted = readdirSync(path.join(root, 'dist')).find((name) => /\.[cm]?js$/.test(name))
    assert.ok(emitted, `未找到构建产物：${readdirSync(path.join(root, 'dist')).join(',')}`)
    const outFile = path.join(root, 'dist', emitted)
    const code = readFileSync(outFile, 'utf8')
    assert.match(code, /__coverage__/)
    const mod = (await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)) as {
      pick: (n: number) => string
    }
    assert.equal(mod.pick(-1), 'neg')
    const coverage = (
      globalThis as { __coverage__?: Record<string, { path: string; f: Record<string, number> }> }
    ).__coverage__
    const file = Object.values(coverage ?? {}).find((item) => item.path.endsWith('main.ts'))
    assert.ok(file, '应生成 main.ts 的覆盖率')
    assert.ok(Object.values(file.f).some((count) => count > 0))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Vite Vue：script 与 template 计数点映射回 .vue 源码', async () => {
  const vueSource = `<script setup lang="ts">
const n = 1
function label() {
  return n > 0 ? 'pos' : 'neg'
}
</script>

<template>
  <button @click="label">{{ n > 0 ? 'yes' : 'no' }}</button>
</template>
`
  const root = writeFixture({
    'src/Counter.vue': vueSource,
    'src/main.ts': `import { createApp } from 'vue'\nimport Counter from './Counter.vue'\ncreateApp(Counter)\n`,
  })
  const metas: { path: string; statementMap: Record<string, { start: { line: number } }> }[] = []
  try {
    await build({
      root,
      logLevel: 'silent',
      configFile: false,
      plugins: [
        vue(),
        oxcInstrument({
          onInstrumented(meta) {
            metas.push(JSON.parse(meta))
          },
        }),
      ],
      build: {
        write: false,
        minify: false,
        sourcemap: true,
        lib: { entry: path.join(root, 'src/Counter.vue'), formats: ['es'], fileName: 'counter' },
        rollupOptions: { external: ['vue'] },
      },
    })
    const vueMetas = metas.filter((meta) => meta.path.includes('Counter.vue'))
    assert.ok(vueMetas.length > 0, '应收集到 Counter.vue 的元信息')
    const lines = vueMetas.flatMap((meta) =>
      Object.values(meta.statementMap).map((range) => range.start.line),
    )
    assert.ok(
      lines.some((line) => line >= 2 && line <= 5),
      `script 计数点应落在 .vue 源码行，实际：${lines.join(',')}`,
    )
    assert.ok(
      lines.some((line) => line >= 9),
      `template 计数点应落在 .vue 模板行，实际：${lines.join(',')}`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('enabled: false 时不插桩', async () => {
  const root = writeFixture({
    'src/main.ts': 'export const n = 1\n',
  })
  try {
    const result = await build({
      root,
      logLevel: 'silent',
      configFile: false,
      plugins: [oxcInstrument({ enabled: false })],
      build: {
        write: false,
        minify: false,
        lib: { entry: path.join(root, 'src/main.ts'), formats: ['es'], fileName: 'main' },
      },
    })
    const output = Array.isArray(result) ? result[0]! : result
    const chunk = output.output.find((item) => item.type === 'chunk')
    assert.ok(chunk && chunk.type === 'chunk')
    assert.doesNotMatch(chunk.code, /__coverage__/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dev server：转换 TS 模块时完成插桩', async () => {
  const root = writeFixture({
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': 'export const double = (n: number) => n * 2\n',
  })
  const server = await createServer({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [oxcInstrument()],
    server: { middlewareMode: true, hmr: false },
  })
  try {
    const result = await server.transformRequest('/src/main.ts')
    assert.ok(result)
    assert.match(result.code, /__coverage__/)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
