import { Hono } from 'hono'
import { getTelegramConfig, saveSettings } from '../db'
import { tgSend, tgDetectChat, tgGetMe } from '../lib/telegram'

export const telegram = new Hono()

// Send a test message to confirm the bot token + chat ID work end-to-end.
telegram.post('/test', async (c) => {
  const { token, chatId } = await getTelegramConfig(c.get('user')!.id)
  if (!token) return c.json({ error: 'Add your bot token first.' }, 400)
  if (!chatId) return c.json({ error: 'Add a chat ID (or use Detect) first.' }, 400)
  try {
    await tgSend(token, chatId, '✅ Libera is connected to this chat. The AI can now message you here.')
    return c.json({ ok: true })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Send failed' }, 502)
  }
})

// Auto-detect the chat ID from the bot's recent updates (user must message the bot first).
telegram.post('/detect-chat', async (c) => {
  const { token } = await getTelegramConfig(c.get('user')!.id)
  if (!token) return c.json({ error: 'Add your bot token first.' }, 400)
  try {
    await tgGetMe(token) // validates the token, gives a clear error if it's wrong
    const found = await tgDetectChat(token)
    if (!found) {
      return c.json({ error: 'No recent chat found. Open your bot in Telegram, send it a message (e.g. /start), then retry.' }, 404)
    }
    await saveSettings(c.get('user')!.id, { telegramChatId: found.chatId })
    return c.json(found)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Detection failed' }, 502)
  }
})

// Clear the stored token + chat ID.
telegram.post('/disconnect', async (c) => {
  await saveSettings(c.get('user')!.id, { telegramBotToken: '', telegramChatId: '' })
  return c.json({ ok: true })
})
