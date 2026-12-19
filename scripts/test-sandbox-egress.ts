/**
 * Egress-proxy test: with SANDBOX_NET=egress, an allowlisted host is reachable
 * from inside the sandbox while everything else is refused (fail-closed), and raw
 * (non-proxied) egress still has no route out.
 *
 *   pnpm exec tsx scripts/test-sandbox-egress.ts
 */
import { runScript, ensureEgress, teardownEgress, clearWorkspace, dockerAvailable } from '../server/lib/sandbox'

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `  — ${detail}` : ''}`)
  }
}

const chatId = 'egresstest01'

async function main() {
  if (!(await dockerAvailable())) {
    console.error('Docker not available.')
    process.exit(1)
  }
  console.log('Bringing up internal network + allowlist proxy…')
  await ensureEgress()
  await clearWorkspace(chatId)

  // Allowed: eodhd.com (on the default allowlist). Use urllib which honors HTTPS_PROXY.
  console.log('\n── allowlisted host reachable via proxy ──')
  {
    const r = await runScript(
      chatId,
      'python',
      'import urllib.request\n' +
        'try:\n' +
        ' req=urllib.request.Request("https://eodhd.com/", headers={"User-Agent":"lb"})\n' +
        ' code=urllib.request.urlopen(req,timeout=20).status\n' +
        ' print("EODHD_OK", code)\n' +
        'except Exception as e: print("EODHD_FAIL", type(e).__name__, e)',
      { egress: true },
    )
    check('allowlisted eodhd.com reachable', r.stdout.includes('EODHD_OK'), (r.stdout + r.stderr).trim().slice(0, 300))
  }

  console.log('\n── non-allowlisted host refused (fail-closed) ──')
  {
    const r = await runScript(
      chatId,
      'python',
      'import urllib.request\n' +
        'try:\n' +
        ' urllib.request.urlopen("https://example.com/",timeout=15); print("EXAMPLE_OK")\n' +
        'except Exception as e: print("EXAMPLE_BLOCKED", type(e).__name__)',
      { egress: true },
    )
    check('non-allowlisted example.com refused', r.stdout.includes('EXAMPLE_BLOCKED'), r.stdout.trim())
  }

  console.log('\n── raw (non-proxied) egress still has no route ──')
  {
    const r = await runScript(
      chatId,
      'python',
      'import socket\n' +
        'try:\n' +
        ' socket.create_connection(("1.1.1.1",53),timeout=6); print("RAW_OUT")\n' +
        'except Exception as e: print("RAW_BLOCKED", type(e).__name__)',
      { egress: true },
    )
    check('raw TCP bypass blocked (internal net, no route)', r.stdout.includes('RAW_BLOCKED'), r.stdout.trim())
  }

  await clearWorkspace(chatId)
  console.log(`\n${failed === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${passed} passed, ${failed} failed`)

  if (process.argv.includes('--teardown')) {
    console.log('Tearing down egress proxy + network…')
    await teardownEgress()
  }
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('test harness error:', e)
  process.exit(1)
})
