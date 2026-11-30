import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  WASI,
  createContext,
  emnapiAsyncWorkPlugin,
  emnapiTSFNPlugin,
  instantiateNapiModuleSync,
} from '@napi-rs/wasm-runtime'
import type {
  CallbackCounterHandlers,
  CompileOptions,
  CompileOutput,
  CoverageRuntime,
  FileCounter,
  FileMeta,
  InstrumentOptions,
  InstrumentOutput,
} from './types.ts'

/** WASM 侧接受的原始插桩参数（剔除 JS 回调函数字段） */
type RawInstrumentOptions = {
  runtime?: string
  registerImport?: string
  globalRegister?: string
  statements?: boolean
  functions?: boolean
  branches?: boolean
}

/** WASM 侧返回的原始插桩结果（meta 为未解析的 JSON 字符串） */
type RawInstrumentOutput = {
  code: string
  map: string
  coverageVar: string
  meta: string
}

/** WASM 侧接受的原始编译参数 */
type RawCompileOptions = Omit<CompileOptions, 'instrument' | 'beforeCompile' | 'onCompiled'> & {
  instrument?: RawInstrumentOptions
}

/** WASM 侧返回的原始编译结果 */
type RawCompileOutput = {
  code: string
  map?: string
  meta?: string
  coverageVar?: string
}

/** 从 WASM napi 模块导出的底层绑定接口 */
type WasmBinding = {
  instrument: (
    code: string,
    filename: string,
    options?: RawInstrumentOptions,
  ) => RawInstrumentOutput
  compile: (code: string, filename: string, options?: RawCompileOptions) => RawCompileOutput
}

// lib/ 与 dist/ 都在包根目录下一层，纯 WASM 产物位于 wasm/oxc-instrument.wasm
const WASM_PATH = fileURLToPath(new URL('../wasm/oxc-instrument.wasm', import.meta.url))

/** 进程级单例缓存，避免重复读取和实例化 WASM 模块 */
let binding: WasmBinding | undefined

/**
 * 懒加载纯 WASM 绑定（单线程 wasm32-wasip1 + 纯 JS WASI）。
 * 无需平台原生 `.node` 二进制，也无需 Node `--experimental-wasi-unstable-preview1` 标志，兼容 Node >= 16。
 */
export function loadBinding(): WasmBinding {
  if (binding) return binding
  try {
    const wasmBytes = readFileSync(WASM_PATH)
    const wasi = new WASI({ version: 'preview1' })
    // 预分配 1200 页（约 75 MiB）初始线性内存，最大 65536 页（4 GiB），满足大型文件 AST 解析需求
    const memory = new WebAssembly.Memory({ initial: 1200, maximum: 65536 })
    const { napiModule } = instantiateNapiModuleSync(wasmBytes, {
      context: createContext(),
      // 单线程同步计算，不启动异步工作线程池，确保进程干净退出
      asyncWorkPoolSize: 0,
      wasi,
      plugins: [emnapiAsyncWorkPlugin, emnapiTSFNPlugin],
      overwriteImports(importObject) {
        // 将 napi / emnapi 宿主符号与共享内存统一合并到 env 命名空间
        importObject.env = {
          ...importObject.env,
          ...importObject.napi,
          ...importObject.emnapi,
          memory,
        }
        return importObject
      },
      beforeInit({ instance }) {
        // 触发 napi-rs 生成的模块注册函数，将 #[napi] 导出挂载到 napiModule.exports
        const exports = instance.exports as Record<string, unknown>
        for (const name of Object.keys(exports)) {
          if (name.startsWith('__napi_register__') && typeof exports[name] === 'function') {
            ;(exports[name] as () => void)()
          }
        }
      },
    })
    binding = napiModule.exports as unknown as WasmBinding
    return binding
  } catch (error) {
    const wrapped = new Error(
      `无法加载 WASM 模块 ${WASM_PATH}，请先执行 \`pnpm build:wasm\` 构建 WASM 产物`,
    ) as Error & { cause?: unknown }
    wrapped.cause = error
    throw wrapped
  }
}

