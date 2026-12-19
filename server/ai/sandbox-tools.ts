/**
 * Code-execution sandbox tools (the "analysis tool" pattern).
 *
 * The flow the user asked for: fetch market data to a FILE (not into the model
 * context), inspect its shape, write Python, and let pandas crunch it inside an
 * isolated per-chat Linux sandbox — the model only ever sees the RESULT.
 *
 *   data_fetch  → host-side trusted fetch (uses our EODHD key) that writes a CSV/
 *                 JSON file into the chat's working dir (/home/libera) and returns
 *                 only its schema + a tiny preview. Heavy data never enters context.
 *   run_python  → run the AI's Python in /home/libera in the hardened container.
 *   run_bash    → run a shell command in the same sandbox ("tüm linux komutları").
 *   list_files / read_file → inspect the workspace + pull back small results.
 *
 * Filesystem: /mnt/user-data/uploads (read-only user files),
 * /mnt/user-data/outputs (deliverables the user can download), /home/libera (cwd,
 * scratch), and the read-only skills at /mnt/skills.
 *
 * All execution is scoped by construction (see server/lib/sandbox.ts): no secrets,
 * no DB, no host FS, no other chats; network only via the fail-closed allowlist
 * egress proxy (PyPI / npm / EODHD — SANDBOX_EGRESS_ALLOW), or none at all.
 */
import { readInside, writeInside } from '../lib/safe-fs'
import { join } from 'node:path'
import { getOhlc } from '../lib/eodhd'
import { getFundamentalsRaw, getQuote } from '../lib/eodhd'
import { normalizeSymbol } from '../lib/eodhd'
import {
  ensureWorkspace,
  workingDir,
  listWorkspace,
  resolveInWorkspaceAt,
  runScript,
  dockerAvailable,
  type SandboxRunResult,
} from '../lib/sandbox'
import type { Timeframe } from '../../shared/chart-spec'
import type { ToolEvent } from '../../shared/types'
import type { LocalToolContext, LocalToolResult } from './tools'

