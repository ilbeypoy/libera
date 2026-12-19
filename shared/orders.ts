/**
 * Chat orders ("tickets"): a single IBKR order the user asks for in chat — buy or sell, any
 * supported order type, optionally with a stop and/or target (an IBKR bracket). Same safety model
 * as workers: drafted only on an explicit al/sat command, the card is computed by the system, and
 * nothing reaches IBKR before a two-step approval bound to the exact plan.
 */
import { z } from 'zod'
import { BROKER_NAMES } from './brokers'
import { EtDateTimeSchema, SymbolSchema } from './worker'
import type { CommissionPlan } from './fees'

export const TICKET_SPEC_VERSION = 1

const Price = z.number().positive().max(1_000_000)

export const TicketQuantitySchema = z.discriminatedUnion('kind', [
  /** Whole shares — a fraction only where the broker takes one (Robinhood: a market order in regular hours). */
  z.object({ kind: z.literal('shares'), shares: z.number().positive().max(100_000) }),
  /** BUY: whole shares worth `usd` at the order's price. */
  z.object({ kind: z.literal('notional'), usd: z.number().positive().max(10_000_000) }),
  /** SELL: every share not managed by a worker · BUY while short: the whole short. */
  z.object({ kind: z.literal('all') }),
  /** A share of the sellable position (SELL) or of the short (BUY to cover). */
  z.object({ kind: z.literal('percent'), pct: z.number().positive().max(100) }),
])

/** Verified on IBKR paper (US stocks via SMART). FOK is rejected there, so it is not offered. */
export const TICKET_ORDER_TYPES = ['MKT', 'LMT', 'STP', 'STP LMT', 'TRAIL', 'TRAIL LIMIT', 'MIT', 'LIT', 'MOC', 'LOC'] as const

export const TicketSpecSchema = z.object({
  version: z.literal(TICKET_SPEC_VERSION).default(TICKET_SPEC_VERSION),
  symbol: SymbolSchema,
  action: z.enum(['BUY', 'SELL']),
  quantity: TicketQuantitySchema,
  /** A SELL beyond the shares held opens a short — only when the user explicitly said so (açığa sat / short). */
  short: z.boolean().default(false),
  orderType: z.enum(TICKET_ORDER_TYPES),
  /** LMT, STP LMT, LIT, LOC. */
  limitPrice: Price.optional(),
  /** STP, STP LMT; the starting stop of TRAIL / TRAIL LIMIT (optional there). */
  stopPrice: Price.optional(),
  /** MIT / LIT: the price that, once touched, releases the order. */
  triggerPrice: Price.optional(),
  /** TRAIL / TRAIL LIMIT: trailing distance in USD or percent (exactly one). */
  trail: z.object({ amount: Price.optional(), percent: z.number().positive().max(50).optional() }).optional(),
  /** TRAIL LIMIT: the limit sits this far beyond the trailing stop. */
  limitOffset: Price.optional(),
  /** OPG = at the opening auction (MKT / LMT); IOC = fill what you can now, cancel the rest. */
  tif: z.enum(['DAY', 'GTC', 'GTD', 'IOC', 'OPG']).default('DAY'),
  goodTill: EtDateTimeSchema.optional(),
  outsideRth: z.boolean().default(false),
  /** IBKR's Adaptive algo on a MKT / LMT order (works it for a better price). */
  adaptive: z.enum(['Patient', 'Normal', 'Urgent']).optional(),
  /** Protection for an order that OPENS a position: an IBKR bracket (the two exits cancel each other). */
  bracket: z.object({ stopLoss: Price.optional(), takeProfit: Price.optional() }).optional(),
  /** Rationale from the chat — shown, never executed. */
  note: z.string().trim().max(800).optional(),
  /** The broker this order goes to (written at draft; an order from before Robinhood has none = IBKR). */
  broker: z.enum(BROKER_NAMES).optional(),
})
export type TicketSpec = z.infer<typeof TicketSpecSchema>
export type TicketSpecInput = z.input<typeof TicketSpecSchema>

/** One exact IBKR order of a ticket (the main order, or a bracket exit). */
export interface TicketOrder {
  key: 'O' | 'O.TP' | 'O.SL'
  action: 'BUY' | 'SELL'
  orderType: (typeof TICKET_ORDER_TYPES)[number]
  qty: number
  limitPrice: number | null
  stopPrice: number | null
  triggerPrice: number | null
  trailAmount: number | null
  trailPercent: number | null
  limitOffset: number | null
  tif: TicketSpec['tif']
  goodTill: string | null
  outsideRth: boolean
  adaptive: TicketSpec['adaptive'] | null
  parentKey: 'O' | null
}

export interface TicketPlan {
  symbol: string
  quantity: number
  /** Price used for the notional and risk: the order's own price, or the live quote for MKT/MOC/TRAIL. */
  refPrice: number
  refSource: 'order' | 'quote'
  /** IBKR position before → after a full fill (signed; + long, − short). */
  positionBefore: number
  positionAfter: number
  /** Of positionBefore, shares held by running workers (never sold by a ticket). */
  workerShares: number
  orders: TicketOrder[]
}

export interface TicketSummary {
  headline: string
  quantityText: string
  positionText: string
  notional: number
  /** With a bracket stop: the loss if it fills at its price. */
  maxLoss: number | null
  /** Estimated IBKR fees (shared/fees.ts): this order, and its stop / target exit if one fills. */
  fees?: { plan: CommissionPlan; order: number; exitAtStop: number | null; exitAtTarget: number | null }
  /** maxLoss + the order's fee + the stop's fee. */
  maxLossNet?: number | null
  ordersText: string[]
  warnings: string[]
}

export type TicketStatus =
  | 'draft'
  | 'rejected'
  | 'expired'
  | 'working' // sent to IBKR, not (fully) done
  | 'filled' // the main order filled completely
  | 'partial' // ended with part of the main order filled
  | 'cancelled' // ended without a fill
  | 'error'

export const ACTIVE_TICKET_STATUSES: TicketStatus[] = ['working']

/** Live state of one submitted order. */
export interface TicketOrderState {
  key: TicketOrder['key']
  orderId: number
  /** The IBKR API client that placed it — only that client's app instance tracks the ticket. */
  clientId: number
  permId: number | null
  status: string
  filled: number
  avgFillPrice: number | null
  lastError: string | null
  cancelRequested: boolean
}

export interface TicketFill {
  execId: string
  key: TicketOrder['key']
  side: string
  shares: number
  price: number
  commission: number | null
  at: number
}

export interface TicketRecord {
  id: string
  symbol: string
  status: TicketStatus
  spec: TicketSpec
  plan: TicketPlan
  summary: TicketSummary
  planHash: string
  checks: { id: string; label: string; ok: boolean; detail: string; level?: 'block' | 'info' }[]
  preview: { commission: number | null; initMarginChange: number | null; warning: string | null } | null
  orders: TicketOrderState[]
  fills: TicketFill[]
  chatId: string | null
  account: string | null
  error: string | null
  createdAt: number
  updatedAt: number
  approvedAt: number | null
  endedAt: number | null
}
