/**
 * Thin Telegram Bot API client. Credentials are per-user (each user supplies their
 * own bot token + destination chat ID in Settings), so every call takes the token
 * explicitly — nothing is global. We send PLAIN text (no parse_mode) so arbitrary
 * AI-authored content never breaks on Telegram's strict Markdown/HTML escaping.
 */
const api = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`

interface TgResponse<T> {
  ok: boolean
  result?: T
  description?: string
  error_code?: number
}

async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(api(token, method), {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const j = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResponse<T>
  if (!j.ok) throw new Error(j.description || `Telegram ${method} failed (${res.status})`)
  return j.result as T
}

export async function tgSend(token: string, chatId: string, text: string): Promise<void> {
  await call(token, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true })
}

/** Send a file to the user's Telegram as a document (multipart upload). */
export async function tgSendDocument(
  token: string,
  chatId: string,
  filename: string,
  bytes: Uint8Array,
  caption?: string,
): Promise<void> {
  const form = new FormData()
  form.append('chat_id', chatId)
  if (caption) form.append('caption', caption.slice(0, 1024))
  form.append('document', new Blob([bytes as unknown as BlobPart]), filename)
  const res = await fetch(api(token, 'sendDocument'), { method: 'POST', body: form })
  const j = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResponse<unknown>
  if (!j.ok) throw new Error(j.description || `Telegram sendDocument failed (${res.status})`)
}

export async function tgGetMe(token: string): Promise<{ username?: string; first_name?: string }> {
  return call(token, 'getMe')
}

interface TgChat {
  id: number
  title?: string
  first_name?: string
  last_name?: string
  username?: string
}
interface TgUpdate {
  message?: { chat?: TgChat }
  edited_message?: { chat?: TgChat }
  channel_post?: { chat?: TgChat }
  my_chat_member?: { chat?: TgChat }
}

/** Find the most recent chat that messaged the bot — used to auto-fill the chat ID. */
export async function tgDetectChat(token: string): Promise<{ chatId: string; name: string } | null> {
  const updates = await call<TgUpdate[]>(token, 'getUpdates')
  for (let i = updates.length - 1; i >= 0; i--) {
    const u = updates[i]
    const chat = u.message?.chat ?? u.edited_message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat
    if (chat?.id != null) {
      const joined = [chat.first_name, chat.last_name].filter(Boolean).join(' ')
      const name = chat.title || joined || chat.username || String(chat.id)
      return { chatId: String(chat.id), name }
    }
  }
  return null
}
