import assert from 'node:assert/strict'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  assertExternalSourceMap,
  assertInlineSourceMap,
  assertManifestEquals,
  assertNoManifest,
  assertNoSourceMap,
  cleanPaths,
  countHookRequires,
  envDumpSnippet,
  listFilesRecursive,
  parseEnvDump,
  paths,
  readManifest,
  resolvePrevSh,
  runShell,
  shellQuote,
  tscBin,
  vueTscBin,
  withTempWorkdir,
} from './helpers.mjs'

const prevSh = resolvePrevSh()
if (!prevSh) {
  throw new Error(
    '未找到 prev.sh（请通过 FCOV_PREV_SH=/abs/path/to/prev.sh 指定，或放置在 packages/prev-build/scripts/prev.sh）。仅跑基线请使用 pnpm --filter prev-build test:baseline',
  )
}

function manifestPathOf(workDir) {
  return path.join(workDir, '.fcov/nodejs/files.json')
}

async function runWithPrevSh(workDir, projectDir, buildCmd, extraEnv = {}) {
  const script = [
    `source ${shellQuote(prevSh)}`,
    envDumpSnippet(),
    `cd ${shellQuote(projectDir)}`,
    buildCmd,
  ].join('\n')
  const res = await runShell(script, { cwd: workDir, env: extraEnv })
  const env = parseEnvDump(res.stdout)
  return { ...res, env, manifestPath: manifestPathOf(workDir) }
}

// =============================================================================
// P0: 必须覆盖
// =============================================================================

test('P0: 普通 tsc（默认未开启 sourcemap）自动注入 sourcemap 并写入 files.json', async () => {
  const dist = path.join(paths.nodejs, 'dist')
  cleanPaths([dist])
  // 独立 test.sh 可能已在应用内留下清单；大仓编译不应创建或改写它。
  const localManifest = manifestPathOf(paths.nodejs)
  const localState = () => statSync(localManifest, { bigint: true, throwIfNoEntry: false })
  const before = localState()

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, shellQuote(tscBin))
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.equal(res.env.FCOV_FILES_MANIFEST, res.manifestPath)
    assert.equal(countHookRequires(res.env.NODE_OPTIONS), 1)
    assert.doesNotMatch(res.stdout, /^TSFILE:/m, '不应向业务日志输出额外的产物列表')

    const outJs = path.join(dist, 'index.js')
    assertExternalSourceMap(outJs)
    assertManifestEquals(readManifest(res.manifestPath), [outJs], res.manifestPath)
    assert.deepEqual(localState(), before, '不应写偏到子目录')
  })
})

test('P0: tsc -p tsconfig.build.json 指定配置文件', async () => {
  const dist = path.join(paths.nodejs, 'dist-build')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(
      workDir,
      paths.nodejs,
      `${shellQuote(tscBin)} -p tsconfig.build.json`,
    )
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const outJs = path.join(dist, 'index.js')
    assertExternalSourceMap(outJs)
    assertManifestEquals(readManifest(res.manifestPath), [outJs], res.manifestPath)
  })
})

test('P0: tsc -b 多 project references 全量注入 sourcemap 并记录产物', async () => {
  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.references, `${shellQuote(tscBin)} -b`)
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const sharedJs = path.join(sharedDist, 'index.js')
    const serverJs = path.join(serverDist, 'index.js')
    assertExternalSourceMap(sharedJs)
    assertExternalSourceMap(serverJs)
    assertManifestEquals(readManifest(res.manifestPath), [sharedJs, serverJs], res.manifestPath)
  })
})

test('P0: 混合项目引用 tsc -b（shared 内联、server 外部）均入清单且不报 TS5053', async () => {
  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.inline.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.mixed.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(
      workDir,
      paths.references,
      `${shellQuote(tscBin)} -b tsconfig.mixed.json`,
    )
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /TS5053/)

    const sharedJs = path.join(sharedDist, 'index.js')
    const serverJs = path.join(serverDist, 'index.js')
    assertInlineSourceMap(sharedJs)
    assertExternalSourceMap(serverJs)
    assertManifestEquals(readManifest(res.manifestPath), [sharedJs, serverJs], res.manifestPath)
  })
})

