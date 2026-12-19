---
name: pdf
description: Make PDFs — a report in the house look from Markdown, with real charts — and work on existing ones: fill forms, write on scanned forms, merge, split, rotate, protect, shrink.
---

# PDFs

To **read** one, use the `reading` skill. This is for making them and for working on existing ones.

## A report, an analysis, anything the user will read: the house look

Every PDF you write for the user has one look: the house theme (`\documentclass{libera}`). The
user never has to ask for it. You write Markdown; a builder does the rest. Three steps.

**1. Charts, from real data.** A chart shows real prices or it is not made. Have the history on disk
first (`data_fetch(kind:"history", symbol:"DELL", timeframe:"1D", from:…)` gives `DELL_1D.csv`), then:

```bash
python3 /mnt/skills/pdf/scripts/make-chart.py DELL_1D.csv DELL             # -> dell.png: close, SMA50, SMA200
python3 /mnt/skills/pdf/scripts/make-chart.py watchlist_1D.csv PLTR        # one ticker out of a combined file
```

It stops with an error if the data is not there; it never draws an invented line. One PNG a stock.
Data you already fetched is in `/home/libera`: use it, do not fetch it again. Any other figure you
need, draw with matplotlib and save as a PNG.

**2. Write `report.md`.** Markdown, not LaTeX:

```markdown
---
title: İzleme Listesi Derin Analiz Raporu
author: Libera Araştırma Masası
abstract: |
  Bu rapor izleme listesindeki hisseleri teknik, temel ve haber açısından inceler.
columns: 1
---

## DELL — Dell Technologies

Several real paragraphs: what moved it, where it stands, what could change that.

![DELL, six months](dell.png)

| Hisse | Fiyat | 6A Getiri |
|-------|------:|----------:|
| DELL  | 399.49 | +213.4\% |

Kaynak: [Reuters](https://www.reuters.com/…)
```

- `columns: 1` is one column (the default); `2` is two columns.
- **Tickers plain: `DELL`, `^GSPC`.** No `$DELL`: in a PDF the `$` starts mathematics and swallows text.
- **A percent sign in running text is written `\%`** (or "yüzde"): a bare `%` starts a comment and the
  rest of the line disappears. `_ & #` need nothing.
- **Every chart you made is referenced**: `![PLTR, six months](pltr.png)` in that stock's section.
- **Sources are Markdown links**; they stay clickable.
- Write in the language the user wrote in. Turkish letters need nothing special.
- Every section is written out in full. "The others are similar" is not a section.

**3. Build it and hand it over.**

```bash
python3 /mnt/skills/pdf/scripts/build-report.py report.md /mnt/user-data/outputs/report.pdf
```

Then `present_files` with that path. That call is the only way the user gets the file, and it checks
the report first. It refuses, and tells you why, when:

- the document is not in the house class;
- there is placeholder text: "for brevity", "would be added", "similar sections for…", a template line left as it was;
- a picture is referenced that does not exist, or the build logged an error or an undefined reference;
- a section is next to empty, or the whole PDF is suspiciously small.

If the build fails, read the message and `report.log` (left in the working folder), fix `report.md`,
build again. Do not say "delivered" until `present_files` has returned ok.

## A PDF of a document you made in another form

A Word file, a workbook, a deck → `python3 /mnt/skills/kit/convert.py file.docx pdf --out /mnt/user-data/outputs`.

## Working on PDFs that exist

```bash
qpdf --empty --pages a.pdf b.pdf c.pdf -- joined.pdf            # join, in that order
qpdf in.pdf --pages . 3-5 -- part.pdf                           # pages 3 to 5 only   (z is the last page: 10-z)
qpdf in.pdf --pages . 1-2,6-z -- without-3-to-5.pdf             # everything but
qpdf in.pdf --rotate=+90:1-3 turned.pdf                         # turn pages 1 to 3 a quarter clockwise
qpdf --encrypt "open-password" "owner-password" 256 -- in.pdf locked.pdf
qpdf --password="open-password" --decrypt locked.pdf open.pdf   # only with a password the user gave you
gs -q -sDEVICE=pdfwrite -dPDFSETTINGS=/ebook -dNOPAUSE -dBATCH -sOutputFile=small.pdf in.pdf   # shrink (pictures to 150 dpi)
pdfinfo in.pdf                                                  # pages, size, whether it is locked
```

