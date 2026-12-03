import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { calculateOrderTotal, OrderLevel } from '@/services/order'
import type { OrderConfig, OrderSummary } from '@/services/order'

function loadConfig(): OrderConfig {
  const raw = readFileSync(new URL('./config.json', import.meta.url), 'utf8')
  return JSON.parse(raw) as OrderConfig
}

export function run(): OrderSummary[] {
  const config = loadConfig()
  return [
    calculateOrderTotal({ amount: 200, level: OrderLevel.Vip, coupon: 10 }, config),
    calculateOrderTotal({ amount: 50, level: OrderLevel.Standard, currency: 'USD' }, config),
    calculateOrderTotal({ amount: -10, level: OrderLevel.Standard }, config),
  ]
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const results = run()
  const coverage = (globalThis as { __coverage__?: Record<string, unknown> }).__coverage__ ?? {}
  console.log(JSON.stringify({ results, instrumentedFiles: Object.keys(coverage).length }, null, 2))
}
