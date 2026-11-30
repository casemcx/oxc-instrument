import { BrowserTrafficRuntime } from './runtime/browser.ts'
import config from './traffic.browser.config.ts'

/**
 * 浏览器端默认运行时实例：
 * - 插桩代码可直接 `import { register } from "oxc-instrument-traffic/browser"`（`oxc-instrument-plugin` 默认即使用此入口）
 * - 初始配置来自构建期的 `src/traffic.browser.config.ts`，覆盖率按颜色分桶挂载在 `window.__traffic_coverage__`
 */
export const defaultBrowserRuntime = new BrowserTrafficRuntime()
defaultBrowserRuntime.configure(config)

/** 透出默认运行时实例上的便捷方法（方法已绑定实例，可直接解构） */
export const {
  register,
  getContext,
  refreshContext,
  setColor,
  setTags,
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
} = defaultBrowserRuntime

export { default as defaultBrowserTrafficConfig } from './traffic.browser.config.ts'
export { DEFAULT_COLOR } from './runtime/color.ts'
export { DEFAULT_GLOBAL_VAR } from './runtime/store.ts'
export {
  BrowserTrafficRuntime,
  createBrowserTrafficRuntime,
  parseCookies,
  readPageContext,
} from './runtime/browser.ts'
export {
  allOf,
  anyOf,
  compileDeclarativeRule,
  matchCookie,
  matchField,
  matchPath,
  matchQuery,
  matchStorage,
  matchTag,
} from './condition/index.ts'
export type { HeaderMatcher } from './condition/index.ts'
export type * from './types.ts'
