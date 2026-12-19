/**
 * Plain helpers for messages to the user (Telegram + links into the app) — no AI imports, so the AI
 * tools, the scheduler and the wake runner can all use them.
 */
import * as db from '../db'
import { tgSend } from './telegram'

/** The address this installation is reached at (links in messages, sign-in redirects, other servers): PUBLIC_APP_URL, else this machine itself. */
export const APP_URL = (process.env.PUBLIC_APP_URL || `http://localhost:${process.env.PORT ?? 8787}`).replace(/\/+$/, '')
export const chatLink = (chatId: string) => `${APP_URL}/c/${chatId}`

/** Plain text for Telegram: charts out, blank runs squeezed. */
export const plain = (s: string) =>
  s
    .replace(/```chart[\s\S]*?```/g, '[grafik]')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

/** Send to the user's Telegram, chunked under its 4096-character limit (best effort). */
export async function sendTelegram(userId: string, text: string): Promise<void> {
  const tg = await db.getTelegramConfig(userId)
  if (!tg.token || !tg.chatId) return
  for (let i = 0; i < text.length; i += 3800) {
    try {
      await tgSend(tg.token, tg.chatId, text.slice(i, i + 3800))
    } catch {
      /* notification is best-effort */
    }
  }
}
