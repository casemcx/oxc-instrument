import { clamp, roundCurrency } from '@/utils'

export enum OrderLevel {
  Standard = 'standard',
  Vip = 'vip',
}

export interface OrderConfig {
  vipThreshold: number
  vipDiscount: number
  defaultCurrency: string
}

export interface OrderInput {
  amount: number
  level: OrderLevel
  coupon?: number
  currency?: string
}

export interface OrderSummary {
  finalAmount: number
  currency: string
  discounted: boolean
}

export function calculateOrderTotal(order: OrderInput, config: OrderConfig): OrderSummary {
  const safeAmount = clamp(order.amount, 0, 100_000)
  const isVip = order.level === OrderLevel.Vip && safeAmount >= config.vipThreshold
  const afterVip = isVip ? safeAmount * config.vipDiscount : safeAmount
  const coupon = order.coupon ?? 0
  const finalAmount = roundCurrency(Math.max(0, afterVip - coupon))
  return {
    finalAmount,
    currency: order.currency ?? config.defaultCurrency,
    discounted: isVip || coupon > 0,
  }
}
