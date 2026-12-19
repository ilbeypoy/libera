#!/usr/bin/env python3
"""Build a presentation from a Markdown outline, in the house look, laid out so nothing overflows.

    python3 /mnt/skills/pptx/scripts/build-deck.py deck.md /mnt/user-data/outputs/deck.pptx

You cannot see a slide, so do not place boxes by hand: write WHAT each slide says and let this
set it out. It picks the type size from how much there is, puts a picture beside or under the
text, and carries a list or a table that is too long onto a following slide.

deck.md:

    ---
    title: October review
    subtitle: What changed and what is next
    author: Libera
    date: 5 October 2026
    theme: light                # or dark
    ---

    ## Three things
    - Cash is up
      - four percent on the month
    - Two positions were **closed**
    - Nothing was added
    > Say the cash number out loud.

    ## Value by holding
    ![Value by holding](value.png)

    ## Holdings
    | Symbol | Shares | Value |
    |---|---:|---:|
    | AMD | 10 | 1,625 |
    | PAYX | 4 | 472 |

    ## Where this leaves us
    A slide may also be a sentence or two of plain text, set large.

Each `## heading` starts a slide. Under it: a list (`-`, two spaces deeper for a second level),
a picture, a table, plain text, or a list AND a picture (they are set side by side). A line
starting with `>` is a speaker note: it is kept with the slide and not shown on it.
`# A heading with one hash` makes a section slide that carries only those words.
In text, **bold**, *italic* and [a link](https://…) work.
"""
import re
import sys

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.util import Inches, Pt

W, H = 13.333, 7.5                 # a 16:9 slide, in inches
LEFT, RIGHT, TOP = 0.75, 0.75, 0.6
TITLE_H = 1.0
BODY_TOP = TOP + TITLE_H + 0.25
BODY_H = H - BODY_TOP - 0.85
FONT = 'Arial'

THEMES = {
    'light': {'bg': 'FFFFFF', 'fg': '111111', 'soft': '666666', 'line': 'D0D0D0', 'band': 'F3F3F3'},
    'dark': {'bg': '0B0B0C', 'fg': 'F2F2F2', 'soft': '9A9A9A', 'line': '333333', 'band': '18181A'},
}


def rgb(hex6):
    return RGBColor.from_string(hex6)


# ── reading the outline ────────────────────────────────────────────────────
def parse(text):
    meta = {}
    m = re.match(r'^---\n(.*?)\n---\n', text, re.S)
    if m:
        for line in m.group(1).splitlines():
            key, sep, value = line.partition(':')
            if sep:
                meta[key.strip().lower()] = value.split('#')[0].strip().strip('"\'')
        text = text[m.end():]
    slides, cur = [], None
    for raw in text.splitlines():
        line = raw.rstrip()
        if line.startswith('## '):
            cur = {'title': line[3:].strip(), 'bullets': [], 'text': [], 'image': None, 'table': [], 'notes': []}
            slides.append(cur)
        elif line.startswith('# '):
            slides.append({'section': line[2:].strip(), 'notes': []})
            cur = None
        elif cur is None:
            continue
        elif line.startswith('>'):
            cur['notes'].append(line.lstrip('> ').strip())
        elif re.match(r'^\s*[-*] ', line):
            indent = len(line) - len(line.lstrip(' '))
            cur['bullets'].append((1 if indent >= 2 else 0, re.sub(r'^\s*[-*] ', '', line)))
        elif re.match(r'^!\[[^\]]*\]\(([^)]+)\)', line.strip()):
            m2 = re.match(r'^!\[([^\]]*)\]\(([^)]+)\)', line.strip())
            cur['image'] = (m2.group(2), m2.group(1))
        elif line.strip().startswith('|'):
            cells = [c.strip() for c in line.strip().strip('|').split('|')]
            if all(re.fullmatch(r':?-{2,}:?', c) for c in cells):
                cur['align'] = ['r' if c.endswith(':') and not c.startswith(':') else 'c' if c.startswith(':') and c.endswith(':') else 'l' for c in cells]
            else:
                cur['table'].append(cells)
        elif line.strip():
            cur['text'].append(line.strip())
    return meta, slides


INLINE = re.compile(r'(\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))')


def plain(text):
    return re.sub(r'\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\([^)]+\)', lambda m: m.group(1) or m.group(2) or m.group(3), text)


def write_inline(paragraph, text, size, color, bold=False):
    """Text with **bold**, *italic* and [links](…) as runs of one paragraph."""
    for piece in INLINE.split(text):
        if not piece:
            continue
        run = paragraph.add_run()
        link = re.fullmatch(r'\[([^\]]+)\]\(([^)]+)\)', piece)
        if piece.startswith('**') and piece.endswith('**'):
            run.text, run.font.bold = piece[2:-2], True
        elif piece.startswith('*') and piece.endswith('*') and len(piece) > 2:
            run.text, run.font.italic = piece[1:-1], True
        elif link:
            run.text = link.group(1)
            run.hyperlink.address = link.group(2)
        else:
            run.text = piece
        if bold:
            run.font.bold = True
        run.font.size, run.font.name = Pt(size), FONT
        if not link:
            run.font.color.rgb = rgb(color)


