/**
 * A local look at the Portfolio page with live-looking data: the real server on a fake Robinhood
 * (a read-only main account + the Agentic one). Prints a session token to sign the browser in.
 * Run: PORT=8799 NODE_ENV=production IBKR_CLIENT_ID=9 npx tsx scripts/demo-portfolio.ts
 */
import { createSession, createUser, initDb, listUsers } from '../server/db'
import { hashPassword } from '../server/auth'
import { __setRobinhoodCall, robinhoodOf } from '../server/lib/robinhood/broker'

const PX: Record<string, { last: number; close: number }> = {
  GOOGL: { last: 338.84, close: 340.4 }, AVGO: { last: 347.98, close: 351.2 }, AMZN: { last: 249.58, close: 247.1 }, KO: { last: 86.0, close: 85.61 }, PAYX: { last: 100.62, close: 98.5 }, SPY: { last: 764.2, close: 762.63 },
}
const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString()
const main = {
  cash: 0,
  positions: [
    { symbol: 'KO', quantity: '0.250000', intraday_quantity: '0', average_buy_price: '80.10' },
    { symbol: 'GOOGL', quantity: '3.000000', intraday_quantity: '0.500000', average_buy_price: '331.20' },
    { symbol: 'AMZN', quantity: '2.000000', intraday_quantity: '0', average_buy_price: '241.10' },
    { symbol: 'AVGO', quantity: '1.500000', intraday_quantity: '0', average_buy_price: '340.00' },
  ],
  orders: [
    { id: 'm1', symbol: 'GOOGL', side: 'buy', type: 'market', trigger: 'immediate', state: 'filled', quantity: '0.500000', cumulative_quantity: '0.500000', price: null, stop_price: null, time_in_force: 'gfd', placed_agent: 'user', created_at: iso(95), executions: [{ id: 'e1', price: '336.12', quantity: '0.500000', timestamp: iso(95) }] },
    { id: 'm3', symbol: 'AVGO', side: 'sell', type: 'limit', trigger: 'immediate', state: 'confirmed', quantity: '0.5', cumulative_quantity: '0', price: '372.00', stop_price: null, time_in_force: 'gtc', placed_agent: 'user', created_at: iso(60 * 30), executions: [] },
    { id: 'm4', symbol: 'AMZN', side: 'buy', type: 'market', trigger: 'immediate', state: 'filled', quantity: '2.000000', cumulative_quantity: '2.000000', price: null, stop_price: null, time_in_force: 'gfd', placed_agent: 'user', created_at: iso(60 * 24 * 9), executions: [{ id: 'e4', price: '241.10', quantity: '2.000000', timestamp: iso(60 * 24 * 9) }] },
  ],
}
const agent = {
  cash: 1396.2,
  positions: [{ symbol: 'PAYX', quantity: '6', intraday_quantity: '6', average_buy_price: '99.50' }],
  orders: [{ id: 'a1', symbol: 'PAYX', side: 'buy', type: 'limit', trigger: 'immediate', state: 'filled', quantity: '6', cumulative_quantity: '6', price: '99.5', stop_price: null, time_in_force: 'gfd', placed_agent: 'agentic', created_at: iso(40), executions: [{ id: 'e9', price: '99.50', quantity: '6', timestamp: iso(40) }] }] as unknown[],
}
__setRobinhoodCall(async (tool, a) => {
  const args = a as Record<string, any>
  const acct = args.account_number === 'AGENT0002' ? agent : main
  const jig = (n: number) => n * (1 + (Math.random() - 0.5) * 0.0006)
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: 'MAIN0001', type: 'margin', brokerage_account_type: 'individual', is_default: true, agentic_allowed: false, state: 'active' }, { account_number: 'AGENT0002', type: 'limited_margin', brokerage_account_type: 'individual', nickname: 'Agentic', agentic_allowed: true, state: 'active' }] }
    case 'get_portfolio': {
      const eq = acct.positions.reduce((s, p) => s + Number(p.quantity) * PX[p.symbol].last, 0)
      return { total_value: String(eq + acct.cash), equity_value: String(eq), cash: String(acct.cash), buying_power: { buying_power: String(acct.cash) } }
    }
    case 'get_equity_positions':
      return { positions: acct.positions }
    case 'get_equity_orders':
      return { orders: args.order_id ? [] : acct.orders, next: '' }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).filter((s) => PX[s]).map((symbol) => ({ quote: { symbol, last_trade_price: jig(PX[symbol].last).toFixed(2), bid_price: (PX[symbol].last - 0.02).toFixed(2), ask_price: (PX[symbol].last + 0.02).toFixed(2), previous_close: String(PX[symbol].close), state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    case 'get_equity_tradability':
      return { results: (args.symbols as string[]).map((symbol) => ({ symbol, name: symbol, tradeable: true, state: 'active' })) }
    case 'review_equity_order':
      return { order_checks: {} }
    default:
      throw new Error(`demo Robinhood: ${tool} is not available`)
  }
})

await initDb()
let user = (await listUsers()).find((u) => u.role === 'admin')
if (!user) {
  const { hash, salt } = hashPassword('demo-demo-demo')
  user = await createUser({ username: 'demo', name: 'Demo', password_hash: hash, salt, role: 'admin' } as never)
}
const s = await createSession(user.id)
console.log(`DEMO_SESSION=${s.token} user=${user.username}`)
const robinhood = robinhoodOf(user.id)
robinhood.start()
await import('../server/index')
