import type { TrafficConfig } from './types.ts'

/**
 * 默认运行时（`defaultRuntime`）的构建期配置：二开时修改此文件后重新构建即可生效。
 * 规则写法见 `DeclarativeRule`，例如 `{ header: 'x-dye-color' }`。
 */
export default {
  globalVar: '__traffic_coverage__',
  defaultColor: 'default',
  unmatched: 'default',
  rules: [],
} satisfies TrafficConfig
