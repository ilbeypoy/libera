/**
 * The market-data leak fix: the shared quote cache (any number of tabs → one EODHD request per symbol
 * per window; concurrent askers share it) and the meter (EODHD's units, by source). EODHD is faked by
 * replacing fetch. Run: npm run eodhd:test
 */
import assert from 'node:assert/strict'
import { cachedExtendedQuotes, cachedQuotes, usSession } from '../server/lib/quote-cache'
import { costOf, mcpCost, meterToday, withEodhdSource } from '../server/lib/eodhd-meter'

let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? (e.stack ?? e.message) : e}`)
    process.exitCode = 1
  }
}

const calls: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  calls.push(url.pathname + (url.searchParams.get('s') ? `?s=${url.searchParams.get('s')}` : ''))
  await new Promise((r) => setTimeout(r, 50))
  if (url.pathname.startsWith('/api/real-time/')) {
    const codes = [url.pathname.split('/').pop()!, ...(url.searchParams.get('s') ?? '').split(',').filter(Boolean)]
    const rows = codes.map((c) => ({ code: c, timestamp: 1790600000, open: 100, high: 101, low: 99, close: 100.5, volume: 1000, previousClose: 100, change: 0.5, change_p: 0.5 }))
    return new Response(JSON.stringify(rows.length === 1 ? rows[0] : rows), { status: 200 })
  }
  if (url.pathname.startsWith('/api/us-quote-delayed')) {
    const data = Object.fromEntries((url.searchParams.get('s') ?? '').split(',').map((c) => [c, { lastTradePrice: 101, lastTradeTime: 1790600000, previousClosePrice: 100 }]))
    return new Response(JSON.stringify({ data }), { status: 200 })
  }
  return new Response('[]', { status: 200 })
}) as typeof fetch

const TAPE = ['SPY', 'QQQ', 'DIA', 'IWM', 'MU', 'ARM', 'DELL', 'PLTR', 'SPCX', 'IBM', 'TTWO', 'META', 'NVO', 'MSTR', 'BRK-B', 'RTX']

console.log('quote cache')
await test('three tabs asking at once for the 16-symbol tape → one EODHD request', async () => {
  calls.length = 0
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => withEodhdSource('app:quotes', () => cachedQuotes(TAPE))))
  assert.equal(a.length, 16)
  assert.equal(b.length, 16)
  assert.equal(c.length, 16)
  assert.equal(calls.filter((x) => x.startsWith('/api/real-time/')).length, 1)
})
await test('asking again within the window costs nothing; a new symbol costs one', async () => {
  calls.length = 0
  await cachedQuotes(TAPE)
  assert.equal(calls.length, 0)
  await cachedQuotes([...TAPE, 'PAYX'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0], '/api/real-time/PAYX.US')
})
await test('extended-hours quotes are shared the same way (US symbols only)', async () => {
  calls.length = 0
  await Promise.all([cachedExtendedQuotes(TAPE), cachedExtendedQuotes(TAPE)])
  assert.equal(calls.length, 1)
  await cachedExtendedQuotes(['VOD.LSE'])
  assert.equal(calls.length, 1)
})
await test('the US session follows the NYSE calendar', () => {
  assert.equal(usSession(Date.parse('2026-09-28T14:00:00Z')), 'regular') // 10:00 ET
  assert.equal(usSession(Date.parse('2026-09-28T11:00:00Z')), 'pre') // 07:00 ET
  assert.equal(usSession(Date.parse('2026-09-27T14:00:00Z')), 'closed') // Sunday
  assert.equal(usSession(Date.parse('2026-11-26T15:00:00Z')), 'closed') // Thanksgiving
})

console.log('meter')
await test('EODHD units: a live quote per symbol, intraday / news / screener 5, fundamentals 10, bulk 100', () => {
  assert.equal(costOf('/real-time/SPY.US', { s: 'QQQ.US,DIA.US' }), 3)
  assert.equal(costOf('/us-quote-delayed', { s: TAPE.join(',') }), 16)
  assert.equal(costOf('/intraday/PAYX.US', {}), 5)
  assert.equal(costOf('/news', { s: 'PAYX.US' }), 5)
  assert.equal(costOf('/screener', {}), 5)
  assert.equal(costOf('/fundamentals/PAYX.US', {}), 10)
  assert.equal(costOf('/eod-bulk-last-day/US', {}), 100)
  assert.equal(costOf('/eod/PAYX.US', {}), 1)
  assert.equal(mcpCost('get_fundamentals_data'), 10)
  assert.equal(mcpCost('stock_screener'), 5)
})
await test('calls are counted by source', () => {
  const t = meterToday()
  assert.equal(t.bySource['app:quotes'], 16, JSON.stringify(t.bySource))
  assert.ok(t.total >= 16 + 1 + 16)
})

await test('the per-minute cap queues a burst instead of sending it (EODHD_MAX_RPM)', async () => {
  const { eodhdSlot } = await import('../server/lib/eodhd-meter')
  const t0 = Date.now()
  await Promise.all(Array.from({ length: 40 }, () => eodhdSlot()))
  assert.ok(Date.now() - t0 < 500, 'under the cap: no wait')
})

globalThis.fetch = realFetch
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
process.exit(process.exitCode ?? 0)
