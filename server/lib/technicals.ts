import type {
  MaRow,
  OhlcBar,
  PivotRow,
  TaAction,
  TaRow,
  TaSummary,
  TechnicalAnalysis,
} from '@shared/types'

/**
 * A self-contained technical-analysis engine over daily OHLC bars (ascending).
 * It mirrors the Investing.com-style "Technical Summary": a panel of oscillators
 * and moving averages, each classified Buy/Sell/Neutral (plus Overbought/Oversold
 * and volatility flags), aggregated into Strong-Sell … Strong-Buy summaries, with
 * classic pivot-point tables. Values are standard textbook formulas computed from
 * EODHD end-of-day data, so they can differ slightly from other providers, but the
 * signals and structure match. Everything is pure + deterministic.
 */

type Bar = OhlcBar
const closeArr = (b: Bar[]) => b.map((x) => x.close)
const last = <T>(a: T[]): T => a[a.length - 1]
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d
function lastNonNull(a: (number | null)[]): number | null {
  for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]
  return null
}

/* ── series helpers ──────────────────────────────────────────────────────── */
function smaSeries(v: number[], p: number): (number | null)[] {
  const out: (number | null)[] = []
  let sum = 0
  for (let i = 0; i < v.length; i++) {
    sum += v[i]
    if (i >= p) sum -= v[i - p]
    out.push(i >= p - 1 ? sum / p : null)
  }
  return out
}
function emaSeries(v: number[], p: number): (number | null)[] {
  const out: (number | null)[] = new Array(v.length).fill(null)
  if (v.length < p) return out
  const k = 2 / (p + 1)
  let seed = 0
  for (let i = 0; i < p; i++) seed += v[i]
  let prev = seed / p
  out[p - 1] = prev
  for (let i = p; i < v.length; i++) {
    prev = v[i] * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

/* ── oscillators (latest value) ──────────────────────────────────────────── */
function rsiSeries(c: number[], p = 14): (number | null)[] {
  const out: (number | null)[] = new Array(c.length).fill(null)
  if (c.length <= p) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= p; i++) {
    const d = c[i] - c[i - 1]
    if (d >= 0) gain += d
    else loss -= d
  }
  let ag = gain / p
  let al = loss / p
  out[p] = al === 0 ? 100 : 100 - 100 / (1 + ag / al)
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1]
    ag = (ag * (p - 1) + (d > 0 ? d : 0)) / p
    al = (al * (p - 1) + (d < 0 ? -d : 0)) / p
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al)
  }
  return out
}

function trueRanges(b: Bar[]): number[] {
  const tr = [b[0].high - b[0].low]
  for (let i = 1; i < b.length; i++) {
    const pc = b[i - 1].close
    tr.push(Math.max(b[i].high - b[i].low, Math.abs(b[i].high - pc), Math.abs(b[i].low - pc)))
  }
  return tr
}
function atrSeries(b: Bar[], p = 14): (number | null)[] {
  const tr = trueRanges(b)
  const out: (number | null)[] = new Array(b.length).fill(null)
  if (b.length <= p) return out
  let atr = 0
  for (let i = 1; i <= p; i++) atr += tr[i]
  atr /= p
  out[p] = atr
  for (let i = p + 1; i < b.length; i++) {
    atr = (atr * (p - 1) + tr[i]) / p
    out[i] = atr
  }
  return out
}