export const sandboxTools = [
  {
    type: 'function',
    name: 'data_fetch',
    description:
      "Pull EODHD market data into a FILE in this chat's sandbox workspace (it does NOT return the data). " +
      'This is the ONLY way to get HEAVY EODHD data — full financial statements, long raw or intraday price histories, ' +
      'and bulk multi-ticker pulls; those are too large to ever come back inline, so always route them here, then crunch ' +
      'the file with run_python. (For a quick single number, the compact md_* tools are still fine.) ' +
      'BULK: pass several tickers comma-separated in `symbol` (e.g. "AAPL,MSFT,NVDA,AMD") to write ONE combined file across all of them — ideal for screening, ranking, correlations, or comparing a whole universe. ' +
      'Returns the file name, row count, columns, and a tiny preview so you know its shape.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['history', 'fundamentals', 'quote'],
          description:
            'history = OHLCV bars (CSV); fundamentals = raw EODHD fundamentals JSON (see `sections` to pull only what you need); quote = live snapshot JSON. ' +
            '(No news kind — news/catalysts come from web_search + web_fetch, and quantitative sentiment from the eodhd get_sentiment_data tool.)',
        },
        symbol: {
          type: 'string',
          description: 'Ticker (AAPL / AAPL.US), OR a comma-separated list for a bulk pull (e.g. "AAPL,MSFT,NVDA"). Up to 40.',
        },
        timeframe: {
          type: 'string',
          enum: ['1m', '5m', '15m', '1h', '1D', '1W', '1M'],
          description: 'For kind=history. Default 1D.',
        },
        from: { type: 'string', description: 'history start date YYYY-MM-DD (optional).' },
        to: { type: 'string', description: 'history end date YYYY-MM-DD (optional).' },
        sections: {
          type: 'string',
          description:
            'For kind=fundamentals: comma-separated top-level sections, or one deep path with "::". ' +
            'Top-level: General, Highlights, Valuation, SharesStats, Technicals, SplitsDividends, AnalystRatings, Holders, InsiderTransactions, ESGScores, outstandingShares, Earnings, Financials. ' +
            'Deep: "Financials::Income_Statement::quarterly", "Financials::Balance_Sheet::yearly", "Financials::Cash_Flow::quarterly". ' +
            'STRONGLY recommended — the unfiltered payload is ~1MB/symbol; "General,Highlights,Valuation" is ~5KB. Omit only when you truly need everything.',
        },
        filename: { type: 'string', description: 'Optional output filename (auto-named otherwise).' },
      },
      required: ['kind', 'symbol'],
    },
  },
  {
    type: 'function',
    name: 'run_python',
    description:
      "Run Python 3.12 inside this chat's PERSISTENT Linux sandbox — your primary instrument for any real work on data. " +
      'Pre-installed: pandas, numpy, scipy, pyarrow, matplotlib, reportlab, pdfplumber/pypdf, python-docx, openpyxl, markitdown. ' +
      'Need another package? `pip install --user <pkg>` via run_bash works (network goes through an allowlist proxy that permits ' +
      'PyPI, npm and the EODHD API — other hosts are refused, so fetch web pages with web_fetch instead). ' +
      'The working dir /home/libera PERSISTS across turns — files you or data_fetch wrote earlier are still there; check with list_files ' +
      "before re-fetching. The user's uploads are read-only at /mnt/user-data/uploads; deliverables go to /mnt/user-data/outputs. " +
      'Print only the RESULT to stdout — never dump raw data (an oversized stream is auto-saved to a file and you get its path). ' +
      'For a slow job (big backtest, many tickers), set timeout_seconds.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Python source to execute.' },
        timeout_seconds: {
          type: 'number',
          description: 'Optional wall-clock limit for THIS run (default 240, max 600). Raise it for long computations so the job is not killed mid-way.',
        },
      },
      required: ['code'],
    },
  },
  {
    type: 'function',
    name: 'run_bash',
    description:
      "Run any shell command inside this chat's PERSISTENT Linux sandbox (cwd /home/libera, kept across turns). This is a full " +
      'toolbox, not just Python: gcc/g++/make (compile C/C++), node + npm (JS), pip install --user (Python packages), git, ' +
      'pdflatex + the texlive set, libreoffice (soffice), poppler/qpdf/tesseract OCR, pandoc, jq, unzip, extract-text, and the ' +
      'skill scripts at /mnt/skills. Network runs through a fail-closed allowlist proxy (PyPI, npm registry, EODHD API — anything ' +
      'else is refused; use web_fetch for web content). Non-root; writable: /home/libera, /mnt/user-data/outputs, /tmp. ' +
      'Uploads are read-only at /mnt/user-data/uploads. Long compile/build? Set timeout_seconds (default 240, max 600).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run.' },
        timeout_seconds: {
          type: 'number',
          description: 'Optional wall-clock limit for THIS run (default 240, max 600).',
        },
      },
      required: ['command'],
    },
  },
  {
    type: 'function',
    name: 'list_files',
    description:
      "List the files in this chat's sandbox — across /mnt/user-data/uploads (the user's files), " +
      '/mnt/user-data/outputs (your deliverables) and /home/libera (your working dir). Returns each file\'s full path.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'read_file',
    description:
      "Read a TEXT file from this chat's sandbox in LINE RANGES, e.g. a result your script wrote or a large spilled " +
      'data file. It returns at most `limit` lines starting at line `offset` (NEVER the whole file at once — that is ' +
      'what overflows context), plus total_lines / next_offset so you can page through. Default: first 200 lines. For ' +
      'heavy processing of a big file, prefer run_python (pandas/json.load). (Binary files like PDFs/images won\'t read ' +
      'usefully here — process them with run_python/run_bash instead.)',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path like /home/libera/out.txt or /mnt/user-data/uploads/report.pdf (or a name relative to /home/libera).' },
        offset: { type: 'number', description: '1-based start line (default 1). Use next_offset from a previous read to page forward.' },
        limit: { type: 'number', description: 'Max lines to return (default 200, max 2000).' },
      },
      required: ['path'],
    },
  },
] as const

