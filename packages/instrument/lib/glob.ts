/**
 * 轻量级 POSIX 风格 glob 匹配（兼容 Node >= 16，不依赖 Node 22.5+ 的 `path.matchesGlob`）。
 * 支持 `*`、`**`、`?`、字符类 `[...]` 和花括号展开 `{a,b}`。
 */

function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf('{')
  if (start === -1) return [pattern]
  let depth = 0
  let end = -1
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === '{') depth++
    else if (pattern[i] === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end === -1) return [pattern]

  const prefix = pattern.slice(0, start)
  const body = pattern.slice(start + 1, end)
  const suffix = pattern.slice(end + 1)

  const parts: string[] = []
  let current = ''
  depth = 0
  for (const ch of body) {
    if (ch === '{') depth++
    else if (ch === '}') depth--
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)

  return parts.flatMap((part) => expandBraces(prefix + part + suffix))
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\//, '')
  let re = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if (ch === '[') {
      const close = normalized.indexOf(']', i + 1)
      if (close === -1) {
        re += '\\['
      } else {
        let content = normalized.slice(i + 1, close)
        if (content.startsWith('!')) content = '^' + content.slice(1)
        re += `[${content}]`
        i = close
      }
    } else if ('\\^$.|+()'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re)
}

const cache = new Map<string, RegExp[]>()

export function matchGlob(value: string, pattern: string): boolean {
  let regexes = cache.get(pattern)
  if (!regexes) {
    regexes = expandBraces(pattern).map(globToRegExp)
    cache.set(pattern, regexes)
  }
  return regexes.some((re) => re.test(value))
}

export function matchesAnyGlob(value: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchGlob(value, pattern))
}