function adxDI(b: Bar[], p = 14): { adx: number | null; plusDI: number | null; minusDI: number | null } {
  const len = b.length
  if (len <= 2 * p) return { adx: null, plusDI: null, minusDI: null }
  const plusDM = [0]
  const minusDM = [0]
  const tr = [0]
  for (let i = 1; i < len; i++) {
    const up = b[i].high - b[i - 1].high
    const dn = b[i - 1].low - b[i].low
    plusDM.push(up > dn && up > 0 ? up : 0)
    minusDM.push(dn > up && dn > 0 ? dn : 0)
    const pc = b[i - 1].close
    tr.push(Math.max(b[i].high - b[i].low, Math.abs(b[i].high - pc), Math.abs(b[i].low - pc)))
  }
  let trS = 0
  let pS = 0
  let mS = 0
  for (let i = 1; i <= p; i++) {
    trS += tr[i]
    pS += plusDM[i]
    mS += minusDM[i]
  }
  const dxs: number[] = []
  let pdi = 0
  let mdi = 0
  const step = () => {
    pdi = trS === 0 ? 0 : (100 * pS) / trS
    mdi = trS === 0 ? 0 : (100 * mS) / trS
    dxs.push(pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi))
  }
  step()
  for (let i = p + 1; i < len; i++) {
    trS = trS - trS / p + tr[i]
    pS = pS - pS / p + plusDM[i]
    mS = mS - mS / p + minusDM[i]
    step()
  }
  if (dxs.length < p) return { adx: null, plusDI: pdi, minusDI: mdi }
  let adx = 0
  for (let i = 0; i < p; i++) adx += dxs[i]
  adx /= p
  for (let i = p; i < dxs.length; i++) adx = (adx * (p - 1) + dxs[i]) / p
  return { adx, plusDI: pdi, minusDI: mdi }
}

function stochK(b: Bar[], kP = 9, slow = 3): number | null {
  if (b.length < kP + slow) return null
  const raw: number[] = []
  for (let i = kP - 1; i < b.length; i++) {
    let hh = -Infinity
    let ll = Infinity
    for (let j = i - kP + 1; j <= i; j++) {
      hh = Math.max(hh, b[j].high)
      ll = Math.min(ll, b[j].low)
    }
    raw.push(hh === ll ? 50 : (100 * (b[i].close - ll)) / (hh - ll))
  }
  return lastNonNull(smaSeries(raw, slow))
}

function stochRsi(c: number[], p = 14): number | null {
  const r = rsiSeries(c, p).filter((x): x is number => x != null)
  if (r.length < p) return null
  const win = r.slice(-p)
  const mn = Math.min(...win)
  const mx = Math.max(...win)
  return mx === mn ? 50 : (100 * (last(r) - mn)) / (mx - mn)
}

function williamsR(b: Bar[], p = 14): number | null {
  if (b.length < p) return null
  let hh = -Infinity
  let ll = Infinity
  for (let j = b.length - p; j < b.length; j++) {
    hh = Math.max(hh, b[j].high)
    ll = Math.min(ll, b[j].low)
  }
  const c = last(b).close
  return hh === ll ? -50 : (-100 * (hh - c)) / (hh - ll)
}

function cci(b: Bar[], p = 14): number | null {
  if (b.length < p) return null
  const tp = b.map((x) => (x.high + x.low + x.close) / 3)
  const win = tp.slice(-p)
  const mean = win.reduce((a, x) => a + x, 0) / p
  const md = win.reduce((a, x) => a + Math.abs(x - mean), 0) / p
  return md === 0 ? 0 : (last(tp) - mean) / (0.015 * md)
}

function roc(c: number[], p = 12): number | null {
  if (c.length <= p) return null
  const prev = c[c.length - 1 - p]
  return prev === 0 ? null : (100 * (last(c) - prev)) / prev
}

function ultimateOsc(b: Bar[]): number | null {
  const len = b.length
  if (len < 29) return null
  const bp: number[] = []
  const tr: number[] = []
  for (let i = 1; i < len; i++) {
    const pc = b[i - 1].close
    bp.push(b[i].close - Math.min(b[i].low, pc))
    tr.push(Math.max(b[i].high, pc) - Math.min(b[i].low, pc))
  }
  const sum = (a: number[], n: number) => a.slice(-n).reduce((s, x) => s + x, 0)
  const avg = (n: number) => sum(bp, n) / (sum(tr, n) || 1)
  return (100 * (4 * avg(7) + 2 * avg(14) + avg(28))) / 7
}

