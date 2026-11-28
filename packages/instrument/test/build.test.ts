import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type BuildResult } from '../lib/build.ts'
import { matchGlob } from '../lib/glob.ts'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))

let dir: string
let result: BuildResult
const hookEvents: string[] = []

function writeFiles(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'oxc-instrument-build-'))
  writeFiles({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2020',
        module: 'NodeNext',
        rewriteRelativeImportExtensions: true,
        sourceMap: true,
        outDir: 'ignored-by-config',
      },
      include: ['src'],
    }),
    'oxc-instrument.config.ts': `export default {
  include: ['env.d.ts', 'src/**/*'],
  exclude: ['src/**/__tests__/*'],
  outDir: 'out',
  instrument: {
    exclude: ['src/plain.ts'],
    filter: (file: string, source: string) => !source.includes('@no-instrument'),
  },
  runtime: './src/custom-runtime.ts',
}
`,
    'env.d.ts': 'declare const VERSION: string\n',
    'src/custom-runtime.ts': `export const hits: string[] = []
export function register(meta: { path: string }) {
  return {
    s: (id: number) => { hits.push(meta.path + ':s:' + id) },
    f: (id: number) => { hits.push(meta.path + ':f:' + id) },
    b: (id: number, br: number) => { hits.push(meta.path + ':b:' + id + ':' + br) },
  }
}
`,
    'src/handler.ts': `import { label } from './plain.ts'
import { skipMe } from './skipped.ts'
type Sign = 'pos' | 'neg'
export function handle(n: number): string {
  const s: Sign = n > 0 ? 'pos' : 'neg'
  return label(s) + skipMe()
}
`,
    'src/plain.ts': 'export const label = (s: string): string => `[${s}]`\n',
    'src/skipped.ts': '// @no-instrument\nexport const skipMe = () => "!"\n',
    'src/data.json': '{ "ok": true }\n',
    'src/legacy.cts': 'module.exports = 1\n',
    'src/__tests__/handler.test.ts': 'throw new Error("should be excluded")\n',
  })

  result = await build({
    cwd: dir,
    hooks: {
      beforeCompile: ({ file }) => {
        hookEvents.push(`before:${path.basename(file)}`)
      },
      onInstrumented: ({ file }) => {
        hookEvents.push(`instrumented:${path.basename(file)}`)
      },
      onCompiled: ({ file, instrumented }) => {
        hookEvents.push(`compiled:${path.basename(file)}:${instrumented}`)
      },
      onBuildEnd: (res) => {
        hookEvents.push(`end:${res.compiled.length}`)
      },
    },
  })
})

after(() => rmSync(dir, { recursive: true, force: true }))

const rel = (files: string[]) => files.map((f) => path.relative(dir, f))

test('glob 匹配兼容 Node >= 16', () => {
  assert.equal(matchGlob('src/a/b.ts', 'src/**/*.ts'), true)
  assert.equal(matchGlob('src/a.ts', 'src/**/*.ts'), true)
  assert.equal(matchGlob('src/a.js', 'src/**/*.{ts,tsx}'), false)
  assert.equal(matchGlob('src/a.tsx', 'src/**/*.{ts,tsx}'), true)
  assert.equal(matchGlob('src/plain.ts', './src/plain.ts'), true)
})

test('构建产物、filter 动态过滤回调、metaMap 与生命周期 hooks 均正确生效', async () => {
  assert.deepEqual(result.errors, [])
  assert.equal(result.outDir, path.join(dir, 'out'))
  assert.deepEqual(rel(result.compiled), [
    'src/custom-runtime.ts',
    'src/handler.ts',
    'src/plain.ts',
    'src/skipped.ts',
  ])
  // custom-runtime.ts、plain.ts（exclude）、skipped.ts（filter 回调）均不插桩
  assert.deepEqual(rel(result.instrumented), ['src/handler.ts'])
  assert.deepEqual(rel(result.copied), ['src/data.json'])
  assert.ok(result.warnings.some((w) => w.includes('legacy.cts')))
  assert.ok(!existsSync(path.join(dir, 'out/__tests__')))

  const handlerPath = path.join(dir, 'src/handler.ts')
  assert.ok(result.metaMap[handlerPath])
  assert.equal(Object.keys(result.metaMap).length, 1)

  assert.ok(hookEvents.includes('before:handler.ts'))
  assert.ok(hookEvents.includes('instrumented:handler.ts'))
  assert.ok(hookEvents.includes('compiled:handler.ts:true'))
  assert.ok(hookEvents.includes('compiled:skipped.ts:false'))
  assert.ok(hookEvents.includes('end:4'))

  // 实际导入运行构建产物，验证自定义 runtime 回调被触发
  const rt = (await import(pathToFileURL(path.join(dir, 'out/custom-runtime.js')).href)) as {
    hits: string[]
  }
  const mod = (await import(pathToFileURL(path.join(dir, 'out/handler.js')).href)) as {
    handle: (n: number) => string
  }
  assert.equal(mod.handle(10), '[pos]!')
  assert.ok(rt.hits.some((h) => h.includes(':f:0')))
  assert.ok(rt.hits.some((h) => h.includes(':b:0:0')))
})

test('resolveImports：paths 别名、无扩展名、目录 index 改写为产物相对路径', async () => {
  const sub = path.join(dir, 'alias')
  mkdirSync(sub)
  const writeSub = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      const f = path.join(sub, name)
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, content)
    }
  }
  writeSub({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        paths: { '@/*': ['./src/*'] },
      },
      include: ['src'],
    }),
    'src/index.ts': `import { add } from '@/math'
import { twice } from './utils'
export const run = async () => {
  const { triple } = await import('./utils/triple')
  return [add(1, 2), twice(2), triple(2)]
}
`,
    'src/math.ts': 'export const add = (a: number, b: number) => a + b\n',
    'src/utils/index.ts': "export { twice } from './twice'\n",
    'src/utils/twice.ts': 'export const twice = (n: number) => n * 2\n',
    'src/utils/triple.ts': 'export const triple = (n: number) => n * 3\n',
  })

  const built = await build({ cwd: sub, config: { outDir: 'out' } })
  assert.deepEqual(built.errors, [])
  const index = readFileSync(path.join(sub, 'out/index.js'), 'utf8')
  assert.match(index, /from "\.\/math\.js"/)
  assert.match(index, /from "\.\/utils\/index\.js"/)
  assert.match(index, /import\("\.\/utils\/triple\.js"\)/)
})

test('CLI：读取配置文件编译并在出错时返回非 0 退出码', () => {
  const cli = path.join(PKG_ROOT, 'dist/cli.js')
  assert.ok(existsSync(cli), '请先执行 pnpm build 生成 dist/cli.js')

  const ok = spawnSync(process.execPath, [cli, 'build', '--cwd', dir], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /编译 4 个文件（插桩 1），复制 1 个文件 -> out/)

  writeFiles({ 'src/broken.ts': 'const = 1\n' })
  const bad = spawnSync(process.execPath, [cli, '--cwd', dir], { encoding: 'utf8' })
  rmSync(path.join(dir, 'src/broken.ts'))
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /src\/broken\.ts/)
})
