/**
 * A stock's short-term noise from its own IBKR 5-minute bars, and the stall insurance's "how long may
 * the price hover under the target" formula (first passage of a random walk):
 *
 *   P(touch a level d away within n bars) = 2·(1 − Φ(d / (σ·√n)))   →   n = (d / (σ·z))²,  z = Φ⁻¹(1 − p/2)
 *
 * With σ the stock's 5-minute noise, n is how long pure noise would need to cover the rest with
 * probability p. Hovering longer than that is no longer noise — the target is not being reached.
 */
import { etClock } from './indicators'

/** z = Φ⁻¹(1 − p/2) for the offered confidences. */
export const TOUCH_Z = { 50: 0.6745, 60: 0.5244, 70: 0.3853, 80: 0.2533, 90: 0.1257 } as const
export type TouchConfidence = keyof typeof TOUCH_Z

/**
 * The stock's 5-minute noise in dollars: per session, the standard deviation of close-to-close
 * moves; the median across sessions (a news day does not drag it). Null with too few bars.
 */
export function fiveMinSigma(bars: { t: number; c: number }[]): number | null {
  const bySession = new Map<string, number[]>()
  for (const b of bars) {
    if (!(b.c > 0) || !Number.isFinite(b.t)) continue
    const day = etClock(b.t).date
    const list = bySession.get(day) ?? []
    list.push(b.c)
    bySession.set(day, list)
  }
  const sds: number[] = []
  for (const closes of bySession.values()) {
    if (closes.length < 20) continue
    const d = closes.slice(1).map((c, i) => c - closes[i])
    const mean = d.reduce((a, b) => a + b, 0) / d.length
    sds.push(Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (d.length - 1)))
  }
  if (sds.length < 3) return null
  sds.sort((a, b) => a - b)
  const mid = Math.floor(sds.length / 2)
  return sds.length % 2 ? sds[mid] : (sds[mid - 1] + sds[mid]) / 2
}

/** Trading minutes pure noise needs to cover `distance` with the given confidence (5-minute bars, 5 min … 5 sessions). */
export function stallWaitMinutes(distance: number, sigma: number, confidence: TouchConfidence): number {
  const bars = Math.ceil((distance / (sigma * TOUCH_Z[confidence])) ** 2)
  return Math.max(5, Math.min(1950, bars * 5))
}
