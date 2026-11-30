import type { BrowserTrafficRuntimeOptions, TrafficContext } from '../types.ts'
import { TrafficRuntimeCore } from './core.ts'

type StorageLike = {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
}

/** 只声明用到的浏览器全局对象，避免依赖 DOM lib，也便于在 Node 测试中安全降级 */
type BrowserGlobals = {
  document?: { cookie?: string }
  location?: { search?: string; pathname?: string }
  localStorage?: StorageLike
  addEventListener?: (type: string, listener: () => void) => void
  cookieStore?: { addEventListener?: (type: string, listener: () => void) => void }
}

const g = globalThis as unknown as BrowserGlobals

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 解析 `document.cookie` 字符串 */
export function parseCookies(cookie: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!cookie) return result
  for (const part of cookie.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (key && !(key in result)) result[key] = safeDecode(part.slice(index + 1).trim())
  }
  return result
}

function readStorage(): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const storage = g.localStorage
    if (!storage) return result
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      const value = key === null ? null : storage.getItem(key)
      if (key !== null && value !== null) result[key] = value
    }
  } catch {
    // 隐私模式或沙箱 iframe 中访问 localStorage 可能抛错，忽略
  }
  return result
}

/** 默认页面上下文：Cookie + URL 查询参数 + 路径 + localStorage 快照 */
export function readPageContext(): TrafficContext {
  let cookie: string | undefined
  try {
    cookie = g.document?.cookie
  } catch {
    cookie = undefined
  }
  const query: Record<string, string> = {}
  new URLSearchParams(g.location?.search ?? '').forEach((value, key) => {
    if (!(key in query)) query[key] = value
  })
  return {
    cookies: parseCookies(cookie),
    query,
    path: g.location?.pathname,
    storage: readStorage(),
  }
}

type Snapshot<TContext> = { at: number; context: TContext; color: string | undefined }

/**
 * 浏览器端流量染色运行时：没有 AsyncLocalStorage，颜色按「页面会话」判定，
 * 上下文来自 Cookie / URL 查询参数 / localStorage（可自定义），并按 `contextTtl` 缓存以降低计数开销。
 */
export class BrowserTrafficRuntime<TContext = TrafficContext> extends TrafficRuntimeCore<TContext> {
  private readonly ttl: number
  private readonly provider: () => TContext
  private manualColor: string | undefined
  private tags: Record<string, unknown> | undefined
  private snapshot: Snapshot<TContext> | undefined

  constructor(options: BrowserTrafficRuntimeOptions<TContext> = {}) {
    super(options)
    this.ttl = options.contextTtl ?? 1000
    this.provider = options.contextProvider ?? (readPageContext as unknown as () => TContext)
    const refresh = () => this.invalidate()
    for (const type of ['popstate', 'hashchange', 'focus', 'pageshow'])
      g.addEventListener?.(type, refresh)
    g.cookieStore?.addEventListener?.('change', refresh)
  }

  protected override invalidate(): void {
    this.snapshot = undefined
  }

  protected currentContext(): TContext {
    return this.take().context
  }

  protected override currentColor(): string | undefined {
    return this.take().color
  }

  private take(): Snapshot<TContext> {
    const now = Date.now()
    const cached = this.snapshot
    if (cached && now - cached.at < this.ttl) return cached
    const context = this.buildContext()
    const snapshot = { at: now, context, color: this.manualColor ?? this.color.resolve(context) }
    this.snapshot = snapshot
    return snapshot
  }

  private buildContext(): TContext {
    let base: TContext
    try {
      base = this.provider()
    } catch {
      base = {} as TContext
    }
    if (!this.tags || !base || typeof base !== 'object') return base
    const tags = (base as { tags?: Record<string, unknown> }).tags
    return { ...base, tags: { ...tags, ...this.tags } }
  }

  // ---------- 页面上下文 ----------

  /** 读取当前页面流量上下文（可能来自缓存） */
  readonly getContext = (): TContext => this.currentContext()

  /** 立即丢弃缓存，下次计数时重新读取 Cookie / URL / localStorage（如刚写入染色 Cookie 后调用） */
  readonly refreshContext = (): void => this.invalidate()

  /** 强制指定当前页面的颜色（优先级最高，传 undefined 恢复按规则判定） */
  readonly setColor = (color: string | undefined): void => {
    this.manualColor = color || undefined
    this.invalidate()
  }

  /** 设置页面级自定义标签，合并进 `context.tags`，供 `matchTag` 使用 */
  readonly setTags = (tags: Record<string, unknown> | undefined): void => {
    this.tags = tags
    this.invalidate()
  }
}

/** 创建独立的浏览器端流量染色运行时实例 */
export function createBrowserTrafficRuntime<TContext = TrafficContext>(
  options: BrowserTrafficRuntimeOptions<TContext> = {},
): BrowserTrafficRuntime<TContext> {
  return new BrowserTrafficRuntime(options)
}
