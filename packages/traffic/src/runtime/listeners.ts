/** 轻量监听器集合：单个监听器抛错不影响其他监听器与业务代码 */
export class Listeners<T> {
  private readonly listeners = new Set<(value: T) => void>()

  constructor(initial?: (value: T) => void) {
    if (initial) this.listeners.add(initial)
  }

  get size(): number {
    return this.listeners.size
  }

  /** 添加监听器，返回取消订阅函数 */
  add(listener: (value: T) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(value: T): void {
    for (const listener of this.listeners) {
      try {
        listener(value)
      } catch {
        // 回调异常不破坏业务代码执行
      }
    }
  }
}
