import { mkdirSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = path.join(root, 'dist')
mkdirSync(dist, { recursive: true })
copyFileSync(path.join(root, 'src/index.js'), path.join(dist, 'index.js'))
