import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_ENDPOINT, installHttpHooks } from './hook.ts'
import { defaultRuntime } from './index.ts'
import type { DeclarativeRule, TrafficConfig, UnmatchedPolicy } from './types.ts'

/** 默认按顺序查找的声明式流量染色配置文件名 */
const DEFAULT_CONFIG_FILES = ['traffic.config.json', 'oxc-traffic.config.json']

/** 读取 JSON 配置文件（优先 `OXC_TRAFFIC_CONFIG`，否则按默认文件名查找） */
function loadConfigFile(cwd: string): TrafficConfig {
  const envPath = process.env.OXC_TRAFFIC_CONFIG
  const candidates = envPath
    ? [path.resolve(cwd, envPath)]
    : DEFAULT_CONFIG_FILES.map((name) => path.join(cwd, name))

  for (const file of candidates) {
    if (!existsSync(file)) continue
    const raw = readFileSync(file, 'utf8')
    return JSON.parse(raw) as TrafficConfig
  }
  return {}
}

/** 从 `OXC_TRAFFIC_*` 环境变量解析运行期配置覆盖项（优先级高于配置文件） */
function loadEnvOverrides(): Partial<TrafficConfig> {
  const env = process.env
  const overrides: Partial<TrafficConfig> = {}

  if (env.OXC_TRAFFIC_GLOBAL_VAR !== undefined) {
    overrides.globalVar =
      env.OXC_TRAFFIC_GLOBAL_VAR === 'false' || env.OXC_TRAFFIC_GLOBAL_VAR === ''
        ? false
        : env.OXC_TRAFFIC_GLOBAL_VAR
  }

  if (env.OXC_TRAFFIC_DEFAULT_COLOR) {
    overrides.defaultColor = env.OXC_TRAFFIC_DEFAULT_COLOR
  }

  if (env.OXC_TRAFFIC_UNMATCHED === 'default' || env.OXC_TRAFFIC_UNMATCHED === 'ignore') {
    overrides.unmatched = env.OXC_TRAFFIC_UNMATCHED as UnmatchedPolicy
  }

  if (env.OXC_TRAFFIC_ENDPOINT !== undefined) {
    overrides.endpoint =
      env.OXC_TRAFFIC_ENDPOINT === 'false' || env.OXC_TRAFFIC_ENDPOINT === '0'
        ? false
        : env.OXC_TRAFFIC_ENDPOINT
  }

  // `OXC_TRAFFIC_RULES` 为完整 JSON 规则数组；`OXC_TRAFFIC_HEADER` 为逗号分隔的快捷 Header 列表
  if (env.OXC_TRAFFIC_RULES) {
    overrides.rules = JSON.parse(env.OXC_TRAFFIC_RULES) as DeclarativeRule[]
  } else if (env.OXC_TRAFFIC_HEADER) {
    const headers = env.OXC_TRAFFIC_HEADER.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (headers.length > 0) {
      overrides.rules = headers.map((header) => ({ header }))
    }
  }

  return overrides
}

/**
 * 零代码接入初始化：
 * 1. 读取 `traffic.config.json` / `oxc-traffic.config.json`（或 `OXC_TRAFFIC_CONFIG`）与环境变量
 * 2. 配置染色规则，并将覆盖率实时挂载到 `globalThis.__traffic_coverage__`（可自定义 `globalVar`）
 * 3. 自动 Hook `node:http` / `node:https` / `Bun.serve`，透明提取 Header 并暴露查询端点
 */
export function initAutoTraffic(cwd = process.cwd()): TrafficConfig {
  const fileConfig = loadConfigFile(cwd)
  const envConfig = loadEnvOverrides()
  const merged: TrafficConfig = {
    ...fileConfig,
    ...envConfig,
    rules: envConfig.rules ?? fileConfig.rules,
  }

  defaultRuntime.configure(merged)
  installHttpHooks(defaultRuntime, {
    endpoint: merged.endpoint ?? DEFAULT_ENDPOINT,
    cwd,
  })
  return merged
}

// 作为 `--import oxc-instrument-traffic/auto` 或 `bun --preload oxc-instrument-traffic/auto` 引入时自动生效
initAutoTraffic()
