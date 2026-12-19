---
name: docx
description: Make and change Word documents (.docx) — letters, reports, contracts — with headings, tables, pictures, page numbers, tracked changes and comments; turn them into PDF.
---

# Word documents

To **read** one, use the `reading` skill (`extract-text file.docx`). This is for making and changing them.
The library is **python-docx**; run your scripts with `run_python`.

## Making a document

```python
from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

doc = Document()

# the page, and the look of ordinary text
section = doc.sections[0]
section.left_margin = section.right_margin = Cm(2.5)
normal = doc.styles['Normal']
normal.font.name = 'Liberation Sans'          # installed: Liberation Sans / Serif / Mono, DejaVu Sans
normal.font.size = Pt(11)

doc.add_heading('Quarterly note', level=1)
p = doc.add_paragraph('Revenue rose ')
p.add_run('12%').bold = True
p.add_run(' on the year. ')
r = p.add_run('Costs did not.')
r.italic = True
r.font.color.rgb = RGBColor(0x55, 0x55, 0x55)

doc.add_heading('What changed', level=2)
for line in ('Two positions were closed', 'Cash is up', 'Nothing was added'):
    doc.add_paragraph(line, style='List Bullet')     # 'List Number' for 1. 2. 3.

table = doc.add_table(rows=1, cols=3, style='Light Grid Accent 1')   # 'Table Grid' for plain lines
for cell, text in zip(table.rows[0].cells, ('Holding', 'Shares', 'Value')):
    cell.text = text
for name, shares, value in (('AMD', 10, '1,625.00'), ('PAYX', 4, '472.00')):
    cells = table.add_row().cells
    cells[0].text, cells[1].text, cells[2].text = name, str(shares), value
    cells[2].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT       # numbers to the right

doc.add_picture('chart.png', width=Cm(14))            # a PNG or JPEG you made
doc.add_page_break()

# a footer with the page number (Word works the number out; this puts the field there)
def page_number(paragraph):
    run = paragraph.add_run()
    for kind in ('begin', 'PAGE', 'end'):
        if kind == 'PAGE':
            e = OxmlElement('w:instrText')
            e.set(qn('xml:space'), 'preserve')
            e.text = 'PAGE'
        else:
            e = OxmlElement('w:fldChar')
            e.set(qn('w:fldCharType'), kind)
        run._r.append(e)

footer = section.footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
footer.add_run('Page ')
page_number(footer)

doc.save('/mnt/user-data/outputs/note.docx')
```

More of the same kind:

- **Landscape:** `section.orientation = WD_ORIENT.LANDSCAPE`, then swap the two:
  `section.page_width, section.page_height = section.page_height, section.page_width`.
- **A header:** `section.header.paragraphs[0].text = 'Draft'`.
- **Column widths:** set the width of every cell in the column: `for c in table.columns[0].cells: c.width = Cm(4)`.
- **A new section** (its own margins or orientation): `doc.add_section()`.
- **Use the styles** (`Heading 1`, `List Bullet`, `Quote`, `Title`) and leave fonts alone run by run: a
  document built on styles can be restyled in one place and gets a working outline in Word.
- Write in the user's language. Turkish letters need nothing special.

## Changing a document somebody gave you

Open it, change it, save it under a new name in the outputs folder. Never write over the upload.

**Replace text and keep the formatting.** Word cuts a sentence into pieces wherever the formatting
changes, so `paragraph.text = …` or a search in one run misses text and flattens bold and italic.
Use the tool, which searches the text as a reader sees it:

```bash
python3 /mnt/skills/docx/scripts/redline.py replace in.docx out.docx --find "30 days" --with "45 days" --all --no-track
```

**Fill a template** (placeholders such as `{{name}}`): the same command once per placeholder, each time
on the result of the one before.

**Add or remove whole parts** with python-docx: `doc.paragraphs`, `doc.tables`, `table.add_row()`,
`paragraph.insert_paragraph_before('…')`. To delete a paragraph: `p._element.getparent().remove(p._element)`.

## Tracked changes and comments

When someone will review your edits (a contract, a draft that goes back to its author), make them as
tracked changes: they show in Word under *Review* exactly like a person's, and each can be accepted or
rejected.

```bash
R=/mnt/skills/docx/scripts/redline.py
python3 $R list    contract.docx                                   # what is already pending, and the comments
python3 $R replace contract.docx v2.docx --find "30 days" --with "45 days" --all
python3 $R delete  v2.docx v3.docx --find ", subject to approval by the Buyer"
python3 $R insert  v3.docx v4.docx --after "The Supplier" --text " and its affiliates"
python3 $R accept  v4.docx clean.docx                              # as if every change were accepted
python3 $R reject  v4.docx original.docx                           # as it was before them
```

`--author "Name"` sets whose change it is (default: Libera). The text is found even when it runs across
bold and plain pieces; the new text takes the formatting of what it replaces. It covers the body and its
tables, not headers, footers or footnotes. If the text is not there the command says so and writes nothing.

A **comment** in the margin, on a paragraph or on a few words of it:

```python
from docx import Document

doc = Document('v4.docx')
target = doc.paragraphs[3]
doc.add_comment(runs=target.runs, text='Is 45 days agreed with finance?', author='Libera', initials='L')
doc.save('/mnt/user-data/outputs/v4-commented.docx')
```

## Turning it into something else

```bash
python3 /mnt/skills/kit/convert.py note.docx pdf --out /mnt/user-data/outputs     # prints the new file's path
python3 /mnt/skills/kit/convert.py old.doc docx                                    # an old .doc into one you can edit
```

Also `odt`, `rtf`, `html`, `txt`.

## Before you hand it over

1. `extract-text note.docx` and read it: is everything there, in order, with no leftover placeholder?
2. `python3 /mnt/skills/kit/convert.py note.docx pdf` — if LibreOffice cannot open it, neither can Word.
   `pdfinfo note.pdf` gives the page count: a two-line letter that runs to three pages has a problem.
3. Save in `/mnt/user-data/outputs/` and call `present_files`. Until that returns ok, the user has nothing.

You cannot see the page. Say what you made in words (sections, tables, how many pages) and do not
describe how it looks.

## From Node, if you would rather

The `docx` package is installed too:

```js
const fs = require('fs')
const { Document, Packer, Paragraph, HeadingLevel, TextRun } = require('docx')
const doc = new Document({
  sections: [{ children: [
    new Paragraph({ text: 'Quarterly note', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new TextRun('Revenue rose '), new TextRun({ text: '12%', bold: true }), new TextRun(' on the year.')] }),
  ] }],
})
Packer.toBuffer(doc).then((buf) => fs.writeFileSync('/mnt/user-data/outputs/note.docx', buf))
```
