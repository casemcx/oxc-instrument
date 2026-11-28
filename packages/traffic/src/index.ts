import { DEFAULT_GLOBAL_VAR, createTrafficRuntime } from './runtime.ts'

export { DEFAULT_COLOR, DEFAULT_GLOBAL_VAR, createTrafficRuntime } from './runtime.ts'
export type { TrafficRuntime } from './runtime.ts'
export {
  allOf,
  anyOf,
  compileDeclarativeRule,
  matchField,
  matchHeader,
  matchPath,
  matchQuery,
  matchTag,
} from './condition.ts'
export type { HeaderMatcher } from './condition.ts'
export { DEFAULT_ENDPOINT, installHttpHooks, summarizeCoverageMap } from './hook.ts'
export type { FileSummary, HttpHookOptions } from './hook.ts'
export type * from './types.ts'

/**
 * 默认全局流量染色运行时实例：
 * - 插桩代码可直接 `import { register } from "oxc-instrument-traffic"`
 * - 覆盖率实时挂载在 `globalThis.__traffic_coverage__`（按颜色分桶）
 */
export const defaultRuntime = createTrafficRuntime({ globalVar: DEFAULT_GLOBAL_VAR })

/** 透出默认运行时实例上的便捷方法，供业务与插桩产物直接按名导入 */
export const register = defaultRuntime.register
export const runWithContext = defaultRuntime.runWithContext
export const enterContext = defaultRuntime.enterContext
export const runWithColor = defaultRuntime.runWithColor
export const getContext = defaultRuntime.getContext
export const configure = defaultRuntime.configure
export const setGlobalVar = defaultRuntime.setGlobalVar
export const getGlobalVar = defaultRuntime.getGlobalVar
export const addCondition = defaultRuntime.addCondition
export const setConditions = defaultRuntime.setConditions
export const clearConditions = defaultRuntime.clearConditions
export const setColorResolver = defaultRuntime.setColorResolver
export const setUnmatchedPolicy = defaultRuntime.setUnmatchedPolicy
export const resolveColor = defaultRuntime.resolveColor
export const onHit = defaultRuntime.onHit
export const onRegister = defaultRuntime.onRegister
export const getColors = defaultRuntime.getColors
export const getCoverage = defaultRuntime.getCoverage
export const getAllCoverage = defaultRuntime.getAllCoverage
export const getRegisteredFiles = defaultRuntime.getRegisteredFiles
export const resetCoverage = defaultRuntime.resetCoverage
