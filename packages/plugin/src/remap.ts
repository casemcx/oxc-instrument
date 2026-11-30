import path from 'node:path'
import {
  TraceMap,
  decodedMappings,
  traceSegment,
  type SourceMapInput,
} from '@jridgewell/trace-mapping'
import type {
  BlockMapping,
  BranchMapping,
  FileMeta,
  FunctionMapping,
  Position,
  Range,
} from 'oxc-instrument'

/**
 * Vue 编译器生成、但在 sourcemap 中仍会映射到模板属性上的代码模式：
 * - `_cache[0] || (_cache[0] = ...)`：事件处理函数缓存，不是用户写的逻辑分支
 * - `const _hoisted_1 = {...}`：静态提升节点
 */
const GENERATED_CODE_RE = /^(?:_cache\[\d+\]|const _hoisted_\d+\b)/
/** 计数点起点到模板元素片段之间允许跳过的前缀：`(`、空白与 `_openBlock()` / `_openBlock(true)` */
const OPEN_BLOCK_PREFIX_RE = /^[\s(]*(?:_openBlock\(\w*\),\s*)?$/

export type RemapOptions = {
  /** 当前模块（插桩前）的代码 */
  code: string
  /** 当前代码 → 原始源码的合并 sourcemap（`this.getCombinedSourcemap()`） */
  map: SourceMapInput
  /** 原始源码文件绝对路径 */
  file: string
  /** 原始源码中需要排除的行区间（闭区间，1 起始），如 `template: false` 时的 `<template>` 块 */
  excludeLines?: [number, number][]
}

/** 计算每一行起始的字符偏移，便于由行列反查生成代码文本 */
function lineOffsets(code: string): number[] {
  const offsets = [0]
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) offsets.push(i + 1)
  return offsets
}

const before = (a: Position, b: Position) =>
  a.line < b.line || (a.line === b.line && a.column < b.column)

/**
 * 将插桩器基于「编译后代码」生成的 FileMeta 位置，按 sourcemap 映射回原始源码（如 `.vue` 文件）。
 * 起点无法映射到原始文件的计数点视为编译器生成代码（如 render 包装函数、HMR 代码、`_hoisted_*`），直接丢弃；
 * 返回 `undefined` 表示该模块没有任何属于用户源码的计数点。
 */
export function remapMeta(meta: FileMeta, options: RemapOptions): FileMeta | undefined {
  const { code, file, excludeLines = [] } = options
  const traced = new TraceMap(options.map)
  const offsets = lineOffsets(code)
  // 只认映射到原始文件本身的片段（`Counter.vue?vue&type=script` 这类中间模块的恒等映射不算）
  const selfSources = new Set<number>()
  traced.sources.forEach((source, index) => {
    if (source !== null && path.resolve(path.dirname(file), source) === file) selfSources.add(index)
  })

  const mappings = decodedMappings(traced)
  const textAt = (line: number, column: number, length: number) => {
    const offset = (offsets[line - 1] ?? 0) + column
    return code.slice(offset, offset + length)
  }

  /** 取不晚于该列的最近片段，并按列差平移（TS 擦除类型等逐字拷贝的代码可精确到列） */
  const mapPos = (pos: Position): Position | undefined => {
    const segment = traceSegment(traced, pos.line - 1, pos.column)
    if (!segment || segment.length < 4) return undefined
    const [genColumn, sourceIndex, line, column] = segment as [number, number, number, number]
    if (!selfSources.has(sourceIndex)) return undefined
    return { line: line + 1, column: column + pos.column - genColumn }
  }

  /**
   * 起始位置：若起点与其后第一个片段之间只有 `(` / 空白 / `_openBlock()`（如模板编译出的 `(_openBlock(), ...)`），
   * 取该片段（即对应的模板元素），否则同 `mapPos`。
   * vue-loader / swc 产出的模板 sourcemap 不含 `_openBlock` 等辅助函数的片段，需要跳过它们才能落到元素上。
   */
  const mapStart = (pos: Position): Position | undefined => {
    for (const segment of mappings[pos.line - 1] ?? []) {
      if (segment[0] < pos.column) continue
      if (!OPEN_BLOCK_PREFIX_RE.test(textAt(pos.line, pos.column, segment[0] - pos.column))) break
      // 无源码位置的片段（如 swc 重新生成代码时插入的）不代表元素，继续向后找
      if (segment.length < 4) continue
      const [, sourceIndex, line, column] = segment as [number, number, number, number]
      if (selfSources.has(sourceIndex)) return { line: line + 1, column }
      break
    }
    return mapPos(pos)
  }

  const isGenerated = (pos: Position) => GENERATED_CODE_RE.test(textAt(pos.line, pos.column, 32))

  const isExcluded = (pos: Position) =>
    excludeLines.some(([from, to]) => pos.line >= from && pos.line <= to)

  const mapRange = (range: Range): Range | undefined => {
    if (isGenerated(range.start)) return undefined
    const start = mapStart(range.start)
    if (!start || isExcluded(start)) return undefined
    const end = mapPos(range.end)
    return { start, end: end && !before(end, start) ? end : { ...start } }
  }

  const statementMap: Record<string, Range> = {}
  for (const [key, range] of Object.entries(meta.statementMap)) {
    const mapped = mapRange(range)
    if (mapped) statementMap[key] = mapped
  }

  const fnMap: Record<string, FunctionMapping> = {}
  for (const [key, fn] of Object.entries(meta.fnMap)) {
    const loc = mapRange(fn.loc)
    if (loc) fnMap[key] = { ...fn, loc, decl: mapRange(fn.decl) ?? loc, line: loc.start.line }
  }

  const branchMap: Record<string, BranchMapping> = {}
  for (const [key, branch] of Object.entries(meta.branchMap)) {
    const loc = mapRange(branch.loc)
    if (!loc) continue
    // v-if 无 v-else 时，else 分支是编译器补的 `_createCommentVNode`，退回到整个分支的位置
    const locations = branch.locations.map((range) => mapRange(range) ?? loc)
    branchMap[key] = { ...branch, loc, locations, line: loc.start.line }
  }

  const total =
    Object.keys(statementMap).length + Object.keys(fnMap).length + Object.keys(branchMap).length
  if (total === 0) return undefined

  const result: FileMeta = { ...meta, statementMap, fnMap, branchMap }
  if (meta.blockMap) {
    const counters = { s: statementMap, f: fnMap, b: branchMap }
    const blockMap: Record<string, BlockMapping> = {}
    for (const [key, block] of Object.entries(meta.blockMap)) {
      const loc = mapRange(block.loc)
      if (loc && String(block.counter.id) in counters[block.counter.kind])
        blockMap[key] = { ...block, loc }
    }
    result.blockMap = blockMap
  }
  return result
}

/** 定位 SFC 中 `<template>` 根块所在的行区间（1 起始，闭区间） */
export function findTemplateLines(source: string): [number, number] | undefined {
  const start = /^<template(?=[\s>])/m.exec(source)
  const end = source.lastIndexOf('</template>')
  if (!start || end < start.index) return undefined
  const lineOf = (offset: number) => source.slice(0, offset).split('\n').length
  return [lineOf(start.index), lineOf(end)]
}
