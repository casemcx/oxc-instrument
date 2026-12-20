import { loadCompiler, parseInvocation } from './compiler'
import { configureEmit } from './projects'
import { collectOutputs } from './outputs'
import { mergeManifest } from './manifest'

function install(manifest: string) {
  const ts = loadCompiler(process.argv[1])
  if (!ts) return
  const invocation = parseInvocation(ts, process.argv.slice(2))
  if (!invocation) return
  const emit = configureEmit(ts, invocation, manifest)
  if (!emit) return

  process.argv.push('--listEmittedFiles')
  collectOutputs(emit.showList, (files) => mergeManifest(manifest, files))
}

try {
  const manifest = process.env.FCOV_FILES_MANIFEST
  if (manifest) install(manifest)
} catch (error) {
  console.warn('[fcov] Cannot preload compiler hook:', error)
}
