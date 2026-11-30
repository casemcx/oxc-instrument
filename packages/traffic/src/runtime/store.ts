import type { CoverageMapData, FileCoverageData, FileMeta } from '../types.ts'

/** 默认挂载到 `globalThis` 上的分桶覆盖率变量名 */
export const DEFAULT_GLOBAL_VAR = '__traffic_coverage__'

type Buckets = Record<string, CoverageMapData>
type Part = { meta: FileMeta; offset: number }

/** 同一文件各分片计数点 id 的偏移步长（单个分片的计数点数量远小于该值） */
const PART_STRIDE = 1_000_000

const g = globalThis as Record<string, unknown>

/** 根据 `FileMeta` 初始化所有计数为 0 的标准 Istanbul `FileCoverageData` */
function createFileCoverage({ part: _part, ...meta }: FileMeta): FileCoverageData {
  const s: Record<string, number> = {}
  for (const key of Object.keys(meta.statementMap)) s[key] = 0
  const f: Record<string, number> = {}
  for (const key of Object.keys(meta.fnMap)) f[key] = 0
  const b: Record<string, number[]> = {}
  for (const [key, branch] of Object.entries(meta.branchMap)) {
    b[key] = new Array<number>(branch.locations.length).fill(0)
  }
  return { ...meta, s, f, b }
}

function shiftKeys<T>(map: Record<string, T>, offset: number, target: Record<string, T>) {
  for (const [key, value] of Object.entries(map)) target[Number(key) + offset] = value
}

/** 按偏移合并同一文件的各分片元信息；只有一个分片时原样返回 */
function mergeParts(parts: Map<string, Part>): FileMeta {
  const list = Array.from(parts.values())
  if (list.length === 1 && list[0]!.offset === 0) return list[0]!.meta
  const merged: FileMeta = {
    path: list[0]!.meta.path,
    hash: list.map((part) => part.meta.hash).join('+'),
    statementMap: {},
    fnMap: {},
    branchMap: {},
  }
  for (const { meta, offset } of list) {
    shiftKeys(meta.statementMap, offset, merged.statementMap)
    shiftKeys(meta.fnMap, offset, merged.fnMap)
    shiftKeys(meta.branchMap, offset, merged.branchMap)
    if (!meta.blockMap) continue
    const blockMap = (merged.blockMap ??= {})
    for (const [key, block] of Object.entries(meta.blockMap)) {
      blockMap[Number(key) + offset] = {
        ...block,
        counter: { ...block.counter, id: block.counter.id + offset },
      }
    }
  }
  return merged
}

/** 重建文件计数时保留未变化分片（id 不在 `[offset, offset + PART_STRIDE)` 内）的已有计数 */
function keepCounts<T>(prev: Record<string, T>, next: Record<string, T>, offset: number) {
  for (const [key, value] of Object.entries(prev)) {
    const id = Number(key)
    if ((id < offset || id >= offset + PART_STRIDE) && key in next) next[key] = value
  }
}

function isPlainObject(value: unknown): value is Buckets {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 按颜色分桶的覆盖率存储：`buckets[color][path]` 是唯一数据源，可实时挂载到 `globalThis[globalVar]`。
 * 若全局同名对象已存在且为普通对象，直接复用（兼容多入口/热重载场景）。
 */
export class CoverageStore {
  /** 合并各分片后的文件元信息 */
  private readonly files = new Map<string, FileMeta>()
  private readonly parts = new Map<string, Map<string, Part>>()
  private readonly buckets: Buckets
  private globalName: string | undefined

  constructor(globalVar?: string | false) {
    this.globalName = globalVar || undefined
    const existing = this.globalName ? g[this.globalName] : undefined
    this.buckets = isPlainObject(existing) ? existing : {}
    if (this.globalName) g[this.globalName] = this.buckets
  }

  /**
   * 登记文件（分片）并返回该分片计数点 id 在合并后文件中的偏移；
   * 首次注册或源码 hash 变化（如热重载）时，在所有已有分桶中重建该分片的 0 计数，其他分片计数保留。
   */
  register(meta: FileMeta): number {
    let parts = this.parts.get(meta.path)
    if (!parts) this.parts.set(meta.path, (parts = new Map()))
    const name = meta.part ?? ''
    const prev = parts.get(name)
    if (prev?.meta.hash === meta.hash) return prev.offset
    const offset = prev?.offset ?? parts.size * PART_STRIDE
    parts.set(name, { meta, offset })
    const merged = mergeParts(parts)
    this.files.set(meta.path, merged)
    for (const bucket of Object.values(this.buckets)) {
      const old = bucket[meta.path]
      const next = createFileCoverage(merged)
      if (old) {
        keepCounts(old.s, next.s, offset)
        keepCounts(old.f, next.f, offset)
        keepCounts(old.b, next.b, offset)
      }
      bucket[meta.path] = next
    }
    return offset
  }

  /** 获取合并各分片后的文件元信息 */
  metaOf(path: string): FileMeta | undefined {
    return this.files.get(path)
  }

  /** 计数热路径：获取文件在指定颜色下的实时计数对象（惰性创建） */
  coverageOf(color: string, meta: FileMeta): FileCoverageData {
    const bucket = this.bucketOf(color)
    return (bucket[meta.path] ??= createFileCoverage(meta))
  }

  /** 尚未命中过的颜色返回 0 计数快照（不污染存储） */
  getCoverage(color: string): CoverageMapData {
    const existing = this.buckets[color]
    if (existing) return existing
    const result: CoverageMapData = {}
    for (const meta of this.files.values()) result[meta.path] = createFileCoverage(meta)
    return result
  }

  getAll(): Buckets {
    return this.buckets
  }

  getColors(): string[] {
    return Object.keys(this.buckets)
  }

  getFiles(): FileMeta[] {
    return Array.from(this.files.values())
  }

  /** 原地删除分桶，保持 `buckets` 引用不变（`globalThis[globalVar]` 仍指向同一对象） */
  reset(color?: string): void {
    for (const key of color === undefined ? Object.keys(this.buckets) : [color]) {
      delete this.buckets[key]
    }
  }

  getGlobalVar(): string | undefined {
    return this.globalName
  }

  /** 切换或关闭挂载时，仅清理指向当前存储的旧全局变量，避免误删外部对象 */
  setGlobalVar(name: string | false): void {
    const prev = this.globalName
    if (prev && prev !== name && g[prev] === this.buckets) delete g[prev]
    this.globalName = name || undefined
    if (this.globalName) g[this.globalName] = this.buckets
  }

  /** 获取颜色分桶；首次出现时为所有已注册文件补齐 0 计数，保证任意颜色导出都覆盖全部已加载文件 */
  private bucketOf(color: string): CoverageMapData {
    let bucket = this.buckets[color]
    if (!bucket) {
      bucket = this.buckets[color] = {}
      for (const meta of this.files.values()) bucket[meta.path] = createFileCoverage(meta)
    }
    return bucket
  }
}
