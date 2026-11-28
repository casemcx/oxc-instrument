import type {
  ColorCondition,
  ColorPredicate,
  ColorRule,
  DeclarativeRule,
  TrafficContext,
} from './types.ts'

/** 归一化后的内部规则结构（附带自增 `id` 用于保持同优先级下的添加顺序） */
export type NormalizedRule<TContext> = {
  id: number
  name?: string
  priority: number
  color?: string | ((context: TContext) => string | null | undefined)
  test: ColorPredicate<TContext>
}

let nextRuleId = 1

/** 将函数式或对象式染色条件统一包装为 `NormalizedRule` */
export function normalizeCondition<TContext>(
  condition: ColorCondition<TContext>,
): NormalizedRule<TContext> {
  if (typeof condition === 'function') {
    return {
      id: nextRuleId++,
      priority: 0,
      test: condition,
    }
  }
  return {
    id: nextRuleId++,
    name: condition.name,
    priority: condition.priority ?? 0,
    color: condition.color,
    test: condition.test,
  }
}

/** 按优先级降序、同优先级按注册先后（`id` 升序）排列规则 */
export function sortRules<TContext>(rules: NormalizedRule<TContext>[]): NormalizedRule<TContext>[] {
  return [...rules].sort((a, b) => b.priority - a.priority || a.id - b.id)
}

/** 依次求值已排序的染色规则，返回首个命中的非空颜色值 */
export function evaluateRules<TContext>(
  rules: readonly NormalizedRule<TContext>[],
  context: TContext | undefined,
): string | undefined {
  if (context === undefined) return undefined
  for (const rule of rules) {
    try {
      const matched = rule.test(context)
      // 判定函数直接返回非空字符串时，以该字符串作为最终颜色
      if (typeof matched === 'string' && matched.length > 0) {
        return matched
      }
      // 判定函数返回 true 时，取规则自身的 color 字段（支持字符串或动态计算函数）
      if (matched === true) {
        const resolved = typeof rule.color === 'function' ? rule.color(context) : rule.color
        if (typeof resolved === 'string' && resolved.length > 0) {
          return resolved
        }
      }
    } catch {
      // 单条染色条件异常不影响业务执行与后续规则判定
    }
  }
  return undefined
}

/** 从 headers / query 字典中读取首个字符串值，支持大小写不敏感匹配 */
function getRecordValue(
  record: Record<string, string | string[] | undefined> | undefined,
  keyName: string,
  caseInsensitive: boolean,
): string | undefined {
  if (!record) return undefined
  if (!caseInsensitive) {
    const raw = record[keyName]
    return Array.isArray(raw) ? raw[0] : raw
  }
  const lower = keyName.toLowerCase()
  for (const [key, raw] of Object.entries(record)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(raw) ? raw[0] : raw
    }
  }
  return undefined
}

/** Header / Query 值的匹配器类型：精确字符串、正则、白名单数组、值->颜色映射表或自定义函数 */
export type HeaderMatcher =
  | string
  | RegExp
  | readonly string[]
  | Record<string, string>
  | ((value: string) => boolean | string | null | undefined)

/** 根据 `matcher` 校验字段值并解析目标颜色，未命中返回 `false` */
function matchValue(
  value: string | undefined,
  matcher: HeaderMatcher | undefined,
  color: string | undefined,
): boolean | string {
  if (value === undefined || value === '') return false
  if (matcher === undefined) return color ?? value
  if (typeof matcher === 'string') return value === matcher ? (color ?? value) : false
  if (matcher instanceof RegExp) return matcher.test(value) ? (color ?? value) : false
  if (Array.isArray(matcher)) return matcher.includes(value) ? (color ?? value) : false
  if (typeof matcher === 'function') {
    const res = matcher(value)
    if (typeof res === 'string' && res.length > 0) return res
    return res === true ? (color ?? value) : false
  }
  const mapped = (matcher as Record<string, string>)[value]
  return mapped || false
}

/**
 * 基于请求头的染色条件（大小写不敏感）：
 * - `matchHeader('x-dye-color')`：直接使用请求头值作为颜色
 * - `matchHeader('x-env', 'canary', 'canary-color')`：精确匹配后染为指定颜色
 * - `matchHeader('x-env', { gray: 'gray-a', beta: 'beta-b' })`：按映射表染色
 * - `matchHeader('x-user', /^qa_/, 'qa')`：正则匹配
 */
export function matchHeader<TContext extends TrafficContext = TrafficContext>(
  headerName: string,
  matcher?: HeaderMatcher,
  color?: string,
): ColorRule<TContext> {
  return {
    name: `header:${headerName}`,
    color,
    test(ctx) {
      const value = getRecordValue(ctx.headers, headerName, true)
      return matchValue(value, matcher, color)
    },
  }
}

/**
 * 基于 URL 查询参数的染色条件：
 * - `matchQuery('dye')`：直接使用 query 值作为颜色
 * - `matchQuery('env', { gray: 'gray-a' })`：按映射表染色
 */
