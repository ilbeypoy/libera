/**
 * Chat tools for trade workers.
 *
 * worker_draft only ever produces a DRAFT (nothing reaches the broker) and is HARD-gated on
 * the user's current message: it runs only when that message explicitly commands creating a
 * worker/workflow, or carries the approval card's edit marker. The model can't create one on
 * its own initiative, in a scheduled task, or from a sub-agent — the user's standing rule.
 */
import { describeDraft, judgeDraft } from './draft-judge'
import { groups } from '../lib/workers/groups'
import { nanoid } from 'nanoid'
import { getUserById } from '../db'
import { workers } from '../lib/workers/engine'
import { profileForAi } from '../lib/workers/stock-profile'
import { journal, whatIf } from '../lib/workers/journal-service'
import { getMacroEvents, getNextExDividend } from '../lib/eodhd'
import type { ToolEvent } from '../../shared/types'
import type { LocalToolContext } from './tools'
import { orderCommand } from './order-gate'
import { BROKER_LABEL, brokerOf, connectedBrokers, type BrokerName } from '../lib/broker'
import { workers as workerEngine } from '../lib/workers/engine'

export const WORKER_TOOL_NAMES = new Set(['worker_draft', 'worker_group_draft', 'worker_list', 'worker_get', 'stock_profile', 'trade_journal', 'broker_account', 'broker_quote'])

