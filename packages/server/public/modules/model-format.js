export function formatTokens(n) {
  if (n == null) return '0'
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + 'B'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K'
  return String(n)
}

export function formatCost(cny) {
  if (cny == null) return '¥0.00'
  if (cny >= 1000) return '¥' + cny.toFixed(2)
  if (cny >= 1) return '¥' + cny.toFixed(2)
  return '¥' + cny.toFixed(4)
}
