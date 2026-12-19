import { Pool, types } from 'pg'
import { env } from '../env'

/**
 * PostgreSQL access layer with a thin better-sqlite3-compatible shim, so the data
 * layer keeps its readable named-parameter SQL. `prepare(sql)` translates SQLite-style
 * params (`@name` and positional `?`) to pg `$n` ONCE, and returns async `get/all/run`
 * methods that accept the same arg shapes the old code used (one object for named SQL,
 * positional args for `?` SQL).
 *
 * int8/BIGINT (oid 20) is parsed to a JS number — every bigint here is a ms-epoch
 * timestamp or a token count, all < 2^53, so this is safe and keeps row-mappers untouched.
 */
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)))

// Run OUR connections in the US market timezone (the host may be elsewhere, e.g. a German
// server at UTC+2). The app stores absolute ms-epoch timestamps (timezone-agnostic), but
// this makes any SQL now()/CURRENT_DATE and any direct psql inspection reflect the US
// trading day — scoped to OUR connections only, so other DBs on the host are untouched.
// `options` is sent at connection startup, so the session TZ is set before the first query.
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 12,
  options: '-c timezone=America/New_York',
})

function compile(sql: string): { text: string; names: string[] | null } {
  if (/@\w+/.test(sql)) {
    const map = new Map<string, number>()
    const names: string[] = []
    let i = 0
    const text = sql.replace(/@(\w+)/g, (_m, n: string) => {
      if (!map.has(n)) {
        map.set(n, ++i)
        names.push(n)
      }
      return `$${map.get(n)}`
    })
    return { text, names }
  }
  let i = 0
  const text = sql.replace(/\?/g, () => `$${++i}`)
  return { text, names: null }
}

function bind(names: string[] | null, args: unknown[]): unknown[] {
  if (names === null) return args // positional `?`
  const obj = (args[0] as Record<string, unknown>) ?? {}
  return names.map((n) => (obj[n] === undefined ? null : obj[n]))
}

export interface Prepared {
  get<T = Record<string, unknown>>(...args: unknown[]): Promise<T | undefined>
  all<T = Record<string, unknown>>(...args: unknown[]): Promise<T[]>
  run(...args: unknown[]): Promise<{ rowCount: number }>
}

export function prepare(sql: string): Prepared {
  const { text, names } = compile(sql)
  return {
    async get<T>(...args: unknown[]) {
      const r = await pool.query(text, bind(names, args) as unknown[])
      return r.rows[0] as T | undefined
    },
    async all<T>(...args: unknown[]) {
      const r = await pool.query(text, bind(names, args) as unknown[])
      return r.rows as T[]
    },
    async run(...args: unknown[]) {
      const r = await pool.query(text, bind(names, args) as unknown[])
      return { rowCount: r.rowCount ?? 0 }
    },
  }
}

/** Multi-statement DDL (schema, migrations). */
export async function exec(sql: string): Promise<void> {
  await pool.query(sql)
}

/** Run callback inside a single BEGIN/COMMIT transaction. */
export async function transaction(fn: (q: (sql: string, params?: unknown[]) => Promise<void>) => Promise<void>): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const q = async (sql: string, params: unknown[] = []) => {
      const c = compile(sql)
      const values = c.names ? c.names.map((n) => (params[0] as Record<string, unknown>)?.[n] ?? null) : params
      await client.query(c.text, values)
    }
    await fn(q)
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK')
    throw e
  } finally {
    client.release()
  }
}