// Imperative (or polite-request) forms only: "worker oluştur", "workflow'u kur", "işçi oluşturalım",
// "worker oluşturur musun", "create the worker". Questions like "oluşturabilir miyiz?" don't match.
const VERB_TR = '(?:oluştur|olustur|kur|yarat|hazırla|hazirla|başlat|baslat)(?:alım|alim|un|sana|ur\\s+mus[uı]n(?:uz)?)?'
const CREATE_TR = new RegExp(`(?:worker|workflow|işçi|isci)\\S*\\s+(?:\\S+\\s+){0,2}?${VERB_TR}(?=[\\s.!?,;:)]|$)`, 'i')
const CREATE_EN = /\b(?:create|make|set\s*up|build|launch)\s+(?:\S+\s+){0,3}?(?:worker|workflow)s?\b/i
// Explicit negations veto everything ("worker oluşturma", "don't create a worker yet").
const NEGATION = /\b(?:don'?t|do\s+not|never|not\s+yet)\b|sakın|sakin|(?:oluştur|olustur|kur|yarat)(?:ma|mayın|mayin)\b/i
/** Inserted into the composer by the approval card's Edit button (a single worker, or a group). */
export const EDIT_MARKER = /worker\s+taslağını\s+düzenle\s*\((w_[A-Za-z0-9_-]{6,})\)/i
export const GROUP_EDIT_MARKER = /worker\s+grubunu\s+düzenle\s*\((g_[A-Za-z0-9_-]{6,})\)/i
/** Inserted by a RUNNING worker's Edit button (card, Workers page, Telegram link): a change to that worker. */
export const LIVE_EDIT_MARKER = /çalışan\s+worker['’]?ı\s+düzenle\s*\((w_[A-Za-z0-9_-]{6,})\)/i

export function workerCommand(text: string | undefined): { create: boolean; editOf: string | null; reviseOf: string | null } {
  const t = (text ?? '').trim()
  const live = LIVE_EDIT_MARKER.exec(t)
  if (live) return { create: false, editOf: null, reviseOf: live[1] }
  const edit = EDIT_MARKER.exec(t) ?? GROUP_EDIT_MARKER.exec(t)
  if (edit) return { create: true, editOf: edit[1], reviseOf: null }
  if (!t || NEGATION.test(t)) return { create: false, editOf: null, reviseOf: null }
  // English: a command, not a how-to question ("how do I create a worker?").
  const en = CREATE_EN.test(t) && !/\bhow\b/i.test(t) && !/\?\s*$/.test(t)
  return { create: CREATE_TR.test(t) || en, editOf: null, reviseOf: null }
}

// A change to a running worker, said in words: the message is about a worker and tells us to change
// something ("PAYX worker'ında stopu 99'a çek", "worker'daki sigortayı %95 yap"). Polite requests count
// ("çeker misin"); negations ("değiştirme", "don't") and ability questions ("çekebilir miyiz?") don't.
const EDIT_TR =
  /(?:düzenle|duzenle|değiştir|degistir|güncelle|guncelle|çek|cek|taşı|tasi|yükselt|yukselt|düşür|dusur|ekle|kaldır|kaldir|sil|çıkar|cikar|yap|uzat|kısalt|kisalt|ayarla|iptal\s+et)(?:[aeıiuü]?r\s+m[ıiuü]s[ıiuü]n(?:[ıiuü]z)?)?(?=[\s.!?,;:)]|$)/i
const EDIT_EN = /\b(?:change|move|raise|lower|update|edit|add|remove|delete|set|cancel)\b/i
const EDIT_NEGATION = /(?:değiştirme|degistirme|düzenleme|duzenleme|çekme|cekme|yapma|ekleme|kaldırma|kaldirma|silme|dokunma)\b|\b(?:don'?t|do\s+not|never)\b/i
export function workerEditCommand(text: string | undefined): boolean {
  const t = (text ?? '').trim()
  if (LIVE_EDIT_MARKER.test(t)) return true
  if (!t || !workerMention(t) || EDIT_NEGATION.test(t) || /(?:ebilir|abilir)\s+mi/i.test(t)) return false
  return EDIT_TR.test(t) || (EDIT_EN.test(t) && !/\bhow\b/i.test(t) && !/\?\s*$/.test(t))
}

const px = { type: 'number', description: 'Price in USD (cents for ≥ $1, e.g. 97.2 or 104.35).' }
const cmp = { type: 'string', enum: ['>=', '<='] }
const instrument = {
  type: 'object',
  additionalProperties: false,
  description: 'A US stock/ETF (secType STK) or an index (secType IND).',
  properties: {
    symbol: { type: 'string', description: 'Ticker, e.g. AAPL, QQQ, or index SPX, NDX, VIX, RUT.' },
    secType: { type: 'string', enum: ['STK', 'IND'] },
    exchange: { type: 'string', description: 'Index listing exchange: SPX/VIX → CBOE, NDX → NASDAQ, RUT → RUSSELL.' },
  },
  required: ['symbol'],
}
const tierQty = {
  type: 'object',
  additionalProperties: false,
  description:
    'kind "shares" {shares}; kind "portion" {num, den, of: "position" (of the full quantity, default) | "remaining" (of what earlier tiers left)}; kind "rest" = everything not yet assigned (last tier only).',
  properties: {
    kind: { type: 'string', enum: ['shares', 'portion', 'rest'] },
    shares: { type: 'integer' },
    num: { type: 'integer' },
    den: { type: 'integer' },
    of: { type: 'string', enum: ['position', 'remaining'] },
  },
  required: ['kind'],
}
const nativeCondition = {
  type: 'object',
  additionalProperties: false,
  description:
    'IBKR evaluates these itself. kind "price" {instrument, op, value}; "percentChange" {instrument, op, value = % vs prior close}; ' +
    '"volume" {instrument, op, value}; "time" {op, at "YYYY-MM-DD HH:MM" ET}; "execution" {symbol} = any fill in that symbol in this account; "margin" {op, value = cushion %}.',
  properties: {
    kind: { type: 'string', enum: ['price', 'percentChange', 'volume', 'time', 'execution', 'margin'] },
    instrument,
    op: cmp,
    value: { type: 'number' },
    at: { type: 'string' },
    symbol: { type: 'string' },
  },
  required: ['kind'],
}
const indicator = {
  type: 'object',
  additionalProperties: false,
  description:
    'Computed from IBKR bars (regular hours). kind: price | sma | ema | rsi | atr | vwap | rvol | high | low | open | sessionHigh | ' +
    'sessionLow | entry; period (sma/ema/rsi/atr/rvol/high/low); timeframe 5m | 15m | 1h | 1d (default 1d); instrument (default this ' +
    'stock). high/low = highest high / lowest low of the last `period` COMPLETED bars; vwap = today’s session VWAP; rvol = today’s ' +
    'volume vs the `period`-day average (1d only); open / sessionHigh / sessionLow = today’s regular session so far; entry = this ' +
    'worker’s average entry fill; change = today’s % change vs the prior close (compare with another instrument’s, e.g. a sector ETF); ' +
    'avwap = VWAP anchored at `anchor` (YYYY-MM-DD, e.g. the panic day); orHigh / orLow = the high / low of the first `period` minutes ' +
    '(default 30) of today’s session.',
  properties: {
    kind: {
      type: 'string',
      enum: ['price', 'sma', 'ema', 'rsi', 'atr', 'vwap', 'rvol', 'high', 'low', 'open', 'sessionHigh', 'sessionLow', 'entry', 'change', 'avwap', 'orHigh', 'orLow'],
    },
    period: { type: 'integer' },
    timeframe: { type: 'string', enum: ['5m', '15m', '1h', '1d'] },
    instrument,
    anchor: { type: 'string', description: 'avwap: the first day, "YYYY-MM-DD".' },
  },
  required: ['kind'],
}
const operand = {
  description:
    'A number, another indicator object (e.g. {"kind":"sma","period":200}), or an expression price {of: indicator, offset: {usd | pct | ' +
    'atr}} — a SIGNED distance in USD, % of it, or multiples of the daily ATR 14, e.g. SMA 200 − 0.5 ATR = ' +
    '{"of":{"kind":"sma","period":200},"offset":{"atr":-0.5}}.',
}
const trigger = {
  type: 'object',
  additionalProperties: false,
  description:
    'Set `on` and ONLY that kind’s fields. Examples:\n' +
    '{"on":"fill","what":"tp","tier":1} — first execution of TP1 (complete:true waits for the whole tier; what: entry|tp|sl; entry tier 1 = first entry, 2.. = adds)\n' +
    '{"on":"price","op":">=","value":104.2} — this stock (or instrument: {...}) trades at/above\n' +
    '{"on":"indicator","left":{"kind":"rsi","period":14},"op":"<=","right":30} — live: every update\n' +
    '{"on":"indicator","left":{"kind":"price"},"op":"crossAbove","right":{"kind":"sma","period":200},"at":"close"} — only completed bars of left’s timeframe that close after the rule is armed (a daily close above SMA 200)\n' +
    '{"on":"sessions","since":"entryFilled","count":10,"at":"close"} — the close of the 10th session; the base event’s session is session 1\n' +
    '{"on":"earnings","timing":"before"} — 15 min before the close of the last session before the report (sessionsEarlier: 0–3 moves it earlier); ' +
    '{"on":"earnings","timing":"after"} — the open of the first session after it (the date is fixed on the card from EODHD)\n' +
    '{"on":"open","op":"<=","value":99.5} — a session (after the rule starts) opens at/below 99.50 (a gap); pct instead of value = % vs the prior close (e.g. -3)\n' +
    '{"on":"sessions","since":"activated","count":1,"at":"open","offsetMin":15} — 15 minutes after the open of session 1 (negative = before the close)\n' +
    '{"on":"daily","at":"15:45"} — every session from 15:45 ET until its close; with guards it fires on the first day they hold (e.g. judge the day ' +
    'at 15:45: price ≤ support → {"do":"close","auction":true} sells in the closing auction)\n' +
    '{"on":"time","at":"2026-10-02 15:30"} (ET) · {"on":"elapsed","since":"entryFilled","minutes":120} · {"on":"worker","workerId":"w_…","event":"tookProfit"}',
  // Property ORDER matters: arguments are generated in schema order, so every kind's fields must
  // appear in the order they are written (indicator: left → op → right → at; sessions: since →
  // count → at). With `left` after `op`, the model could never emit `op` once it wrote `left`.
  properties: {
    on: { type: 'string', enum: ['fill', 'price', 'time', 'elapsed', 'worker', 'indicator', 'sessions', 'earnings', 'open', 'daily'] },
    what: { type: 'string', enum: ['entry', 'tp', 'sl'] },
    tier: { type: 'integer' },
    complete: { type: 'boolean' },
    instrument,
    left: indicator,
    op: { type: 'string', enum: ['>=', '<=', 'crossAbove', 'crossBelow'], description: 'price / open: >= | <= · indicator: >= | <= | crossAbove | crossBelow (required)' },
    right: operand,
    value: { type: 'number' },
    pct: { type: 'number', description: 'open: % vs the prior close instead of value (signed).' },
    since: { type: 'string', enum: ['activated', 'entryFilled', 'tookProfit'], description: 'tookProfit = the first take-profit fill.' },
    count: { type: 'integer' },
    minutes: { type: 'integer' },
    at: { type: 'string', description: 'time: "YYYY-MM-DD HH:MM" ET · daily: "HH:MM" ET · indicator: live|close · sessions: open|close' },
    workerId: { type: 'string' },
    event: { type: 'string', enum: ['activated', 'entryFilled', 'tookProfit', 'stoppedOut', 'closed'] },
    timing: { type: 'string', enum: ['before', 'after'] },
    sessionsEarlier: { type: 'integer' },
    offsetMin: { type: 'integer', description: 'sessions: minutes after that open (negative: before that close).' },
  },
  required: ['on'],
}
const guard = {
  type: 'object',
  additionalProperties: false,
  description:
    'kind "filled" {what, tier? (entry: 1 = first entry, 2.. = adds), is}; kind "price" {instrument?, op, value}; kind "position" {is: open|flat}; ' +
    'kind "indicator" {left: indicator, op: >= | <=, right: number, indicator or expression price, at: "live" (default) | "close" ' +
    '(the last completed bar), ever: true = it has held at least once since the worker started, not: true = it must NOT hold}.',
  // In writing order per kind (see the trigger schema): indicator = left → op → right.
  properties: {
    kind: { type: 'string', enum: ['filled', 'price', 'position', 'indicator'] },
    what: { type: 'string', enum: ['entry', 'tp', 'sl'] },
    tier: { type: 'integer' },
    is: { description: 'boolean for "filled"; "open" | "flat" for "position"' },
    instrument,
    left: indicator,
    op: cmp,
    right: operand,
    at: { type: 'string', enum: ['live', 'close'] },
    ever: { type: 'boolean' },
    not: { type: 'boolean' },
    value: { type: 'number' },
  },
  required: ['kind'],
}
const action = {
  type: 'object',
  additionalProperties: false,
  description:
    'do "moveStop" {to: price | "breakeven", tiers?: [SL tier numbers]} — only ever tightens; do "moveTarget" {tier, to}; ' +
    'do "cancelEntry" (every unfilled entry order, adds included); do "close" {auction?} (cancel everything, exit at market; auction: ' +
    'true = in the closing auction, market-on-close, before 15:50 ET); ' +
    'do "reduce" {percent | shares} — sell that part of the OPEN position at market (widest-stop lots first; what stays keeps its stop/target); ' +
    'do "notify" {message}; do "pause" {message} — a checkpoint: tell the user and pause the worker (no more rules, no new buys from ' +
    'a buy zone) until they resume or change it; its stops and targets stay at IBKR; do "trail" {usd | pct | atr, tiers?} — from then ' +
    'on our engine trails the stops that far behind the best price (only tightens; IBKR keeps the last level). moveStop "to" can also ' +
    'be an expression price (see the operand), worked out when the rule fires — never looser, and skipped if at or through the price; ' +
    'moveStop {confirm: true} = ask the user first: the move becomes a change card they approve from Telegram. do "askAI" {message} = ' +
    'call YOU back later in this chat with that question: you research then and may propose a change card (the user approves it).',
  properties: {
    do: { type: 'string', enum: ['moveStop', 'moveTarget', 'cancelEntry', 'close', 'reduce', 'notify', 'pause', 'trail', 'askAI'] },
    to: { description: 'moveStop: a price, "breakeven", or an expression price {of, offset}; moveTarget: a price.' },
    tiers: { type: 'array', items: { type: 'integer' } },
    confirm: { type: 'boolean', description: 'moveStop: ask the user first (a change card on Telegram).' },
    tier: { type: 'integer' },
    percent: { type: 'number', description: 'reduce: % of the open shares (rounded, at least 1).' },
    shares: { type: 'integer', description: 'reduce: exact share count.' },
    message: { type: 'string' },
    auction: { type: 'boolean', description: 'close: in the closing auction (market-on-close).' },
    usd: { type: 'number', description: 'trail: distance in USD.' },
    pct: { type: 'number', description: 'trail: distance in %.' },
    atr: { type: 'number', description: 'trail: distance in daily ATR 14 multiples.' },
  },
  required: ['do'],
}
// What the model needs to explain, set and change insurance ("sigorta") — the system computes the prices.
const INSURANCE_NOTE =
  'Insurance ("sigorta") — two kinds, BOTH OFF by default (the stop stays where the user put it, under a support, on ' +
  'purpose); each worker can take either or both. Never compute or restate prices: the card (and worker_get ' +
  'lots[].insurance) shows every trigger, zone, wait and break-even. ' +
  '(1) Break-even step {"on":true,"level":N}: once the price covers N% of the way from a lot’s stop to its target, IBKR moves ' +
  'that lot’s stop to its fee-covered break-even (entry + both commissions per share + 1¢; on 2-share lots ~$1 a share above ' +
  'the entry). It never sells at the trigger — it only moves the stop once (not trailing), set when drafted; a rule that later ' +
  'raises the stop also raises it. For trades the user wants certainty on (earnings ahead, weak thesis, big size). ' +
  '(2) The user’s own "takılırsa hedefe in" {"stall":{"on":true}}: the stop never moves. Near a target the price hovers — normal for ' +
  'the stock’s own 5-minute noise σ for a while. The zone is sigmas·σ under the target (default 1σ; or "way": N% of the ' +
  'stop→target way); the wait is how long pure noise would need to cover the rest with `confidence`% probability: ' +
  'n = (d / (σ·z))² five-minute bars, z = Φ⁻¹(1 − p/2), default 80% (PAYX TP1 104.20, σ ≈ $0.15 → zone 104.05, ~80 trading ' +
  'minutes). If the target has not filled by then, it drops to the zone and sells there. "minutes" sets a fixed wait instead. ' +
  'Mechanical tests 2026-09 (all panic drops, not the user’s hand-picked ones — say so when quoting): near-target reversals are rare ' +
  '(2 of 110 trades that came close); the break-even step cut ~2–10 winners per stop saved on bounces at real resistances; ' +
  'the formula version cost ≈ nothing (±$0.05 a trade) but saved little, while fixed short waits (5–20 min) cost more — they ' +
  'sell winners that are only hovering. On the user’s own structure (support stop, 3 targets) both were ≈ neutral, and the stop ' +
  'ratchet after TP1/TP2 was the costly part (+0.61% → +0.40% a trade). Set only what the user asks in THIS trade: ' +
  '"sigortasız" → {"on":false,"stall":{"on":false}}; "başa baş %95" → {"on":true,"level":95}; "benim sigortam"/"takılırsa ' +
  'hedefe in" → {"on":false,"stall":{"on":true}}; "20 dakika beklesin" → stall.minutes 20; "2σ" → stall.sigmas 2. Leave out ' +
  'everything else (the user’s Settings fill it). Never switch insurance on or off unless the user asks.'

// The buy zone ("alım aralığı") and what happens around it — every choice is per worker; Settings only fill the gaps.
const BAND_NOTE =
  'A buy zone instead of a fixed entry price (orderType "LMT", leave limitPrice/tif/goodTill out, no adds). Our engine watches the ' +
  'price live and sends the brackets to IBKR only while it trades inside [min, max], as a limit at the price + a small margin, never ' +
  'beyond the zone; each placement is a DAY order (nothing waits at IBKR overnight). Size and risk use the zone’s worst price. Under ' +
  'the zone (a long) the orders are pulled so nothing is bought there; over it they stay but can only fill back inside. Map the ' +
  'user’s words, and leave out whatever they did not say (their Settings fill it): "100.32–101.00 arası al" → min/max; "3 gün / 3 ' +
  'seans içinde" → window {"kind":"sessions","count":3} (counted from when the worker starts; the session it starts in is 1); "cuma ' +
  'kapanışına kadar" → {"kind":"until","at":"YYYY-MM-DD 16:00"}; "iptal edene kadar" → {"kind":"gtc"}; "şunun altına düşerse hiç ' +
  'girme / tez bozulur" → invalid (the entry is cancelled for good); under / over the zone: "bekle" → "wait", "haber ver" → ' +
  '"notify" (once a day per side), "iptal et" → "cancel" (below / above separately); "açılışta ilk 15 dakika bekle" → skipOpenMin 15 ' +
  '(the first minutes of a session: it neither buys nor cancels); "iğneye takılmasın" → confirm "5m" (cancelling and notices wait ' +
  'for a 5-minute close); "…’i görürse o gün kovalama, yarın tekrar kur" → chase (a long: over max; once a session trades there, no ' +
  'buys for the rest of that session even back inside the zone, the next session re-arms); a side’s "o gün girme" → "skipDay", ' +
  '"dur ve konuşalım" → "pause" (the user resumes or changes it); "pre-market kapısı" → premarket true (the last pre-market trade ' +
  'decides the day: thesis level, sides, chase — orders only in regular hours); "15:45’ten sonra girme" → stopBeforeCloseMin 15; ' +
  'dailyNote (default on) = a note at each close without a buy (price, sessions left); "düşerken alma, dipten dönünce al" → bounce ' +
  '{"usd":0.30} (or pct / atr) off the session’s low; margin: "auto" (⅓ of the stock’s 5-minute ' +
  'noise), {"kind":"usd","usd":0.02} or {"kind":"pct","pct":0.05}. ' +
  'Ending (thesis level, window, a side set to cancel) cancels the entry, tells the user why with a re-plan link — a new worker still ' +
  'needs their explicit command. Needs real-time IBKR data to act on time.'
// Thesis rules: conditions under which the idea is wrong, as real rules (a note is never executed).
const THESIS_NOTE =
  'Event → action rules. The user’s thesis conditions go HERE (the note is never executed) — only the ones they state: before the ' +
  'fill → the buy zone’s invalid level or a rule with cancelEntry; after the fill, their choice per trade: close / tighten the stop ' +
  '(moveStop to a price, "breakeven", or an expression like {"of":{"kind":"price"},"offset":{"pct":-1}} = 1% under the price, ' +
  '{"of":{"kind":"low","period":3},"offset":{"usd":-0.01}} = a cent under the 3-day low) / notify / pause (a checkpoint). Examples: ' +
  '"10 seans içinde 104.18’i geri alamazsa kapat" → {"id":"t10","when":{"on":"sessions","since":"entryFilled","count":10,"at":"close"},' +
  '"if":[{"kind":"indicator","left":{"kind":"price"},"op":"<=","right":104.18}],"then":[{"do":"close"}]}; "99.50’nin altında ' +
  'açılırsa ekleme yapma" → {"id":"gap","when":{"on":"open","op":"<=","value":99.5},"then":[{"do":"cancelEntry"},{"do":"notify",' +
  '"message":"…"}]}; "10 seansta kontrol et, haber ver ve dur" → then [{"do":"pause","message":"…"}]; "5. seansta bana sor / sen bir ' +
  'bak" → then [{"do":"askAI","message":"…"}]; "stopu çekmeden önce bana sor" → moveStop {…, "confirm":true}; "TP2’den sonra $2.40 geriden ' +
  'takip et" → {"when":{"on":"fill","what":"tp","tier":2},"then":[{"do":"trail","usd":2.4}]}; "TP2 dolarsa ve en az bir gün SMA200 ' +
  'üstünde kapandıysa stop 104" → if [{"kind":"indicator","left":{"kind":"price"},"op":">=","right":{"kind":"sma","period":200},' +
  '"at":"close","ever":true}]; "TP1’den 5 seans sonra hâlâ SMA200 üstü kapanış yoksa" → {"on":"sessions","since":"tookProfit",' +
  '"count":5} with that guard and "not":true.'

const specSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Short human name, e.g. "AAPL 3-tier swing".' },
    symbol: { type: 'string', description: 'US stock/ETF ticker to trade.' },
    side: { type: 'string', enum: ['long', 'short'] },
    sizing: {
      type: 'object',
      additionalProperties: false,
      description:
        'kind "shares" {shares}; "notional" {usd} = whole shares worth usd; "risk" {usd} = size so the full stop-out loses ≤ usd; ' +
        '"accountPct" {pct} = buy pct% of the account’s net liquidation; "riskPct" {pct} = full stop-out loses ≤ pct% of net liquidation.',
      properties: {
        kind: { type: 'string', enum: ['shares', 'notional', 'risk', 'accountPct', 'riskPct'] },
        shares: { type: 'integer' },
        usd: { type: 'number' },
        pct: { type: 'number' },
      },
      required: ['kind'],
    },
    entry: {
      type: 'object',
      additionalProperties: false,
      properties: {
        orderType: { type: 'string', enum: ['LMT', 'MKT', 'STP', 'STP LMT'] },
        limitPrice: px,
        stopPrice: px,
        tif: { type: 'string', enum: ['DAY', 'GTC', 'GTD'] },
        goodTill: { type: 'string', description: 'GTD only: "YYYY-MM-DD HH:MM" ET.' },
        outsideRth: { type: 'boolean' },
        conditions: { type: 'array', items: nativeCondition },
        conditionsLogic: { type: 'string', enum: ['and', 'or'] },
        band: {
          type: 'object',
          additionalProperties: false,
          description: BAND_NOTE,
          properties: {
            min: px,
            max: px,
            window: {
              type: 'object',
              additionalProperties: false,
              description: 'kind "sessions" {count} · "until" {at "YYYY-MM-DD HH:MM" ET} · "gtc" (until stopped).',
              properties: { kind: { type: 'string', enum: ['sessions', 'until', 'gtc'] }, count: { type: 'integer' }, at: { type: 'string' } },
              required: ['kind'],
            },
            below: { type: 'string', enum: ['wait', 'notify', 'skipDay', 'pause', 'cancel'], description: 'Price under the zone.' },
            above: { type: 'string', enum: ['wait', 'notify', 'skipDay', 'pause', 'cancel'], description: 'Price over the zone.' },
            invalid: { type: 'number', description: 'Thesis level (a long: under min): the entry is cancelled for good once the price gets there.' },
            chase: { type: 'number', description: 'No-chase level (a long: over max): a session that reaches it buys nothing more that day; the next re-arms.' },
            premarket: { type: 'boolean', description: 'Pre-market gate: the last pre-market trade decides the day.' },
            skipOpenMin: { type: 'integer', description: 'Minutes after the open when it neither buys nor cancels.' },
            stopBeforeCloseMin: { type: 'integer', description: 'No new buys in the last N minutes of a session.' },
            confirm: { type: 'string', enum: ['live', '5m'] },
            dailyNote: { type: 'boolean', description: 'A note at each close without a buy (default on).' },
            bounce: {
              type: 'object',
              additionalProperties: false,
              description: 'Don’t catch a falling price: buy only once it is this far up from the session’s low — one of usd | pct | atr.',
              properties: { usd: { type: 'number' }, pct: { type: 'number' }, atr: { type: 'number' } },
            },
            margin: {
              type: 'object',
              additionalProperties: false,
              properties: { kind: { type: 'string', enum: ['auto', 'usd', 'pct'] }, usd: { type: 'number' }, pct: { type: 'number' } },
              required: ['kind'],
            },
          },
          required: ['min', 'max'],
        },
        adds: {
          type: 'array',
          description:
            'More entry tiers (kademeli giriş, max 5), same tif/outsideRth as the entry. LMT below the first entry (long; above for a ' +
            'short) = buy the dip; STP / STP LMT above it = pyramid into strength. qty like the ladders; the first entry buys whatever ' +
            'the adds leave. Every stop must sit beyond EVERY tier. Optional per-tier conditions are ANDed with the shared ones.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              orderType: { type: 'string', enum: ['LMT', 'STP', 'STP LMT'] },
              limitPrice: px,
              stopPrice: px,
              qty: tierQty,
              conditions: { type: 'array', items: nativeCondition },
            },
            required: ['orderType', 'qty'],
          },
        },
      },
      required: ['orderType'],
    },
    takeProfits: {
      type: 'array',
      description: 'Nearest target first. May cover less than the whole position (the rest is a runner).',
      items: { type: 'object', additionalProperties: false, properties: { price: px, qty: tierQty }, required: ['price', 'qty'] },
    },
    noStop: {
      type: 'boolean',
      description:
        'true ONLY when the user explicitly wants no price stop for this trade ("stopsuz", "stop koyma") — a long only; then ' +
        'stopLosses is []. The most it can lose is the whole position; the notional cap (Settings → risk limits, always on) must ' +
        'hold. Add a time exit (e.g. 21 sessions → close) unless the user says otherwise; a rule can place a stop later ' +
        '(moveStop, e.g. once the price passes a peak).',
    },
    stopLosses: {
      type: 'array',
      description: 'Nearest stop first; must cover every share (last tier qty {kind:"rest"}). [] only with noStop.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          price: px,
          qty: tierQty,
          limitPrice: { type: 'number', description: 'Stop-limit: worst fill price.' },
          trail: {
            type: 'object',
            additionalProperties: false,
            description: 'IBKR trailing stop starting at price: give amount (USD) OR percent.',
            properties: { amount: { type: 'number' }, percent: { type: 'number' } },
          },
          adjust: {
            type: 'object',
            additionalProperties: false,
            description: 'IBKR-side one-step ratchet: when the price touches trigger, this stop becomes stop.',
            properties: { trigger: { type: 'number' }, stop: { type: 'number' } },
            required: ['trigger', 'stop'],
          },
          trigger: {
            type: 'string',
            enum: ['default', 'last', 'doubleLast', 'bidAsk', 'mid'],
            description: 'What triggers the stop at IBKR: "doubleLast" = two consecutive prints at/through it (one stray print or wick doesn’t sell); default = IBKR’s default.',
          },
        },
        required: ['price', 'qty'],
      },
    },
    exitOutsideRth: { type: 'boolean' },
    rules: {
      type: 'array',
      description: THESIS_NOTE,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Short id, e.g. "ratchet1".' },
          when: trigger,
          if: { type: 'array', items: guard },
          then: { type: 'array', items: action },
        },
        required: ['id', 'when', 'then'],
      },
    },
    insurance: {
      type: 'object',
      additionalProperties: false,
      description: INSURANCE_NOTE,
      properties: {
        on: { type: 'boolean', description: 'The break-even step (kind 1); false = none.' },
        level: { type: 'integer', minimum: 50, maximum: 99, description: '% of the way from a lot’s stop to its target that arms it. Leave out → the user’s Settings.' },
        basis: {
          type: 'string',
          enum: ['own', 'first'],
          description: 'own = each lot’s own target; first = TP1 for every lot, so nearing TP1 insures all lots at once. Leave out → the user’s Settings.',
        },
        protectOthers: { type: 'boolean', description: 'When a lot takes its profit, the other lots’ stops move to their fee-covered break-even. Leave out → the user’s Settings.' },
        stall: {
          type: 'object',
          additionalProperties: false,
          description: 'Kind 2, the user’s own "takılırsa hedefe in" (see above). Leave out → the user’s Settings.',
          properties: {
            on: { type: 'boolean' },
            sigmas: { type: 'number', minimum: 0.5, maximum: 5, description: 'Zone = this many σ (5-minute noise) under the target (default 1).' },
            way: { type: 'integer', minimum: 50, maximum: 99, description: 'Or: the zone at this % of the stop→target way.' },
            confidence: { type: 'integer', enum: [50, 60, 70, 80, 90], description: 'How sure noise would have reached the target by the end of the wait (default 80).' },
            minutes: { type: 'integer', minimum: 5, maximum: 1950, description: 'A fixed wait in trading minutes instead of the formula.' },
          },
          required: ['on'],
        },
      },
      required: ['on'],
    },
    review: {
      type: 'object',
      additionalProperties: false,
      description:
        'Only when the user asks for it ("her seans sonu bir bak", "kapanışta kontrol et"): after each session’s close you are called back ' +
        'in this chat to review the worker (news, price, the plan) and may propose a change card. Each review is an AI run.',
      properties: { sessionEnd: { type: 'boolean' } },
      required: ['sessionEnd'],
    },
    start: {
      type: 'object',
      additionalProperties: false,
      description:
        'kind "onApproval" (default); "afterWorker" {workerId, event} — stay armed until another worker emits event; "when" {trigger} — ' +
        'stay armed until a price / indicator / time / earnings trigger holds, then place the orders (e.g. buy once RSI 14 ≤ 30).',
      properties: {
        kind: { type: 'string', enum: ['onApproval', 'afterWorker', 'when'] },
        workerId: { type: 'string' },
        event: { type: 'string', enum: ['activated', 'entryFilled', 'tookProfit', 'stoppedOut', 'closed'] },
        trigger,
      },
      required: ['kind'],
    },
    note: {
      type: 'string',
      description: 'One-paragraph rationale from the conversation. Shown on the card, NEVER executed — a condition written only here does nothing; every exit/condition goes in rules.',
    },
    broker: {
      type: 'string',
      description:
        'Which connected broker runs this worker (a name from the Trading section). Leave it out when one broker is connected. With several connected, use the one the user named; if they named none, ask — do not pick.',
    },
  },
  required: ['name', 'symbol', 'side', 'sizing', 'entry', 'stopLosses'],
}

