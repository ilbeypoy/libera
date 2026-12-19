/**
 * Invitations. Nobody signs up by themselves: a person gets a Libera of their own only through a
 * link one of the people who run this server made for them — one link, one person. They accept the
 * terms themselves when they join, connect their own AI account and their own broker, and everything
 * they do afterwards is their own.
 */
import { randomBytes } from 'node:crypto'
import { exec, prepare } from './pg'
import { APP_URL } from './notify'

export const TERMS_VERSION = '2026-10-04.3'
/** What a person agrees to when they join. Plain words; not legal advice to anyone. The long form is DISCLAIMER.md. */
export const TERMS_TEXT = [
  'Libera is free, open-source software for educational, research and personal use. It is a tool. It is not a bank, a broker, an investment adviser, a portfolio manager or a fund, and it is not registered with or supervised by any financial regulator. This installation is run by the person who invited you, not by the authors of the software.',
  'This is somebody else’s server, and using it is risky. What you connect here — your brokerage account, your AI account — and everything you keep here is stored on this server. Whoever runs it, and anyone who gains access to it, can technically read it and use those connections, and the connection to your broker can place real trades in your account. Join only if you know and fully trust the person who runs it: you do so entirely at your own risk, and the authors of the software have no part in it. You do not have to: you can install Libera yourself and connect your accounts only to your own installation.',
  'Nothing it or its agents say is investment, financial, tax or legal advice, a recommendation, or a solicitation to buy or sell anything. Nobody here knows your circumstances. Agents can be wrong: about prices, about facts, about arithmetic. Check what matters before you act on it.',
  'You use it for yourself only. You connect your own AI account and, if you want, your own brokerage account. Nobody else — not the person who invited you, not the people who run this server, not the authors — places orders in your account or decides for you. All investment and trading decisions are yours alone.',
  'Every order that leaves for your broker does so because you approved it, or because you switched on a rule of your own (a worker you approved, a copy you started) with limits you set. Once switched on, such a rule places orders without asking again; you are responsible for setting it, watching it and stopping it. You can stop any of them at any time.',
  'You can lose money, including all of what you put in. Past results do not guarantee or predict future ones. Figures from a rehearsal or a paper account are hypothetical and are not a record of actual trading.',
  'Nobody is paid. You must not pay or be paid, in any form, for copying or being copied, for trade ideas, or for an account here. Advising others on investments or managing their money for compensation is a regulated activity that needs a licence; Libera must not be used for it.',
  'Your broker’s own agreement applies to your account and comes first, as do the terms of every other service you connect and the law where you live. If any of them does not allow what you are about to do, do not do it. Your taxes and your reporting are yours.',
  'The software is provided “as is”, with no warranty of any kind and no promise that it is free of errors or always available. To the fullest extent the law allows, the authors and contributors of Libera and the people who run this server are not liable for any loss or damage from using it or from it being unavailable, including trading losses and gains not made. You use it at your own risk.',
  'You can leave at any time: disconnect your accounts and ask for your data to be deleted.',
].join('\n\n')

export interface Invite {
  token: string
  url: string
  createdAt: number
  expiresAt: number
  /** Who joined with it (their name), once someone has. */
  usedBy: string | null
  usedAt: number | null
}

const TTL_MS = 14 * 24 * 3600_000

export async function initInvitesDb(): Promise<void> {
  await exec(`
    CREATE TABLE IF NOT EXISTS invites (
      token TEXT PRIMARY KEY,
      inviter_id TEXT NOT NULL,
      created_at BIGINT,
      expires_at BIGINT,
      used_by TEXT,
      used_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS invites_inviter ON invites (inviter_id);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_at BIGINT;
  `)
}

interface Row {
  token: string
  inviter_id: string
  created_at: number
  expires_at: number
  used_by: string | null
  used_at: number | null
  used_name?: string | null
}
const toInvite = (r: Row): Invite => ({ token: r.token, url: `${APP_URL}/join/${r.token}`, createdAt: r.created_at, expiresAt: r.expires_at, usedBy: r.used_by ? (r.used_name ?? 'someone') : null, usedAt: r.used_at })

export async function listInvites(inviterId: string): Promise<Invite[]> {
  const rows = await prepare(
    `SELECT i.*, COALESCE(u.name, u.username) AS used_name FROM invites i LEFT JOIN users u ON u.id = i.used_by WHERE i.inviter_id = ? ORDER BY i.created_at DESC LIMIT 100`,
  ).all<Row>(inviterId)
  return rows.map(toInvite)
}
export async function createInvite(inviterId: string): Promise<Invite> {
  const row: Row = { token: randomBytes(18).toString('base64url'), inviter_id: inviterId, created_at: Date.now(), expires_at: Date.now() + TTL_MS, used_by: null, used_at: null }
  await prepare(`INSERT INTO invites (token, inviter_id, created_at, expires_at) VALUES (@token, @inviter_id, @created_at, @expires_at)`).run(row)
  return toInvite(row)
}
/** Take back a link nobody has used. */
export async function revokeInvite(inviterId: string, token: string): Promise<boolean> {
  return (await prepare(`DELETE FROM invites WHERE token = ? AND inviter_id = ? AND used_by IS NULL`).run(token, inviterId)).rowCount > 0
}
/** A link that can still be used, and who made it. */
export async function openInvite(token: string): Promise<{ inviterId: string; inviterName: string } | null> {
  const r = await prepare(
    `SELECT i.inviter_id, COALESCE(u.name, u.username) AS name FROM invites i JOIN users u ON u.id = i.inviter_id WHERE i.token = ? AND i.used_by IS NULL AND i.expires_at > ?`,
  ).get<{ inviter_id: string; name: string }>(token, Date.now())
  return r ? { inviterId: r.inviter_id, inviterName: r.name } : null
}
/**
 * Use a link, exactly once: it is claimed for the new user in one statement, so two people racing for
 * the same link cannot both get in. Returns the inviter, or null when the link was already used.
 */
export async function claimInvite(token: string, userId: string): Promise<string | null> {
  const r = await prepare(`UPDATE invites SET used_by = ?, used_at = ? WHERE token = ? AND used_by IS NULL AND expires_at > ? RETURNING inviter_id`).get<{ inviter_id: string }>(userId, Date.now(), token, Date.now())
  if (!r) return null
  await prepare(`UPDATE users SET invited_by = ?, terms_version = ?, terms_at = ? WHERE id = ?`).run(r.inviter_id, TERMS_VERSION, Date.now(), userId)
  return r.inviter_id
}
/** The people a user brought in (names and dates only). */
export async function invitedBy(inviterId: string): Promise<{ id: string; name: string; joinedAt: number }[]> {
  return (await prepare(`SELECT id, COALESCE(name, username) AS name, created_at FROM users WHERE invited_by = ? ORDER BY created_at ASC`).all<{ id: string; name: string; created_at: number }>(inviterId)).map((r) => ({ id: r.id, name: r.name, joinedAt: r.created_at }))
}