function bullBearPower(b: Bar[], p = 13): number | null {
  const em = lastNonNull(emaSeries(closeArr(b), p))
  if (em == null) return null
  const lb = last(b)
  return lb.high - em + (lb.low - em)
}

function highsLows(b: Bar[], p = 14): number | null {
  if (b.length < p) return null
  let hh = -Infinity
  let ll = Infinity
  for (let j = b.length - p; j < b.length; j++) {
    hh = Math.max(hh, b[j].high)
    ll = Math.min(ll, b[j].low)
  }
  return 2 * last(b).close - hh - ll // <0 when price sits near the lows
}

function macd(c: number[], fast = 12, slow = 26, sig = 9): { macd: number | null; signal: number | null } {
  const ef = emaSeries(c, fast)
  const es = emaSeries(c, slow)
  const line: (number | null)[] = c.map((_, i) => (ef[i] != null && es[i] != null ? ef[i]! - es[i]! : null))
  const valid = line.filter((x): x is number => x != null)
  return { macd: lastNonNull(line), signal: lastNonNull(emaSeries(valid, sig)) }
}

/* ── classification ──────────────────────────────────────────────────────── */
const rsiAction = (v: number): TaAction => (v >= 70 ? 'overbought' : v <= 30 ? 'oversold' : v > 50 ? 'buy' : v < 50 ? 'sell' : 'neutral')
const stochAction = (v: number): TaAction => (v >= 80 ? 'overbought' : v <= 20 ? 'oversold' : v > 50 ? 'buy' : 'sell')
const williamsAction = (v: number): TaAction => (v >= -20 ? 'overbought' : v <= -80 ? 'oversold' : v > -50 ? 'buy' : 'sell')
const uoAction = (v: number): TaAction => (v >= 70 ? 'overbought' : v <= 30 ? 'oversold' : v > 50 ? 'buy' : 'sell')
const signAction = (v: number): TaAction => (v > 0 ? 'buy' : v < 0 ? 'sell' : 'neutral')
const macdAction = (m: number, s: number): TaAction => (m > s ? 'buy' : m < s ? 'sell' : 'neutral')
const cciAction = (v: number, prev: number | null): TaAction =>
  v > 100 ? 'buy' : v < -100 ? 'sell' : prev != null ? (v >= prev ? 'buy' : 'sell') : 'neutral'
const adxAction = (adx: number, p: number, m: number): TaAction => (adx < 20 ? 'neutral' : p > m ? 'buy' : 'sell')
const atrAction = (cur: number, prev: number | null): TaAction => (prev == null ? 'neutral' : cur > prev ? 'high-vol' : 'low-vol')

function summarize(buy: number, sell: number): TaSummary {
  const t = buy + sell
  if (t === 0) return 'neutral'
  const r = (buy - sell) / t
  if (r >= 0.5) return 'strong-buy'
  if (r >= 0.15) return 'buy'
  if (r <= -0.5) return 'strong-sell'
  if (r <= -0.15) return 'sell'
  return 'neutral'
}
function tally(actions: TaAction[]): { buy: number; sell: number; neutral: number } {
  let buy = 0
  let sell = 0
  let neutral = 0
  for (const a of actions) {
    if (a === 'buy') buy++
    else if (a === 'sell') sell++
    else if (a === 'neutral') neutral++
    // overbought/oversold/high-vol/low-vol are advisory — not counted in the summary
  }
  return { buy, sell, neutral }
}