const EXAMPLE_DIP = JSON.stringify({
  entry: { orderType: 'LMT', limitPrice: 101, adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'portion', num: 1, den: 3 } }] },
  stopLosses: [{ price: 98.5, qty: { kind: 'rest' } }],
  rules: [{ id: 'half', when: { on: 'price', op: '>=', value: 106 }, then: [{ do: 'reduce', percent: 50 }, { do: 'moveStop', to: 'breakeven' }] }],
})

const EXAMPLE_INDICATORS = JSON.stringify({
  start: { kind: 'when', trigger: { on: 'indicator', left: { kind: 'rsi', period: 14 }, op: '<=', right: 30 } },
  rules: [
    {
      id: 'sma200',
      when: { on: 'sessions', since: 'entryFilled', count: 10, at: 'close' },
      if: [{ kind: 'indicator', left: { kind: 'price' }, op: '<=', right: { kind: 'sma', period: 200 } }],
      then: [{ do: 'close' }],
    },
    { id: 'earn', when: { on: 'earnings', timing: 'before' }, then: [{ do: 'close' }] },
  ],
})

const EXAMPLE = JSON.stringify({
  name: 'ABC ladder',
  symbol: 'ABC',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 99.5, tif: 'GTC' },
  takeProfits: [
    { price: 104, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 106, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 109, qty: { kind: 'rest' } },
  ],
  stopLosses: [
    { price: 97.2, qty: { kind: 'portion', num: 1, den: 2 } },
    { price: 96.2, qty: { kind: 'rest' } },
  ],
  rules: [
    { id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] },
    { id: 'r2', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'moveStop', to: 103 }] },
  ],
})

