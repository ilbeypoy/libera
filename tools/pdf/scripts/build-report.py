#!/usr/bin/env python3
"""Build a Libera house-theme PDF from a Markdown report (Turkish-safe).

USE THIS for EVERY report / analysis PDF. You write clean Markdown (front matter + body);
this converts it (pandoc), wraps it in \\documentclass{libera}, and compiles with
pdflatex. Markdown is far less error-prone than hand-writing LaTeX tables, and this path
handles the traps that used to break reports for you:
  • `$TICKER` cashtags are stripped (they are a chat-UI convention; in a PDF the `$` would
    collide with LaTeX math and silently eat text). Write the plain ticker in a report.
  • `$…$` is never treated as math (pandoc -tex_math_dollars).
  • pandoc's longtable column widths (\\real{…}) are defined by the theme, so wide tables render.
  • Per-stock charts you generated (dell.png, brk-b.png, …) are AUTO-EMBEDDED after the
    matching section heading even if you forget to reference them.
  • A table of contents + page numbers are added.

    python3 build-report.py report.md [output.pdf]

report.md = YAML front matter, then plain Markdown:

    ---
    title: İzleme Listesi Derin Analiz Raporu
    author: Libera Araştırma Masası
    abstract: |
      Bu rapor, izleme listesindeki hisseleri derinlemesine inceler; her isim için
      teknik, temel ve haber katalizörlerini sentezler.
    columns: 1            # 1 (default, single column) or 2 (two-column IEEE)
    ---

    ## DELL — Dell Technologies
    Serbest Markdown: **kalın**, listeler, tablolar, ve grafik:

    ![DELL 6 aylık fiyat](dell.png)

    | Hisse | Fiyat | 6A Getiri |
    |-------|------:|----------:|
    | DELL  | 399.49 | +213.4% |

    Kaynak: [Reuters](https://www.reuters.com/...) — links become clickable \\href.
"""
import sys, os, re, shutil, subprocess

# Typographic/math Unicode that the AI commonly writes but the pdflatex T1 font has
# no glyph for → replace with safe equivalents so a report never fails or shows boxes.
# (Turkish letters, en/em dashes and curly quotes are NOT here — T1 handles those.)
_NORM = {
    "−": "-",  "×": "x",  "÷": "/",  "…": "...",
    "→": "->", "←": "<-", "↑": "^",  "↓": "v",
    "≈": "~",  "≤": "<=", "≥": ">=", "≠": "!=",
    "±": "+/-","′": "'",  "″": "\"", "•": "-",
    " ": " ",  " ": " ",  " ": " ",  " ": " ", "​": "",
    "₺": "TL", "‰": " per mille", "™": "(TM)", "®": "(R)",
}
_NORM_RE = re.compile("|".join(map(re.escape, _NORM)))


def normalize(text: str) -> str:
    return _NORM_RE.sub(lambda m: _NORM[m.group(0)], text)


# A chat "$TICKER" cashtag has NO meaning in a PDF and its `$` collides with LaTeX/pandoc
# MATH: on the real run pandoc paired `$DELL … $MSTR` into an inline-math span (`\(DELL …
# \)MSTR`) and a stray `%` inside it silently deleted a whole sentence. Strip the cashtag `$`
# (keep the ticker text); real "$100" amounts (digit after $) are left intact. Combined with
# pandoc's `-tex_math_dollars`, `$` can never become math.
# Only strip `$` before a TICKER-shaped token: 2+ uppercase letters (DELL, MSTR, META) or `$^GSPC`.
# A single letter after `$` ($B, $M, $K, $bn) is a dollar UNIT, not a cashtag — leave it (and real
# "$100"/"$5.2B" amounts are digit-led, also left). `-tex_math_dollars` neutralizes any remaining `$`.
_CASHTAG_RE = re.compile(r"\$(?=\^?[A-Z]{2,})|\$(?=\s*\^)")


def strip_cashtags(text: str) -> str:
    return _CASHTAG_RE.sub("", text)


_TICKER_RE = re.compile(r"\b([A-Z][A-Z0-9]{1,4}(?:-[A-Z])?)\b")


def embed_charts(body: str) -> str:
    """Safety net: the model builds per-stock PNGs (dell.png, brk-b.png, …) but often forgets
    to reference them, so charts never reach the PDF. After each section heading that names a
    ticker, if <ticker>.png exists in the cwd and isn't already referenced nearby, inject it."""
    lines = body.split("\n")
    # index of the next heading after each line, so "already referenced?" scans the WHOLE section
    # (not a fixed 7-line window) — otherwise a chart the model placed lower down gets duplicated.
    out, used = [], set()
    for i, ln in enumerate(lines):
        out.append(ln)
        if not ln.lstrip().startswith("#"):
            continue
        nxt = next((j for j in range(i + 1, len(lines)) if lines[j].lstrip().startswith("#")), len(lines))
        section_ahead = "\n".join(lines[i + 1:nxt])
        for t in _TICKER_RE.findall(ln):
            png = t.lower() + ".png"
            if png in used or not os.path.exists(png):
                continue
            if png in section_ahead:    # model already placed it somewhere in this section
                used.add(png)
                break
            out.append("")
            out.append("![%s — 6 aylık fiyat](%s)" % (t, png))
            used.add(png)
            break
    return "\n".join(out)


