export function clamp(value: number, min: number, max: number): number {
  if (value < min) {
    return min
  }
  if (value > max) {
    return max
  }
  return value
}

export function roundCurrency(amount: number): number {
  return Math.round(amount * 100) / 100
}
