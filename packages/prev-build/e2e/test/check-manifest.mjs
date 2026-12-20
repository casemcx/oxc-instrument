import assert from 'node:assert/strict'
import path from 'node:path'
import {
  assertExternalSourceMap,
  assertManifestEquals,
  assertNoManifest,
  readManifest,
} from './helpers.mjs'

const file = path.resolve('.fcov/nodejs/files.json')
assert.equal(process.env.FCOV_FILES_MANIFEST, file, '清单必须位于本次测试的应用目录')
const expected = process.argv.slice(2)
if (expected.length === 0) {
  assertNoManifest(file)
  console.log('通过：未生成 JS 采集清单')
} else {
  const manifest = readManifest(file)
  assertManifestEquals(manifest, expected, file)
  manifest.forEach(assertExternalSourceMap)
  console.log(`通过：已验证 ${manifest.length} 个产物及其 sourcemap\n${file}`)
  console.log(JSON.stringify(manifest, null, 2))
}