test('P0: tsc 与 vue-tsc(type-check + Vite) 并行执行不误收集 Vite 产物', async () => {
  const serverDist = path.join(paths.appServer, 'dist')
  const vueDist = path.join(paths.appVue, 'dist')
  cleanPaths([serverDist, vueDist])

  await withTempWorkdir(async (workDir) => {
    const script = [
      `source ${shellQuote(prevSh)}`,
      `(cd ${shellQuote(paths.appServer)} && ${shellQuote(tscBin)}) &`,
      `PID1=$!`,
      `(cd ${shellQuote(paths.appVue)} && pnpm build) &`,
      `PID2=$!`,
      `wait $PID1`,
      `wait $PID2`,
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const manifestPath = manifestPathOf(workDir)
    const serverJs = path.join(serverDist, 'index.js')
    const viteJsFiles = listFilesRecursive(path.join(vueDist, 'assets')).filter((f) =>
      f.endsWith('.js'),
    )
    assert.ok(viteJsFiles.length > 0, 'Vite 应产出 assets/*.js')
    assertExternalSourceMap(serverJs)
    assertManifestEquals(readManifest(manifestPath), [serverJs], manifestPath)
  })
})

test('P0: tsc 与 vue-tsc(实际输出 JS) 并行编译均进入清单并生成 sourcemap', async () => {
  const serverDist = path.join(paths.appServer, 'dist')
  const vueEmitDist = path.join(paths.vueEmit, 'dist')
  cleanPaths([serverDist, vueEmitDist])

  await withTempWorkdir(async (workDir) => {
    const script = [
      `source ${shellQuote(prevSh)}`,
      `(cd ${shellQuote(paths.appServer)} && ${shellQuote(tscBin)}) &`,
      `PID1=$!`,
      `(cd ${shellQuote(paths.vueEmit)} && ${shellQuote(vueTscBin)} -p tsconfig.json) &`,
      `PID2=$!`,
      `wait $PID1`,
      `wait $PID2`,
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const manifestPath = manifestPathOf(workDir)
    const serverJs = path.join(serverDist, 'index.js')
    const helperJs = path.join(vueEmitDist, 'helper.js')
    const counterJs = path.join(vueEmitDist, 'Counter.vue.js')
    assertExternalSourceMap(serverJs)
    assertExternalSourceMap(helperJs)
    assertExternalSourceMap(counterJs)
    assertManifestEquals(readManifest(manifestPath), [serverJs, helperJs, counterJs], manifestPath)
  })
})

test('P0: 多个 tsc 并行编译，清单不相互覆盖', async () => {
  const dists = [
    path.join(paths.appsServer1, 'dist'),
    path.join(paths.appsServer2, 'dist'),
    path.join(paths.nodejs, 'dist'),
  ]
  cleanPaths(dists)

  await withTempWorkdir(async (workDir) => {
    const script = [
      `source ${shellQuote(prevSh)}`,
      `(cd ${shellQuote(paths.appsServer1)} && ${shellQuote(tscBin)}) &`,
      `P1=$!`,
      `(cd ${shellQuote(paths.appsServer2)} && ${shellQuote(tscBin)}) &`,
      `P2=$!`,
      `(cd ${shellQuote(paths.nodejs)} && ${shellQuote(tscBin)}) &`,
      `P3=$!`,
      `wait $P1`,
      `wait $P2`,
      `wait $P3`,
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const manifestPath = manifestPathOf(workDir)
    const expected = dists.map((d) => path.join(d, 'index.js'))
    for (const file of expected) {
      assertExternalSourceMap(file)
    }
    assertManifestEquals(readManifest(manifestPath), expected, manifestPath)
  })
})

test('P0: 单次 source 串行编译 server1 → server2 → server1 追加去重', async () => {
  const server1Dist = path.join(paths.appsServer1, 'dist')
  const server2Dist = path.join(paths.appsServer2, 'dist')
  cleanPaths([server1Dist, server2Dist])

  await withTempWorkdir(async (workDir) => {
    const script = [
      `source ${shellQuote(prevSh)}`,
      `(cd ${shellQuote(paths.appsServer1)} && ${shellQuote(tscBin)})`,
      `(cd ${shellQuote(paths.appsServer2)} && ${shellQuote(tscBin)})`,
      `(cd ${shellQuote(paths.appsServer1)} && ${shellQuote(tscBin)})`,
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const manifestPath = manifestPathOf(workDir)
    const server1Js = path.join(server1Dist, 'index.js')
    const server2Js = path.join(server2Dist, 'index.js')
    assertExternalSourceMap(server1Js)
    assertExternalSourceMap(server2Js)
    assertManifestEquals(readManifest(manifestPath), [server1Js, server2Js], manifestPath)
  })
})

test('P0: tsc --noEmit 不生成清单', async () => {
  const dist = path.join(paths.nodejs, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, `${shellQuote(tscBin)} --noEmit`)
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoManifest(res.manifestPath)
  })
})

test('P0: 增量编译连续构建两次，清单保持完整', async () => {
  const dir = paths.fixtures.incremental
  const dist = path.join(dir, 'dist')
  const buildInfo = path.join(dir, '.tsbuildinfo')
  cleanPaths([dist, buildInfo])

  await withTempWorkdir(async (workDir) => {
    const first = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(first.code, 0, first.stderr || first.stdout)

    const fileA = path.join(dist, 'a.js')
    const fileB = path.join(dist, 'b.js')
    assertExternalSourceMap(fileA)
    assertExternalSourceMap(fileB)
    assertManifestEquals(readManifest(first.manifestPath), [fileA, fileB], first.manifestPath)

    // 第二次构建不清理 dist/.tsbuildinfo，并重新 source prev.sh 清空旧清单
    const second = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(second.code, 0, second.stderr || second.stdout)
    assertExternalSourceMap(fileA)
    assertExternalSourceMap(fileB)
    assertManifestEquals(readManifest(second.manifestPath), [fileA, fileB], second.manifestPath)
  })
})

test('P0: tsc -b 增量连续构建两次，清单保持完整', async () => {
  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  await withTempWorkdir(async (workDir) => {
    const first = await runWithPrevSh(workDir, paths.references, `${shellQuote(tscBin)} -b`)
    assert.equal(first.code, 0, first.stderr || first.stdout)

    const sharedJs = path.join(sharedDist, 'index.js')
    const serverJs = path.join(serverDist, 'index.js')
    assertManifestEquals(readManifest(first.manifestPath), [sharedJs, serverJs], first.manifestPath)

    const second = await runWithPrevSh(workDir, paths.references, `${shellQuote(tscBin)} -b`)
    assert.equal(second.code, 0, second.stderr || second.stdout)
    assertExternalSourceMap(sharedJs)
    assertExternalSourceMap(serverJs)
    assertManifestEquals(readManifest(second.manifestPath), [sharedJs, serverJs], second.manifestPath)
  })
})

test('P0: 编译失败时，broken.js 存在且不生成清单', async () => {
  const dir = paths.fixtures.compileError
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.notEqual(res.code, 0, '预期编译失败返回非零退出码')
    assert.ok(existsSync(path.join(dist, 'broken.js')), 'noEmitOnError: false 时应仍输出 broken.js')
    assertNoManifest(res.manifestPath)
  })
})

