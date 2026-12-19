/**
 * /api/stt — speech to text for the composer: the browser records, this hands the sound to xAI's
 * transcription (POST /v1/stt, model grok-voice-transcribe-2.0) and returns the words. The sound is
 * not kept. Paid like an answer: by the user's own Grok plan, or — for the admin — the server's key.
 */
import { Hono } from 'hono'
import { env } from '../env'
import * as db from '../db'
import { xaiKeyOf } from '../lib/keys'
import { xaiAccessToken, xaiFetch, xaiOauthRestBaseUrl } from '../lib/xai-oauth'

export const stt = new Hono()

const MAX_BYTES = 25 * 1024 * 1024
const LANGS = new Set(['tr', 'en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'ru', 'ar', 'ja', 'ko', 'zh', 'hi', 'pl', 'sv', 'uk'])

/** Test hook: the transcription call itself. */
let transcribe = async (bearer: string, base: string, audio: Blob, name: string, language: string | null): Promise<{ status: number; body: { text?: string; error?: unknown } }> => {
  const form = new FormData()
  form.append('model', 'grok-voice-transcribe-2.0')
  if (language) {
    form.append('language', language)
    form.append('format', 'true') // numbers, currencies and units written as a person would — needs the language
  }
  form.append('file', audio, name) // the file goes last
  const res = await xaiFetch(`${base}/stt`, { method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: form })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { text?: string; error?: unknown } }
}
export function __setSttTransport(f: typeof transcribe | null): void {
  if (f) transcribe = f
}

stt.post('/', async (c) => {
  const user = c.get('user')!
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.file
  if (!(file instanceof File) || !file.size) return c.json({ error: 'no sound was sent' }, 400)
  if (file.size > MAX_BYTES) return c.json({ error: 'that recording is too long' }, 413)
  const lang = typeof body?.language === 'string' && LANGS.has(body.language) ? body.language : null

  // Who pays: the user's own plan when connected, else the server's key for the admin only.
  const sub = await db.getXaiSubscription(user.id)
  const own = !!sub?.refresh_sealed && sub.status === 'active'
  const attempts: { bearer: () => Promise<string>; base: string }[] = []
  if (own) attempts.push({ bearer: () => xaiAccessToken(user.id), base: xaiOauthRestBaseUrl(env.XAI_BASE_URL) })
  // (then an API key: the person's own, else — for the admin — the server's)
  const key = (await xaiKeyOf(user.id)) ?? (user.role === 'admin' && env.XAI_API_KEY ? env.XAI_API_KEY : null)
  if (key) attempts.push({ bearer: async () => key, base: env.XAI_BASE_URL.replace(/\/+$/, '') })
  if (!attempts.length) return c.json({ error: 'Connect your Grok account, or add an xAI API key, in Apps to speak instead of typing.' }, 403)

  let last = 'The words could not be written down.'
  for (const a of attempts) {
    try {
      const r = await transcribe(await a.bearer(), a.base, file, file.name || 'speech.webm', lang)
      if (r.status === 200) return c.json({ text: String(r.body.text ?? '').trim() })
      last = typeof r.body.error === 'string' ? r.body.error : `The transcription answered ${r.status}`
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
    }
  }
  return c.json({ error: last }, 502)
})
