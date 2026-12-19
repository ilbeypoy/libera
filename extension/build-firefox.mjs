/* Produce a Firefox-ready copy in dist-firefox/ (same code, Firefox manifest). */
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'dist-firefox')
await mkdir(out, { recursive: true })
for (const f of ['background.js', 'human-input.js', 'site-steps.js', 'popup.html', 'popup.js', 'reading-pace.js', 'page-clean.js', 'render-extract.js']) await copyFile(join(here, f), join(out, f))
// Extension icons (the Libera orb).
await mkdir(join(out, 'icons'), { recursive: true })
for (const s of [16, 32, 48, 128]) await copyFile(join(here, 'icons', `icon${s}.png`), join(out, 'icons', `icon${s}.png`))
const ff = await readFile(join(here, 'manifest.firefox.json'), 'utf8')
await writeFile(join(out, 'manifest.json'), ff)
console.log('Firefox build → extension/dist-firefox/  (Load Temporary Add-on → manifest.json)')
