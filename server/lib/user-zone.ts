/**
 * Where a user is, in time. Markets run on US Eastern time and so does everything the engines
 * schedule; a person reads a clock where they live. Their zone is a setting (the app fills it
 * in from the device the first time), and wherever a time is said to them or to an agent that
 * answers them, it is said in both: Eastern, and theirs when that is another one.
 */
import { getSettings } from '../db'
import { epochToLocal, validTz } from '../../shared/schedule'

export const ET = 'America/New_York'
const known = new Map<string, { tz: string | null; lang: 'Türkçe' | 'English' | null }>()

async function placeOf(userId: string) {
  let p = known.get(userId)
  if (!p) {
    const s = await getSettings(userId)
    p = { tz: s.timeZone && validTz(s.timeZone) ? s.timeZone : null, lang: s.agentLang ?? null }
    known.set(userId, p)
  }
  return p
}
/** The user's own time zone (an IANA name), or null when it is not known yet. */
export async function userZone(userId: string | null | undefined): Promise<string | null> {
  return userId ? (await placeOf(userId)).tz : null
}
/** Their settings changed: read them again next time. */
export function forgetZone(userId: string): void {
  known.delete(userId)
}
/**
 * The language of what the SYSTEM writes to a user by itself — the line over a wake-up, a
 * notification — and of what an agent is told to answer in when nobody wrote to it. It is the
 * language they chose for their agents; English when they chose none.
 */
export async function userLang(userId: string | null | undefined): Promise<{ tr: boolean; name: string }> {
  const lang = userId ? (await placeOf(userId)).lang : null
  return { tr: lang === 'Türkçe', name: lang ?? 'English' }
}

/** What a clock in that zone is called just then: "CDT", "GMT+3". */
export function zoneName(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value ?? tz
  } catch {
    return tz
  }
}
/** "15:30 CDT" — the time of day there. */
export function clockIn(ms: number, tz: string): string {
  return `${epochToLocal(ms, tz).slice(11, 16)} ${zoneName(ms, tz)}`
}
/** " (15:30 CDT)" when the user's clock is not the Eastern one; nothing otherwise. */
export function alsoTheirs(ms: number, tz: string | null): string {
  return tz && tz !== ET ? ` (${clockIn(ms, tz)})` : ''
}
/** One sentence for an agent's instructions about whose clock is whose. */
export function zoneRule(tz: string | null): string {
  return tz && tz !== ET
    ? `Times default to US Eastern (tz America/New_York). The user's own clock is ${tz}: a time of day they give without naming a zone is on THEIR clock unless it is plainly a market time. Confirm every schedule in both, Eastern and theirs.`
    : tz === ET
      ? `Times are US Eastern (tz America/New_York), which is also the user's own clock.`
      : `Times default to US Eastern (tz America/New_York). Where the user lives is not known: when they give a time of day, say which zone you took it in.`
}
