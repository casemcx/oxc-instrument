import type { ColorRule, DeclarativeRule, TrafficContext } from '../types.ts'
import {
  allOf,
  anyOf,
  matchCookie,
  matchHeader,
  matchPath,
  matchQuery,
  matchStorage,
  matchTag,
  type HeaderMatcher,
} from './matchers.ts'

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
  if (rule.cookie) {
    return withMeta(matchCookie(rule.cookie, parseMatcher(rule), rule.color))
  }
  if (rule.storage) {
    return withMeta(matchStorage(rule.storage, parseMatcher(rule), rule.color))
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
