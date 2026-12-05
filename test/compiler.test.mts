import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { buildProject, buildProjectAsync, compile } from '../dist/index.js'

const CLI_PATH = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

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

test('单次解析 compile：TS 转 ESM、去掉类型、改写扩展名、按 target 降级', () => {
  const { code, map, meta, coverageVar } = compile(TS_SOURCE, '/src/a.ts', {
    target: 'es2019',
    rewriteRelativeImportExtensions: true,
  })
  assert.doesNotMatch(code, /interface|: number|import type/)
  assert.match(code, /from "\.\/helper\.js"/)
  assert.match(code, /Kind\[Kind\["A"\] = 0\] = "A"/)
  assert.doesNotMatch(code, /\?\.|\?\?/)
  assert.equal(map, undefined)
  assert.equal(meta, undefined)
  assert.equal(coverageVar, undefined)
})

test('单次解析 compile + AST 插桩：sourcemap 直接映射回原始 TS 源码且产物可执行', () => {
  const { code, map, meta, coverageVar } = compile(TS_SOURCE, '/src/a.ts', {
    instrument: {},
    sourceMap: true,
  })
  assert.match(code, /cov_\w+\.s\[\d+\]\+\+/)
  assert.ok(coverageVar?.startsWith('cov_'))
  assert.ok(meta)
  assert.equal(JSON.parse(meta).path, '/src/a.ts')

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

  const runCode = compile(
    `const enum Mode { On = 1 }
function run(flag: boolean): number { return flag ? Mode.On : 0 }
run(true) + run(false)`,
    '/src/run.ts',
    { instrument: {} },
  ).code
  assert.equal(vm.runInContext(runCode, vm.createContext({})), 1)
})