/* ── pivot points (from the last completed daily bar) ────────────────────── */
function pivotRows(b: Bar[]): PivotRow[] {
  const x = last(b)
  const H = x.high
  const L = x.low
  const C = x.close
  const O = x.open
  const d = H - L
  const P = (H + L + C) / 3
  const r = (v: PivotRow): PivotRow => ({
    name: v.name,
    s3: v.s3 == null ? null : round(v.s3),
    s2: v.s2 == null ? null : round(v.s2),
    s1: v.s1 == null ? null : round(v.s1),
    pivot: v.pivot == null ? null : round(v.pivot),
    r1: v.r1 == null ? null : round(v.r1),
    r2: v.r2 == null ? null : round(v.r2),
    r3: v.r3 == null ? null : round(v.r3),
  })

  const classic = r({ name: 'Classic', pivot: P, r1: 2 * P - L, s1: 2 * P - H, r2: P + d, s2: P - d, r3: H + 2 * (P - L), s3: L - 2 * (H - P) })
  const fib = r({ name: 'Fibonacci', pivot: P, r1: P + 0.382 * d, r2: P + 0.618 * d, r3: P + d, s1: P - 0.382 * d, s2: P - 0.618 * d, s3: P - d })
  const cam = r({ name: 'Camarilla', pivot: P, r1: C + (d * 1.1) / 12, r2: C + (d * 1.1) / 6, r3: C + (d * 1.1) / 4, s1: C - (d * 1.1) / 12, s2: C - (d * 1.1) / 6, s3: C - (d * 1.1) / 4 })
  const wp = (H + L + 2 * C) / 4
  const wood = r({ name: "Woodie's", pivot: wp, r1: 2 * wp - L, s1: 2 * wp - H, r2: wp + d, s2: wp - d, r3: H + 2 * (wp - L), s3: L - 2 * (H - wp) })
  const xd = C < O ? H + 2 * L + C : C > O ? 2 * H + L + C : H + L + 2 * C
  const dem = r({ name: "DeMark's", s3: null, s2: null, s1: xd / 2 - H, pivot: xd / 4, r1: xd / 2 - L, r2: null, r3: null })
  return [classic, fib, cam, wood, dem]
}

/* ── plain-language commentary chips ─────────────────────────────────────── */
function buildCommentary(args: {
  price: number
  rsi: number | null
  macdA: TaAction
  adx: number | null
  adxA: TaAction
  stochA: TaAction
  ma50: number | null
  ma200: number | null
  bbp: number | null
  overall: TaSummary
}): string[] {
  const out: string[] = []
  const { rsi, macdA, adx, adxA, stochA, price, ma50, ma200, bbp } = args
  if (rsi != null) out.push(rsi >= 70 ? 'RSI overbought' : rsi <= 30 ? 'RSI oversold' : rsi > 50 ? 'RSI bullish' : 'RSI bearish')
  out.push(macdA === 'buy' ? 'MACD bullish' : macdA === 'sell' ? 'MACD bearish' : 'MACD flat')
  if (adx != null) out.push(adx >= 25 ? `Strong trend (${adxA === 'sell' ? 'down' : 'up'}, ADX ${round(adx, 0)})` : `Weak/range-bound (ADX ${round(adx, 0)})`)
  if (stochA === 'oversold') out.push('Stochastic oversold')
  else if (stochA === 'overbought') out.push('Stochastic overbought')
  if (ma200 != null) out.push(price >= ma200 ? 'Above 200-day MA' : 'Below 200-day MA')
  if (ma50 != null) out.push(price >= ma50 ? 'Above 50-day MA' : 'Below 50-day MA')
  if (bbp != null) out.push(bbp >= 0 ? 'Bulls in control' : 'Bears in control')
  return out
}