export function matchQuery<TContext extends TrafficContext = TrafficContext>(
  paramName: string,
  matcher?: HeaderMatcher,
  color?: string,
): ColorRule<TContext> {
  return {
    name: `query:${paramName}`,
    color,
    test(ctx) {
      const value = getRecordValue(ctx.query, paramName, false)
      return matchValue(value, matcher, color)
    },
  }
}

/** 基于请求路径（前缀或正则）的染色条件 */
export function matchPath<TContext extends TrafficContext = TrafficContext>(
  pattern: string | RegExp,
  color?: string,
): ColorRule<TContext> {
  return {
    name: `path:${String(pattern)}`,
    color,
    test(ctx) {
      const p = ctx.path
      if (typeof p !== 'string' || p.length === 0) return false
      const hit = typeof pattern === 'string' ? p.startsWith(pattern) : pattern.test(p)
      return hit ? (color ?? true) : false
    },
  }
}

/**
 * 基于 `context.tags` 的染色条件：
 * - `matchTag('lane')`：直接使用 tag 字符串值作为颜色
 * - `matchTag('canary', true, 'canary')`：匹配指定值并染成目标颜色
 */
export function matchTag<TContext extends TrafficContext = TrafficContext>(
  key: string,
  expected?: unknown,
  color?: string,
): ColorRule<TContext> {
  return {
    name: `tag:${key}`,
    color,
    test(ctx) {
      const tags = ctx.tags
      if (!tags || !(key in tags)) return false
      const val = tags[key]
      if (expected === undefined) {
        if (typeof val === 'string' && val.length > 0) return color ?? val
        return Boolean(val) && color ? color : false
      }
      if (typeof expected === 'function') {
        return Boolean((expected as (v: unknown) => unknown)(val))
      }
      if (val === expected) {
        return color ?? (typeof val === 'string' ? val : true)
      }
      return false
    },
  }
}

/** 基于任意上下文字段的通用染色条件 */
export function matchField<TContext, TValue>(
  selector: (ctx: TContext) => TValue,
  expected: TValue | ((value: TValue) => boolean),
  color: string,
  name?: string,
): ColorRule<TContext> {
  return {
    name,
    color,
    test(ctx) {
      const val = selector(ctx)
      return typeof expected === 'function'
        ? Boolean((expected as (v: TValue) => boolean)(val))
        : val === expected
    },
  }
}

/** 组合多条条件（AND）：全部满足时染为指定颜色 */
export function allOf<TContext>(
  color: string,
  ...conditions: ColorCondition<TContext>[]
): ColorRule<TContext> {
  const normalized = conditions.map(normalizeCondition)
  return {
    name: `allOf(${color})`,
    color,
    test(ctx) {
      return normalized.every((rule) => Boolean(rule.test(ctx)))
    },
  }
}

/** 组合多条条件（OR）：任一满足即命中 */
export function anyOf<TContext>(
  color: string,
  ...conditions: ColorCondition<TContext>[]
): ColorRule<TContext> {
  const normalized = conditions.map(normalizeCondition)
  return {
    name: `anyOf(${color})`,
    color,
    test(ctx) {
      for (const rule of normalized) {
        const res = rule.test(ctx)
        if (typeof res === 'string' && res.length > 0) return color || res
        if (res === true) return color
      }
      return false
    },
  }
}

/** 解析声明式规则中的 `map` / `match` 字段，将 `/pattern/flags` 字符串转为 `RegExp` */
function parseMatcher(rule: DeclarativeRule): HeaderMatcher | undefined {
  if (rule.map) return rule.map
  if (rule.match === undefined) return undefined
  if (Array.isArray(rule.match)) return rule.match
  const regexMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(rule.match)
  if (regexMatch) {
    return new RegExp(regexMatch[1]!, regexMatch[2])
  }
  return rule.match
}

/** 将声明式 JSON 规则编译为运行时 `ColorRule` */
export function compileDeclarativeRule(rule: DeclarativeRule): ColorRule<TrafficContext> {
  const withMeta = (base: ColorRule<TrafficContext>): ColorRule<TrafficContext> => ({
    ...base,
    name: rule.name ?? base.name,
    priority: rule.priority ?? base.priority,
    color: rule.color ?? base.color,
  })

  if (rule.all && rule.all.length > 0) {
    return withMeta(allOf(rule.color ?? '', ...rule.all.map(compileDeclarativeRule)))
  }
  if (rule.any && rule.any.length > 0) {
    return withMeta(anyOf(rule.color ?? '', ...rule.any.map(compileDeclarativeRule)))
  }
  if (rule.header) {
    return withMeta(matchHeader(rule.header, parseMatcher(rule), rule.color))
  }
  if (rule.query) {
    return withMeta(matchQuery(rule.query, parseMatcher(rule), rule.color))
  }
  if (rule.tag) {
    return withMeta(matchTag(rule.tag, rule.match, rule.color))
  }
  if (rule.path) {
    const regexMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(rule.path)
    const pattern = regexMatch ? new RegExp(regexMatch[1]!, regexMatch[2]) : rule.path
    return withMeta(matchPath(pattern, rule.color))
  }
  return {
    name: rule.name ?? 'empty',
    priority: rule.priority,
    color: rule.color,
    test: () => false,
  }
}