def fix_images(tex: str) -> str:
    # Pandoc 3.x wraps images in \pandocbounded{...} and drops the width; force every
    # image to the theme's figure width so charts aren't blown up to full page.
    tex = re.sub(r"\\pandocbounded\{(\\includegraphics\[[^\]]*\]\{[^}]*\})\}", r"\1", tex)
    tex = re.sub(r"\\includegraphics(?:\[[^\]]*\])?\{",
                 r"\\includegraphics[width=\\lbfigwidth,keepaspectratio]{", tex)
    return tex


def pandoc(md: str) -> str:
    # -tex_math_dollars: never treat `$…$` as math (see strip_cashtags). Turkish/tables/lists
    # still convert normally.
    r = subprocess.run(["pandoc", "--from=markdown-tex_math_dollars", "--to=latex"],
                       input=md, text=True, capture_output=True)
    if r.returncode != 0:
        sys.stderr.write("pandoc error:\n" + r.stderr)
        sys.exit(2)
    return r.stdout


def parse_front_matter(text: str):
    m = re.match(r"^---[ \t]*\n(.*?)\n---[ \t]*\n?(.*)$", text, re.S)
    if not m:
        return {}, text
    fm, body = m.group(1), m.group(2)
    meta, lines, i = {}, fm.splitlines(), 0
    while i < len(lines):
        km = re.match(r"^([A-Za-z_]+):[ \t]*(.*)$", lines[i])
        if not km:
            i += 1
            continue
        key, val = km.group(1).strip(), km.group(2).strip()
        if val in ("|", ">"):  # block scalar — gather indented lines
            block, i = [], i + 1
            while i < len(lines) and (lines[i][:1] in (" ", "\t") or lines[i].strip() == ""):
                block.append(lines[i].lstrip())
                i += 1
            sep = " " if val == ">" else "\n"
            meta[key] = sep.join(block).strip()
        else:
            meta[key] = val
            i += 1
    return meta, body


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "report.md"
    out = sys.argv[2] if len(sys.argv) > 2 else "report.pdf"
    # Strip cashtags on the WHOLE source (title/abstract/body) before anything else.
    meta, body = parse_front_matter(strip_cashtags(normalize(open(src, encoding="utf-8").read())))
    cols = str(meta.get("columns", "1")).strip().lower()
    opt = "[twocolumn]" if cols in ("2", "two", "twocolumn") else ""
    title = pandoc(meta.get("title", "Libera Report")).strip().replace("\n", " ")
    author = pandoc(meta.get("author", "Libera Research Desk")).strip().replace("\n", " ")
    body_tex = fix_images(pandoc(embed_charts(body)))
    # pandoc renders every Markdown table as longtable, which is NOT supported in two-column mode →
    # a two-column report with any table breaks. Fall back to single column when tables are present.
    if opt == "[twocolumn]" and "\\begin{longtable}" in body_tex:
        sys.stderr.write("note: report contains tables (longtable) — two-column is unsupported, using single column.\n")
        opt = ""
    parts = [
        "\\documentclass%s{libera}" % opt,
        "\\begin{document}",
        "\\title{%s}" % title,
        "\\author{\\IEEEauthorblockN{%s}}" % author,
        "\\maketitle",
        "\\thispagestyle{plain}\\pagestyle{plain}",  # page numbers (IEEEtran hides them by default)
    ]
    if meta.get("abstract", "").strip():
        parts.append("\\begin{abstract}\n%s\n\\end{abstract}" % pandoc(meta["abstract"]).strip())
    parts.append("\\tableofcontents\\vspace{1em}")
    parts.append(body_tex)
    parts.append("\\FloatBarrier")
    parts.append("\\end{document}")
    open("report.tex", "w", encoding="utf-8").write("\n".join(parts) + "\n")
    # Compile twice so the table of contents + refs resolve.
    for _ in range(2):
        subprocess.run(["pdflatex", "-interaction=nonstopmode", "-halt-on-error", "report.tex"],
                       capture_output=True, text=True)
    if not os.path.exists("report.pdf"):
        sys.stderr.write("pdflatex failed — last errors:\n")
        if os.path.exists("report.log"):
            errs = [l for l in open("report.log", encoding="utf-8", errors="replace").read().splitlines()
                    if l.startswith("!")][:6]
            sys.stderr.write("\n".join(errs) + "\n")
        sys.exit(3)
    if os.path.abspath(out) != os.path.abspath("report.pdf"):
        shutil.copyfile("report.pdf", out)  # copy (not rename) — out may be on another mount
    print("wrote", out)


if __name__ == "__main__":
    main()
