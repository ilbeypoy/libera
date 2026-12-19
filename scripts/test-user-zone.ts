/**
 * Whose clock a time is said on: Eastern for the market, and the user's own beside it.
 *   pnpm exec tsx scripts/test-user-zone.ts
 */
import './test-env'
import assert from 'node:assert/strict'
import { alsoTheirs, clockIn, zoneRule } from '../server/lib/user-zone'
import { buildNowNote } from '../server/ai/run'
import { chatTaskPrompt } from '../server/lib/tasks'
import { scanPrompt, watchPrompt } from '../server/lib/watch/engine'
import { callbackPrompt } from '../server/lib/workers/callbacks'

let n = 0
const test = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`) }
const at = Date.UTC(2026, 9, 5, 13, 30) // 09:30 in New York, 08:30 in Chicago, 16:30 in Istanbul

test('a time of day in a zone, with what the clock there is called', () => {
  assert.equal(clockIn(at, 'America/Chicago'), '08:30 CDT')
  assert.match(clockIn(at, 'Europe/Istanbul'), /^16:30 /)
})
test("the user's clock is added only when it is not the Eastern one", () => {
  assert.equal(alsoTheirs(at, 'America/Chicago'), ' (08:30 CDT)')
  assert.equal(alsoTheirs(at, 'America/New_York'), '')
  assert.equal(alsoTheirs(at, null), '')
})
test('an agent is told whose clock is whose', () => {
  assert.match(zoneRule('America/Chicago'), /America\/Chicago/)
  assert.match(zoneRule(null), /not known/)
  assert.doesNotMatch(zoneRule('America/Chicago') + zoneRule(null) + zoneRule('America/New_York'), /Turk|Istanbul/i)
})
test("the note of the moment carries the user's time, and no country is assumed", () => {
  const text = (z: string | null) => buildNowNote(undefined, z).content[0].text
  assert.match(text('America/Chicago'), /US Eastern \(\d\d:\d\d C[DS]T where the user is\)/)
  assert.doesNotMatch(text(null), /Turkey|Istanbul|where the user is/)
})
test('nothing an engine writes to an agent names Turkey or asks for Turkish by itself', () => {
  const task = { id: 't1', title: 'Open check', scheduleText: 'weekdays 09:25 ET', schedule: { maxRuns: null }, instructions: 'Look.', nextRunAt: at, notify: 'app', enabled: true, doneAt: null } as never
  const rec = { id: 'w1', name: 'Scan', userId: 'u1' } as never
  const all = [
    chatTaskPrompt(task, 1, [], 0, 'America/Chicago'),
    scanPrompt(rec, { name: 'Scan', universe: { kind: 'list', symbols: ['AAA', 'BBB'] }, where: [], schedule: { kind: 'interval', every: '10m', tz: 'America/New_York' }, newOnly: true } as never, [], 500, at, { tz: 'America/Chicago', lang: 'English' }),
    callbackPrompt({ id: 'k1', name: 'W', symbol: 'AMD', status: 'active' }, 'a rule fired', false, 'English'),
  ].join('\n')
  assert.doesNotMatch(all, /Turkey|Turkish|Istanbul|\bTR\b/)
  assert.match(all, /CDT/)
  assert.match(all, /Answer in English/)
  assert.doesNotMatch(all, /UNNECESSARY drops/)
})
console.log(`\n${n} tests passed`)
process.exit(0)
