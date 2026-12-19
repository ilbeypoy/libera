/**
 * The trade journal: every worker (and bracket chat order) that bought something, as a trade —
 * what it made, why each lot exited, how far the price went for and against it — and a
 * retrospective "what if": the same bars replayed with other stop / insurance / hold choices.
 * Everything is computed by code from IBKR fills and price bars; the AI only reads it.
 */

/** Why a lot's shares left the position. */
export type ExitKind =
  | 'target' // its take-profit filled
  | 'stall' // the target had been lowered by the stall insurance
  | 'stop' // its stop filled at the planned level
  | 'raisedStop' // a stop that had been moved (insurance, protect, a rule, a trail) filled
  | 'reduce' // a partial close (reduce rule / a change)
  | 'close' // a full close by a rule
  | 'manual' // the user stopped the worker (or the kill switch)
  | 'open' // still held

export interface JournalExit {
  kind: ExitKind
  shares: number
  price: number
  at: number
}

export interface JournalLot {
  lot: number
  /** Shares bought and their average fill. */
  qty: number
  entry: number
  exits: JournalExit[]
  /** Planned stop and target of the lot. */
  stop: number
  target: number | null
}

export interface JournalTrade {
  id: string
  source: 'worker' | 'order'
  name: string
  symbol: string
  side: 'long' | 'short'
  status: string
  /** First entry fill / last exit fill (null while shares are held). */
  openedAt: number
  closedAt: number | null
  shares: number
  avgEntry: number
  avgExit: number | null
  gross: number
  fees: number
  net: number
  /** Planned max loss (incl. estimated fees) — net / risk = R. */
  risk: number | null
  r: number | null
  /** net / cost of the shares bought. */
  returnPct: number
  lots: JournalLot[]
  /** The plan in words: stops, targets, insurance, a buy zone, rules. */
  plan: { stops: number[]; targets: number[]; insurance: string; zone: string | null; rules: string[] }
  /** How each exit came about, in plain words (from the worker's events). */
  exitNotes: string[]
}

/** Best / worst price while held and the best within 5 / 10 sessions after the exit (from bars). */
export interface TradeExcursion {
  /** Highest (a short: lowest) price while held, $ per share from the average entry, and in R. */
  mfe: { price: number; perShare: number; r: number | null } | null
  mae: { price: number; perShare: number; r: number | null } | null
  /** After the last exit: the best price within 5 / 10 sessions (did the target come later?). */
  after5: number | null
  after10: number | null
  /** Where the bars came from. */
  source: string
}

export interface JournalStats {
  trades: number
  closed: number
  wins: number
  winRate: number | null
  net: number
  avgNet: number | null
  avgR: number | null
  best: number | null
  worst: number | null
  /** Lots' shares by how they exited. */
  byExit: Partial<Record<ExitKind, number>>
}

/** A "what if" choice: the plan as it ran with one thing changed. */
export interface WhatIfVariant {
  id: string
  label: string
  /** 'plan' = the plan's stops; a number = a disaster stop this % past the entry. */
  stop?: 'plan' | number
  /** Break-even step at this % of the stop → target way (null = none; undefined = as planned). */
  insurance?: number | null
  /** Stall insurance: zone k σ short of the target, wait for this confidence (null = none). */
  stall?: { sigmas: number; confidence: 50 | 60 | 70 | 80 | 90 } | null
  /** Apply the plan's stop-moving rules (after a target / a fill). */
  ratchet?: boolean
  /** Sell what is left at the close of this session after the entry (null = no limit). */
  holdSessions?: number | null
  /** Targets this many σ short of where they were. */
  targetSigmas?: number
}

export interface WhatIfLotResult {
  lot: number
  exit: ExitKind | 'time' | 'data end'
  price: number
  net: number
}

export interface WhatIfResult {
  variant: string
  label: string
  net: number
  /** net − the replay of the plan as it ran. */
  delta: number
  lots: WhatIfLotResult[]
}

export interface WhatIfTrade {
  id: string
  symbol: string
  name: string
  /** The real result (IBKR fills and commissions). */
  actual: number
  results: WhatIfResult[]
  /** Why it could not be replayed (no bars, …). */
  error?: string
  bars?: number
}

export interface WhatIfSummary {
  variant: string
  label: string
  trades: number
  net: number
  delta: number
  wins: number
  worst: number | null
}
