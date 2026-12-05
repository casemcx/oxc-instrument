import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type * as NativeBinding from './native.js'

const localRequire = createRequire(__filename)

function isMusl(): boolean {
  if (process.platform !== 'linux') return false
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    return false
  }
}

function getPlatformPackageName(): string | null {
  const { platform, arch } = process
  if (platform === 'darwin') {
    if (arch === 'arm64' || arch === 'x64') return `@oxc/instrument-darwin-${arch}`
  } else if (platform === 'linux') {
    const libc = isMusl() ? 'musl' : 'gnu'
    if (arch === 'x64' || arch === 'arm64') return `@oxc/instrument-linux-${arch}-${libc}`
  } else if (platform === 'win32') {
    if (arch === 'x64' || arch === 'arm64' || arch === 'ia32') {
      return `@oxc/instrument-win32-${arch}-msvc`
    }
  }
  return null
}

function loadNativeBinding(): typeof NativeBinding {
  const errors: unknown[] = []

  const overridePath = process.env.NAPI_RS_NATIVE_LIBRARY_PATH
  if (overridePath) {
    try {
      return localRequire(overridePath) as typeof NativeBinding
    } catch (err) {
      errors.push(err)
    }
  }

  // 1. 优先读取包内自带的 ../bin/instrument.node（平台子包独立运行 & 本地开发直接命中）
  const localBinary = path.resolve(__dirname, '../bin/instrument.node')
  if (existsSync(localBinary)) {
    try {
      return localRequire(localBinary) as typeof NativeBinding
    } catch (err) {
      errors.push(err)
    }
  }

  // 2. 主包 @oxc/instrument 不含二进制，按当前平台加载对应子包的 ./native（bin/instrument.node）
  const pkgName = getPlatformPackageName()
  if (pkgName) {
    try {
      return localRequire(`${pkgName}/native`) as typeof NativeBinding
    } catch (err) {
      errors.push(err)
    }
  } else {
    errors.push(new Error(`Unsupported platform: ${process.platform} (${process.arch})`))
  }

  const messages = errors.map((e) => (e instanceof Error ? e.message : String(e))).join('\n  - ')
  throw new Error(
    `Failed to load native binding for @oxc/instrument (${process.platform}-${process.arch}):\n  - ${messages}`,
  )
}

const nativeBinding = loadNativeBinding()

export const { instrument, compile, buildProject, buildProjectAsync, runCli } = nativeBinding
export type {
  BuildError,
  CompileOptions,
  CompileOutput,
  InstrumentOptions,
  InstrumentOutput,
  ProjectBuildOptions,
  ProjectBuildResult,
} from './native.js'
