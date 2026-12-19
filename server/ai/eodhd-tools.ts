import { hasEodhd } from '../env'
import { options } from '../lib/options'
import { listEodhdTools } from '../lib/eodhd-mcp'

/**
 * EODHD long-tail market data — run LOCALLY through our own MCP client (see
 * lib/eodhd-mcp.ts), NOT handed to xAI as a remote MCP.
 *
 * Why local: a remote MCP given to the Responses API is called on xAI's side, so its
 * output lands straight in the model context where our output guard can't reach it — a
 * couple of fat calls (`get_fundamentals_data` alone is ~960k chars / ~240k tokens)
 * overflow the window ("prompt is too long"). By running the client ourselves, every
 * EODHD response comes back to OUR server first and passes through the same
 * spill-to-file guard as every other local tool before (small) reaching the model.
 *
 * The compact, cached `md_*` tools still cover everyday quotes/history/fundamentals/
 * news/technicals cheaply; this set is the long tail they don't: screeners, index
 * constituents, exchange tickers, calendars, insiders, options, macro, treasury, and
 * the FULL fundamentals/statements + raw/intraday histories for drill-down (now safe,
 * because oversized results spill to a file instead of flooding context).
 */
export const EODHD_ALLOWED = [
  // discovery / screening / breadth (no local equivalent)
  'stock_screener',
  // mp_* / marketplace tools REMOVED (2026-08-31, verified live): they require
  // separately-licensed EODHD Marketplace products and 403 on the All-In-One key
  // (mp_indices_list → "403 Access denied"). Index constituents come from the CORE
  // API instead: data_fetch(kind:'fundamentals', symbol:'^GSPC', sections:'Components')
  // → 503 S&P components with Code/Name/Sector/Weight, verified live.
  'get_exchanges_list',
  'get_exchange_details',
  'get_exchange_tickers',
  'get_symbol_change_history',
  // calendars
  'get_upcoming_earnings',
  'get_earnings_trends',
  'get_upcoming_ipos',
  'get_upcoming_splits',
  'get_upcoming_dividends',
  'get_historical_dividends',
  'get_historical_splits',
  'get_economic_events',
  // ownership / options / corporate
  'get_insider_transactions',
  'get_insider_transactions_form4',
  'get_congressional_trades', // US Congress members' trades — a distinct smart-money signal (verified live)
  'get_us_options_contracts',
  'get_us_options_eod',
  'get_us_options_underlyings',
  'get_historical_market_cap',
  // sentiment — EODHD's aggregated daily news/social sentiment SCORE per ticker
  // (normalized −1..1 + article count). Quantitative, unlike the raw EODHD headlines
  // (which were dropped for quality) — pairs with x_search for the crowd's mood.
  'get_sentiment_data',
  // macro / rates
  'get_macro_indicator',
  'get_rates_policy_rates', // central-bank policy rates (Fed/ECB/…), verified live
  'get_ust_yield_rates',
  'get_ust_bill_rates',
  'get_ust_real_yield_rates',
  'get_ust_long_term_rates',
  // explicit drill-down (FULL data when md_* summaries aren't enough — spills to file)
  'get_fundamentals_data',
  'get_bulk_fundamentals',
  'get_historical_stock_prices',
  'get_intraday_historical_data',
  // small per-symbol extras
  'get_stock_market_logos',
  // get_news_word_weights REMOVED (2026-08-31): derived from the EODHD news feed the
  // product no longer trusts — news comes from web_search/web_fetch instead.
]
export const EODHD_ALLOWED_SET = new Set(EODHD_ALLOWED)

interface FunctionTool {
  type: 'function'
  name: string
  description?: string
  parameters: Record<string, unknown>
}

// The MCP exposes auth params on every tool; we authenticate via the server URL, so the
// model must never see/fill these. Strip them from the schema we inject.
const STRIP_PARAMS = new Set(['api_token', 'api_key', 'apikey'])

function toFunctionTool(name: string, description: string | undefined, inputSchema: Record<string, unknown> | undefined): FunctionTool {
  const schema: Record<string, unknown> = inputSchema ? { ...inputSchema } : { type: 'object', properties: {} }
  if (schema.properties && typeof schema.properties === 'object') {
    const props = { ...(schema.properties as Record<string, unknown>) }
    for (const k of Object.keys(props)) if (STRIP_PARAMS.has(k.toLowerCase())) delete props[k]
    schema.properties = props
    if (Array.isArray(schema.required)) schema.required = (schema.required as string[]).filter((r) => !STRIP_PARAMS.has(r.toLowerCase()))
  }
  return { type: 'function', name, description, parameters: schema }
}

/**
 * The EODHD MCP publishes some tools with USELESS schemas — `stock_screener`'s `filters`/`sort`
 * are just `anyOf[string,array,null]` with NO description or example, so the model guesses the
 * shape (`[{field,operation,value}]`, bare `sort`) and the API rejects it with HTTP 422. We
 * REPLACE those thin schemas with a precise, example-driven one (verified against the live API).
 * Keyed by tool name; only listed tools are overridden, everything else passes through untouched.
 */