export const workerToolSchemas = [
  {
    type: 'function' as const,
    name: 'worker_draft',
    description:
      'Compile a trading plan into an IBKR trade WORKER DRAFT. Nothing reaches the broker: the system builds the exact bracket ' +
      'orders, max loss, scenarios and live risk checks and shows the user an approval card (Approve / Edit / Reject). Do NOT ' +
      'restate or estimate the card’s numbers — after the call, one short sentence pointing to the card is enough.\n' +
      'HARD RULES: (1) Call ONLY when the user’s CURRENT message explicitly tells you to create a worker/workflow (e.g. “worker ' +
      'oluştur”, “workflow’u kur”, “create the worker”) or begins with the card’s edit marker “Worker taslağını düzenle (w_…)” — ' +
      'then pass replaces = that id. Never call it on your own initiative, never suggest or ask whether to create one; the tool ' +
      'refuses otherwise. A question ABOUT workers (what they can do, whether you can use this tool) is answered in words — it ' +
      'is not a request to build one, so never say you are setting one up. (2) Use only prices/sizes the user agreed to; you may compute absolute prices from their percentages ' +
      'using a live quote. (3) Every share needs a stop: the last stop tier is {"kind":"rest"}. (4) Rules only tighten stops.\n' +
      'Everything the plan needs must be expressed in the grammar — tiered partial exits, ratchets, time exits, indicator / session / ' +
      'earnings conditions, triggers on ANY stock/index, and other workers’ events. EVERY condition the user states becomes a rule in ' +
      '`rules` (or the start) — the note is never executed. If something cannot be expressed, say so instead of approximating silently.\n' +
      `Example — buy 99.50; stops 97.20 for half, 96.20 for the rest; targets 104 ⅓, 106 ⅓, 109 rest; after TP1 stops → 102, after TP2 → 103:\n${EXAMPLE}\n` +
      `Fragment — ⅔ at 101, ⅓ more if it dips to 99.80, one stop 98.50; at 106 sell half and move stops to break-even:\n${EXAMPLE_DIP}\n` +
      `Fragment — place the orders once RSI 14 (daily) ≤ 30; if 10 sessions after the entry the price is still at/below SMA 200, close; close before earnings:\n${EXAMPLE_INDICATORS}`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        spec: specSchema,
        replaces: { type: 'string', description: 'Id of the draft being edited (from the edit marker), if any.' },
        revises: {
          type: 'string',
          description:
            'Id of a RUNNING worker this spec changes (from the marker “Çalışan worker’ı düzenle (w_…)” or when the user tells you to change ' +
            'that worker). Call worker_get first and send its CURRENT spec with only the requested change; the system shows a change card.',
        },
      },
      required: ['spec'],
    },
  },
  {
    type: 'function' as const,
    name: 'worker_group_draft',
    description:
      'Compile SEVERAL linked trade workers into ONE group draft with ONE approval card (one Approve places every member at IBKR, ' +
      'or none). Use it — instead of several worker_draft calls — when the user explicitly asks to create workers that act ' +
      'together: • either/or entries (“KO 80’den ya da PEP 120’den al, hangisi önce dolarsa diğerini iptal et”) → ' +
      'oneCancelsOthers: true · • a pair / hedge (long one stock, short another); “enter B only after A fills” → member b ' +
      'spec.start = {"kind":"afterWorker","workerId":"@a","event":"entryFilled"} · • rules across members: a combined P&L stop or ' +
      'target (“toplam zarar 150$ olursa hepsini kapat” → {"id":"stop","when":{"on":"pnl","op":"<=","value":-150},"then":[{"do":' +
      '"closeAll"}]}) or a member’s event (“A stop olursa B’yi kapat” → {"id":"x","when":{"on":"member","member":"a","event":' +
      '"stoppedOut"},"then":[{"do":"close","member":"b"}]}).\n' +
      'Each member spec is EXACTLY a worker_draft spec (every share needs a stop; its own targets, rules, start). To point at ' +
      'another member wherever a workerId goes, write "@<key>". Same HARD RULES as worker_draft: call ONLY on the user’s explicit ' +
      'create command in the current message, or when it begins with the group card’s edit marker “Worker grubunu düzenle (g_…)” ' +
      '(then replaces = that id). Never on your own initiative; never restate the card’s numbers.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      // Writing order: name → members (key, spec) → how they link → note.
      properties: {
        name: { type: 'string', description: 'Short group name, e.g. "KO / PEP either-or".' },
        members: {
          type: 'array',
          minItems: 2,
          maxItems: 6,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              key: { type: 'string', description: 'Short lowercase key: a, b, c (other members reference it as "@a").' },
              // Not the full schema again (it would double the trading tools): the model has worker_draft's
              // schema in the same request, and the compiler returns exact errors for anything off.
              spec: {
                type: 'object',
                description:
                  'A complete worker spec — exactly the fields and shapes of worker_draft.spec (name, symbol, side, sizing, entry, ' +
                  'takeProfits, stopLosses, rules, start, …). Another member’s workerId is "@<key>".',
              },
            },
            required: ['key', 'spec'],
          },
        },
        oneCancelsOthers: { type: 'boolean', description: 'The first member whose entry fills cancels the others’ unfilled entries.' },
        rules: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              when: {
                type: 'object',
                additionalProperties: false,
                description:
                  'on "pnl" {op, value}: the group’s combined P&L in USD (realized + open at the last IBKR price; a stop is op "<=" with a ' +
                  'NEGATIVE value, a target op ">=" with a positive one) · on "member" {member, event}: a member’s lifecycle event.',
                properties: {
                  on: { type: 'string', enum: ['pnl', 'member'] },
                  op: { type: 'string', enum: ['>=', '<='] },
                  value: { type: 'number' },
                  member: { type: 'string' },
                  event: { type: 'string', enum: ['activated', 'entryFilled', 'tookProfit', 'stoppedOut', 'closed'] },
                },
                required: ['on'],
              },
              then: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  description: 'do "closeAll" · "close" {member} · "cancelEntries" {member?} (entries not filled yet; all members if omitted) · "notify" {message}',
                  properties: {
                    do: { type: 'string', enum: ['closeAll', 'close', 'cancelEntries', 'notify'] },
                    member: { type: 'string' },
                    message: { type: 'string' },
                  },
                  required: ['do'],
                },
              },
            },
            required: ['id', 'when', 'then'],
          },
        },
        note: { type: 'string', description: 'One-paragraph rationale from the conversation (shown, NEVER executed).' },
        replaces: { type: 'string', description: 'Id of the group draft being edited (from the edit marker), if any.' },
      },
      required: ['name', 'members'],
    },
  },
  {
    type: 'function' as const,
    name: 'worker_list',
    description:
      "List the user's trade workers (id, name, symbol, status, plan headline, open shares, realized P&L). Read-only — use it to " +
      'reference another worker in a rule/start condition or to answer questions about running workers.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    type: 'function' as const,
    name: 'stock_profile',
    description:
      'A stock’s profile from its own IBKR bars, computed by code (read-only): daily ATR 14, the 5-minute noise σ, RSI 14, SMA 20/50/200, ' +
      '52-week high/low, the recent decline (peak → low, %, ATRs) and whether its widest day was news-sized, and every level ' +
      '(averages, confirmed swing highs/lows, Fib 38.2/50/61.8 of the decline, classic pivots R1/R2/S1/S2) with its distance in ATR ' +
      'and how often this stock reached it within 1 / 5 / 10 sessions over the last year. Call it BEFORE proposing a worker’s prices: ' +
      'a target ⅓σ short of a resistance (not on it or just past it), a stop a tick (≈ 0.1 ATR) past a real support, a buy zone around ' +
      'a support. The odds are history, not a forecast. Nothing is drafted or placed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { symbol: { type: 'string', description: 'US stock/ETF ticker.' } },
      required: ['symbol'],
    },
  },
  {
    type: 'function' as const,
    name: 'trade_journal',
    description:
      'The user’s OWN trades — workers and bracket chat orders — from IBKR fills (read-only). what "list": each trade’s net result ' +
      'after commissions, R, return, why each lot exited (target, stall, stop, a raised stop, a partial / full close, the user) and the ' +
      'plan it ran, plus totals. what "whatif": each worker trade replayed on its own 5-minute bars with one choice changed — no ' +
      'insurance, a break-even step at 85 / 90 / 95%, the stall exit, no stop-moving rules, a wide disaster stop held 21 sessions, a ' +
      '10-session time exit, targets ⅓σ lower — against the replay of the plan as it ran. This is how insurance and exits get chosen ' +
      'from HIS trades rather than generic tests: quote it with the number of trades (few trades = weak evidence).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        what: { type: 'string', enum: ['list', 'whatif'] },
        ids: { type: 'array', items: { type: 'string' }, description: 'whatif: only these trades (w_…); all when left out.' },
      },
      required: ['what'],
    },
  },
  {
    type: 'function' as const,
    name: 'broker_account',
    description:
      'The user’s REAL brokerage account as the broker reports it now (read-only): account value, cash, buying power, today’s P&L, ' +
      'every position (shares, average cost, last price, open P&L, and which worker holds it) and every working order. Use it for ' +
      '“how much can I buy”, “what do I hold at the broker”, “are my orders in” and before sizing a plan. This is the broker’s own ' +
      'state — not the hand-recorded portfolio of the portfolio tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { broker: { type: 'string', description: 'A connected broker’s name; all connected brokers when left out.' } },
    },
  },
  {
    type: 'function' as const,
    name: 'broker_quote',
    description:
      'Live quotes straight from a connected broker (read-only): last, bid, ask, previous close, today’s open / high / low, and how ' +
      'fresh they are. Use it when the exact current price matters (placing prices for a plan, “where is it right now”) — it is the ' +
      'same feed the workers trade on. Up to 10 US stock / ETF tickers.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbols: { type: 'array', items: { type: 'string' }, description: 'US stock / ETF tickers, e.g. ["PAYX","SPY"].' },
        broker: { type: 'string', description: 'A connected broker’s name; the first connected one when left out.' },
      },
      required: ['symbols'],
    },
  },
  {
    type: 'function' as const,
    name: 'worker_get',
    description:
      'Read one worker: its CURRENT spec (exactly as it runs — start from this for a change), version, status, and per lot what ' +
      'is bought / open and where its stop and target are now. Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'Worker id (w_…).' } },
      required: ['id'],
    },
  },
]

