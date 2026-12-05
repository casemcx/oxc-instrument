// 子路径入口 `@oxc/instrument/compiler`：单次解析编译插桩 + 多核并行项目构建 + 内置 CLI
export { compile, buildProject, buildProjectAsync, runCli } from '../binding.js'
export type {
  InstrumentOptions,
  CompileOptions,
  CompileOutput,
  ProjectBuildOptions,
  ProjectBuildResult,
  BuildError,
} from '../binding.js'
