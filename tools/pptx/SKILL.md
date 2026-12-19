---
name: pptx
description: Make and change PowerPoint presentations (.pptx) — build a deck from an outline in the house look, edit an existing deck, check it for overflow and overlap, make preview pictures, turn it into PDF.
---

# Presentations

To **read** one, use the `reading` skill (`extract-text deck.pptx`). This is for making and changing them.

You cannot see a slide. That decides how you work: you do not place boxes by eye. You say what each
slide says, a builder sets it out, and a checker measures the result.

## Making a deck: write an outline, build it

Write `deck.md`:

```markdown
---
title: October review
subtitle: What changed and what is next
author: Libera
date: 5 October 2026
theme: light
---

## Three things
- Cash is up
  - four percent on the month
- Two positions were **closed**
- Nothing was added
> Say the cash number out loud.

# The detail

## Value by holding
![Value by holding](value.png)

## Holdings
| Symbol | Shares | Value |
|---|---:|---:|
| AMD | 10 | 1,625 |
| PAYX | 4 | 472 |

## Where this leaves us
A slide may also be a sentence or two of plain text, set large.
```

```bash
python3 /mnt/skills/pptx/scripts/build-deck.py deck.md /mnt/user-data/outputs/deck.pptx
python3 /mnt/skills/pptx/scripts/check.py /mnt/user-data/outputs/deck.pptx        # must report no problems
```

How the outline is read:

- `## A title` starts a slide. Under it: a list, a picture, a table, plain text — or a list **and** a
  picture, which are set side by side.
- `- item`, and two spaces deeper for a second level. `**bold**`, `*italic*`, `[a link](https://…)` work.
- `![what it shows](file.png)` — a picture you made (a chart from matplotlib, say), scaled to fit.
- A Markdown table; `---:` puts a column to the right (numbers). More than eleven rows continue on the
  next slide under the same title.
- `> a line` is a speaker note: kept with the slide, not shown on it.
- `# One hash` is a section slide carrying only those words.
- `theme: dark` for white on black. Both are black, white and grey; put colour in your charts, not in the slides.

The builder chooses the type size from how much text there is, and carries a list that cannot fit even
at the smallest size onto a second slide. That is a rescue, not a plan:

## What makes a slide work

- **One point a slide**, and the title says the point: "Cash is up four percent", not "Cash".
- **At most five lines**, each one line long. If you need a paragraph, it belongs in the notes or in a document.
- **A number the audience must remember gets a slide to itself.**
- **A chart says one thing.** Give it a title that says it, label the axes, drop the gridlines you do not need.
- **Tables are for looking things up:** at most six columns, eight rows. More than that is a handout.
- Open with what the audience will decide or learn, close with what happens next.
- Write in the user's language.

## Checking it

```bash
python3 /mnt/skills/pptx/scripts/check.py deck.pptx
```

It measures what you cannot see and lists: a shape that reaches off the slide, a box with more text than
it can hold at its type size, two text boxes on top of each other, a placeholder left empty, text under
12 pt, and a deck that LibreOffice draws with a different number of pages than it has slides. Fix the
outline (shorten, split a slide in two) and build again until the list is empty.

A picture of the slides, for the user to glance at, or to deliver beside the deck:

```bash
python3 /mnt/skills/kit/pages.py deck.pptx --out preview --sheet     # preview/page-N.png and preview/sheet.png (all on one)
python3 /mnt/skills/kit/convert.py deck.pptx pdf --out /mnt/user-data/outputs
```

## Changing a deck somebody gave you

First see what is in it — every slide, every shape with its number, name, place and text, and the notes:

```bash
python3 /mnt/skills/pptx/scripts/outline.py /mnt/user-data/uploads/deck.pptx
python3 /mnt/skills/pptx/scripts/outline.py /mnt/user-data/uploads/deck.pptx --layouts   # the layouts a new slide can use
```

Then change it with **python-pptx**, and save under a new name in the outputs folder:

