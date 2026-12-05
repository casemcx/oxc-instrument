// 统一入口：重新导出原生绑定的全部公开 API
export { instrument, compile, buildProject, buildProjectAsync, runCli } from './binding.js'
export type {
  InstrumentOptions,
  InstrumentOutput,
  CompileOptions,
  CompileOutput,
  ProjectBuildOptions,
  ProjectBuildResult,
  BuildError,
} from './binding.js'
