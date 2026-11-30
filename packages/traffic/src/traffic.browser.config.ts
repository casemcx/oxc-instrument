import type { TrafficConfig } from './types.ts'

/**
 * 浏览器端默认运行时（`oxc-instrument-traffic/browser`）的构建期配置：二开时修改此文件后重新构建即可生效。
 * 默认按 URL 参数 → Cookie → localStorage 的顺序读取 `x-dye-color` 作为颜色，
 * Cookie 会随请求自动带到服务端，便于前后端使用同一颜色。
 */
export default {
  globalVar: '__traffic_coverage__',
  defaultColor: 'default',
  unmatched: 'default',
  rules: [{ query: 'x-dye-color' }, { cookie: 'x-dye-color' }, { storage: 'x-dye-color' }],
} satisfies TrafficConfig