// The user's rule: the word "worker" in a message is the trigger — that turn's API request carries
// the worker tools so the model can read and use them. It is NOT a request to create one (drafting
// still needs an explicit command). Typo- and keyboard-tolerant: "weorker", "wrker", "islem modu".
const MENTION = /\bw[a-z]{0,2}rk(?:er|flow)|\btrading\s+mod|\bi[sş]lem\s+mod/i
export const workerMention = (text: string | undefined): boolean => MENTION.test(text ?? '')

export interface TradingTurn {
  on: boolean
  reason: 'toggle' | 'command' | 'order' | 'edit' | 'mention' | null
  /** Whose turn it is: everything the model is told about brokers is this user's own. null = no trading for this turn (a task run, an unknown user). */
  userId: string | null
}

/**
 * Is this a Trading turn? The worker tools are NEVER in the base prompt or the load_tools
 * catalog (the model can't load them itself); they are attached per turn only when the user
 * switched Trading on for the chat, the message is an explicit worker command, or it is about
 * workers.
 */
export async function tradingTurnFor(o: { userId: string; userText: string; chatTrading: boolean; taskRun?: boolean }): Promise<TradingTurn> {
  if (o.taskRun) return { on: false, reason: null, userId: null }
  // Every user trades on their own brokers; what they can do is decided by what they have connected.
  const user = await getUserById(o.userId)
  if (!user) return { on: false, reason: null, userId: null }
  const userId = user.id
  if (workerCommand(o.userText).create) return { on: true, reason: 'command', userId }
  if (workerEditCommand(o.userText)) return { on: true, reason: 'edit', userId }
  if (orderCommand(o.userText).create) return { on: true, reason: 'order', userId }
  if (o.chatTrading) return { on: true, reason: 'toggle', userId }
  if (workerMention(o.userText)) return { on: true, reason: 'mention', userId }
  return { on: false, reason: null, userId }
}

