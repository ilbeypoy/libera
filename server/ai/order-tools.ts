/**
 * Chat tool for single IBKR orders ("tickets"). order_draft only ever produces a DRAFT (nothing
 * reaches the broker) and is HARD-gated on the user's current message: it runs only when that
 * message explicitly tells us to buy or sell (al / sat / buy / sell), or carries the card's edit
 * marker. A short needs its own explicit word (açığa sat / short). Same standing rule as workers:
 * never on the model's initiative, never offered, never from a task or a sub-agent.
 */
import { describeDraft, judgeDraft } from './draft-judge'
import { nanoid } from 'nanoid'
import { getUserById } from '../db'
import { desk } from '../lib/orders/desk'
import { TICKET_ORDER_TYPES } from '../../shared/orders'
import type { ToolEvent } from '../../shared/types'
import type { LocalToolContext } from './tools'
import { workerCommand } from './worker-tools'
import { orderCommand } from './order-gate'

export const ORDER_TOOL_NAMES = new Set(['order_draft'])
export { ORDER_EDIT_MARKER, orderCommand } from './order-gate'

const px = { type: 'number', description: 'Price in USD (cents for ≥ $1).' }

export const orderToolSchemas = [
  {
    type: 'function' as const,
    name: 'order_draft',
    description:
      'Draft ONE IBKR order the user asked for — a buy or a sell, any supported order type, optionally with a stop and/or target. ' +
      'Nothing reaches the broker: the system builds the exact order, the position before → after, IBKR’s preview and checks, and ' +
      'shows the user an order card (Approve / Edit / Reject). Do NOT restate the card’s numbers.\n' +
      'HARD RULES: (1) Call ONLY when the user’s CURRENT message explicitly tells you to buy or sell (e.g. “6 PAYX al”, “AAPL’ın ' +
      'yarısını sat”, “buy 10 NVDA”) or begins with the card’s edit marker “Emir taslağını düzenle (o_…)” — then pass replaces = that ' +
      'id. Never on your own initiative, never offer or ask. (2) A plain sell never touches shares a worker manages — the system ' +
      'enforces it. (3) short: true ONLY when the user explicitly said “açığa sat” / “short”. (4) Use only prices the user gave or ' +
      'agreed to. (5) Ladders, rules, ratchets or several targets are a WORKER, not an order — but ONE buy/sell with a price ' +
      'condition, a stop and/or a target IS an order: “80’e düşerse/dokunursa al” → MIT triggerPrice 80 (or LMT 80), “90’ı geçerse ' +
      'al” → STP stopPrice 90, “%3 geri çekilirse sat” → TRAIL.\n' +
      'Examples: {"symbol":"PAYX","action":"BUY","quantity":{"kind":"shares","shares":6},"orderType":"LMT","limitPrice":101,' +
      '"bracket":{"stopLoss":97,"takeProfit":110.5}} · {"symbol":"AAPL","action":"SELL","quantity":{"kind":"percent","pct":50},' +
      '"orderType":"MKT"} · {"symbol":"NVDA","action":"BUY","quantity":{"kind":"notional","usd":1000},"orderType":"LMT","limitPrice":180,' +
      '"adaptive":"Normal"} · {"symbol":"TSLA","action":"SELL","quantity":{"kind":"all"},"orderType":"TRAIL","trail":{"percent":3}}',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // Writing order matters (arguments are generated in schema order).
        spec: {
          type: 'object',
          additionalProperties: false,
          properties: {
            symbol: { type: 'string', description: 'US stock/ETF ticker.' },
            action: { type: 'string', enum: ['BUY', 'SELL'] },
            quantity: {
              type: 'object',
              additionalProperties: false,
              description:
                'kind "shares" {shares} · "notional" {usd} = whole shares worth usd · "all" = every sellable share (SELL) or the whole short ' +
                '(BUY) · "percent" {pct} of the sellable position (SELL) or of the short (BUY).',
              properties: {
                kind: { type: 'string', enum: ['shares', 'notional', 'all', 'percent'] },
                shares: { type: 'integer' },
                usd: { type: 'number' },
                pct: { type: 'number' },
              },
              required: ['kind'],
            },
            short: { type: 'boolean', description: 'SELL past the shares held opens a short — only on the user’s explicit “açığa sat” / “short”.' },
            orderType: {
              type: 'string',
              enum: [...TICKET_ORDER_TYPES],
              description:
                'MKT · LMT {limitPrice} · STP {stopPrice} · STP LMT {stopPrice, limitPrice} · TRAIL {trail, stopPrice?} · TRAIL LIMIT {trail, ' +
                'limitOffset, stopPrice?} · MIT {triggerPrice} (market once touched) · LIT {triggerPrice, limitPrice} · MOC (market on close) · ' +
                'LOC {limitPrice} (limit on close).',
            },
            limitPrice: px,
            stopPrice: px,
            triggerPrice: px,
            trail: {
              type: 'object',
              additionalProperties: false,
              description: 'Trailing distance: amount (USD) OR percent.',
              properties: { amount: { type: 'number' }, percent: { type: 'number' } },
            },
            limitOffset: { type: 'number', description: 'TRAIL LIMIT: how far beyond the trailing stop the limit sits.' },
            tif: {
              type: 'string',
              enum: ['DAY', 'GTC', 'GTD', 'IOC', 'OPG'],
              description: 'DAY (default) · GTC · GTD {goodTill} · IOC = fill now, cancel the rest (MKT/LMT) · OPG = at the opening auction (MKT/LMT).',
            },
            goodTill: { type: 'string', description: 'GTD only: "YYYY-MM-DD HH:MM" ET.' },
            outsideRth: { type: 'boolean', description: 'Allow pre/post-market fills (LMT / STP LMT only).' },
            adaptive: { type: 'string', enum: ['Patient', 'Normal', 'Urgent'], description: 'IBKR Adaptive algo on a MKT / LMT day order.' },
            bracket: {
              type: 'object',
              additionalProperties: false,
              description: 'Only for an order that OPENS a position: a stop and/or a target at IBKR (one cancels the other).',
              properties: { stopLoss: px, takeProfit: px },
            },
            note: { type: 'string', description: 'One-line rationale from the chat (shown, never executed).' },
            broker: {
              type: 'string',
              description: 'Which connected broker takes this order (a name from the Trading section). Leave it out when one is connected; with several, use the one the user named — if none, ask.',
            },
          },
          required: ['symbol', 'action', 'quantity', 'orderType'],
        },
        replaces: { type: 'string', description: 'Id of the order draft being edited (from the edit marker), if any.' },
      },
      required: ['spec'],
    },
  },
]