// =============================================================================
// P1: 兼容性覆盖
// =============================================================================

test('P1: 并行运行正常项目与 compile-error，分别校验退出码且清单仅含成功产物', async () => {
  const okDist = path.join(paths.nodejs, 'dist')
  const errDist = path.join(paths.fixtures.compileError, 'dist')
  cleanPaths([okDist, errDist])

  await withTempWorkdir(async (workDir) => {
    const script = [
      `source ${shellQuote(prevSh)}`,
      `(cd ${shellQuote(paths.nodejs)} && ${shellQuote(tscBin)}) &`,
      `P_OK=$!`,
      `(cd ${shellQuote(paths.fixtures.compileError)} && ${shellQuote(tscBin)}) &`,
      `P_ERR=$!`,
      `OK_CODE=0; wait $P_OK || OK_CODE=$?`,
      `ERR_CODE=0; wait $P_ERR || ERR_CODE=$?`,
      `printf '\\nOK_CODE=%s\\nERR_CODE=%s\\n' "$OK_CODE" "$ERR_CODE"`,
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const okCode = Number(res.stdout.match(/OK_CODE=(\d+)/)?.[1])
    const errCode = Number(res.stdout.match(/ERR_CODE=(\d+)/)?.[1])
    assert.equal(okCode, 0, `正常项目应编译成功:\n${res.stderr}\n${res.stdout}`)
    assert.notEqual(errCode, 0, 'compile-error 应返回非零退出码')

    const okJs = path.join(okDist, 'index.js')
    const brokenJs = path.join(errDist, 'broken.js')
    assert.ok(existsSync(brokenJs), 'noEmitOnError: false 时应仍输出 broken.js')
    assertExternalSourceMap(okJs)

    const manifestPath = manifestPathOf(workDir)
    assertManifestEquals(readManifest(manifestPath), [okJs], manifestPath)
  })
})

test('P1: inlineSourceMap: true 不触发 TS5053 且内联 sourcemap 有效', async () => {
  const dir = paths.fixtures.inlineSourcemap
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /TS5053/)

    const outJs = path.join(dist, 'index.js')
    assertInlineSourceMap(outJs)
    assertManifestEquals(readManifest(res.manifestPath), [outJs], res.manifestPath)
  })
})