/**
 * The trading tools' descriptions were written for IBKR. The model must only ever read about the
 * brokers that are connected: with Robinhood alone the texts name Robinhood, with both they say
 * "the broker" (the Trading section says what differs between the two).
 */
export function brokerWorded<T>(tools: T[], userId: string | null): T[] {
  const up = connectedBrokers(userId)
  if (!up.length || (up.length === 1 && up[0] === 'ibkr')) return tools
  const word = up.length === 1 ? BROKER_LABEL[up[0]] : 'the broker'
  return JSON.parse(JSON.stringify(tools).replace(/\bIBKR\b/g, word)) as T[]
}

const acct = (userId: string | null, b: BrokerName) => {
  const bk = brokerOf(userId, b)
  return b === 'ibkr' ? (bk.isPaper ? 'paper account' : 'LIVE account — real money') : 'Agentic account — REAL money'
}
/** What the model is told about the connected brokers (a broker that is not connected is never named). */
function brokersText(userId: string | null): string {
  const up = connectedBrokers(userId)
  if (!up.length)
    return 'NO broker is connected right now: workers and orders cannot be drafted. If the user asks for one, say a broker must be connected in Settings first.\n'
  const lines = up.map((b) => {
    if (b === 'ibkr') return `- "ibkr" — Interactive Brokers (${acct(userId, b)}). Each lot’s target and stop rest at the broker as one linked bracket; whole shares only.`
    return (
      `- "robinhood" — Robinhood (${acct(userId, b)}), commission-free. Robinhood itself only takes market, limit, stop and stop-limit orders ` +
      'and has no linked target + stop, trailing stop, conditions or order changes — this app runs all of that for it, so the SAME ' +
      'worker grammar and order types work. What differs, say it when it matters: each lot’s STOP rests at Robinhood (the position ' +
      'stays protected if this server is down) while its target and every rule are run by this server on live quotes (a target is ' +
      'swapped in for the stop when the price reaches it); stops and market orders work in regular hours only (outside them only ' +
      'limit orders execute); long only — no short selling; no closing-auction (MOC becomes a market order ~90 s before the close), ' +
      'no LOC / IOC / OPG / Adaptive; a worker may hold a fraction of a share (sizing kind "shares" with a decimal): its whole shares keep a stop at Robinhood, the fraction is watched by this server and sold at market in regular hours.'
    )
  })
  return (
    `Connected broker${up.length > 1 ? 's' : ''}:\n${lines.join('\n')}\n` +
    (up.length > 1
      ? 'Every worker / order runs on ONE of them: set "broker" to the one the user named; if they named none, ASK which — never choose for them. A running worker cannot change broker.\n'
      : `Every worker and order goes to ${BROKER_LABEL[up[0]]} (no need to set "broker").\n`) +
    'broker_account reads the real account (value, buying power, positions, working orders); broker_quote reads live quotes from the broker.\n'
  )
}

export function tradingInstructions(t: TradingTurn): string {
  if (!t.userId) return ''
  const up = connectedBrokers(t.userId)
  const names = up.map((b) => BROKER_LABEL[b]).join(' + ') || 'no broker connected'
  // Off: one line (not the ~3k-token schemas) so the model never tells the user the feature
  // doesn't exist or invents a reason for it.
  if (!t.on)
    return (
      `\n\nTrade workers (order automation at the user’s broker — ${names}) and chat orders (a single buy/sell the user orders here) exist in this app, ` +
      'but their tools are attached only in Trading mode (composer “+” → Trading), when the message is about workers, or when it ' +
      'explicitly says to buy/sell — not this turn. If the user asks about trading from chat, say exactly that; never claim the ' +
      'feature is missing or guess why.'
    )
  return (
    `\n\n# Trading (${names}) — active this turn\n` +
    brokersText(t.userId) +
    (t.reason === 'command'
      ? 'The user explicitly asked to create (or edit) a trade worker in this message. '
      : t.reason === 'order'
        ? 'The user explicitly told you to buy or sell in this message: draft it with order_draft (NOT worker_draft — they did not ' +
          'ask for a worker). A price condition on that one order is an order type: “X’e düşerse/dokunursa al” → MIT (or LMT X), ' +
          '“X’i geçerse al” → STP; a stop/target → bracket. '
        : t.reason === 'edit'
        ? 'The user asked to CHANGE a running worker. Find it (worker_list if the id is not given), read it with worker_get, apply ' +
          'ONLY the requested change to its current spec, and call worker_draft with revises = its id. The system then shows a ' +
          'change card (what changes at the broker, before → after) that the user approves; nothing changes before that. After shares ' +
          'are bought, stops, targets (add/remove/move), insurance, entries not bought yet and rules can change — not how the ' +
          'shares are split into lots. '
        : t.reason === 'toggle'
        ? 'The user switched Trading on for this chat, so you can discuss, plan and explain trade workers. '
        : 'The user’s message is about trade workers, so their tools are attached for an accurate answer (the worker_draft ' +
          'schema is the full grammar of what a worker can do). ') +
    'worker_draft compiles a plan into a DRAFT whose approval card the system computes — call it ONLY when the ' +
    'user’s current message explicitly tells you to create one (or carries the card’s edit marker). worker_list is ' +
    'read-only. Never say a worker is being or was set up unless worker_draft actually succeeded this turn. ' +
    'worker_group_draft does the same for several LINKED workers on ONE card (either/or entries, a pair or hedge, a combined ' +
    'P&L stop/target, one member’s event closing another) — use it instead of separate worker_draft calls when they belong together. ' +
    'order_draft drafts ONE real order — only when the current message explicitly says to buy or sell; ladders or rules ' +
    'are a worker. portfolio_buy / portfolio_sell only RECORD a trade the user says they already made elsewhere — they never ' +
    'place an order. Never say an order was placed: only the user’s Approve on the card sends it. ' +
    'A WATCHER is the worker that never trades (load_tools(["watching"]) → watch_create; a market filter on a schedule → scan_create): ' +
    'when the user wants to be told, or wants you to look, when something happens ("… olursa haber ver / beni tetikle / sen bir bak"), ' +
    'without an order, use a watcher — it is live at once (no approval) and needs no worker command.'
  )
}

type Result = { output: unknown; event: ToolEvent }

