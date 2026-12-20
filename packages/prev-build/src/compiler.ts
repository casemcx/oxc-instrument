import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { CompilerOptions } from 'typescript'

export type Compiler = typeof import('typescript')

// NODE_OPTIONS 也会传给 pnpm、Vite 等进程。只在目标 CLI 内加载它自己的 TypeScript。
export function loadCompiler(entry?: string): Compiler | undefined {
  if (!entry || !/^(?:vue-tsc|_?tsc)(?:\.js)?$/.test(path.basename(entry))) return
  const file = realpathSync(entry)
  const cli = createRequire(file)
  if (/[\\/]typescript[\\/](?:bin[\\/]tsc|lib[\\/]_?tsc\.js)$/.test(file)) {
    return cli('../lib/typescript.js')
  }
  if (/[\\/]vue-tsc[\\/]bin[\\/]vue-tsc\.js$/.test(file)) return cli('typescript')
}

export interface Invocation {
  options: CompilerOptions
  projects?: string[]
  hasInputFiles: boolean
}

export function parseInvocation(ts: Compiler, args: string[]): Invocation | undefined {
  const command = /^(?:-b|--build)$/i.test(args[0])
    ? ts.parseBuildCommand(args.slice(1))
    : ts.parseCommandLine(args)
  const options = 'buildOptions' in command ? command.buildOptions : command.options
  const skip = [
    'help',
    'version',
    'all',
    'init',
    'showConfig',
    'watch',
    'clean',
    'dry',
    'listFilesOnly',
    'noEmit',
    'emitDeclarationOnly',
  ]
  if (command.errors.length || skip.some((key) => options[key])) return

  return {
    options,
    projects: 'projects' in command ? command.projects : undefined,
    hasInputFiles: 'fileNames' in command && command.fileNames.length > 0,
  }
}