```python
from pptx import Presentation
from pptx.util import Inches

prs = Presentation('/mnt/user-data/uploads/deck.pptx')

# replace words and keep their formatting: change the run, not the whole text frame
def replace(prs, old, new):
    n = 0
    for slide in prs.slides:
        for shape in slide.shapes:
            frames = [shape.text_frame] if shape.has_text_frame else []
            if getattr(shape, 'has_table', False) and shape.has_table:
                frames += [cell.text_frame for row in shape.table.rows for cell in row.cells]
            for frame in frames:
                for paragraph in frame.paragraphs:
                    for run in paragraph.runs:
                        if old in run.text:
                            run.text = run.text.replace(old, new)
                            n += 1
    return n

print(replace(prs, 'Q3', 'Q4'), 'places changed')

slide = prs.slides[2]                                   # the third slide
slide.shapes[1].text_frame.paragraphs[0].runs[0].text = 'A new first line'   # shapes[i] is outline.py's [i]
slide.notes_slide.notes_text_frame.text = 'What to say here.'

# a new slide from one of the deck's own layouts, so it looks like the rest
new = prs.slides.add_slide(prs.slide_layouts[1])
new.shapes.title.text = 'Next steps'
new.placeholders[1].text = 'Decide on the buyback'      # placeholders[idx]: outline.py --layouts gives the idx
new.shapes.add_picture('chart.png', Inches(1), Inches(2), width=Inches(6))

def move_slide(prs, old_index, new_index):
    ids = prs.slides._sldIdLst
    el = ids[old_index]
    ids.remove(el)
    ids.insert(new_index, el)

def delete_slide(prs, index):
    ids = prs.slides._sldIdLst
    prs.part.drop_rel(ids[index].rId)
    del ids[index]

move_slide(prs, len(prs.slides) - 1, 3)                 # put the new slide fourth
delete_slide(prs, 0)                                    # drop the first
prs.save('/mnt/user-data/outputs/deck-updated.pptx')
```

Things to know:

- If the words you look for are cut across two runs (half of them bold), `replace` will not find them.
  `outline.py` shows the text; set that paragraph's runs yourself.
- In a company's template, put text in the layout's placeholders, do not add free text boxes: the
  placeholders carry the template's fonts and places.
- python-pptx cannot copy a slide. Add a new one from the same layout and fill it.
- A new slide's text may be longer than the old: run `check.py` after every change.

## Without the builder

For a slide the outline cannot express, python-pptx directly. Start from the blank layout of a 16:9
deck and place boxes by the numbers (inches from the top-left; the slide is 13.33 wide, 7.5 high; keep
0.75 clear at the sides):

```python
from pptx import Presentation
from pptx.util import Inches, Pt

prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
slide = prs.slides.add_slide(prs.slide_layouts[6])               # 6 is Blank
box = slide.shapes.add_textbox(Inches(0.75), Inches(0.6), Inches(11.8), Inches(1.0))
box.text_frame.word_wrap = True
run = box.text_frame.paragraphs[0].add_run()
run.text = 'Cash is up four percent'
run.font.size, run.font.bold, run.font.name = Pt(32), True, 'Arial'
prs.save('/mnt/user-data/outputs/one.pptx')
```

(The default template's other layouts are drawn for a 4:3 slide: on a 16:9 one their placeholders sit to
the left. Use Blank and your own boxes, or keep the default 10 × 7.5 size.) From Node, `pptxgenjs` is
installed: `const pptx = new (require('pptxgenjs'))(); pptx.layout = 'LAYOUT_WIDE'; const s = pptx.addSlide();
s.addText('…', { x: 0.75, y: 0.6, w: 11.8, h: 1, fontSize: 32, bold: true }); pptx.writeFile({ fileName: '…' })`.
Either way, `check.py` afterwards.

## Before you hand it over

1. `check.py` lists no problems.
2. `extract-text deck.pptx` and read it through once as the audience would.
3. It is in `/mnt/user-data/outputs/`, and you called `present_files`.

Say what the deck is — how many slides, what each section covers — not how it looks.
