import { readFileSync } from 'node:fs'
import path from 'node:path'

export function collectOutputs(showList: boolean, onSuccess: (files: string[]) => void) {
  const files = new Set<string>()
  const maps = new Set<string>()
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = function (...args: Parameters<typeof write>) {
    const [chunk] = args
    // tsc 每次写一行 TSFILE；仅隐藏 hook 额外请求的列表。
    if (typeof chunk === 'string' && chunk.startsWith('TSFILE: ')) {
      const file = chunk.slice(8).trimEnd()
      if (/\.[cm]?js$/.test(file)) files.add(path.resolve(file))
      if (/\.[cm]?js\.map$/.test(file)) maps.add(path.resolve(file))
      if (!showList) return true
    }
    return write(...args)
  } as typeof write

  process.on('exit', (code) => {
    if (code !== 0 || !files.size) return
    try {
      // 只认本次输出的外部 map 或当前 JS 的内联映射，避免误用旧文件。
      const mapped = [...files].filter(
        (file) =>
          maps.has(`${file}.map`) ||
          readFileSync(file, 'utf8').includes('//# sourceMappingURL=data:application/json;'),
      )
      if (mapped.length) onSuccess(mapped)
    } catch (error) {
      console.warn('[fcov] Cannot collect compiler outputs:', error)
    }
  })
}