test('buildProject / buildProjectAsync：纯 Rust 多核并行编译、paths 别名解析与本地 runtime 运行验证', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxc-compiler-napi-'))
  try {
    const writeFiles = (files: Record<string, string>) => {
      for (const [name, content] of Object.entries(files)) {
        const full = path.join(dir, name)
        mkdirSync(path.dirname(full), { recursive: true })
        writeFileSync(full, content)
      }
    }

    writeFiles({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          module: 'ESNext',
          paths: { '@/*': ['./src/*'] },
          sourceMap: true,
        },
        include: ['src'],
      }),
      'src/rt.ts': `export const hits: string[] = []
export function register(meta: { path: string }) {
  return {
    s: (id: number) => { hits.push(meta.path + ':s:' + id) },
    f: (id: number) => { hits.push(meta.path + ':f:' + id) },
    b: (id: number, br: number) => { hits.push(meta.path + ':b:' + id + ':' + br) },
  }
}
`,
      'src/math.ts': 'export const add = (a: number, b: number) => a + b\n',
      'src/utils/index.ts': "export { twice } from './twice'\n",
      'src/utils/twice.ts': 'export const twice = (n: number) => n * 2\n',
      'src/app.ts': `import { add } from '@/math'
import { twice } from './utils'
export function compute(x: number): number {
  return x > 0 ? twice(add(x, 1)) : 0
}
`,
      'src/skip.ts': 'export const skipped = true\n',
      'src/data.json': '{"ok":true}\n',
    })

    // 1. 同步多核并行构建
    const syncRes = buildProject({
      cwd: dir,
      outDir: 'out-sync',
      instrumentExclude: ['src/skip.ts'],
      instrument: { runtime: './src/rt.ts' },
      metaOut: 'out-sync/meta.json',
    })
    assert.deepEqual(syncRes.errors, [])
    assert.equal(syncRes.compiled.length, 6)
    // rt.ts 自动排除 + skip.ts 显式排除 -> 4 个文件插桩
    assert.equal(syncRes.instrumented.length, 4)
    assert.equal(syncRes.copied.length, 1)
    assert.equal(Object.keys(syncRes.metaMap).length, 4)
    assert.ok(existsSync(path.join(dir, 'out-sync/meta.json')))
    assert.ok(existsSync(path.join(dir, 'out-sync/app.js.map')))
    assert.ok(existsSync(path.join(dir, 'out-sync/data.json')))

    const appCode = readFileSync(path.join(dir, 'out-sync/app.js'), 'utf8')
    assert.match(appCode, /from "\.\/math\.js"/)
    assert.match(appCode, /from "\.\/utils\/index\.js"/)
    assert.match(appCode, /from "\.\/rt\.js"/)

    // 真实导入 ESM 产物运行，验证 runtime 回调触发
    const rt = (await import(pathToFileURL(path.join(dir, 'out-sync/rt.js')).href)) as {
      hits: string[]
    }
    const app = (await import(pathToFileURL(path.join(dir, 'out-sync/app.js')).href)) as {
      compute: (x: number) => number
    }
    assert.equal(app.compute(3), 8)
    assert.ok(rt.hits.some((h) => h.includes('app.ts:f:0')))
    assert.ok(rt.hits.some((h) => h.includes('math.ts:f:0')))

    // 2. 异步构建接口验证
    const asyncRes = await buildProjectAsync({
      cwd: dir,
      outDir: 'out-async',
      sourceMap: 'inline',
      instrumentEnabled: false,
    })
    assert.deepEqual(asyncRes.errors, [])
    assert.equal(asyncRes.compiled.length, 6)
    assert.equal(asyncRes.instrumented.length, 0)
    const asyncApp = readFileSync(path.join(dir, 'out-async/app.js'), 'utf8')
    assert.match(asyncApp, /sourceMappingURL=data:application\/json;charset=utf-8;base64,/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI：oxc-instrument-compiler 支持 build / compile / instrument / 帮助与错误处理', () => {
  const versionOut = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' })
  assert.match(versionOut, /^oxc-instrument-compiler \d+\.\d+\.\d+/)

  const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' })
  assert.match(helpOut, /\bbuild\b/)
  assert.match(helpOut, /\binstrument\b/)
  assert.match(helpOut, /\bcompile\b/)

  const dir = mkdtempSync(path.join(tmpdir(), 'oxc-compiler-cli-'))
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true })
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', sourceMap: true },
        include: ['src'],
      }),
    )
    const srcFile = path.join(dir, 'src/demo.ts')
    writeFileSync(srcFile, 'export const double = (n: number): number => (n > 0 ? n * 2 : 0)\n')
    writeFileSync(path.join(dir, 'src/skip.ts'), 'export const skip = 1\n')

    // 1. build 子命令（带 --instrument-exclude 与 --meta-out）
    const buildOut = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        'build',
        '--cwd',
        dir,
        '-o',
        'dist-cli',
        '--instrument-exclude',
        'src/skip.ts',
        '--meta-out',
        'dist-cli/meta.json',
      ],
      { encoding: 'utf8' },
    )
    assert.match(buildOut, /编译 2 个文件（插桩 1）/)
    assert.ok(existsSync(path.join(dir, 'dist-cli/demo.js')))
    assert.ok(existsSync(path.join(dir, 'dist-cli/meta.json')))
    assert.match(readFileSync(path.join(dir, 'dist-cli/demo.js'), 'utf8'), /cov_\w+\.s\[\d+\]\+\+/)
    assert.doesNotMatch(readFileSync(path.join(dir, 'dist-cli/skip.js'), 'utf8'), /cov_\w+/)

    // 2. 省略 build 子命令时默认走 build
    execFileSync(
      process.execPath,
      [CLI_PATH, '--cwd', dir, '--out-dir', 'dist-plain', '--no-instrument', '--sourcemap', 'none'],
      { encoding: 'utf8' },
    )
    const plainCode = readFileSync(path.join(dir, 'dist-plain/demo.js'), 'utf8')
    assert.doesNotMatch(plainCode, /cov_\w+/)
    assert.ok(!existsSync(path.join(dir, 'dist-plain/demo.js.map')))

    // 3. compile 子命令输出到 stdout
    const stdoutCode = execFileSync(process.execPath, [CLI_PATH, 'compile', srcFile], {
      encoding: 'utf8',
    })
    assert.match(stdoutCode, /cov_\w+\.s\[\d+\]\+\+/)
    assert.doesNotMatch(stdoutCode, /: number/)

    // 4. compile 子命令写文件、sourcemap 与 meta
    const outJs = path.join(dir, 'single/demo.js')
    const outMap = path.join(dir, 'single/demo.js.map')
    const outMeta = path.join(dir, 'single/demo.meta.json')
    execFileSync(process.execPath, [
      CLI_PATH,
      'compile',
      srcFile,
      '-o',
      outJs,
      '--map-out',
      outMap,
      '--meta-out',
      outMeta,
    ])
    assert.ok(existsSync(outJs))
    assert.ok(existsSync(outMap))
    assert.equal(JSON.parse(readFileSync(outMeta, 'utf8')).path, srcFile)

    // 5. instrument 子命令单文件源码级插桩（保留 TS 类型）
    const insOut = execFileSync(process.execPath, [CLI_PATH, 'instrument', srcFile], {
      encoding: 'utf8',
    })
    assert.match(insOut, /cov_\w+\.s\[\d+\]\+\+/)
    assert.match(insOut, /: number/)

    // 6. 未知子命令与缺参返回非零退出码
    const unknown = spawnSync(process.execPath, [CLI_PATH, 'unknown'], { encoding: 'utf8' })
    assert.notEqual(unknown.status, 0)
    assert.match(unknown.stderr, /unrecognized subcommand 'unknown'/)

    const missingFile = spawnSync(process.execPath, [CLI_PATH, 'compile'], { encoding: 'utf8' })
    assert.notEqual(missingFile.status, 0)
    assert.match(missingFile.stderr, /<FILE>/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