/* ── main entry ──────────────────────────────────────────────────────────── */
export function computeTechnicals(symbol: string, bars: Bar[]): TechnicalAnalysis {
  const b = bars.filter((x) => x && typeof x.close === 'number')
  const c = closeArr(b)
  const price = last(b).close

  // oscillators
  const rsiV = lastNonNull(rsiSeries(c, 14))
  const stochV = stochK(b, 9, 3)
  const stochRsiV = stochRsi(c, 14)
  const { macd: macdV, signal: macdSig } = macd(c)
  const { adx, plusDI, minusDI } = adxDI(b, 14)
  const willV = williamsR(b, 14)
  const cciV = cci(b, 14)
  const cciPrev = b.length > 14 ? cci(b.slice(0, -1), 14) : null
  const atrSer = atrSeries(b, 14)
  const atrV = lastNonNull(atrSer)
  const atrPrev = atrSer.length >= 2 ? atrSer[atrSer.length - 2] : null
  const hlV = highsLows(b, 14)
  const uoV = ultimateOsc(b)
  const rocV = roc(c, 12)
  const bbpV = bullBearPower(b, 13)

  const oscRows: TaRow[] = []
  const push = (name: string, value: number | null, action: TaAction) =>
    oscRows.push({ name, value: value == null ? null : round(value, name.startsWith('ATR') ? 4 : 3), action })

  if (rsiV != null) push('RSI(14)', rsiV, rsiAction(rsiV))
  if (stochV != null) push('STOCH(9,6)', stochV, stochAction(stochV))
  if (stochRsiV != null) push('STOCHRSI(14)', stochRsiV, stochAction(stochRsiV))
  if (macdV != null && macdSig != null) push('MACD(12,26)', macdV, macdAction(macdV, macdSig))
  if (adx != null && plusDI != null && minusDI != null) push('ADX(14)', adx, adxAction(adx, plusDI, minusDI))
  if (willV != null) push('Williams %R', willV, williamsAction(willV))
  if (cciV != null) push('CCI(14)', cciV, cciAction(cciV, cciPrev))
  if (atrV != null) push('ATR(14)', atrV, atrAction(atrV, atrPrev))
  if (hlV != null) push('Highs/Lows(14)', hlV, signAction(hlV))
  if (uoV != null) push('Ultimate Oscillator', uoV, uoAction(uoV))
  if (rocV != null) push('ROC', rocV, signAction(rocV))
  if (bbpV != null) push('Bull/Bear Power(13)', bbpV, signAction(bbpV))

  const oscTally = tally(oscRows.map((r) => r.action))
  const oscillators = { ...oscTally, summary: summarize(oscTally.buy, oscTally.sell), rows: oscRows }

  // moving averages
  const maRows: MaRow[] = []
  const maAction = (ma: number | null): TaAction => (ma == null ? 'neutral' : price > ma ? 'buy' : price < ma ? 'sell' : 'neutral')
  for (const p of [5, 10, 20, 50, 100, 200]) {
    const sma = lastNonNull(smaSeries(c, p))
    const ema = lastNonNull(emaSeries(c, p))
    maRows.push({
      period: p,
      sma: sma == null ? null : round(sma),
      smaAction: maAction(sma),
      ema: ema == null ? null : round(ema),
      emaAction: maAction(ema),
    })
  }
  const maTally = tally(maRows.flatMap((r) => [r.smaAction, r.emaAction]))
  const movingAverages = { ...maTally, summary: summarize(maTally.buy, maTally.sell), rows: maRows }

  const overall = summarize(oscTally.buy + maTally.buy, oscTally.sell + maTally.sell)

  const ma50 = lastNonNull(smaSeries(c, 50))
  const ma200 = lastNonNull(smaSeries(c, 200))
  const commentary = buildCommentary({
    price,
    rsi: rsiV,
    macdA: macdV != null && macdSig != null ? macdAction(macdV, macdSig) : 'neutral',
    adx,
    adxA: adx != null && plusDI != null && minusDI != null ? adxAction(adx, plusDI, minusDI) : 'neutral',
    stochA: stochV != null ? stochAction(stochV) : 'neutral',
    ma50,
    ma200,
    bbp: bbpV,
    overall,
  })

  return {
    symbol,
    asOf: String(last(b).time),
    price: round(price),
    overall,
    oscillators,
    movingAverages,
    pivots: pivotRows(b),
    commentary,
  }
}
