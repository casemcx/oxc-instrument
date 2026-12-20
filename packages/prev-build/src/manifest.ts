import fs from 'node:fs'
import path from 'node:path'

// 编译器可能直接 process.exit()，退出回调内的锁和文件操作必须同步完成。
function acquireLock(lock: string) {
  const deadline = Date.now() + 5000
  const signal = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) throw error
      Atomics.wait(signal, 0, 0, 10)
    }
  }
}

export function mergeManifest(manifest: string, files: string[]) {
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  const lock = `${manifest}.lock`
  const tmp = `${manifest}.${process.pid}.tmp`
  acquireLock(lock)
  try {
    const previous: string[] = fs.existsSync(manifest)
      ? JSON.parse(fs.readFileSync(manifest, 'utf8'))
      : []
    const merged = new Set([...previous, ...files])
    fs.writeFileSync(tmp, JSON.stringify([...merged].sort()))
    fs.renameSync(tmp, manifest)
  } finally {
    fs.unlinkSync(lock)
    fs.rmSync(tmp, { force: true })
  }
}