test('P1: extends 多层继承配置（普通与 inlineSourceMap）', async () => {
  const dir = paths.fixtures.extendsChain
  const dist = path.join(dir, 'dist')
  const distInline = path.join(dir, 'dist-inline')
  cleanPaths([dist, distInline])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(res.code, 0, res.stderr || res.stdout)
    const outJs = path.join(dist, 'index.js')
    assertExternalSourceMap(outJs)
    assertManifestEquals(readManifest(res.manifestPath), [outJs], res.manifestPath)
  })

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(
      workDir,
      dir,
      `${shellQuote(tscBin)} -p tsconfig.inline.json`,
    )
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /TS5053/)
    const outJs = path.join(distInline, 'index.js')
    assertInlineSourceMap(outJs)
    assertManifestEquals(readManifest(res.manifestPath), [outJs], res.manifestPath)
  })
})

test('P1: emitDeclarationOnly: true 不生成 JS 且不生成清单', async () => {
  const dir = paths.fixtures.declarationOnly
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.ok(existsSync(path.join(dist, 'index.d.ts')))
    assert.ok(!existsSync(path.join(dist, 'index.js')))
    assertNoManifest(res.manifestPath)
  })
})

test('P1: .mts 与 .cts 分别输出 .mjs 与 .cjs 并生成 sourcemap 与清单', async () => {
  const dir = paths.fixtures.moduleExtensions
  const dist = path.join(dir, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, dir, shellQuote(tscBin))
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const outMjs = path.join(dist, 'esm.mjs')
    const outCjs = path.join(dist, 'cjs.cjs')
    assertExternalSourceMap(outMjs)
    assertExternalSourceMap(outCjs)
    assertManifestEquals(readManifest(res.manifestPath), [outMjs, outCjs], res.manifestPath)
  })
})

test('P1: --sourceMap false 不被覆盖，--help、--showConfig、-b --dry 不写清单', async () => {
  const dist = path.join(paths.nodejs, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, `${shellQuote(tscBin)} --sourceMap false`)
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoSourceMap(path.join(dist, 'index.js'))
    assertNoManifest(res.manifestPath)
  })

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, `${shellQuote(tscBin)} --help`)
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoManifest(res.manifestPath)
  })

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, `${shellQuote(tscBin)} --showConfig`)
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoManifest(res.manifestPath)
  })

  const sharedDist = path.join(paths.references, 'shared/dist')
  const serverDist = path.join(paths.references, 'server/dist')
  const sharedInfo = path.join(paths.references, 'shared/tsconfig.tsbuildinfo')
  const serverInfo = path.join(paths.references, 'server/tsconfig.tsbuildinfo')
  cleanPaths([sharedDist, serverDist, sharedInfo, serverInfo])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.references, `${shellQuote(tscBin)} -b --dry`)
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assertNoManifest(res.manifestPath)
    assert.ok(!existsSync(path.join(sharedDist, 'index.js')))
    assert.ok(!existsSync(path.join(serverDist, 'index.js')))
  })
})