export const SANDBOX_TOOL_NAMES = new Set<string>(sandboxTools.map((t) => t.name))

const READ_CAP = 40_000

function ev(name: string, status: ToolEvent['status'], label: string, output?: unknown): ToolEvent {
  return { id: '', name, status, label, output }
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  const s = String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** Summarize a sandbox run into a compact tool result + event. */
function runResult(name: string, label: string, r: SandboxRunResult, extra: Record<string, unknown> = {}): LocalToolResult {
  if (r.error) {
    return { output: { ok: false, error: r.error }, event: ev(name, 'error', `${label} — ${r.error}`) }
  }
  const out = {
    ok: r.ok,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    // Make a failure impossible to miss: a non-zero exit means the command DID NOT WORK.
    ...(r.ok
      ? {}
      : {
          failed: true,
          // Structured error type so the model can BRANCH on it (timeout → raise limit /
          // split; other → read stderr and fix) instead of parsing prose.
          error_type: r.timedOut ? 'timeout' : 'nonzero_exit',
          note: r.timedOut
            ? `This ${name === 'run_python' ? 'Python' : 'command'} was KILLED at its wall-clock limit — it did not finish. Do NOT retry it unchanged: re-run with a higher timeout_seconds (up to 600), or split the work into smaller pieces (fewer symbols per run, save intermediate results to files and continue in a second run).`
            : `This ${name === 'run_python' ? 'Python' : 'command'} FAILED (exit ${r.exitCode}). Do NOT continue as if it succeeded or tell the user it worked — read stderr/stdout below for the error, fix the cause, and run it again until it succeeds.`,
        }),
    stdout: r.stdout,
    stderr: r.stderr,
    ...extra,
  }
  const status: ToolEvent['status'] = r.ok ? 'done' : 'error'
  const suffix = r.timedOut ? ' (timed out)' : r.ok ? '' : ` (exit ${r.exitCode})`
  return { output: out, event: ev(name, status, `${label}${suffix}`, { exitCode: r.exitCode, timedOut: r.timedOut }) }
}

export async function executeSandboxTool(
  name: string,
  args: Record<string, unknown>,
  ctx: LocalToolContext,
): Promise<LocalToolResult> {
  const chatId = ctx.chatId
  if (!chatId) {
    return { output: { ok: false, error: 'sandbox needs a chat context' }, event: ev(name, 'error', 'no chat context') }
  }
  if (!(await dockerAvailable()) && name !== 'list_files' && name !== 'read_file' && name !== 'data_fetch') {
    return {
      output: { ok: false, error: 'The code sandbox (Docker) is not available on this server.' },
      event: ev(name, 'error', 'sandbox unavailable'),
    }
  }

  if (name === 'data_fetch') return dataFetch(args, chatId)

  if (name === 'run_python' || name === 'run_bash') {
    const before = new Set((await listWorkspace(chatId)).map((f) => f.path))
    const lang = name === 'run_python' ? 'python' : 'bash'
    const code = String((name === 'run_python' ? args.code : args.command) ?? '')
    if (!code.trim()) return { output: { ok: false, error: 'empty code' }, event: ev(name, 'error', 'empty code') }
    // Model-requested wall clock (seconds) — runInSandbox clamps to SANDBOX_TIMEOUT_MAX_MS.
    const reqTimeout = Number(args.timeout_seconds)
    const timeoutMs = Number.isFinite(reqTimeout) && reqTimeout > 0 ? Math.round(reqTimeout * 1000) : undefined
    const r = await runScript(chatId, lang, code, { signal: ctx.signal, timeoutMs, agentId: ctx.agent?.id })
    const after = await listWorkspace(chatId)
    const newFiles = after.filter((f) => !before.has(f.path))
    const label = lang === 'python' ? 'Ran Python' : `bash: ${code.slice(0, 40)}`
    return runResult(name, label, r, newFiles.length ? { newFiles: newFiles.map((f) => ({ name: f.name, path: f.path, size: f.size })) } : {})
  }

  if (name === 'list_files') {
    const files = await listWorkspace(chatId)
    return {
      output: { files: files.filter((f) => !f.name.startsWith('_run')) },
      event: ev('list_files', 'done', `${files.length} file(s)`),
    }
  }

  if (name === 'read_file') {
    const rawPath = String(args.path ?? '')
    // read_file reads the host-side WORKSPACE; the skills live inside the sandbox IMAGE at
    // /mnt/skills (not on the host), so read_file can't reach them. Give a clear, actionable
    // error (use run_bash cat) instead of the generic "outside workspace" that caused a blind retry.
    if (rawPath.startsWith('/mnt/') && !rawPath.startsWith('/mnt/user-data/')) {
      const msg = `read_file cannot reach ${rawPath} (it is inside the sandbox image, not your workspace). Read it with run_bash instead: cat "${rawPath}"`
      return { output: { ok: false, error: msg }, event: ev('read_file', 'error', 'use run_bash cat for /mnt paths') }
    }
    try {
      const { abs, base } = resolveInWorkspaceAt(chatId, rawPath, ctx.agent?.id)
      // (a link the sandbox left that leads out of its folders is refused here — see lib/safe-fs)
      const buf = await readInside(abs, base, 'utf8')
      const allLines = buf.split('\n')
      // split() yields a trailing '' for an empty file or a trailing newline — drop it so the
      // reported line count is accurate (empty file → 0, "a\nb\n" → 2, not 1/3).
      if (allLines.length && allLines[allLines.length - 1] === '') allLines.pop()
      const total = allLines.length
      const offset = Math.max(1, Math.floor(Number(args.offset) || 1)) // 1-based start line
      const limit = Math.min(2000, Math.max(1, Math.floor(Number(args.limit) || 200)))
      const start = offset - 1
      const slice = allLines.slice(start, start + limit)
      let content = slice.join('\n')
      // Hard char cap on top of the line window — a "200 lines" of huge lines could still
      // be megabytes; never return more than READ_CAP into context.
      let charClipped = false
      if (content.length > READ_CAP) {
        content = content.slice(0, READ_CAP)
        charClipped = true
      }
      const end = Math.min(total, start + slice.length)
      const eof = end >= total
      return {
        output: {
          ok: true,
          path: args.path,
          offset,
          limit,
          total_lines: total,
          returned_lines: slice.length,
          eof,
          ...(eof ? {} : { next_offset: end + 1, note: 'More lines remain — read again with offset=next_offset to continue.' }),
          ...(charClipped ? { char_clipped: true, note_clipped: 'These lines were too wide and got clipped to ~40KB; use run_python for this file instead.' } : {}),
          content,
        },
        event: ev('read_file', 'done', `Read ${args.path} (lines ${offset}–${end}/${total})`),
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'read failed'
      return { output: { ok: false, error: msg }, event: ev('read_file', 'error', msg) }
    }
  }

  return { output: { ok: false, error: `unknown sandbox tool ${name}` }, event: ev(name, 'error', 'unknown tool') }
}

/* ── data_fetch: trusted host-side fetch → file in the chat workspace ─────── */

async function dataFetch(args: Record<string, unknown>, chatId: string): Promise<LocalToolResult> {
  const kind = String(args.kind ?? '')
  // `symbol` may be a single ticker or a comma-separated list (bulk pull → one combined file).
  const symbols = String(args.symbol ?? '')
    .split(',')
    .map((s) => normalizeSymbol(s.trim()))
    .filter(Boolean)
    .slice(0, 40)
  if (!symbols.length) return { output: { ok: false, error: 'symbol required' }, event: ev('data_fetch', 'error', 'no symbol') }
  const multi = symbols.length > 1
  const tag = multi ? `${symbols.length}syms` : symbols[0]
  await ensureWorkspace(chatId)
  const dir = workingDir(chatId) // data lands in the AI's working dir (/home/libera)

  try {
    if (kind === 'history') {
      const timeframe = (['1m', '5m', '15m', '1h', '1D', '1W', '1M'].includes(String(args.timeframe))
        ? args.timeframe
        : '1D') as Timeframe
      const from = typeof args.from === 'string' ? args.from : undefined
      const to = typeof args.to === 'string' ? args.to : undefined
      // allSettled: one illiquid/bad ticker (getOhlc throws) must NOT sink the whole
      // bulk pull — write the symbols that succeeded and report the ones that failed.
      // Concurrency is CAPPED: the model may fire several 40-symbol batches in parallel
      // (they are PARALLEL_SAFE), and 200+ simultaneous EODHD requests trip the API's
      // burst limit — which surfaced as every symbol coming back empty ("no data")
      // with no visible cause. ≤8 in flight per batch keeps the burst sane.
      const settled: Array<{ s: string; bars: Awaited<ReturnType<typeof getOhlc>>; err?: string }> = new Array(symbols.length)
      {
        let next = 0
        const worker = async () => {
          for (;;) {
            const i = next++
            if (i >= symbols.length) break
            const s = symbols[i]
            try {
              settled[i] = { s, bars: await getOhlc({ symbol: s, timeframe, from, to }) }
            } catch (e) {
              settled[i] = { s, bars: [], err: e instanceof Error ? e.message : 'fetch failed' }
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(8, symbols.length) }, worker))
      }
      const failed = settled.filter((p) => p.err || !p.bars.length).map((p) => p.s)
      const ok = settled.filter((p) => !p.err && p.bars.length)
      if (!ok.length) {
        // Tell the model the REAL cause (first underlying error), not a blind "no data" —
        // a rate-limit message invites "wait and retry smaller", a bad-symbol message
        // invites fixing the symbol. Blind messages caused blind retries.
        const cause = settled.find((p) => p.err)?.err
        return {
          output: {
            ok: false, failed: true, error_type: cause && /429|rate|too many/i.test(cause) ? 'rate_limited' : 'no_data',
            error: `no price history returned for ${failed.join(', ') || tag}${cause ? ` — first underlying error: ${cause.slice(0, 160)}` : ''}`,
          },
          event: ev('data_fetch', 'error', `${tag} ${timeframe}: no data${cause ? ' (' + cause.slice(0, 40) + ')' : ''}`),
        }
      }
      const cols = multi
        ? ['symbol', 'time', 'open', 'high', 'low', 'close', 'volume']
        : ['time', 'open', 'high', 'low', 'close', 'volume']
      const lines = [cols.join(',')]
      let total = 0
      for (const { s, bars } of ok) {
        for (const b of bars) {
          const row = multi
            ? [s, b.time, b.open, b.high, b.low, b.close, b.volume ?? '']
            : [b.time, b.open, b.high, b.low, b.close, b.volume ?? '']
          lines.push(row.map(csvCell).join(','))
          total++
        }
      }
      const file = safeName(String(args.filename || `${tag}_${timeframe}.csv`))
      await writeInside(join(dir, file), dir, lines.join('\n') + '\n')
      return {
        output: {
          ok: true,
          file,
          format: 'csv',
          rows: total,
          columns: cols,
          ...(multi ? { symbols: ok.map((p) => p.s) } : {}),
          ...(failed.length ? { skipped: failed, note_skipped: `No data for ${failed.join(', ')} — left out of the file.` } : {}),
          preview: lines.slice(0, 4).join('\n'),
          note: `Read it in run_python with: pd.read_csv("/home/libera/${file}")${multi ? ' — one combined long-format table, filter by the `symbol` column.' : ''}`,
        },
        event: ev('data_fetch', 'done', `${tag} ${timeframe}: ${total} bars → ${file}${failed.length ? ` (skipped ${failed.length})` : ''}`),
      }
    }

    if (kind === 'fundamentals' || kind === 'quote') {
      // fundamentals → the raw EODHD payload, optionally narrowed server-side via the
      // verified `filter` param (sections arg) so a bulk pull of 20 names doesn't write
      // 20MB when only the income statements were needed. md_fundamentals still covers
      // the quick-profile case. (kind:'news' was removed: EODHD headlines are weak —
      // news comes from web_search/web_fetch, sentiment from get_sentiment_data.)
      const sections = typeof args.sections === 'string' && args.sections.trim() ? args.sections.trim() : undefined
      const fetchOne = (s: string): Promise<unknown> =>
        kind === 'fundamentals' ? getFundamentalsRaw(s, sections) : getQuote(s)
      // Single → the raw object (back-compat); bulk → an array of { symbol, data }.
      // allSettled: a single bad ticker must not sink the whole bulk pull.
      let skipped: string[] = []
      let data: unknown
      if (multi) {
        const settled = await Promise.all(
          symbols.map(async (s) => {
            try {
              return { symbol: s, data: await fetchOne(s) }
            } catch (e) {
              return { symbol: s, error: e instanceof Error ? e.message : 'fetch failed' }
            }
          }),
        )
        // A call can succeed yet return null / [] / {} (no data for that symbol) — treat that
        // as skipped too, so the file never carries {symbol, data: null} placeholders.
        const hasData = (r: (typeof settled)[number]): boolean => {
          if ('error' in r) return false
          const d = (r as { data: unknown }).data
          if (d == null) return false
          if (Array.isArray(d)) return d.length > 0
          if (typeof d === 'object') return Object.keys(d).length > 0
          return true
        }
        skipped = settled.filter((r) => !hasData(r)).map((r) => r.symbol)
        const good = settled.filter(hasData)
        if (!good.length) {
          return {
            output: { ok: false, failed: true, error: `no ${kind} returned for ${skipped.join(', ') || tag}` },
            event: ev('data_fetch', 'error', `${tag} ${kind}: no data`),
          }
        }
        data = good
      } else {
        data = await fetchOne(symbols[0])
      }
      const file = safeName(String(args.filename || `${tag}_${kind}.json`))
      await writeInside(join(dir, file), dir, JSON.stringify(data, null, 2))
      const rows = Array.isArray(data) ? data.length : undefined
      const columns = Array.isArray(data)
        ? data[0] && typeof data[0] === 'object'
          ? Object.keys(data[0] as object)
          : undefined
        : typeof data === 'object' && data
          ? Object.keys(data as object)
          : undefined
      return {
        output: {
          ok: true,
          file,
          format: 'json',
          ...(rows !== undefined ? { rows } : {}),
          ...(columns ? { keys: columns } : {}),
          ...(skipped.length ? { skipped, note_skipped: `No ${kind} for ${skipped.join(', ')} — left out of the file.` } : {}),
          note: `Read it in run_python with: json.load(open("/home/libera/${file}"))${multi ? ' — a list of {symbol, data} objects.' : ''}`,
        },
        event: ev('data_fetch', 'done', `${tag} ${kind} → ${file}${skipped.length ? ` (skipped ${skipped.length})` : ''}`),
      }
    }

    return { output: { ok: false, error: `unknown kind "${kind}"` }, event: ev('data_fetch', 'error', 'bad kind') }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'fetch failed'
    return { output: { ok: false, error: msg }, event: ev('data_fetch', 'error', msg) }
  }
}
