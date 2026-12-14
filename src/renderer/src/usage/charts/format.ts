/**
 * Compact number formatting for chart axes and tooltips. PURE module: the
 * charts import it, and tests may load it directly.
 */

function trimZeros(fixed: string): string {
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed
}

/** 1 234 567 -> "1.23M"; rounds below a thousand. Non-finite -> "—". */
export function formatCompactValue(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${trimZeros((value / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${trimZeros((value / 1e6).toFixed(2))}M`
  if (abs >= 1e3) return `${Math.round(value / 1e3)}K`
  return `${Math.round(value)}`
}