const SCHEMA_OVERRIDES: Record<string, { description?: string; parameters?: Record<string, unknown> }> = {
  stock_screener: {
    description:
      'Screen/rank stocks by fundamental & technical criteria — the tool for stock DISCOVERY, ' +
      'building watchlists, and ranking a universe (e.g. biggest recent losers, cheapest large caps). ' +
      'Returns matching tickers with key metrics. Consumes 5 API calls per request; limit up to 100. ' +
      'IMPORTANT format (get it right or the call fails with HTTP 422): `filters` and `sort` have a ' +
      'strict shape — see each parameter. For US names ALWAYS add ["exchange","=","us"] to filters.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        filters: {
          type: 'string',
          description:
            'A JSON array of [field, operation, value] triples, passed AS A STRING. ' +
            'Example: "[[\\"exchange\\",\\"=\\",\\"us\\"],[\\"market_capitalization\\",\\">\\",10000000000],[\\"refund_5d_p\\",\\"<\\",-8]]". ' +
            'Numeric fields: market_capitalization, earnings_share (EPS), dividend_yield, refund_1d_p (1-day %change), ' +
            'refund_5d_p (5-day %change), adjusted_close, avgvol_1d, avgvol_200d. ' +
            'String fields: exchange (use "us" for US), sector, industry, code, name. ' +
            'Operations: = != > < >= <= for numbers; = or "match" for strings. ' +
            'Do NOT use objects like {field,operation,value} and do NOT use ("=","us") without exchange — those 422.',
        },
        signals: {
          type: 'string',
          description:
            'Optional comma-separated technical signals to require. Options include: ' +
            '50d_new_lo, 50d_new_hi, 200d_new_lo, 200d_new_hi, bookvalue_neg, bookvalue_pos, wallstreetlow, wallstreethigh. ' +
            'Example: "200d_new_lo,bookvalue_neg".',
        },
        sort: {
          type: 'string',
          description:
            'Sort as "field.direction" — the direction (.asc or .desc) is REQUIRED. ' +
            'Example: "market_capitalization.desc" (largest first) or "refund_5d_p.asc" (biggest losers first). ' +
            'A bare field name with no .asc/.desc returns HTTP 422.',
        },
        limit: { type: 'integer', description: 'Max rows to return, up to 100 (default 50).' },
        offset: { type: 'integer', description: 'Row offset for pagination (default 0).' },
      },
    },
  },
}

/**
 * Belt-and-suspenders: even with a precise schema the model can still emit the wrong shape.
 * Coerce the known `stock_screener` mistakes into what the API accepts, so a slightly-off call
 * SUCCEEDS instead of 422-ing. No-op for every other tool.
 */
export function normalizeEodhdArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== 'stock_screener' || !args || typeof args !== 'object') return args
  const out: Record<string, unknown> = { ...args }

  // filters: [{field,operation,value}] → [[field,operation,value]] (the accepted array-of-arrays).
  if (Array.isArray(out.filters)) {
    out.filters = (out.filters as unknown[]).map((f) => {
      if (f && typeof f === 'object' && !Array.isArray(f)) {
        const o = f as Record<string, unknown>
        if ('field' in o && 'value' in o) return [o.field, o.operation ?? o.op ?? '=', o.value]
      }
      return f
    })
  }

  // sort: coerce array/object shapes and a missing direction into "field.direction".
  if (Array.isArray(out.sort)) {
    const s = (out.sort as unknown[])[0]
    if (s && typeof s === 'object') {
      const o = s as Record<string, unknown>
      if (o.field) out.sort = `${o.field}.${o.direction ?? o.dir ?? 'desc'}` // skip if no field → avoid "undefined.desc"
    } else if (typeof s === 'string') {
      out.sort = s
    }
  } else if (out.sort && typeof out.sort === 'object') {
    const o = out.sort as Record<string, unknown>
    if (o.field) out.sort = `${o.field}.${o.direction ?? o.dir ?? 'desc'}`
  }
  if (typeof out.sort === 'string' && out.sort.trim() && !/\.(asc|desc)$/i.test(out.sort.trim())) {
    out.sort = `${out.sort.trim()}.desc`
  }

  return out
}

let cache: FunctionTool[] | null = null
/**
 * The allowlisted EODHD tools as LOCAL function-tool schemas (fetched once from the MCP
 * server's tools/list, then cached). Returns [] if EODHD isn't configured or the server
 * is unreachable — the everyday md_* tools keep working regardless.
 */
export async function getEodhdFunctionTools(): Promise<FunctionTool[]> {
  if (!hasEodhd) return []
  if (cache) return cache
  try {
    const defs = await listEodhdTools()
    const byName = new Map(defs.map((d) => [d.name, d]))
    const tools = EODHD_ALLOWED.filter((n) => byName.has(n)).map((n) => {
      const d = byName.get(n)!
      const t = toFunctionTool(d.name, d.description, d.inputSchema)
      // Replace a thin/misleading MCP schema with our precise one where we have an override.
      const ov = SCHEMA_OVERRIDES[n]
      if (ov?.description) t.description = ov.description
      if (ov?.parameters) t.parameters = ov.parameters
      return t
    })
    if (tools.length) cache = tools
    return tools
  } catch (e) {
    console.error('[eodhd] failed to load tool schemas:', e instanceof Error ? e.message : e)
    return []
  }
}

/**
 * Sync accessor for the cached EODHD function tools, for the per-step tool assembly
 * (which is synchronous). Warm the cache once with `getEodhdFunctionTools()` before the
 * loop (buildRunContext does this); until then this returns [].
 */
export function eodhdFunctionToolsCached(): FunctionTool[] {
  return cache ?? []
}

export function webSearchTool() {
  return { type: 'web_search' as const }
}

export function xSearchTool() {
  // Image/video understanding of X posts both cost extra tokens — kept in the code
  // but OFF by default: whoever runs the server switches them on in Settings (lib/options.ts).
  return {
    type: 'x_search' as const,
    ...(options.xImage ? { enable_image_understanding: true } : {}),
    ...(options.xVideo ? { enable_video_understanding: true } : {}),
  }
}