test('P1: 中文和空格路径下保留业务显式要求的 --listEmittedFiles 输出', async () => {
  await withTempWorkdir(async (dir) => {
    const root = path.join(dir, '构建 目录')
    mkdirSync(root)
    const dist = path.join(root, '输出 目录')
    const res = await runWithPrevSh(
      root,
      paths.nodejs,
      `${shellQuote(tscBin)} --listEmittedFiles --outDir ${shellQuote(dist)}`,
    )
    assert.equal(res.code, 0, res.stderr || res.stdout)
    const js = path.join(dist, 'index.js')
    assert.ok(res.stdout.includes(`TSFILE: ${js}`))
    assertExternalSourceMap(js)
    assertManifestEquals(readManifest(res.manifestPath), [js], res.manifestPath)
  })
})

test('P1: 已存在 NODE_OPTIONS 时保留原参数并追加 hook', async () => {
  const dist = path.join(paths.nodejs, 'dist')
  cleanPaths([dist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.nodejs, shellQuote(tscBin), {
      NODE_OPTIONS: '--max-old-space-size=2048',
    })
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.match(res.env.NODE_OPTIONS, /--max-old-space-size=2048/)
    assert.equal(countHookRequires(res.env.NODE_OPTIONS), 1)
    assertExternalSourceMap(path.join(dist, 'index.js'))
    assertManifestEquals(readManifest(res.manifestPath), [path.join(dist, 'index.js')], res.manifestPath)
  })
})

test('P1: 纯 JS 与 Vite 等非目标编译器不受影响且不生成清单', async () => {
  const plainDist = path.join(paths.fixtures.plainJs, 'dist')
  const vueDist = path.join(paths.appVue, 'dist')
  cleanPaths([plainDist, vueDist])

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.fixtures.plainJs, 'node build.mjs')
    assert.equal(res.code, 0, res.stderr || res.stdout)
    assert.ok(existsSync(path.join(plainDist, 'index.js')))
    assertNoManifest(res.manifestPath)
  })

  await withTempWorkdir(async (workDir) => {
    const res = await runWithPrevSh(workDir, paths.appVue, 'pnpm build-only')
    assert.equal(res.code, 0, res.stderr || res.stdout)
    const viteJsFiles = listFilesRecursive(path.join(vueDist, 'assets')).filter((f) =>
      f.endsWith('.js'),
    )
    assert.ok(viteJsFiles.length > 0)
    assertNoManifest(res.manifestPath)
  })
})

test('P1: 重复执行 source prev.sh 会清理旧清单并去重 NODE_OPTIONS 参数', async () => {
  await withTempWorkdir(async (workDir) => {
    const manifestPath = manifestPathOf(workDir)
    mkdirSync(path.dirname(manifestPath), { recursive: true })
    writeFileSync(manifestPath, JSON.stringify(['/stale/output.js']), 'utf8')

    const script = [
      `export NODE_OPTIONS='--max-old-space-size=1024'`,
      `source ${shellQuote(prevSh)}`,
      `source ${shellQuote(prevSh)}`,
      envDumpSnippet(),
    ].join('\n')
    const res = await runShell(script, { cwd: workDir })
    assert.equal(res.code, 0, res.stderr || res.stdout)

    const env = parseEnvDump(res.stdout)
    assert.equal(env.FCOV_FILES_MANIFEST, manifestPath)
    assert.match(env.NODE_OPTIONS, /--max-old-space-size=1024/)
    assert.equal(countHookRequires(env.NODE_OPTIONS), 1, `NODE_OPTIONS 不应重复注入: ${env.NODE_OPTIONS}`)
    assertNoManifest(manifestPath)
  })
})
