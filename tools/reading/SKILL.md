---
name: reading
description: Read any file somebody hands you — Word, Excel, PowerPoint, PDF (also scanned), images, epub, html, csv, archives — as text, tables or pictures, without flooding yourself.
---

# Reading a file

A file somebody uploaded sits in `/mnt/user-data/uploads/` (read-only). You have its path, not its
content. One program reads nearly everything: **`extract-text`**. It is on the PATH.

## The rule: size it up, then read

Never `cat` a file you have not measured: a PDF or a Word file is not text, and a long one buries you.
Ask for the first stretch and the size in one go:

```bash
extract-text /mnt/user-data/uploads/report.pdf --json --minimal --lines 1-150
```

`meta.total_lines` says how long the whole thing is. Then read on in ranges (`--lines 151-400`), or go
straight to the part you need. If the user only asked you to read or summarise the file, do that now and
answer; do not ask whether to go ahead.

## What to use for what

| The file | Do this |
|---|---|
| `docx` `doc` `odt` `rtf` `epub` `html` `ipynb` `txt` `md` | `extract-text FILE` |
| `pptx` `odp` | `extract-text FILE` — one `## Slide N` block a slide. Speaker notes are NOT in it: `python3 /mnt/skills/pptx/scripts/outline.py FILE` shows them |
| `xlsx` `xls` `ods` `csv` `tsv` | `extract-text FILE` to look; `--tables` for the cells as JSON; pandas when you will compute (below) |
| `pdf` with text | `extract-text FILE`, `--pages 3-5,8` for some pages |
| `pdf` that is a scan (no text comes out) | OCR it, a range of pages at a time (below) |
| an image (`png` `jpg` `webp` `tiff` …) | `extract-text FILE --ocr` |
| `zip` | `extract-text FILE --json` reads what is inside, file by file |
| a folder | `extract-text FOLDER --json` — every file in one call |
| something else | `file FILE` says what it is; `head -c 400 FILE` only once you know it is text |

The output is lightly Markdown: headings, bold, lists, pipe tables, links. A spreadsheet comes as
`## Sheet: name` blocks of tab-separated rows; a subtitle file as `[HH:MM:SS] text`.

## Spreadsheets and data

```bash
extract-text book.xlsx --tables --minimal > book.json     # {"tables":[{"sheet":…,"rows":[[…],…]}]}
```

```python
import pandas as pd
sheets = pd.read_excel('/mnt/user-data/uploads/book.xlsx', sheet_name=None)   # every sheet: {name: DataFrame}
big = pd.read_csv('/mnt/user-data/uploads/trades.csv', nrows=5)                # look at a big CSV before loading it
```

A cell holds a formula and the result it last came to. `extract-text` and pandas give the result. To see
the formulas themselves: `openpyxl.load_workbook(path)` (and `data_only=True` for the results). A
workbook written by a script may have formulas and no results yet: an empty column where numbers should
be means exactly that — see the `xlsx` skill, `calculate.py`.

## PDFs

- **Text:** `extract-text FILE --pages 1-10`. Words come in reading order, not in their place on the page.
- **Laid out as on the page** (columns, a statement's figures in line): `pdftotext -layout -f 1 -l 3 FILE -`.
- **How many pages, who made it:** `pdfinfo FILE`.
- **Tables:**

  ```python
  import pdfplumber
  with pdfplumber.open('/mnt/user-data/uploads/statement.pdf') as pdf:
      for row in pdf.pages[0].extract_table() or []:
          print(row)
  ```
- **A scan** (the text comes out empty or as a few stray marks): draw the pages and read them.

  ```bash
  extract-text scan.pdf --media-dir pages --render-page 1-40 --ocr --json --minimal > part1.json
  ```
  Each page takes about a second and a run lasts four minutes at most: do a long scan forty pages at a
  time. The text of each page is in `images[].ocr`; `ocr_confidence` (0 to 1) tells you how far to trust it.
- **A chart, a signature, a table that is a picture:** the same `--render-page` puts `page-N.png` in the
  folder; `--ocr` reads what is written on it.
- **Pictures inside:** `--media-dir media` saves them; each says which page it is on.
- **Files attached inside:** `pdfdetach -list FILE`, then `pdfdetach -saveall -o out FILE`.
- **A form's fields:** `python3 /mnt/skills/pdf/scripts/form.py fields FILE`.
- **Needs a password:** it says so. Ask the user; do not guess.

## Text in pictures

```bash
extract-text photo.jpg --ocr                       # Latin script: English, Turkish and about eighty more
extract-text invoice.png --ocr --ocr-lang eslav    # Cyrillic
```

Script groups: `latin` (default), `eslav`, `greek`, `arabic`, `devanagari`, `chinese`, `korean`,
`unified` (Chinese, Japanese and English together), `tamil`, `telugu`, `thai`. All of them are installed;
nothing is downloaded. A document's own pictures are read the same way:
`extract-text deck.pptx --media-dir media --ocr --json` puts `[image: img1] (what it says…)` where the
picture stands in the text.

## What it does not show

- **Speaker notes** of a presentation: `outline.py` (above).
- **Tracked changes** in a Word file: you get the text as if every change were accepted. To see what was
  changed and by whom: `python3 /mnt/skills/docx/scripts/redline.py list FILE`. Comments are listed there too.
- **Formulas** of a spreadsheet: openpyxl (above).
- **How a page looks.** You read text; you do not see layout or colour. Say so if the question is about looks.

## Where to put things

Uploads cannot be written to. Work in `/home/libera` (where you start). Put rendered pages and extracted
pictures in a folder there, not in `/tmp`, which is small. Anything the user should receive goes to
`/mnt/user-data/outputs/`, then `present_files`.
