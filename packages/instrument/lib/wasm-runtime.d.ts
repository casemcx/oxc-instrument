declare module '@napi-rs/wasm-runtime' {
  export class WASI {
    constructor(options?: {
      version?: 'preview1' | 'unstable'
      args?: string[]
      env?: Record<string, string>
    })
  }
  export function createContext(): unknown
  export function getDefaultContext(): unknown
  export const emnapiAsyncWorkPlugin: unknown
  export const emnapiTSFNPlugin: unknown
  export function instantiateNapiModuleSync(
    wasmBytes: BufferSource,
    options: {
      context?: unknown
      asyncWorkPoolSize?: number
      wasi?: WASI
      plugins?: unknown[]
      overwriteImports?: (
        importObject: Record<string, Record<string, unknown>>,
      ) => Record<string, Record<string, unknown>>
      beforeInit?: (ctx: { instance: WebAssembly.Instance; module: WebAssembly.Module }) => void
    },
  ): {
    instance: WebAssembly.Instance
    module: WebAssembly.Module
    napiModule: { exports: Record<string, unknown> }
  }
}
