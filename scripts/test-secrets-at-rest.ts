/**
 * What a copy of the database (or of its backups) gives away: no working sign-in, no paired browser, no Telegram
 * bot — and a new server is not anyone's who finds it first.
 *
 *   tsx scripts/test-secrets-at-rest.ts      (needs the local database)
 */
import assert from 'node:assert/strict'
import { mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'lb-secrets-'))
process.env.VAULT_KEY_FILE = join(dir, 'vault.key') // a vault of this test's own

const db = await import('../server/db')
const { pool } = await import('../server/lib/pg')
const { exec } = await import('../server/lib/pg')

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 3).join('\n    ') : e}`)
    process.exitCode = 1
  }
}

await db.initDb()
const U = `secrets-test-${Date.now()}`
await pool.query(`INSERT INTO users (id, username, password_hash, salt, role, created_at) VALUES ($1, $1, 'x', 'x', 'user', $2)`, [U, Date.now()])

console.log('sign-ins')
await test('a session is kept as its digest: the token signs in, the stored value does not', async () => {
  const { token } = await db.createSession(U)
  const row = (await pool.query(`SELECT token FROM sessions WHERE user_id = $1`, [U])).rows[0].token as string
  assert.ok(row.startsWith('h1:') && !row.includes(token), row)
  assert.equal((await db.getSessionUser(token))?.id, U)
  assert.equal(await db.getSessionUser(row), null, 'the stored value is not a sign-in')
  await db.deleteSession(token)
  assert.equal(await db.getSessionUser(token), null, 'signing out removes it')
})
await test('a session written before (in plain text) is turned into its digest at start — nobody is signed out', async () => {
  const plain = `plain-session-${Date.now()}`
  await pool.query(`INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)`, [plain, U, Date.now(), Date.now() + 3600_000])
  await db.initDb()
  assert.equal((await pool.query(`SELECT count(*)::int n FROM sessions WHERE token = $1`, [plain])).rows[0].n, 0)
  assert.equal((await db.getSessionUser(plain))?.id, U)
})
await test('signing out everywhere else keeps only the session in use', async () => {
  const a = await db.createSession(U)
  const b = await db.createSession(U)
  await db.deleteOtherSessions(U, a.token)
  assert.equal((await db.getSessionUser(a.token))?.id, U)
  assert.equal(await db.getSessionUser(b.token), null)
})
await test('a paired browser’s token is kept as its digest too', async () => {
  const t = await db.createBridgeToken(U, 'test device')
  const row = (await pool.query(`SELECT token FROM bridge_tokens WHERE id = $1`, [t.id])).rows[0].token as string
  assert.ok(row.startsWith('h1:') && !row.includes(t.token))
  assert.equal((await db.resolveBridgeToken(t.token))?.userId, U)
  assert.equal(await db.resolveBridgeToken(row), null)
})

console.log('the Telegram bot')
await test('the bot token is sealed in the settings, and opened only where it is used', async () => {
  const bot = '123456789:AAFakeTokenForTheTestOnly_abcdefghijkl'
  await db.saveSettings(U, { telegramBotToken: bot, telegramChatId: '42' })
  const raw = (await pool.query(`SELECT data FROM user_settings WHERE user_id = $1`, [U])).rows[0].data as string
  assert.ok(!raw.includes(bot) && raw.includes('sealed:'), raw.slice(0, 200))
  assert.deepEqual(await db.getTelegramConfig(U), { token: bot, chatId: '42' })
})
await test('one kept in plain text before is sealed (at start, or the first time it is read)', async () => {
  const bot = '987654321:AAOlderPlainTokenForTheTest_mnopqrstu'
  await exec(`UPDATE user_settings SET data = '${JSON.stringify({ telegramBotToken: bot, telegramChatId: '7' }).replace(/'/g, "''")}' WHERE user_id = '${U}'`)
  assert.ok((await db.sealPlainTelegramTokens()) >= 1)
  const raw = (await pool.query(`SELECT data FROM user_settings WHERE user_id = $1`, [U])).rows[0].data as string
  assert.ok(!raw.includes(bot))
  assert.equal((await db.getTelegramConfig(U)).token, bot)
})

console.log('a new server')
await test('the first account needs the setup code the server printed; the code is the owner’s file alone', async () => {
  const sc = await import('../server/lib/setup-code')
  const code = await sc.ensureSetupCode()
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal((await stat(sc.setupCodeFile)).mode & 0o777, 0o600)
  assert.equal(await sc.ensureSetupCode(), code, 'the same code until it is used')
  assert.equal(await sc.setupCodeMatches(code.toLowerCase().replace(/-/g, ' ')), true)
  assert.equal(await sc.setupCodeMatches('AAAA-BBBB-CCCC'), false)
  assert.equal(await sc.setupCodeMatches(undefined), false)
  await sc.dropSetupCode()
  assert.equal(await sc.setupCodeMatches(code), false, 'gone once the first account exists')
})

await pool.query(`DELETE FROM bridge_tokens WHERE user_id = $1`, [U])
await pool.query(`DELETE FROM user_settings WHERE user_id = $1`, [U])
await pool.query(`DELETE FROM users WHERE id = $1`, [U]) // sessions cascade
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
