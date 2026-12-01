import type { Metric } from './model'

/** "$1.17", "89%", "0.13/day", or a plain number. */
export function formatMetric(m: Pick<Metric, 'value' | 'unit'>) {
  const abs = Math.abs(m.value)
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2
  const n = m.value.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: m.unit === '$' ? 2 : 0 })
  if (!m.unit) return n
  if (m.unit === '$') return m.value < 0 ? `−$${n.slice(1)}` : `$${n}`
  // "1 day", not "1 days": word units ending in s lose it for exactly one.
  const unit = abs === 1 && /^[a-z]{3,}s$/i.test(m.unit) ? m.unit.slice(0, -1) : m.unit
  return `${n}${unit === '%' || unit.startsWith('/') ? '' : ' '}${unit}`
}
