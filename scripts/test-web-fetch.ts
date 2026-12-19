/**
 * web_fetch tests: (1) SSRF guard refuses private/dangerous URLs and allows public
 * ones; (2) a real page fetches → ad-stripped Markdown via the AI tool path.
 *
 *   pnpm exec tsx scripts/test-web-fetch.ts
 */
import { guardFetchUrl } from '../server/lib/url-guard'
import { executeWebTool } from '../server/ai/web-tools'

let pass = 0
let fail = 0
const ok = (n: string, c: boolean, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`) }
}

async function refused(url: string): Promise<boolean> {
  try { await guardFetchUrl(url); return false } catch { return true }
}
async function allowed(url: string): Promise<boolean> {
  try { await guardFetchUrl(url); return true } catch { return false }
}

async function main() {
  console.log('\n── SSRF guard: must REFUSE ──')
  ok('localhost', await refused('http://localhost/'))
  ok('127.0.0.1', await refused('http://127.0.0.1:3000/'))
  ok('0.0.0.0', await refused('http://0.0.0.0/'))
  ok('192.168.x LAN', await refused('http://192.168.1.1/admin'))
  ok('10.x private', await refused('http://10.0.0.5/'))
  ok('172.16 private', await refused('http://172.16.0.1/'))
  ok('169.254 metadata', await refused('http://169.254.169.254/latest/meta-data/'))
  ok('IPv6 loopback', await refused('http://[::1]/'))
  ok('decimal-encoded IP (2130706433=127.0.0.1)', await refused('http://2130706433/'))
  ok('file scheme', await refused('file:///etc/passwd'))
  ok('ftp scheme', await refused('ftp://example.com/'))
  ok('non-standard port 22', await refused('http://example.com:22/'))
  ok('postgres on host (5434)', await refused('http://127.0.0.1:5434/'))

  console.log('\n── SSRF guard: must ALLOW (public) ──')
  ok('https example.com', await allowed('https://example.com/'))
  ok('http→ public host', await allowed('http://example.com/'))

  console.log('\n── real fetch via the web_fetch tool (ads stripped) ──')
  const ctx = { chatId: 'webfetchtest', userId: 'u' }
  {
    const r: any = (await executeWebTool('web_fetch', { url: 'https://example.com/' }, ctx)).output
    ok('example.com → ok + markdown', r.ok && typeof r.markdown === 'string' && r.markdown.length > 0,
      r.error || `len=${r.markdown?.length}`)
    console.log(`     title="${r.title}"  md="${(r.markdown||'').slice(0,80).replace(/\n/g,' ')}…"`)
  }
  {
    // a content-heavy page to exercise readability + uBlock cosmetic stripping
    const r: any = (await executeWebTool('web_fetch', { url: 'https://en.wikipedia.org/wiki/Cloudflare' }, ctx)).output
    ok('wikipedia article → readable markdown', r.ok && (r.markdown?.length ?? 0) > 1000,
      r.error || `len=${r.markdown?.length}`)
    console.log(`     title="${r.title}"  site="${r.siteName}"  blockedAds=${r.blockedAds}  chars=${r.markdown?.length}`)
  }

  console.log('\n── PDF → MarkItDown (in the sandbox) ──')
  {
    const r: any = (await executeWebTool('web_fetch', { url: 'https://www.irs.gov/pub/irs-pdf/fw9.pdf' }, ctx)).output
    ok('PDF routed to MarkItDown → markdown', r.ok && r.format === 'pdf' && /Taxpayer Identification/i.test(r.markdown || ''),
      r.error || `format=${r.format} md="${(r.markdown||'').slice(0,40)}"`)
    console.log(`     format=${r.format}  md="${(r.markdown||'').slice(0,60).replace(/\n/g,' ')}"`)
  }

  console.log('\n── a site that answers with a verification page ──')
  {
    // (this address answers a program with a "Just a moment…" page and a browser with a PDF; skipped if it ever stops)
    const r: any = (await executeWebTool('web_fetch', { url: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf' }, ctx)).output
    if (r.ok && r.format === 'pdf') console.log('     (the site served the file this time: nothing to check)')
    else ok('is reported as that, not handed over as content', r.ok === false && /verification page/.test(r.error || ''), JSON.stringify(r).slice(0, 200))
  }

  console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}
main().catch((e) => { console.error('harness error:', e); process.exit(1) })
