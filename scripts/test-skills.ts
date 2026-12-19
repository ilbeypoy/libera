/**
 * The document skills, tried the way an agent uses them: in the sandbox image, under the same
 * limits as a real run (no network, read-only disk, an unprivileged user). Every example in the
 * skills' guides (tools/<skill>/SKILL.md) is run as it is written and every helper script is used
 * as its guide says — see scripts/skills-check.py, which does the work inside the container.
 *
 *   pnpm skills:test          (after `pnpm sandbox:build`)
 */
import './test-env'
import { copyFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { clearWorkspace, dockerAvailable, ensureWorkspace, runInSandbox, sandboxImageReady, uploadsDir } from '../server/lib/sandbox'

async function main() {
  if (!(await dockerAvailable()) || !(await sandboxImageReady())) {
    console.log('The sandbox image is not built here (pnpm sandbox:build): nothing to check.')
    process.exit(0)
  }
  const chatId = `test-skills-${Date.now()}`
  await ensureWorkspace(chatId)
  await copyFile(resolve('scripts/skills-check.py'), join(uploadsDir(chatId), 'skills-check.py'))
  const r = await runInSandbox({ chatId, argv: ['python3', '/mnt/user-data/uploads/skills-check.py'], timeoutMs: 600_000 })
  const lines = (r.stdout || '').split('\n').filter(Boolean)
  for (const l of lines) console.log(l.startsWith('ok ') ? `  ✓ ${l.slice(3)}` : l.startsWith('FAIL ') ? `  ✗ ${l.slice(5)}` : l)
  if (r.timedOut) console.log('  ✗ the run did not finish in time')
  if (!lines.length) console.log(`  ✗ nothing ran: ${r.error || r.stderr.slice(-400)}`)
  const passed = lines.filter((l) => l.startsWith('ok ')).length
  const failed = lines.filter((l) => l.startsWith('FAIL ')).length + (r.timedOut || !lines.length ? 1 : 0)
  await clearWorkspace(chatId).catch(() => {})
  console.log(`\n${failed ? '✗' : '✓'} ${passed} passed, ${failed} failed · ${(r.durationMs / 1000).toFixed(0)} s in the sandbox`)
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error('harness error:', e); process.exit(1) })
