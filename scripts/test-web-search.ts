/** web_search test: the Brave Search API returns clean {title,url,snippet}.
 *  Web search uses Brave only; needs BRAVE_API_KEY in .env.
 *    pnpm exec tsx scripts/test-web-search.ts */
import { braveSearch } from '../server/lib/web-search'
import { env } from '../server/env'

let pass = 0, fail = 0
const ok = (n: string, c: boolean, d = '') => { if (c) { pass++; console.log('  ✓', n) } else { fail++; console.log('  ✗', n, d) } }

;(async () => {
  if (!env.BRAVE_API_KEY) {
    console.log('  ⚠ BRAVE_API_KEY not set — skipping (web search needs it).')
    process.exit(0)
  }
  const results = await braveSearch('S&P 500 today', 6, env.BRAVE_API_KEY)
  console.log(`  (brave returned ${results.length} results)`)
  ok('Brave returns results', results.length >= 3, `got ${results.length}`)
  ok('every result has title + http url', results.every((r) => r.title && r.url.startsWith('http')))
  ok('snippets clean (no leftover HTML tags)', results.every((r) => !/<[a-z/]/i.test(r.title) && !/<[a-z/]/i.test(r.snippet)))
  console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAIL'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})().catch((e) => { console.error(e); process.exit(1) })
