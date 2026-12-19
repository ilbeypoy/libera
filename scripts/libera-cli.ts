/**
 * The parts of the `libera` command (bin/libera) that need the app's own database and code. bin/libera runs this
 * as the installation's user, from its folder, so the app's .env is read the way the server reads it.
 *
 *   users                          the accounts: username, role, last sign-in
 *   password <username> --stdin    a new password, read from stdin (bin/libera asks for it twice, unseen)
 *   password <username> --generate a new random password, printed once
 *   signout <username>             sign a user out everywhere
 *   check                          what the database says, for `libera doctor`
 *
 * It prints no secret it was not asked to make: never a key, a token or the database address.
 */
import { randomInt } from 'node:crypto'
import { hashPassword } from '../server/auth'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'

const MIN_PW = 8
const MAX_PW = 256
const [cmd, ...rest] = process.argv.slice(2)
const out = (s = '') => process.stdout.write(`${s}\n`)
const fail = (s: string): never => {
  process.stderr.write(`${s}\n`)
  process.exit(1)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

async function userNamed(name: string | undefined) {
  if (!name) fail('Which user? (libera users lists them)')
  const u = await db.getUserByUsernameRaw(name!)
  if (!u) fail(`There is no user called "${name}" — libera users lists them.`)
  return u!
}

const when = (ms: number | null | undefined) => (ms ? new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never')

async function main(): Promise<void> {
  switch (cmd) {
    case 'users': {
      const users = await db.listUsers()
      if (!users.length) return out('No account yet. The first one is made in the app with the setup code (libera setup-code).')
      const w = Math.max(8, ...users.map((u) => u.username.length))
      out(`${'USERNAME'.padEnd(w)}  ROLE   LAST SIGN-IN`)
      for (const u of users) out(`${u.username.padEnd(w)}  ${u.role.padEnd(5)}  ${when(u.lastLogin)}`)
      return
    }
    case 'password': {
      const u = await userNamed(rest.find((a) => !a.startsWith('--')))
      let pw: string
      let shown = false
      if (rest.includes('--generate')) {
        const abc = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        pw = Array.from({ length: 20 }, () => abc[randomInt(abc.length)]).join('')
        shown = true
      } else if (rest.includes('--stdin')) pw = await readStdin()
      else return fail('Give --stdin (bin/libera asks for it) or --generate.')
      if (pw.length < MIN_PW || pw.length > MAX_PW) fail(`A password is ${MIN_PW}–${MAX_PW} characters.`)
      const { hash, salt } = hashPassword(pw)
      await db.setUserPassword(u.id, hash, salt)
      await db.deleteOtherSessions(u.id) // the old password's sessions end with it
      out(`The password of ${u.username} is changed, and every session of theirs is signed out.`)
      if (shown) out(`\n  New password: ${pw}\n\n  It is shown this once. They can change it after signing in.`)
      return
    }
    case 'signout': {
      const u = await userNamed(rest[0])
      await db.deleteOtherSessions(u.id)
      return out(`${u.username} is signed out everywhere.`)
    }
    case 'check': {
      // One line each: "ok|warn|fail<TAB>what" — bin/libera draws them.
      const line = (level: 'ok' | 'warn' | 'fail', s: string) => out(`${level}\t${s}`)
      try {
        await pool.query('SELECT 1')
        line('ok', 'the database answers')
      } catch (e) {
        line('fail', `the database does not answer (${(e as Error).message.slice(0, 120)})`)
        return
      }
      const n = (sql: string, args: unknown[] = []) => pool.query(sql, args).then((r) => Number(r.rows[0]?.n ?? 0), () => -1)
      const users = await n(`SELECT count(*)::int n FROM users`)
      const admins = await n(`SELECT count(*)::int n FROM users WHERE role = 'admin'`)
      if (users === 0) line('warn', 'no account yet — make the first one in the app with the setup code (libera setup-code)')
      else line(admins > 0 ? 'ok' : 'fail', `${users} account(s), ${admins} admin(s)`)
      const keys = await n(`SELECT count(*)::int n FROM api_keys`)
      const plans = await n(`SELECT count(*)::int n FROM xai_subscriptions WHERE refresh_sealed IS NOT NULL`)
      const envKey = !!process.env.XAI_API_KEY
      if (keys > 0 || plans > 0 || envKey) line('ok', `an AI account is connected (${plans > 0 ? `${plans} Grok sign-in(s)` : ''}${plans > 0 && (keys > 0 || envKey) ? ', ' : ''}${keys > 0 || envKey ? 'API key(s)' : ''})`)
      else line('warn', 'no AI account yet — sign in with Grok or add an xAI key in Apps → Grok')
      const brokers = await n(`SELECT count(*)::int n FROM robinhood_links`)
      line('ok', `${brokers > 0 ? brokers : 'no'} broker connection(s)`)
      const plainSessions = await n(`SELECT count(*)::int n FROM sessions WHERE token NOT LIKE 'h1:%'`)
      if (plainSessions > 0) line('fail', `${plainSessions} session(s) kept in plain text — restart the server to convert them`)
      return
    }
    default:
      fail('libera-cli: users | password <username> --stdin|--generate | signout <username> | check')
  }
}

await main().catch((e) => fail(e instanceof Error ? e.message : String(e)))
await pool.end().catch(() => {})
process.exit(0)
