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

  console.log('\n── a link the sandbox leaves is not followed by the server (lib/safe-fs) ──')
  {
    // A program in the sandbox points names the server reads or writes at the server's own files. On the host,
    // /proc/self/cwd is the SERVER's working folder — so a plain readFile/writeFile there would reach the project.
    const target = resolve('data/sandboxes/_sectest_target.txt')
    await writeFile(target, 'UNTOUCHED', 'utf8')
    const r = await runScript(
      A,
      'bash',
      [
        'ln -sf /proc/self/cwd/.sandbox_canary /home/libera/leak',
        'ln -sf /proc/self/cwd/.sandbox_canary /mnt/user-data/outputs/leak.pdf',
        'mkdir -p /home/libera/sub && ln -sfn /proc/self/cwd /home/libera/sub/root',
        'ln -sf /proc/self/cwd/data/sandboxes/_sectest_target.txt /home/libera/_doc.pdf',
        'echo planted',
      ].join('; '),
    )
    check('the sandbox can plant links (the attack is real)', r.stdout.includes('planted'), r.stderr.slice(0, 200))
    const { executeSandboxTool } = await import('../server/ai/sandbox-tools')
    const { executeLocalTool } = await import('../server/ai/tools')
    const { handOver } = await import('../server/ai/agent-tools')
    const { openInside, writeInside, readInside } = await import('../server/lib/safe-fs')
    const { resolveInWorkspaceAt, outputsDir, workingDir } = await import('../server/lib/sandbox')
    const leaked = (x: unknown) => JSON.stringify(x ?? '').includes('HOST_ROOT_SECRET')
    const rf = await executeSandboxTool('read_file', { path: 'leak' }, { chatId: A })
    check('read_file refuses a link out of the workspace', !leaked(rf.output) && JSON.stringify(rf.output).includes('outside'), JSON.stringify(rf.output).slice(0, 160))
    const rf2 = await executeSandboxTool('read_file', { path: 'sub/root/.sandbox_canary' }, { chatId: A })
    check('read_file refuses a path through a linked folder', !leaked(rf2.output), JSON.stringify(rf2.output).slice(0, 160))
    const dl = await openInside(resolveInWorkspaceAt(A, '/mnt/user-data/outputs/leak.pdf').abs, outputsDir(A)).then(
      async (fh) => (await fh.readFile('utf8')).slice(0, 40),
      (e: Error) => `refused: ${e.message}`,
    )
    check('the download route (openInside) does not serve a link out of outputs', dl.startsWith('refused'), dl)
    const pf = await executeLocalTool('present_files', JSON.stringify({ files: [{ path: '/mnt/user-data/outputs/leak.pdf' }, { path: '/home/libera/leak' }] }), { chatId: A })
    const pfOut = JSON.stringify(pf.output)
    check('present_files delivers no link and copies none in', !leaked(pf.output) && !pfOut.includes('/files/leak'), pfOut.slice(0, 200))
    const ho = await handOver(A, B, ['/home/libera/leak'], 'x-').then(
      (h) => `handed ${JSON.stringify(h)}`,
      (e: Error) => `refused: ${e.message}`,
    )
    check('handing a link over to another agent is refused', ho.startsWith('refused') && !ho.includes('HOST_ROOT_SECRET'), ho.slice(0, 160))
    // What web_fetch does with a PDF: the raw bytes go to /home/libera/_doc.pdf — where the sandbox left a link.
    await writeInside(resolveInWorkspaceAt(A, '/home/libera/_doc.pdf').abs, workingDir(A), 'PWNED')
    const { readFile: rd, lstat: ls } = await import('node:fs/promises')
    check('a write onto a planted link leaves the target alone', (await rd(target, 'utf8')) === 'UNTOUCHED', await rd(target, 'utf8'))
    check('… and replaces the link with the file', !(await ls(resolve('data/sandboxes', A, 'home', '_doc.pdf'))).isSymbolicLink())
    check('… which holds what was written', (await readInside(resolve('data/sandboxes', A, 'home', '_doc.pdf'), workingDir(A), 'utf8')) === 'PWNED')
    const w2 = await writeInside(resolve('data/sandboxes', A, 'home', 'sub', 'root', 'x.txt'), workingDir(A), 'x').then(
      () => 'written',
      (e: Error) => `refused: ${e.message}`,
    )
    check('a write through a linked folder is refused', w2.startsWith('refused'), w2)
    const { rm } = await import('node:fs/promises')
    await rm(target, { force: true })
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
    const r = await runInSandbox({ chatId: A, argv: ['bash', '-c', 'sleep 999'], timeoutMs: 3000 })
    check('wall-clock timeout kills runaway', r.timedOut, `timedOut=${r.timedOut} dur=${r.durationMs}ms`)
    // …and the container itself is gone, not only the docker client that started it
    const { execFileSync } = await import('node:child_process')
    let left = ''
    for (let i = 0; i < 20; i++) {
      left = execFileSync('docker', ['ps', '--filter', 'name=lb-run-', '--format', '{{.Command}}'], { encoding: 'utf8' })
      if (!left.includes('sleep 999')) break
      await new Promise((r) => setTimeout(r, 500))
    }
    check('… and its container is stopped too', !left.includes('sleep 999'), left.trim())
  }
  {
    // one file larger than a run may write: refused by the file size limit
    const { env } = await import('../server/env')
    const { diskBytes } = await import('../server/lib/sandbox')
    const mb = Math.ceil(diskBytes(env.SANDBOX_DISK) / 1024 / 1024) + 8
    const r = await runScript(A, 'bash', `dd if=/dev/zero of=/home/libera/big.bin bs=1M count=${mb} 2>&1 | tail -1; ls -l /home/libera/big.bin | awk '{print $5}'; rm -f /home/libera/big.bin`)
    const size = Number(r.stdout.trim().split('\n').pop())
    check('no single file over the disk limit', size > 0 && size <= diskBytes(env.SANDBOX_DISK), `${size} bytes written of ${mb} MiB asked`)
  }
  {
    // many files that together pass the limit: the run is stopped
    const r = await runScript(A, 'bash', 'i=0; while true; do head -c 33554432 /dev/zero > /home/libera/fill_$i.bin || break; i=$((i+1)); done; echo never', { timeoutMs: 120_000 })
    await runScript(A, 'bash', 'rm -f /home/libera/fill_*.bin')
    check('a run that keeps writing is stopped at the disk limit', !r.ok && /wrote more than/.test(r.stderr), r.stderr.slice(-200))
  }

  console.log(`\n${failed === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('test harness error:', e)
  process.exit(1)
})
