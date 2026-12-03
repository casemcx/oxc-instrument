import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { instrument } from '@oxc-instrument/instrument'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
export const sourceFile = path.join(projectRoot, 'src/index.js')

export function instrumentSingleFile(outDir = 'dist-cov') {
  const source = readFileSync(sourceFile, 'utf8')
  const output = instrument(source, sourceFile)

  const absOutDir = path.join(projectRoot, outDir)
  mkdirSync(absOutDir, { recursive: true })
  writeFileSync(
    path.join(absOutDir, 'index.js'),
    `${output.code}\n//# sourceMappingURL=index.js.map\n`,
  )
  writeFileSync(path.join(absOutDir, 'index.js.map'), output.map)
  writeFileSync(path.join(absOutDir, 'meta.json'), output.meta)

  return { outDir: absOutDir, output }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const { outDir, output } = instrumentSingleFile()
  console.log(
    `instrumented ${sourceFile} -> ${path.join(outDir, 'index.js')} (${output.coverageVar})`,
  )
}