/** 提取可序列化传给 WASM 的插桩字段（剥离 JS 回调函数） */
function toRawInstrumentOptions(options?: InstrumentOptions): RawInstrumentOptions | undefined {
  if (!options) return undefined
  return {
    runtime: options.runtime,
    registerImport: options.registerImport,
    globalRegister: options.globalRegister,
    statements: options.statements,
    functions: options.functions,
    branches: options.branches,
  }
}

/** 对一段 JS/TS 代码插桩（不做语法转换），支持插桩前后回调 */
export function instrument(
  code: string,
  filename: string,
  options?: InstrumentOptions,
): InstrumentOutput {
  const source = options?.beforeInstrument?.({ code, filename }) ?? code
  const raw = loadBinding().instrument(source, filename, toRawInstrumentOptions(options))
  const output: InstrumentOutput = {
    code: raw.code,
    map: raw.map,
    coverageVar: raw.coverageVar,
    meta: JSON.parse(raw.meta) as FileMeta,
  }
  const patched = options?.onInstrumented?.({ ...output, filename })
  if (patched) {
    if (patched.code !== undefined) output.code = patched.code
    if (patched.map !== undefined) output.map = patched.map
  }
  return output
}

/** 将 JS/TS 编译为 ESM JS，可选同时插桩，支持编译与插桩回调 */
export function compile(code: string, filename: string, options?: CompileOptions): CompileOutput {
  let source = options?.beforeCompile?.({ code, filename }) ?? code
  const { instrument: insOpts, beforeCompile: _bc, onCompiled, ...rest } = options ?? {}

  let output: CompileOutput

  if (insOpts?.onInstrumented) {
    // 当调用方需要插桩后回调（可查看或改写插桩源码）时，分两步执行：先插桩，再仅编译
    const instrumented = instrument(source, filename, insOpts)
    const raw = loadBinding().compile(instrumented.code, filename, {
      ...rest,
      instrument: undefined,
    })
    output = {
      code: raw.code,
      map: raw.map,
      meta: instrumented.meta,
      coverageVar: instrumented.coverageVar,
    }
  } else {
    // 无插桩后回调时，在单次 WASM 调用内完成插桩 + 编译 + sourcemap 合并，减少跨界序列化开销
    if (insOpts?.beforeInstrument) {
      source = insOpts.beforeInstrument({ code: source, filename }) ?? source
    }
    const raw = loadBinding().compile(source, filename, {
      ...rest,
      instrument: toRawInstrumentOptions(insOpts),
    })
    output = {
      code: raw.code,
      map: raw.map,
      meta: raw.meta ? (JSON.parse(raw.meta) as FileMeta) : undefined,
      coverageVar: raw.coverageVar,
    }
  }

  const patched = onCompiled?.({ ...output, filename })
  if (patched) {
    if (patched.code !== undefined) output.code = patched.code
    if (patched.map !== undefined) output.map = patched.map
  }
  return output
}

/** 基于回调函数创建标准的 `register(meta) => FileCounter` 实现 */
export function createCallbackRegister(
  handlers: CallbackCounterHandlers,
): CoverageRuntime['register'] {
  return (meta: FileMeta): FileCounter => {
    handlers.onRegister?.(meta)
    return {
      s(id: number) {
        handlers.onStatement?.(id, meta)
        handlers.onHit?.({ kind: 's', id, meta })
      },
      f(id: number) {
        handlers.onFunction?.(id, meta)
        handlers.onHit?.({ kind: 'f', id, meta })
      },
      b(id: number, branch: number) {
        handlers.onBranch?.(id, branch, meta)
        handlers.onHit?.({ kind: 'b', id, branch, meta })
      },
    }
  }
}

/**
 * 将回调注册函数挂载到全局对象（默认 `globalThis`），配合 `globalRegister` 选项使用。
 * 返回清理函数用于卸载并恢复原有属性。
 */
export function attachGlobalRegister(
  name: string,
  handlers: CallbackCounterHandlers,
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): () => void {
  const prev = target[name]
  const hadOwn = Object.prototype.hasOwnProperty.call(target, name)
  target[name] = createCallbackRegister(handlers)
  return () => {
    if (hadOwn) target[name] = prev
    else delete target[name]
  }
}