Pictures into one PDF, a page each:

```python
from PIL import Image
pages = [Image.open(p).convert('RGB') for p in ('scan1.jpg', 'scan2.jpg')]
pages[0].save('/mnt/user-data/outputs/scans.pdf', save_all=True, append_images=pages[1:], resolution=150)
```

## Filling in a form

First find out which kind it is:

```bash
python3 /mnt/skills/pdf/scripts/form.py fields application.pdf
```

**It lists fields** — a real form. Each has a name, a kind (text, checkbox, radio, choice), what it holds
now, and for a checkbox, a radio group or a list the values it accepts (`options`). Write the answers in
a file and fill:

```bash
cat > values.json <<'EOF'
{"Full name": "Ada Yılmaz", "City": "İstanbul", "Agree": true, "Plan": "Pro", "Country": "DE"}
EOF
python3 /mnt/skills/pdf/scripts/form.py fill application.pdf /mnt/user-data/outputs/application-filled.pdf --values values.json
python3 /mnt/skills/pdf/scripts/form.py fields /mnt/user-data/outputs/application-filled.pdf     # read it back: is every value there?
```

A checkbox takes `true`/`false`; a radio group or a list one of its `options`. A wrong name or a value the
field does not accept stops the run and says which. Add `--flatten` when the answers must not be changed
afterwards, or when the form will be printed: the answers are then drawn onto the pages (with a font that
has ğ, ş, ı, İ) and the fields are gone.

**It lists nothing** — the PDF is a picture of a form (a scan, or a page drawn to look like one). Write on it:

```bash
python3 /mnt/skills/pdf/scripts/stamp.py words form.pdf --page 1          # every word on the page and where it is
python3 /mnt/skills/pdf/scripts/stamp.py find  form.pdf "Full name"       # where one label is
cat > marks.json <<'EOF'
[
  {"page": 1, "after": "Full name", "text": "Ada Yılmaz"},
  {"page": 1, "below": "Address", "text": "Bağdat Caddesi 12\nKadıköy, İstanbul", "dy": -4},
  {"page": 1, "after": "I agree", "check": true},
  {"page": 1, "after": "Date", "text": "5 Ekim 2026"},
  {"page": 2, "x": 360, "y": 90, "image": "signature.png", "width": 140}
]
EOF
python3 /mnt/skills/pdf/scripts/stamp.py write form.pdf /mnt/user-data/outputs/form-filled.pdf --marks marks.json
```

You cannot see where a blank is, so hang each answer on the label printed next to it: `after` writes to
the right of the label on its line, `below` underneath. Labels are found on scanned pages too (they are
read by OCR). When a label occurs twice, `"nth": 2`. When you must give a place outright, `x` and `y` are
points (72 to the inch) from the **bottom-left** corner, the same terms `words` and `find` answer in;
`dx`/`dy` nudge. A tick box whose label stands to its right: take the label's place from `find` and put
`{"x": left - 14, "y": bottom, "check": true}`. Afterwards, check: `extract-text form-filled.pdf` (for a
scan, `--media-dir p --render-page 1 --ocr`) and read whether each answer sits beside its label.

The same tool puts a word across a page:
`{"page": 1, "x": 120, "y": 400, "text": "DRAFT", "size": 90, "angle": 45, "gray": 0.8}`.

## Before you hand it over

`pdfinfo` for the page count, `extract-text` to read what you made, the file in
`/mnt/user-data/outputs/`, then `present_files`.
