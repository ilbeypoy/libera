/**
 * Broker (IBKR) contract shared by server and client. The server is the only place that
 * ever holds a plaintext credential; everything here is safe to send to the browser.
 */

export type BrokerMode = 'paper' | 'live'
export type GatewayPhase = 'absent' | 'stopped' | 'starting' | 'awaiting_2fa' | 'running' | 'login_failed' | 'error'
export type ApiConnection = 'disconnected' | 'connecting' | 'connected'

export interface BrokerCredentialInfo {
  configured: boolean
  mode: BrokerMode | null
  /** Masked username (e.g. "li••••••") — never the real value. */
  usernameHint: string | null
  enabled: boolean
  updatedAt: number | null
}

export interface GatewayStatus {
  phase: GatewayPhase
  containerStatus: string | null
  startedAt: string | null
  image: string
  /** Last IBC/gateway log lines (credential-bearing lines filtered out) — for diagnosis. */
  logTail: string[]
  /** VNC password for the emergency GUI (reachable only via SSH tunnel to 127.0.0.1:5900). */
  vncPassword: string | null
}

export interface BrokerStatus {
  /** Which broker this is ('ibkr' | 'robinhood') and its display name. */
  broker: 'ibkr' | 'robinhood'
  label: string
  credentials: BrokerCredentialInfo
  gateway: GatewayStatus
  connection: ApiConnection
  accounts: string[]
  /** True only when EVERY connected account is a paper account (DU…). */
  isPaper: boolean
  /** Orders are accepted only when this is true. */
  tradingEnabled: boolean
  tradingBlockedReason: string | null
  liveAllowed: boolean
  lastError: string | null
  serverTime: number
}

export interface BrokerSummary {
  account: string | null
  currency: string | null
  netLiquidation: number | null
  totalCash: number | null
  buyingPower: number | null
  availableFunds: number | null
  grossPositionValue: number | null
  excessLiquidity: number | null
  maintMargin: number | null
}

export interface BrokerPosition {
  account: string
  conId: number | null
  symbol: string
  secType: string
  currency: string
  quantity: number
  avgCost: number | null
  marketPrice: number | null
  marketValue: number | null
  unrealizedPnL: number | null
  realizedPnL: number | null
  /** Running trade workers holding part of this position (the rest is manual). */
  workers?: { id: string; name: string; open: number }[]
}

export interface BrokerOrder {
  orderId: number
  permId: number | null
  symbol: string
  action: string
  orderType: string
  quantity: number
  limitPrice: number | null
  stopPrice: number | null
  tif: string | null
  status: string
  filled: number
  remaining: number
  avgFillPrice: number | null
  orderRef: string | null
  /** API client that placed it (0 = this app / TWS master; null = manual, unbound). */
  clientId?: number | null
  /** The trade worker that placed this order, if any. */
  workerId?: string | null
  /** The chat order (ticket) that placed this order, if any. */
  ticketId?: string | null
}

export interface BrokerExecution {
  execId: string
  time: string
  symbol: string
  side: string
  shares: number
  price: number
  orderId: number
  permId: number | null
}

export interface BrokerSnapshot {
  status: BrokerStatus
  summary: BrokerSummary
  pnl: { daily: number | null; unrealized: number | null; realized: number | null }
  positions: BrokerPosition[]
  orders: BrokerOrder[]
  executions: BrokerExecution[]
  updatedAt: number
}

export interface PlaceOrderRequest {
  symbol: string
  action: 'BUY' | 'SELL'
  quantity: number
  orderType: 'MKT' | 'LMT' | 'STP' | 'STP LMT'
  limitPrice?: number
  stopPrice?: number
  tif: 'DAY' | 'GTC'
  outsideRth?: boolean
}
