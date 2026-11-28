export {
  attachGlobalRegister,
  compile,
  createCallbackRegister,
  instrument,
  loadBinding,
} from './binding.ts'
export { build, toCompileOptions } from './build.ts'
export type { BuildError, BuildHooks, BuildOptions, BuildResult } from './build.ts'
export { CONFIG_FILES, defineConfig, loadConfig } from './config.ts'
export type {
  BuildCompiledContext,
  BuildFileContext,
  BuildInstrumentedContext,
  InstrumentConfig,
  LoadedConfig,
  UserConfig,
} from './config.ts'
export { matchGlob, matchesAnyGlob } from './glob.ts'
export type * from './types.ts'