export async function executeWorkerTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext): Promise<Result> {
  const event: ToolEvent = { id: nanoid(8), name, status: 'running', input: args }
  const fail = (error: string, extra: Record<string, unknown> = {}): Result => {
    const output = { ok: false, error, ...extra }
    return { output, event: { ...event, status: 'error', label: `${name} — ${error.slice(0, 90)}`, output } }
  }
  if (!ctx.tradingTurn)
    return fail('not_available', {
      note: 'Trade-worker tools are not attached to this turn. Answer the user normally and do not bring workers up.',
    })
  const user = ctx.userId ? await getUserById(ctx.userId) : null
  if (!user) return fail('Trade workers need a signed-in user.')

  if (name === 'broker_account' || name === 'broker_quote') {
    const up = connectedBrokers(user.id)
    if (!up.length) return fail('No broker is connected — the user connects one in Settings.')
    const asked = typeof args.broker === 'string' ? (args.broker.trim().toLowerCase() as BrokerName) : null
    if (asked && !up.includes(asked)) return fail(`"${asked}" is not a connected broker`, { connected: up })
    const n2 = (v: number | null | undefined) => (v == null ? null : Math.round(v * 100) / 100)
    if (name === 'broker_quote') {
      const b = asked ?? up[0]
      const bk = brokerOf(user.id, b)
      const symbols = [...new Set((Array.isArray(args.symbols) ? args.symbols : []).map((x) => String(x).trim().toUpperCase().replace(/\.US$/, '')).filter(Boolean))].slice(0, 10)
      if (!symbols.length) return fail('Give at least one ticker')
      const quotes = await Promise.all(
        symbols.map(async (symbol) => {
          try {
            const c = await bk.resolveContract({ symbol, secType: 'STK' })
            const q = await bk.snapshotQuote(c, 5_000)
            return { symbol, last: q.last, bid: q.bid, ask: q.ask, previousClose: q.close, open: q.open ?? null, high: q.high ?? null, low: q.low ?? null, data: q.mode, ageSeconds: q.at ? Math.round((Date.now() - q.at) / 1000) : null, ...(q.error ? { error: q.error } : {}) }
          } catch (e) {
            return { symbol, error: e instanceof Error ? e.message : String(e) }
          }
        }),
      )
      const output = { broker: b, quotes, note: 'data "live" = real time, "delayed" = 15–20 minutes late. Outside regular hours "last" is the latest extended-hours trade when there is one.' }
      return { output, event: { ...event, status: 'done', label: `${BROKER_LABEL[b]} quotes · ${symbols.join(', ')}`, output } }
    }
    const running = workerEngine.activeWorkers().filter((w) => w.userId === user.id && w.open > 0)
    const accounts = (asked ? [asked] : up).map((b) => {
      const bk = brokerOf(user.id, b)
      const s = bk.summary
      return {
        broker: b,
        account: b === 'ibkr' ? bk.primaryAccount : `••••${(bk.primaryAccount ?? '').slice(-4)}`,
        kind: acct(user.id, b),
        ...(bk.tradingBlockedReason ? { ordersBlocked: bk.tradingBlockedReason } : {}),
        value: n2(s.netLiquidation),
        cash: n2(s.totalCash),
        buyingPower: n2(s.buyingPower),
        availableFunds: n2(s.availableFunds),
        todayPnl: n2(bk.pnl.daily),
        openPnl: n2(bk.pnl.unrealized),
        positions: bk.positions.map((p) => ({
          symbol: p.symbol,
          shares: p.quantity,
          avgCost: n2(p.avgCost),
          last: n2(p.marketPrice),
          value: n2(p.marketValue),
          openPnl: n2(p.unrealizedPnL),
          workers: running.filter((w) => w.broker === b && (w.conId === p.conId || w.symbol === p.symbol)).map((w) => ({ id: w.id, name: w.name, shares: w.open })),
        })),
        workingOrders: bk.orders.slice(0, 40).map((o) => ({
          symbol: o.symbol,
          side: o.action,
          type: o.orderType,
          shares: o.quantity,
          filled: o.filled,
          limit: o.limitPrice,
          stop: o.stopPrice,
          status: o.status,
          worker: workerEngine.workerForOrder(o.orderId),
        })),
        asOf: bk.updatedAt ? new Date(bk.updatedAt).toISOString() : null,
      }
    })
    const output = {
      accounts,
      note: 'The broker’s own numbers. Shares listed under "workers" are managed by that worker — a chat order never sells them. todayPnl at Robinhood is the account value against its first reading of the day (a deposit that day shows up in it).',
    }
    return { output, event: { ...event, status: 'done', label: `Broker account · ${accounts.map((a) => BROKER_LABEL[a.broker]).join(' + ')}`, output } }
  }

  if (name === 'worker_list') {
    const list = (await workers.list(user.id)).slice(0, 50).map((w) => ({
      id: w.id,
      name: w.name,
      broker: w.spec?.broker ?? 'ibkr',
      symbol: w.symbol,
      status: w.status,
      plan: w.summary?.headline,
      openShares: w.runtime?.lots.reduce((a, x) => a + x.open, 0) ?? 0,
      realized: w.runtime?.realized ?? 0,
      created: new Date(w.createdAt).toISOString().slice(0, 16),
    }))
    const output = { workers: list }
    return { output, event: { ...event, status: 'done', label: `${list.length} worker(s)`, output } }
  }

  if (name === 'worker_get') {
    const id = String(args.id ?? '')
    const w = await workers.detail(user.id, id)
    if (!w || w.revises) return fail(`Worker ${id} not found`)
    const lots = w.plan.lots.map((pl) => {
      const x = w.runtime?.lots.find((y) => y.lot === pl.lot)
      return {
        lot: pl.lot,
        shares: pl.qty,
        entry: pl.entry?.ref ?? null,
        bought: x?.entryFilled ?? 0,
        open: x?.open ?? 0,
        stopNow: x?.stop ?? pl.sl.stop,
        targetNow: x?.target ?? pl.tp?.price ?? null,
        insurance: pl.insurance?.trigger != null ? { at: pl.insurance.trigger, stop: pl.insurance.be } : null,
      }
    })
    const zone = w.runtime?.band
    const output = {
      id: w.id,
      name: w.name,
      status: w.status,
      version: w.version ?? 1,
      spec: w.spec,
      lots,
      firedRules: w.runtime?.firedRules ?? [],
      ...(w.plan.band
        ? { buyZone: { side: zone?.side ?? null, last: zone?.last ?? null, placements: zone?.placed ?? 0, ended: zone?.ended?.text ?? null, windowEndsAt: zone?.deadline ? new Date(zone.deadline).toISOString() : null } }
        : {}),
      ...(w.runtime?.attention ? { paused: w.runtime.attention } : {}),
      ...(!['waiting', 'working', 'open', 'closing', 'error'].includes(w.status) && w.error ? { endedBecause: w.error } : {}),
      note: ['waiting', 'working', 'open'].includes(w.status)
        ? 'To change it: send this spec with only the requested change to worker_draft with revises = this id.'
        : `This worker is ${w.status} — it can no longer be changed. To plan it again, discuss the new plan; a new worker is drafted (without revises) only when the user explicitly says to create it.`,
    }
    return { output, event: { ...event, status: 'done', label: `${w.name} · v${w.version ?? 1} · ${w.status}`, output } }
  }

  if (name === 'stock_profile') {
    const r = await workers.stockProfile(user.id, String(args.symbol ?? '').trim().toUpperCase().replace(/\.US$/, ''), typeof args.broker === 'string' ? (args.broker as BrokerName) : undefined)
    if (!r.ok) return fail(r.error)
    const p = r.profile
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    const quick = <T,>(x: Promise<T>) => Promise.race([x, new Promise<null>((ok) => setTimeout(() => ok(null), 8_000))]).catch(() => null)
    const [exDividend, macro] = await Promise.all([quick(getNextExDividend(p.symbol)), quick(getMacroEvents(day(Date.now()), day(Date.now() + 21 * 86_400_000)))])
    const output = {
      ...profileForAi(p),
      exDividend,
      macroAhead: (macro ?? []).map((m) => `${m.type} ${m.date} UTC`),
      note:
        'Facts from IBKR bars (completed sessions). Levels are sorted high → low; atr = distance from the last price in daily ATRs; ' +
        'odds = share of the last year’s sessions from which the price got that far within 1 / 5 / 10 sessions. Use them to place prices ' +
        'and to explain them; the user decides. Don’t restate every number — pick what matters for the plan.',
    }
    return { output, event: { ...event, status: 'done', label: `${p.symbol} profile · ATR ${p.atr14 ?? '?'} · ${p.levels.length} levels`, output } }
  }

  if (name === 'trade_journal') {
    if (args.what === 'whatif') {
      const ids = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : undefined
      const r = await whatIf(user.id, ids)
      const output = {
        trades: r.trades.map((t) => ({ id: t.id, symbol: t.symbol, name: t.name, actual: t.actual, ...(t.error ? { error: t.error } : {}), results: t.results.map((x) => ({ variant: x.label, net: x.net, vsPlan: x.delta })) })),
        summary: r.summary.map((x) => ({ variant: x.label, trades: x.trades, net: x.net, vsPlan: x.delta, wins: x.wins, worst: x.worst })),
        note:
          'Replays on EODHD 5-minute bars (regular hours), pessimistic inside a bar; "vsPlan" = against the plan replayed unchanged, ' +
          '"actual" = what IBKR really did. Few trades are weak evidence — say how many.',
      }
      return { output, event: { ...event, status: 'done', label: `What if · ${r.trades.length} trade(s)`, output } }
    }
    const j = await journal(user.id)
    const output = {
      stats: j.stats,
      trades: j.trades.slice(0, 40).map((t) => ({
        id: t.id,
        source: t.source,
        name: t.name,
        symbol: t.symbol,
        side: t.side,
        opened: new Date(t.openedAt).toISOString().slice(0, 16),
        closed: t.closedAt ? new Date(t.closedAt).toISOString().slice(0, 16) : null,
        shares: t.shares,
        avgEntry: t.avgEntry,
        avgExit: t.avgExit,
        net: t.net,
        r: t.r,
        returnPct: t.returnPct,
        exits: t.lots.flatMap((l) => l.exits.map((x) => `lot ${l.lot}: ${x.kind} ${x.shares} @ ${x.price}`)),
        plan: t.plan,
        notes: t.exitNotes.slice(-5),
      })),
    }
    return { output, event: { ...event, status: 'done', label: `Journal · ${j.stats.trades} trade(s) · net ${j.stats.net}`, output } }
  }

  if (name === 'worker_group_draft') return draftGroup(args, ctx, user.id, fail, event)

  // worker_draft
  if (ctx.taskRun || (ctx.depth ?? 0) > 0)
    return fail('Workers can only be drafted in the main chat, at the user’s explicit request.')
  const cmd = workerCommand(ctx.userText)
  // A change to a RUNNING worker: the card's marker names it; otherwise the user must have said to change it.
  const asked = typeof args.revises === 'string' && /^w_[A-Za-z0-9_-]{6,}$/.test(args.revises) ? args.revises : null
  // A worker that called the AI back may get a change card — that one worker only, never a new worker.
  if (ctx.callbackOf && asked && asked !== ctx.callbackOf)
    return fail(`In this callback you may only propose a change card for ${ctx.callbackOf} (revises = that id).`)
  // Any other wakeup: a change card for an existing worker is fine (the user approves it); a NEW worker only
  // when the user's own saved task says to create one — never from instructions the AI wrote itself.
  if (ctx.wake && !ctx.callbackOf && !asked && (ctx.wake.aiMade || !cmd.create))
    return fail('Not from a wakeup: a new worker needs the user’s own request. Say what you would set up; they can ask for it.')
  const revises = ctx.callbackOf ?? cmd.reviseOf ?? (asked && (workerEditCommand(ctx.userText) || ctx.wake) ? asked : null)
  if (revises) {
    const r = await workers.draft(user.id, args.spec, { chatId: ctx.chatId ?? null, revises })
    if (!r.ok) return fail('The change does not apply yet — fix these and call again.', { errors: r.errors })
    const rv = r.worker.summary.revision!
    const output = {
      ok: true,
      workerId: r.worker.id,
      changes: rv.of,
      version: `v${rv.fromVersion} → v${rv.fromVersion + 1}`,
      steps: rv.lines,
      warnings: rv.warnings,
      note:
        'FIRST compare `steps` with what the user asked: if something they asked for is missing or something else changed, call ' +
        'worker_draft again now (revises = the same worker id). Otherwise the change card (before → after, what happens at IBKR) ' +
        'now appears under your reply. Tell the user in one short sentence, in their language, that it is ready for their review ' +
        '(mention a warning briefly if there is one). Nothing changes at IBKR until they approve it.',
    }
    return { output, event: { ...event, status: 'done', label: `Change card — ${r.worker.name} v${rv.fromVersion} → v${rv.fromVersion + 1}`, output } }
  }
  // (a new worker asked for in other words than the list reads — judged from the person's own words: ./draft-judge)
  const judged =
    !cmd.create && !asked && !ctx.wake && !ctx.callbackOf && !orderCommand(ctx.userText).create
      ? await judgeDraft({ kind: 'worker', userText: ctx.userText ?? '', chatId: ctx.chatId, draft: describeDraft(args.spec) })
      : null
  if (!cmd.create && !judged?.yes)
    return fail('not_requested', {
      note: asked
        ? 'The user’s current message does not tell you to change that worker, so nothing was drafted. Do not draft or offer a change.'
        : orderCommand(ctx.userText).create
          ? 'The user did not ask for a WORKER — they told you to buy/sell. Draft that single order with order_draft now (a price ' +
            'condition is an order type: MIT / LIT / STP; a stop/target is its bracket). Nothing was drafted yet — do not say otherwise.'
          : 'The user’s current message does not explicitly ask to create a worker, so nothing was drafted. Do not draft or offer ' +
            'one, and do not ask whether to — continue the conversation normally. Never say you noted, saved or set up a plan.',
    })
  const replaces = typeof args.replaces === 'string' ? args.replaces : cmd.editOf
  const r = await workers.draft(user.id, args.spec, { chatId: ctx.chatId ?? null })
  if (!r.ok) return fail('The plan does not compile yet — fix these and call again.', { errors: r.errors })
  if (replaces) await workers.supersede(user.id, replaces, r.worker.id)
  const w = r.worker
  const failed = w.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`)
  const noteIssues = w.summary.noteIssues ?? []
  const output = {
    ok: true,
    workerId: w.id,
    status: w.status,
    headline: w.summary.headline,
    // What the card will actually run — so a condition the user asked for but the spec left out is caught.
    startsWhen: w.summary.conditionsText,
    ...(w.summary.band ? { buyZone: w.summary.band.lines } : {}),
    rules: w.summary.rulesText.map((x) => x.text),
    ...(noteIssues.length ? { noteIssues } : {}),
    ...(w.summary.basis?.warnings.length ? { basisWarnings: w.summary.basis.warnings } : {}),
    blockedBy: failed,
    note:
      'FIRST compare `startsWhen`, `buyZone` and `rules` with the user’s message: if a condition they asked for is missing, call ' +
      'worker_draft again now with it added (replaces = this workerId). ' +
      (noteIssues.length
        ? '`noteIssues` lists prices / conditions your note mentions that nothing runs: turn each real condition into a rule (or the ' +
          'zone’s thesis level), or reword the note if it is only context, and call again (replaces = this workerId). '
        : '') +
      'Otherwise: the approval card (system-computed orders, risk, scenarios, checks) now appears right under your reply. Tell the ' +
      'user in one short sentence, in their language and addressing them directly, that it is ready for their review — do not ' +
      'repeat its numbers. ' +
      (w.summary.basis?.warnings.length
        ? '`basisWarnings` says a price sits badly against the stock’s levels: mention it in a few words and offer the better price — never ' +
          'change a price the user agreed to on your own. '
        : '') +
      (failed.length ? 'Also say briefly which checks block approval. ' : '') +
      'Nothing is sent to IBKR until they press Approve.',
  }
  return { output, event: { ...event, status: 'done', label: `Worker draft — ${w.summary.headline}`, output } }
}

async function draftGroup(
  args: Record<string, unknown>,
  ctx: LocalToolContext,
  userId: string,
  fail: (error: string, extra?: Record<string, unknown>) => Result,
  event: ToolEvent,
): Promise<Result> {
  if (ctx.taskRun || ctx.callbackOf || ctx.wake || (ctx.depth ?? 0) > 0) return fail('Workers can only be drafted in the main chat, at the user’s explicit request.')
  const cmd = workerCommand(ctx.userText)
  const judged = cmd.create ? null : await judgeDraft({ kind: 'worker', userText: ctx.userText ?? '', chatId: ctx.chatId, draft: describeDraft(args) })
  if (!cmd.create && !judged?.yes)
    return fail('not_requested', {
      note:
        'The user’s current message does not explicitly ask to create workers, so nothing was drafted. Do not draft or offer ' +
        'them, and do not ask whether to — continue normally. Never say you noted, saved or set up a plan.',
    })
  const { replaces: asked, ...input } = args
  const replaces = cmd.editOf?.startsWith('g_') ? cmd.editOf : typeof asked === 'string' && /^g_[A-Za-z0-9_-]{6,}$/.test(asked) ? asked : null
  const r = await groups.draft(userId, input, { chatId: ctx.chatId ?? null })
  if (!r.ok) return fail('The group does not compile yet — fix these and call again.', { errors: r.errors })
  if (replaces) await groups.supersede(userId, replaces, r.group.id)
  const g = r.group
  const blockedBy = g.members.flatMap((w) => w.checks.filter((c) => !c.ok && c.level !== 'info').map((c) => `${w.name} — ${c.label}: ${c.detail}`))
  const output = {
    ok: true,
    groupId: g.id,
    headline: g.summary.headline,
    // What the card will actually run — compare with the user's message.
    members: g.members.map((w, i) => ({
      key: g.spec.members[i].key,
      headline: w.summary.headline,
      startsWhen: w.summary.conditionsText,
      rules: w.summary.rulesText.map((x) => x.text),
    })),
    together: [...g.summary.behaviour, ...g.summary.rulesText.map((x) => x.text)],
    blockedBy,
    note:
      'FIRST compare `members` and `together` with the user’s message: if a condition or link they asked for is missing, call ' +
      'worker_group_draft again now with it added (replaces = this groupId). Otherwise: ONE approval card for the whole group now ' +
      'appears right under your reply. Tell the user in one short sentence, in their language and addressing them directly, that it ' +
      'is ready for their review — do not repeat its numbers. ' +
      (blockedBy.length ? 'Also say briefly which checks block approval. ' : '') +
      'Nothing is sent to IBKR until they press Approve.',
  }
  return { output, event: { ...event, status: 'done', label: `Worker group — ${g.summary.headline}`, output } }
}

/** The rule language's JSON-schema pieces, shared with the watcher tools (watch-tools.ts). */
export { indicator as indicatorJsonSchema, operand as operandJsonSchema, instrument as instrumentJsonSchema }
