import config from '../traffic.config.ts'
import { TrafficRuntime } from './index.ts'

/**
 * 默认全局流量染色运行时实例：
 * - 插桩代码可直接 `import { register } from "oxc-instrument-traffic"`
 * - 初始配置来自构建期的 `src/traffic.config.ts`（默认将覆盖率按颜色分桶挂载在 `globalThis.__traffic_coverage__`）
 */
export const defaultRuntime = new TrafficRuntime()
defaultRuntime.configure(config)

/** 透出默认运行时实例上的便捷方法，供业务与插桩产物直接按名导入（方法已绑定实例，可直接解构） */
export const {
  register,
  runWithContext,
  enterContext,
  runWithColor,
  getContext,
  configure,
  setGlobalVar,
  getGlobalVar,
  addCondition,
  setConditions,
  clearConditions,
  setColorResolver,
  setUnmatchedPolicy,
  resolveColor,
  onHit,
  onRegister,
  getColors,
  getCoverage,
  getAllCoverage,
  getRegisteredFiles,
  resetCoverage,
} = defaultRuntime
