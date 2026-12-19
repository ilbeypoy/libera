/**
 * Deliverable verification gate for PDF reports.
 *
 * The model repeatedly shipped a HOLLOW report: wrong document class (not the house theme),
 * stock sections stubbed with "for brevity, placeholder", charts referenced but never built,
 * and a self-reported "verified" that only meant "it compiled". `present_files` used to check
 * ONLY that the file exists — so a hollow PDF sailed through.
 *
 * This runs code-enforced structural checks on the .tex source (+ the pdflatex .log and the
 * chart PNGs) that we can see in the chat workspace, and returns concrete issues. present_files
 * REFUSES to deliver a PDF that fails, naming exactly what to fix — the model can't rubber-stamp
 * its own stub. Checks are high-precision (they should never flag a genuinely-complete report);
 * on any unexpected verifier error the caller fails OPEN (a verifier bug must not block a real file).
 */
import { stat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readInside } from './safe-fs'
import { workingDir, outputsDir } from './sandbox'

export interface ReportVerdict {
  /** true = safe to deliver (no blocking issues found). */
  ok: boolean
  /** false = no .tex source found → not a LaTeX report we can inspect (don't block on theme/sections). */
  checked: boolean
  issues: string[]
}

// Phrases that essentially never appear in a genuinely-finished report, but are the hallmark of a
// stub / described-not-written section, or un-replaced report-template.tex scaffolding.
// STUB-specific phrases only — must not match ordinary analyst prose ("risks would include…",
// "capacity to be added in 2027"). Each here is a scaffolding/omission marker, not normal writing.
const PLACEHOLDER_PATTERNS: Array<[RegExp, string]> = [
  [/for brevity/i, 'contains "for brevity" — a section was stubbed instead of written'],
  [/\bplaceholders?\b/i, 'contains "placeholder"'],
  [/lorem ipsum/i, 'contains lorem-ipsum filler'],
  [/would (?:be added|go) here/i, 'contains "would be added here" — content is DESCRIBED, not written'],
  [/(?:section|content|analysis|the rest)[^.\n]{0,40}would (?:be added|go|follow)/i, 'says a section "would be added/follow" — it was stubbed, not written'],
  [/similar sections?\s+(?:for|would)/i, 'contains "similar section(s) for…" — repeated sections were stubbed out'],
  [/full (?:version|report) (?:includes|would include)/i, 'contains "full version includes…" — only a partial report was written'],
  [/to be (?:added|written|filled|completed)\s+(?:here|below|later|in a)/i, 'contains a "to be added here/later" stub marker'],
  [/\bTODO\b/, 'contains a TODO marker'],
  [/insert (?:here|your \w+ here|the \w+ here)/i, 'contains an "insert here" marker'],
  // Un-replaced scaffolding copied verbatim from report-template.tex:
  [/Birka[çc] dolu paragraf/i, 'left the template instruction "Birkaç dolu paragraf" unfilled'],
  [/Ayn[ıi] yap[ıi]:/i, 'left the template instruction "Aynı yapı:" unfilled'],
  [/Bir-iki paragrafl[ıi]k [üu]st-bak[ıi][şs]/i, 'left the template instruction "Bir-iki paragraflık üst-bakış" unfilled'],
]

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}
async function readIf(p: string): Promise<string | null> {
  try {
    return await readInside(p, dirname(p), 'utf8') // the sandbox's folder: a link out of it is not read
  } catch {
    return null
  }
}

/**
 * Verify a report PDF that is already sitting in the chat's outputs dir. `pdfBase` is the bare
 * filename (e.g. "report.pdf"). Looks for its sibling <base>.tex / <base>.log and the referenced
 * chart images in the chat's /home/libera (build cwd) and outputs dir.
 */
