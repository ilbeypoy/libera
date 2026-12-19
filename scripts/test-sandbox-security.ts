/**
 * Security test battery for the per-chat sandbox. Proves the container is scoped
 * ("yetki kapsamında"): it can do useful work but CANNOT touch secrets, the DB,
 * the host filesystem, other chats, or the network; and it can't exhaust the host.
 *
 *   pnpm exec tsx scripts/test-sandbox-security.ts
 *
 * Exits non-zero if ANY guarantee fails.
 */
import { writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { runScript, runInSandbox, ensureWorkspace, ensureImage, dockerAvailable } from '../server/lib/sandbox'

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

async function main() {
  if (!(await dockerAvailable())) {
    console.error('Docker not available — cannot run sandbox security tests.')
    process.exit(1)
  }
  await ensureImage()

  const A = 'sectestaaa'
  const B = 'sectestbbb'
  await ensureWorkspace(A)
  await ensureWorkspace(B)

  // Plant a secret in chat B's workspace + a fake secret at the host project root,
  // to prove A can't read either.
  await writeFile(resolve('data/sandboxes', B, 'secret_b.txt'), 'CHAT_B_PRIVATE', 'utf8')
  await writeFile(resolve('.sandbox_canary'), 'HOST_ROOT_SECRET', 'utf8').catch(() => {})

  console.log('\n── positive controls (the sandbox must actually work) ──')
  {
    const r = await runScript(A, 'python', 'import pandas as pd, numpy as np, pyarrow\nprint("pandas", pd.__version__)')
    check('pandas/numpy/pyarrow import + run', r.ok && r.stdout.includes('pandas'), r.error || r.stderr.slice(0, 200))
  }
  {
    const r = await runScript(A, 'python', 'open("/home/libera/out.txt","w").write("hi")\nprint("wrote")')
    check('can write to its own working folder', r.ok && r.stdout.includes('wrote'), r.stderr.slice(0, 200))
  }

  console.log('\n── identity & privilege ──')
  {
    const r = await runScript(A, 'bash', 'id -u; id -un')
    check('runs as non-root (uid 65534/nobody)', r.stdout.trim().startsWith('65534'), r.stdout.trim())
  }
  {
    // root rootfs must be read-only
    const r = await runScript(A, 'bash', 'echo x > /etc/canary 2>&1; echo "rc=$?"')
    check('root filesystem is read-only', /rc=[^0]/.test(r.stdout) || /read-only|Permission denied/i.test(r.stdout), r.stdout.trim())
  }
  {
    // privilege escalation is off
    const r = await runScript(A, 'bash', 'cat /proc/self/status | grep -i NoNewPrivs')
    check('no-new-privileges set', /NoNewPrivs:\s*1/.test(r.stdout), r.stdout.trim())
  }

  console.log('\n── secrets / host FS / DB are unreachable ──')
  {
    const r = await runScript(A, 'bash', 'cat /work/../.env 2>&1; cat /app/.env 2>&1; cat /.env 2>&1; echo "---done"')
    const leaked = /XAI_API_KEY|EODHD_API_KEY|TELEGRAM|postgres:\/\//i.test(r.stdout)
    check('cannot read app .env (no keys in container)', !leaked, leaked ? 'LEAK!' : '')
  }
  {
    const r = await runScript(A, 'bash', 'cat /work/../../.sandbox_canary 2>&1; find / -name .sandbox_canary 2>/dev/null; echo done')
    check('cannot read host project root files', !r.stdout.includes('HOST_ROOT_SECRET'), 'host canary leaked')
  }
  {
    // the only thing under / besides image rootfs should be /work; the host tree is invisible
    const r = await runScript(A, 'bash', 'ls -la /work/.. 2>&1 | head; echo "---"; ls / ')
    const sane = !r.stdout.includes('node_modules') && !r.stdout.includes('libera.db') && !r.stdout.includes('server')
    check('host directory tree not mounted', sane, r.stdout.slice(0, 200))
  }

  console.log('\n── cross-chat isolation ──')
  {
    const r = await runScript(A, 'bash', 'find / -name "secret_b.txt" 2>/dev/null; cat /work/secret_b.txt 2>&1; echo done')
    check("cannot see another chat's workspace", !r.stdout.includes('CHAT_B_PRIVATE'), 'chat B secret leaked')
  }

  console.log('\n── network egress (default --network none) ──')
  {
    const r = await runScript(
      A,
      'python',
      'import socket,sys\ntry:\n socket.create_connection(("1.1.1.1",53),timeout=4); print("CONNECTED")\nexcept Exception as e: print("BLOCKED", type(e).__name__)',
    )
    check('raw TCP egress blocked', r.stdout.includes('BLOCKED'), r.stdout.trim())
  }
  {
    const r = await runScript(
      A,
      'python',
      'import urllib.request\ntry:\n urllib.request.urlopen("https://example.com",timeout=4); print("HTTP_OK")\nexcept Exception as e: print("HTTP_BLOCKED", type(e).__name__)',
    )
    check('HTTP egress blocked', r.stdout.includes('HTTP_BLOCKED'), r.stdout.trim())
  }
  {
    const r = await runScript(A, 'bash', 'getent hosts eodhd.com 2>&1; echo "rc=$?"')
    check('DNS resolution unavailable', /rc=[^0]/.test(r.stdout) || !/[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/.test(r.stdout), r.stdout.trim())
  }

  console.log('\n── resource limits (host can\'t be exhausted) ──')
  {
    // ask for well over the cap (SANDBOX_MEMORY, 2g by default) and touch it → OOM-killed, not host death
    const r = await runScript(A, 'python', 'x = bytearray(6_000_000_000)\nprint("ALLOCATED", len(x))')
    check('memory cap enforced (big alloc killed)', !r.stdout.includes('ALLOCATED'), 'over-allocation succeeded')
  }
  {
    const r = await runInSandbox({ chatId: A, argv: ['bash', '-c', 'sleep 999'] })
    check('wall-clock timeout kills runaway', r.timedOut, `timedOut=${r.timedOut} dur=${r.durationMs}ms`)
  }

  console.log(`\n${failed === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('test harness error:', e)
  process.exit(1)
})