type Result = { output: unknown; event: ToolEvent }

export async function executeOrderTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext): Promise<Result> {
  const event: ToolEvent = { id: nanoid(8), name, status: 'running', input: args }
  const fail = (error: string, extra: Record<string, unknown> = {}): Result => {
    const output = { ok: false, error, ...extra }
    return { output, event: { ...event, status: 'error', label: `${name} — ${error.slice(0, 90)}`, output } }
  }
  if (!ctx.tradingTurn) return fail('not_available', { note: 'Order tools are not attached to this turn. Answer normally.' })
  const user = ctx.userId ? await getUserById(ctx.userId) : null
  if (!user) return fail('Orders need a signed-in user.')
  if (ctx.taskRun || ctx.callbackOf || ctx.wake || (ctx.depth ?? 0) > 0) return fail('Orders can only be drafted in the main chat, at the user’s explicit request.')
  if (workerCommand(ctx.userText).create) return fail('the user asked for a WORKER in this message — use worker_draft, not order_draft')
  const spec = (args.spec ?? {}) as Record<string, unknown>
  // The plain cases are read off the message at once; anything else — "order oluştur", "do it" after the order was laid
  // out — is judged from the person's own words with what was said before them, never left to the agent (./draft-judge).
  let cmd = orderCommand(ctx.userText)
  if (!cmd.create && !cmd.editOf) {
    const v = await judgeDraft({ kind: 'order', userText: ctx.userText ?? '', chatId: ctx.chatId, draft: describeDraft(spec) })
    if (!v.yes)
      return fail('not_requested', {
        note: `The user’s current message does not ask for this order (${v.why}), so nothing was drafted. Do not draft or offer an order, and do not ask whether to — continue normally.`,
      })
    cmd = { create: true, side: v.side, short: false, editOf: null }
  }
  if (cmd.side && spec.action && spec.action !== cmd.side)
    return fail(`the user asked to ${cmd.side === 'BUY' ? 'buy' : 'sell'} — this draft would ${spec.action === 'BUY' ? 'buy' : 'sell'}`)
  if (spec.short === true && !cmd.short)
    return fail('short needs the user’s explicit word (“açığa sat” / “short”) in this message — draft a plain sell or ask them')
  // The card's edit marker is authoritative; a model-supplied id counts only if it looks like one.
  const replaces = cmd.editOf ?? (typeof args.replaces === 'string' && /^o_[A-Za-z0-9_-]{6,}$/.test(args.replaces) ? args.replaces : null)
  const r = await desk.draft(user.id, spec, { chatId: ctx.chatId ?? null, shortAllowed: cmd.short })
  if (!r.ok)
    return fail('The order does not compile — fix these and call again, or tell the user (in their language) why it cannot be placed.', {
      errors: r.errors,
    })
  if (replaces) await desk.supersede(user.id, replaces, r.ticket.id)
  const t = r.ticket
  const failed = t.checks.filter((c) => !c.ok && c.level !== 'info').map((c) => `${c.label}: ${c.detail}`)
  const output = {
    ok: true,
    ticketId: t.id,
    status: t.status,
    headline: t.summary.headline,
    position: t.summary.positionText,
    blockedBy: failed,
    note:
      'The order card (exact order, position before → after, IBKR preview, checks) now appears right under your reply. Tell the user ' +
      'in one short sentence, in their language and addressing them directly, that it is ready for their review — do not repeat its ' +
      'numbers. ' +
      (failed.length ? 'Also say briefly which checks block it. ' : '') +
      'Nothing is sent to IBKR until they press Approve.',
  }
  return { output, event: { ...event, status: 'done', label: `Order draft — ${t.summary.headline}`, output } }
}
