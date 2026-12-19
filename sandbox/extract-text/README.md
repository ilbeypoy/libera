# extract-text

One command that turns a document into plain text. Libera's agents use it inside the
code sandbox whenever a file has to be read, and it works on its own anywhere.

```
extract-text report.docx                                   # the text, on stdout
extract-text scan.jpg --ocr                                # the text in an image
extract-text deck.pptx --media-dir media --json --ocr      # text, images, and what the images say
extract-text statement.pdf --pages 3-5                     # some pages of a PDF
extract-text statement.pdf --media-dir media --render-page 1-3   # pages as pictures, to look at
extract-text ./folder --json                               # every file in a folder, one call
```

`PATH` is a file, a directory (every file it can read is processed), or `-` for standard
input. The format comes from the extension; when that is missing or wrong it is told from
the content.

## What it reads

| Kind | Formats |
|---|---|
| Word processing | `docx`, `doc` (Word 97-2003), `odt`, `rtf` |
| Spreadsheets | `xlsx`, `xls` (Excel 97-2003), `ods`, `csv`, `tsv` |
| Presentations | `pptx`, `odp` |
| Books and pages | `epub`, `html`, `htm`, `ipynb` |
| PDF | `pdf`: its text layer, its images, its pages as pictures |
| Plain | `txt`, `md`, `srt`, `vtt` |
| Images | `png`, `jpg`, `gif`, `bmp`, `tiff`, `webp`, read by OCR |
| Archives | `zip`: unpacked and read as a folder |

## What comes out

Text on standard output, lightly Markdown: headings, bold and italic, lists, pipe tables,
links, footnotes. There is no trailing newline.

Every format lands in the same few shapes, so whoever reads the output handles one
representation and not one per format:

- a spreadsheet becomes `## Sheet: name` blocks of tab-joined rows;
- a presentation becomes `## Slide N` blocks;
- a subtitle track becomes `[HH:MM:SS] text` lines.

With `--json` the output is `{"meta": …, "text": …, "images": […]}`. `meta` comes first and
says how big the document is (`lines`, `chars`, `bytes`, `words`, `total_lines`), how many
images it has, whether images were looked for at all (`media_scanned`), and how any image
text was produced (`ocr: {engine, lang}`). `--minimal` keeps only what cannot be derived.
`--tables` adds the cells of a spreadsheet as `tables: [{sheet, rows}]`, each row an array.

A failure is reported the same way a success is: the message goes to standard error and
the exit code is not zero, and with `--json` the failure is also written to standard output
as `{"error": {"code", "message"}}`. The codes are stable (`file_not_found`,
`unknown_format`, `password_protected`, `size_cap_exceeded`, `ocr_failed`, `render_failed`,
`media_failed`, `extraction_failed`).

## Large documents

When the output is large (over 2,000 lines or 100 KB) one line on standard error says so
before anything else: how many lines, how big, how many images. `--quiet` silences it.

`--lines A-B` returns only that range (`1-200`, `500-`, `-100`, `42`). With `--json`,
`meta.total_lines` still gives the size of the whole document and `meta.truncated` is true,
so a long document can be read a few hundred lines at a time.

## Images

`--media-dir DIR` puts the document's images in `DIR` and lists them in `images`.

- In `docx`, `pptx`, `odt` and `epub` a marker `[image: imgN]` stands in the text where the
  image is.
- In a PDF an image has no place in the flow of the text; each one carries the number of
  the page it is on.
- `ipynb` (cell outputs and attachments), `html` (inline data and local files) and `rtf`
  (embedded pictures) are read too, so an empty `images` list means the document has none.

`--ocr` reads the text in each image and fills `images[].ocr`, with a short preview after
the marker in the text. An image given as the input needs no `--media-dir`.

`--render-page RANGES` draws PDF pages as `page-N.png` in `--media-dir`. A chart, a table
drawn as a picture, a signature or a layout is not in the text layer; this is how a model
that can see gets to look at it. Rendered pages are read by `--ocr` like any other image.

### Reading text in images

Two engines, chosen with `--ocr-engine`:

- `neural` (the default): PaddleOCR PP-OCRv4, run inside the program by ONNX Runtime. No
  other program is started and nothing is sent anywhere. `images[].ocr_confidence` is the
  mean confidence per character, between 0 and 1.
- `tesseract`: runs the `tesseract` command, with a Tesseract language code in `--ocr-lang`.

The neural engine has one detector for every script and one recogniser per script group,
chosen with `--ocr-lang`:

`latin` (the default: about eighty languages, English and Turkish among them), `english`,
`eslav` (Cyrillic), `greek`, `arabic`, `devanagari`, `chinese`, `korean`, `unified`
(Chinese, Japanese and English in one), `tamil`, `telugu`, `thai`.

Models are looked for in a `models` folder next to the program, then in `./models`
(`--ocr-models-dir` names another place). A missing model is downloaded once and kept.
`--fetch-models all` (or `--fetch-models latin,greek`) downloads them ahead of time and
exits; `--no-download` refuses to download and says where the file belongs. Libera's
sandbox has no network, so its image is built with every model already in it.

Page rendering needs `libpdfium.so`: next to the program, in a `lib` folder beside it, or
named with `--pdfium-lib`.

## Files nobody vouches for

By default one entry of an archive may unpack to at most 1 GiB, so that large honest files
are not refused. `--strict-limits` is for files from strangers: 64 MiB per entry, 32 MiB of
text in all, and an entry that expands more than 200 times is refused. `--max-entry-bytes`
sets the first of these alone.

Empty, cut-off, damaged or mislabelled files end in a clear error, never a crash. A PDF
that needs a password says so.

## What it costs to run

Measured inside Libera's sandbox (2 processors, no network, read-only):

| Job | Memory at most | Time |
|---|---|---|
| The text of a 5-page PDF | 20 MB | at once |
| Reading a 2880 × 1800 screenshot | 198 MB | 1.6 s |
| Drawing 60 PDF pages and reading every one | 353 MB | 61 s |
| Reading one 83-megapixel image | 523 MB | 2 s |

Memory does not grow with the number of pages. Time does: about a second a scanned page
on that machine, so a very long scan is better read a range of pages at a time.

## Building

```
cargo build --release      # target/release/extract-text
cargo test --release
```

The first build downloads a prebuilt ONNX Runtime (about 87 MB) and links it into the
program, which is why the program is large (about 27 MB) and needs nothing else to read
images. `sandbox/Dockerfile` builds it for the sandbox image and puts it, its models and
PDFium under `/opt/extract-text`.

## Licence

Apache-2.0, like the rest of this repository (see `LICENSE` at its root). The models and
libraries it uses belong to others and are listed in [NOTICE](NOTICE).