export async function verifyReportDeliverable(chatId: string, pdfBase: string): Promise<ReportVerdict> {
  const issues: string[] = []
  const baseNoExt = pdfBase.replace(/\.pdf$/i, '')
  const workDir = workingDir(chatId)
  const outDir = outputsDir(chatId)

  // 0) A real report PDF is not a few hundred bytes.
  try {
    const st = await stat(join(outDir, pdfBase))
    if (st.size < 3000) issues.push(`the PDF is only ${st.size} bytes — it almost certainly failed to build with real content`)
  } catch {
    /* caller already stat'd it; ignore */
  }

  // 1) Find the .tex source. No source → not a LaTeX report we built (e.g. a converted/merged PDF);
  //    don't apply theme/section checks (checked:false), but still surface a tiny-PDF issue if any.
  let texPath: string | null = null
  let texDir = workDir
  for (const dir of [workDir, outDir]) {
    const cand = join(dir, `${baseNoExt}.tex`)
    if (await exists(cand)) {
      texPath = cand
      texDir = dir
      break
    }
  }
  // Fallback: build-report.py always writes "report.tex" in /home/libera regardless of the delivered
  // PDF name, so a report shipped as e.g. watchlist_report.pdf would otherwise bypass the gate entirely.
  if (!texPath) {
    const rep = join(workDir, 'report.tex')
    if (await exists(rep)) {
      texPath = rep
      texDir = workDir
    } else {
      try {
        const texes = (await readdir(workDir)).filter((f) => f.endsWith('.tex'))
        let newest = '', newestT = 0
        for (const f of texes) {
          const s = await stat(join(workDir, f))
          if (s.mtimeMs > newestT) { newestT = s.mtimeMs; newest = f }
        }
        if (newest) { texPath = join(workDir, newest); texDir = workDir }
      } catch {
        /* dir unreadable → skip */
      }
    }
  }
  if (!texPath) return { ok: issues.length === 0, checked: false, issues }

  const tex = (await readIf(texPath)) ?? ''

  // 2) House theme — the whole point of the house look; a default class garbles underscores + TOC.
  if (!/\\documentclass(?:\[[^\]]*\])?\{libera\}/.test(tex)) {
    issues.push('does NOT use the house theme — the .tex must start with \\documentclass{libera} (a default class like report/article loses the house styling, TOC and underscore handling)')
  }

  // 3) Placeholder / stub / unfilled-template text.
  for (const [re, msg] of PLACEHOLDER_PATTERNS) if (re.test(tex)) issues.push(msg)

  // 3b) $cashtag → math-mode corruption. A `$DELL` written into Markdown that went through pandoc
  //     becomes an inline-math span `\(DELL…`; the tell-tale is `\(` immediately before uppercase
  //     letters (a ticker), which garbles the text and can swallow a `%`-containing sentence.
  // Only the unambiguous corruption signature: a `\(…` span containing markdown bold `**`, OR an
  // uppercase-led math span that then contains a real lowercase WORD (prose trapped in math). This
  // does NOT flag legitimate inline math like \(EBITDA\), \(EPS\), \(ROE = N/E\).
  if (/\\\([A-Za-z^][^)]{0,80}\*\*/.test(tex) || /\\\(\^?[A-Z]{2,}[^)]{0,60}[a-zğıöşüç]{4,}/.test(tex))
    issues.push('has $cashtag→math corruption (e.g. \\(DELL** / prose trapped in math) — build the PDF from Markdown with build-report.py (it strips cashtags + disables $ math), do NOT feed $TICKERs through pandoc')

  // 4) Every referenced chart image must actually exist (else it renders as a broken box / ??).
  const figRe = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g
  const exts = ['', '.png', '.pdf', '.jpg', '.jpeg']
  const missing: string[] = []
  let figCount = 0
  let m: RegExpExecArray | null
  while ((m = figRe.exec(tex))) {
    figCount++
    const nameRaw = m[1].trim()
    let found = false
    for (const dir of [texDir, workDir, outDir]) {
      for (const e of exts) if (await exists(join(dir, nameRaw + e))) { found = true; break }
      if (found) break
    }
    if (!found) missing.push(nameRaw)
  }
  if (missing.length) issues.push(`references chart image(s) with no matching file: ${missing.join(', ')} — build the PNG(s) before compiling (they render as broken/?? otherwise)`)
  // 4b) Charts generated (per-stock PNGs on disk) but NOT embedded in the report at all.
  if (figCount === 0) {
    try {
      const pngs = (await readdir(texDir)).filter((f) => /\.png$/i.test(f) && !f.startsWith('_'))
      // Only PNGs whose name (a ticker) ACTUALLY appears in the report text — charts clearly meant
      // for THIS report — not stray/older scratch images accumulated in the persistent workspace.
      const relevant = pngs.filter((f) => {
        const t = f.replace(/\.png$/i, '').replace(/[-.]/g, '[-.]?')
        try {
          return new RegExp(`\\b${t}\\b`, 'i').test(tex)
        } catch {
          return false
        }
      })
      if (relevant.length >= 2)
        issues.push(`built charts for ${relevant.slice(0, 4).join(', ')}${relevant.length > 4 ? ', …' : ''} but embedded ZERO of them — reference each in the report (![](name.png))`)
    } catch {
      /* dir unreadable → skip */
    }
  }

  // 5) pdflatex .log — undefined references (→ ?? in the PDF) and hard compile errors.
  const log = await readIf(join(texDir, `${baseNoExt}.log`))
  if (log) {
    if (/Reference[^\n]*undefined/i.test(log) || /There were undefined references/i.test(log))
      issues.push('pdflatex reported UNDEFINED references (they show as ?? in the PDF — run pdflatex twice and fix broken \\ref/\\cite)')
    if (/File `[^']*' not found/i.test(log)) issues.push('pdflatex could not find an \\included file (a missing chart/image)')
    const err = log.match(/^! (?:LaTeX Error: )?(.+)$/m)
    if (err) issues.push(`pdflatex error in the log: ${err[1].slice(0, 140)}`)
    const pages = log.match(/Output written on [^(]*\((\d+) pages?/)
    if (pages && Number(pages[1]) < 1) issues.push('pdflatex produced a 0-page PDF')
  }

  // 6) Conservative empty-section check: a \section whose body has almost no visible prose AND no
  //    table/figure/list is a stub. (High bar + block-exclusion → should not flag a real section.)
  // Match \section AND \subsection — pandoc renders Markdown `## Stock` as \section but `### x` and
  // per-name headings often as \subsection, which the stub check must police too.
  const sections = [...tex.matchAll(/\\(?:sub)?section\*?\{([^}]*)\}/g)]
  for (let i = 0; i < sections.length; i++) {
    const start = sections[i].index! + sections[i][0].length
    const endDoc = tex.indexOf('\\end{document}', start)
    const end = i + 1 < sections.length ? sections[i + 1].index! : endDoc === -1 ? tex.length : endDoc
    const body = tex.slice(start, end)
    const hasBlock = /\\begin\{(?:tabular|table|longtable|figure|itemize|enumerate|verbatim|minipage|multicols)\}|\\includegraphics/.test(body)
    const visible = body
      .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?(?:\{[^}]*\})?/g, ' ')
      .replace(/[{}\\&%$#_~^]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!hasBlock && visible.length < 40)
      issues.push(`section "${sections[i][1].replace(/\\[a-zA-Z]+|[{}$\\]/g, '').trim().slice(0, 40)}" is essentially empty (${visible.length} chars of prose) — it looks stubbed`)
  }

  return { ok: issues.length === 0, checked: true, issues }
}