# ── how much room text takes ───────────────────────────────────────────────
def lines_needed(text, size, width_in):
    per_line = max(8, int(width_in * 72 / (size * 0.52)))
    return max(1, -(-len(plain(text)) // per_line))


def bullets_height(bullets, size, width_in):
    total = 0.0
    for level, text in bullets:
        s = size if level == 0 else size - 3
        total += lines_needed(text, s, width_in - 0.35 * (level + 1)) * s * 1.25 / 72 + (0.12 if level == 0 else 0.05)
    return total


def fit_bullets(bullets, width_in, height_in):
    """The largest type size at which the list fits; and the list cut into slides when even the smallest does not."""
    for size in (24, 22, 20, 18, 16, 15, 14):
        if bullets_height(bullets, size, width_in) <= height_in:
            return size, [bullets]
    size, parts, cur = 16, [], []
    for b in bullets:
        if cur and b[0] == 0 and bullets_height(cur + [b], size, width_in) > height_in:
            parts.append(cur)
            cur = []
        cur.append(b)
    if cur:
        parts.append(cur)
    return size, parts


# ── drawing ────────────────────────────────────────────────────────────────
class Deck:
    def __init__(self, meta):
        self.t = THEMES.get((meta.get('theme') or 'light').lower(), THEMES['light'])
        self.meta = meta
        self.prs = Presentation()
        self.prs.slide_width, self.prs.slide_height = Inches(W), Inches(H)
        self.count = 0

    def blank(self, notes=()):
        slide = self.prs.slides.add_slide(self.prs.slide_layouts[6])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = rgb(self.t['bg'])
        self.count += 1
        if notes:
            slide.notes_slide.notes_text_frame.text = '\n'.join(notes)
        return slide

    def box(self, slide, x, y, w, h, name):
        shape = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
        shape.name = name
        tf = shape.text_frame
        tf.word_wrap = True
        tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
        return shape, tf

    def furniture(self, slide, number):
        """The deck's name and the slide's number, small, at the foot. Drawn last, so a reader of the file meets the slide's own words first."""
        _, tf = self.box(slide, LEFT, H - 0.55, W - LEFT - RIGHT - 1.0, 0.3, 'Footer')
        write_inline(tf.paragraphs[0], plain(self.meta.get('title', '')), 10, self.t['soft'])
        _, tf = self.box(slide, W - RIGHT - 1.0, H - 0.55, 1.0, 0.3, 'Slide number')
        tf.paragraphs[0].alignment = PP_ALIGN.RIGHT
        write_inline(tf.paragraphs[0], str(number), 10, self.t['soft'])

    def heading(self, slide, title):
        size = 32 if len(plain(title)) <= 44 else 28 if len(plain(title)) <= 70 else 24
        shape, tf = self.box(slide, LEFT, TOP, W - LEFT - RIGHT, TITLE_H, 'Title')
        tf.vertical_anchor = MSO_ANCHOR.BOTTOM
        write_inline(tf.paragraphs[0], title, size, self.t['fg'], bold=True)
        rule = slide.shapes.add_connector(1, Inches(LEFT), Inches(TOP + TITLE_H + 0.1), Inches(W - RIGHT), Inches(TOP + TITLE_H + 0.1))
        rule.name = 'Rule'
        rule.line.color.rgb = rgb(self.t['line'])
        rule.line.width = Pt(0.75)

    def title_slide(self):
        m = self.meta
        slide = self.blank()
        _, tf = self.box(slide, LEFT, 2.3, W - LEFT - RIGHT, 1.6, 'Title')
        tf.vertical_anchor = MSO_ANCHOR.BOTTOM
        title = m.get('title', 'Untitled')
        write_inline(tf.paragraphs[0], title, 46 if len(title) <= 34 else 38 if len(title) <= 60 else 30, self.t['fg'], bold=True)
        if m.get('subtitle'):
            _, tf = self.box(slide, LEFT, 4.1, W - LEFT - RIGHT, 0.9, 'Subtitle')
            write_inline(tf.paragraphs[0], m['subtitle'], 22, self.t['soft'])
        by = ' · '.join(x for x in (m.get('author'), m.get('date')) if x)
        if by:
            _, tf = self.box(slide, LEFT, H - 1.1, W - LEFT - RIGHT, 0.4, 'Byline')
            write_inline(tf.paragraphs[0], by, 13, self.t['soft'])

    def section_slide(self, words, notes):
        slide = self.blank(notes)
        _, tf = self.box(slide, LEFT, 2.6, W - LEFT - RIGHT, 2.0, 'Section')
        tf.vertical_anchor = MSO_ANCHOR.MIDDLE
        write_inline(tf.paragraphs[0], words, 40 if len(words) <= 40 else 32, self.t['fg'], bold=True)
        self.furniture(slide, self.count)

    def bullets(self, slide, bullets, x, w, size):
        _, tf = self.box(slide, x, BODY_TOP, w, BODY_H, 'Text')
        for i, (level, text) in enumerate(bullets):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.space_after = Pt(8 if level == 0 else 3)
            s = size if level == 0 else size - 3
            lead = p.add_run()
            lead.text = ('— ' if level == 0 else '      · ')
            lead.font.size, lead.font.name = Pt(s), FONT
            lead.font.color.rgb = rgb(self.t['soft'])
            write_inline(p, text, s, self.t['fg'] if level == 0 else self.t['soft'])

    def picture(self, slide, path, x, w):
        from PIL import Image
        try:
            iw, ih = Image.open(path).size
        except Exception as e:
            raise SystemExit(f'build-deck: cannot open the picture {path}: {e}')
        scale = min(w / iw, BODY_H / ih)
        pw, ph = iw * scale, ih * scale
        pic = slide.shapes.add_picture(path, Inches(x + (w - pw) / 2), Inches(BODY_TOP + (BODY_H - ph) / 2), Inches(pw), Inches(ph))
        pic.name = 'Picture'

    def table(self, slide, rows, align):
        cols = max(len(r) for r in rows)
        size = 16 if len(rows) <= 7 else 14 if len(rows) <= 10 else 12
        row_h = size * 2.0 / 72
        width = W - LEFT - RIGHT
        frame = slide.shapes.add_table(len(rows), cols, Inches(LEFT), Inches(BODY_TOP), Inches(width), Inches(row_h * len(rows)))
        frame.name = 'Table'
        table = frame.table
        for r, cells in enumerate(rows):
            table.rows[r].height = Inches(row_h)
            for c in range(cols):
                cell = table.cell(r, c)
                cell.fill.solid()
                cell.fill.fore_color.rgb = rgb(self.t['band'] if r == 0 else self.t['bg'])
                cell.margin_left = cell.margin_right = Inches(0.12)
                cell.vertical_anchor = MSO_ANCHOR.MIDDLE
                p = cell.text_frame.paragraphs[0]
                how = align[c] if c < len(align) else 'l'
                p.alignment = PP_ALIGN.RIGHT if how == 'r' else PP_ALIGN.CENTER if how == 'c' else PP_ALIGN.LEFT
                write_inline(p, cells[c] if c < len(cells) else '', size, self.t['fg'], bold=(r == 0))

    def content_slide(self, s):
        title, notes = s['title'], s['notes']
        full = W - LEFT - RIGHT
        made = []

        def new(suffix=''):
            slide = self.blank(notes if not made else ())
            self.heading(slide, title + suffix)
            made.append((slide, self.count))
            return slide

        if s['table']:
            head, body = s['table'][0], s['table'][1:]
            per = 11
            chunks = [body[i:i + per] for i in range(0, len(body), per)] or [[]]
            for i, chunk in enumerate(chunks):
                self.table(new(' (continued)' if i else ''), [head] + chunk, s.get('align', []))
        if s['bullets'] or s['text']:
            items = s['bullets'] or [(0, ' '.join(s['text']))]
            beside = bool(s['image']) and not s['table']
            w = full * 0.47 if beside else full
            size, parts = fit_bullets(items, w, BODY_H)
            if not s['bullets']:                       # plain text: set large, no lead mark
                for size in (28, 24, 22, 20, 18, 16):
                    if lines_needed(items[0][1], size, w) * size * 1.3 / 72 <= BODY_H:
                        break
            for i, part in enumerate(parts):
                slide = new(' (continued)' if i or s['table'] else '')
                if s['bullets']:
                    self.bullets(slide, part, LEFT, w, size)
                else:
                    _, tf = self.box(slide, LEFT, BODY_TOP, w, BODY_H, 'Text')
                    write_inline(tf.paragraphs[0], part[0][1], size, self.t['fg'])
                if beside and i == 0:
                    self.picture(slide, s['image'][0], LEFT + full * 0.53, full * 0.47)
        elif s['image'] and not s['table']:
            self.picture(new(), s['image'][0], LEFT, full)
        if s['image'] and s['table']:
            self.picture(new(' (continued)'), s['image'][0], LEFT, full)
        if not made:
            new()
        for slide, number in made:
            self.furniture(slide, number)


def build(src, dest):
    meta, slides = parse(open(src, encoding='utf8').read())
    if not slides:
        raise SystemExit('build-deck: the outline has no slides: start each with "## A title"')
    deck = Deck(meta)
    deck.title_slide()
    for s in slides:
        if 'section' in s:
            deck.section_slide(s['section'], s['notes'])
        else:
            deck.content_slide(s)
    deck.prs.save(dest)
    return deck.count


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('usage: build-deck.py deck.md out.pptx')
    n = build(sys.argv[1], sys.argv[2])
    print(f'{{"slides": {n}, "written": "{sys.argv[2]}"}}')
