import fs from 'node:fs'
import path from 'node:path'
import type { CompilerOptions, ExtendedConfigCacheEntry } from 'typescript'
import type { Compiler, Invocation } from './compiler'

interface Project {
  file?: string
  options: CompilerOptions
  solution?: boolean
}

function resolveProjects(
  ts: Compiler,
  { options, projects, hasInputFiles }: Invocation,
): Project[] {
  if (hasInputFiles && !options.project) return [{ options }]
  const resolved = new Map<string, Project>()
  const cache = new Map<string, ExtendedConfigCacheEntry>()
  // 只解析选项、extends 和引用关系，避免在大仓中重复扫描源码树。
  const host = { ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {} }
  function visit(file: string) {
    if (resolved.has(file)) return
    const config = ts.getParsedCommandLineOfConfigFile(file, {}, host, cache)
    if (!config) throw new Error(`Cannot read ${file}`)
    resolved.set(file, {
      file,
      options: { ...config.options, ...options },
      solution: config.raw.files?.length === 0 && !config.raw.include,
    })
    if (projects) {
      for (const ref of config.projectReferences ?? []) visit(ts.resolveProjectReferencePath(ref))
    }
  }
  const roots = projects ?? (options.project ? [options.project] : undefined)
  if (roots) {
    for (const project of roots) {
      const file = path.resolve(project)
      visit(ts.sys.directoryExists(file) ? path.join(file, 'tsconfig.json') : file)
    }
  } else if (!options.ignoreConfig) {
    const file = ts.findConfigFile(process.cwd(), ts.sys.fileExists)
    if (file) visit(file)
  }
  return [...resolved.values()]
}

// 混合项目不能全局追加 --sourceMap，否则与内联映射冲突（TS5053）。
// 只替换本进程中目标配置的读取结果，保留原文件和其他 fs 调用。
function patchMaps(ts: Compiler, projects: Project[]) {
  const overrides = new Map<string, Buffer>()
  for (const { file } of projects) {
    if (!file) continue
    const { config, error } = ts.readConfigFile(file, ts.sys.readFile)
    if (error) throw new Error(`Cannot parse ${file}`)
    config.compilerOptions = { ...config.compilerOptions, sourceMap: true }
    overrides.set(file, Buffer.from(JSON.stringify(config)))
  }
  const read = fs.readFileSync
  fs.readFileSync = function (...args: Parameters<typeof read>) {
    const [file, options] = args
    const data = typeof file === 'string' && overrides.get(path.resolve(file))
    if (!data) return read(...args)
    const encoding = typeof options === 'string' ? options : options?.encoding
    return encoding ? data.toString(encoding) : Buffer.from(data)
  } as typeof read
}

export function configureEmit(ts: Compiler, invocation: Invocation, manifest: string) {
  const cli = invocation.options
  const build = invocation.projects !== undefined
  const projects = resolveProjects(ts, invocation)
  const emit = projects.filter(
    ({ solution, options }) => !solution && !options.noEmit && !options.emitDeclarationOnly,
  )
  if (!emit.length || (cli.sourceMap === false && !emit.some((p) => p.options.inlineSourceMap)))
    return

  const missing = emit.filter(({ options }) => !options.sourceMap && !options.inlineSourceMap)
  if (cli.sourceMap === undefined && missing.length) {
    if (
      projects.some((p) => p.options.inlineSourceMap) ||
      (build && ts.parseBuildCommand(['--sourceMap']).errors.length)
    ) {
      patchMaps(ts, missing)
    } else {
      process.argv.push('--sourceMap')
    }
  }
  if (build) {
    if (!cli.force) process.argv.push('--force')
  } else if (emit[0].options.incremental || emit[0].options.composite) {
    // 独立缓存触发全量输出，不删除或覆盖业务缓存。
    const info = `${manifest}.${process.pid}.tsbuildinfo`
    process.argv.push('--tsBuildInfoFile', info)
    process.on('exit', () => fs.rmSync(info, { force: true }))
  }
  return { showList: emit.some((p) => p.options.listEmittedFiles) }
}
