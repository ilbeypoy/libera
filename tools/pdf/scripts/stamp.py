#!/usr/bin/env python3
"""Write on the pages of a PDF: text, ticks, pictures. For forms that are only a picture
of a form, for signatures and dates, for a "DRAFT" across a page.

    python3 /mnt/skills/pdf/scripts/stamp.py find  form.pdf "Full name"       # where is this text?
    python3 /mnt/skills/pdf/scripts/stamp.py words form.pdf --page 1          # every word on a page, with its place
    python3 /mnt/skills/pdf/scripts/stamp.py write form.pdf out.pdf --marks marks.json

Places are in points (72 to the inch) from the BOTTOM-LEFT corner of the page, as PDF counts
them; `find` and `words` answer in the same terms: "rect": [left, bottom, right, top].
A page with no text in it (a scan) is read by OCR, so labels on a scanned form are found too.

marks.json is a list. Each mark names its page (1 is the first) and one thing to put there:

    {"page": 1, "after": "Full name", "text": "Ada Yılmaz"}          right of that label, on its line
    {"page": 1, "below": "Address", "text": "Line one\\nLine two"}    under that label
    {"page": 1, "x": 160, "y": 700, "text": "Ada", "size": 11}        at a place given outright
    {"page": 1, "after": "I agree", "check": true}                    a tick (or "x": …, "y": …)
    {"page": 2, "x": 360, "y": 90, "image": "signature.png", "width": 140}
    {"page": 1, "x": 120, "y": 400, "text": "DRAFT", "size": 90, "angle": 45, "gray": 0.8}

Optional with text: "size" (default 10), "bold": true, "gray" (0 black … 1 white), "angle",
"width" (wrap the text to this many points), "dx" / "dy" (nudge an `after`/`below` mark).
When a label occurs more than once on the page, "nth": 2 picks the second.
Every letter is drawn with DejaVu Sans, which has Turkish, Greek and Cyrillic letters.
"""
import argparse
import io
import json
import os
import subprocess
import sys
import tempfile

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def fonts():
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    if "Stamp" not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(TTFont("Stamp", FONT))
        pdfmetrics.registerFont(TTFont("Stamp-Bold", FONT_BOLD if os.path.exists(FONT_BOLD) else FONT))
    return "Stamp", "Stamp-Bold"


def page_words(pdf, number):
    """Words of one page as [{"text", "rect": [l, b, r, t]}], bottom-left origin. OCR when the page has no text."""
    import pdfplumber
    with pdfplumber.open(pdf) as doc:
        if number < 1 or number > len(doc.pages):
            raise SystemExit(f"stamp: the document has {len(doc.pages)} pages, there is no page {number}")
        page = doc.pages[number - 1]
        height = float(page.height)
        words = [{"text": w["text"], "rect": [round(w["x0"], 1), round(height - w["bottom"], 1),
                                              round(w["x1"], 1), round(height - w["top"], 1)]}
                 for w in page.extract_words(keep_blank_chars=False, use_text_flow=False)]
        if words:
            return words
    # a scan: draw the page and let tesseract say where each word is
    scale = 3.0  # 216 dots to the inch
    with tempfile.TemporaryDirectory(dir=".") as tmp:
        base = os.path.join(tmp, "p")
        subprocess.run(["pdftoppm", "-png", "-r", str(int(72 * scale)), "-f", str(number), "-l", str(number),
                        "-singlefile", pdf, base], check=True, capture_output=True)
        tsv = subprocess.run(["tesseract", base + ".png", "-", "tsv"], capture_output=True, text=True).stdout
    out = []
    for line in tsv.splitlines()[1:]:
        c = line.split("\t")
        if len(c) < 12 or not c[11].strip() or c[10] in ("-1", ""):
            continue
        left, top, w, h = (float(c[6]) / scale, float(c[7]) / scale, float(c[8]) / scale, float(c[9]) / scale)
        out.append({"text": c[11], "rect": [round(left, 1), round(height - top - h, 1), round(left + w, 1), round(height - top, 1)]})
    return out


def find(pdf, needle, pages=None):
    """Every place the text occurs: the words of a line that together spell it."""
    import pdfplumber
    with pdfplumber.open(pdf) as doc:
        count = len(doc.pages)
    want = needle.split()
    hits = []
    for number in (pages or range(1, count + 1)):
        words = page_words(pdf, number)
        for i in range(len(words) - len(want) + 1):
            got = [w["text"] for w in words[i:i + len(want)]]
            # a label often carries its colon: "Name:" is found by "Name"
            if all(g.strip(":.,;*").casefold() == w.strip(":.,;*").casefold() for g, w in zip(got, want)):
                rs = [w["rect"] for w in words[i:i + len(want)]]
                hits.append({"page": number, "text": " ".join(got),
                             "rect": [min(r[0] for r in rs), min(r[1] for r in rs), max(r[2] for r in rs), max(r[3] for r in rs)]})
    return hits


def wrap(text, font, size, width):
    from reportlab.pdfbase.pdfmetrics import stringWidth
    lines = []
    for para in str(text).split("\n"):
        if not width:
            lines.append(para)
            continue
        line = ""
        for word in para.split(" "):
            trial = (line + " " + word).strip()
            if line and stringWidth(trial, font, size) > width:
                lines.append(line)
                line = word
            else:
                line = trial
        lines.append(line)
    return lines


def draw_text(c, x, y, text, size=10, bold=False, gray=0, angle=0, width=None):
    regular, heavy = fonts()
    font = heavy if bold else regular
    c.saveState()
    c.setFillGray(gray)
    c.setFont(font, size)
    c.translate(x, y)
    if angle:
        c.rotate(angle)
    for i, line in enumerate(wrap(text, font, size, width)):
        c.drawString(0, -i * size * 1.25, line)
    c.restoreState()


def draw_check(c, l, b, r, t):
    """A tick inside the box [l, b, r, t]."""
    w, h = r - l, t - b
    c.saveState()
    c.setLineWidth(max(1.0, min(w, h) / 9))
    c.setLineCap(1)
    p = c.beginPath()
    p.moveTo(l + w * 0.2, b + h * 0.5)
    p.lineTo(l + w * 0.42, b + h * 0.25)
    p.lineTo(l + w * 0.8, b + h * 0.78)
    c.drawPath(p)
    c.restoreState()


def draw_dot(c, l, b, r, t):
    c.saveState()
    c.circle((l + r) / 2, (b + t) / 2, min(r - l, t - b) * 0.25, stroke=0, fill=1)
    c.restoreState()


def overlay(src, dest, painters):
    """`painters` is {page number: [function(canvas, page width, page height)]}: draw them over the pages."""
    from pypdf import PdfReader, PdfWriter
    from reportlab.pdfgen import canvas
    reader = PdfReader(src)
    writer = PdfWriter()
    writer.append(reader)
    for number, jobs in painters.items():
        if number < 1 or number > len(writer.pages):
            raise SystemExit(f"stamp: the document has {len(writer.pages)} pages, there is no page {number}")
        page = writer.pages[number - 1]
        box = page.mediabox
        w, h = float(box.width), float(box.height)
        buf = io.BytesIO()
        c = canvas.Canvas(buf, pagesize=(w, h))
        c.translate(-float(box.left), -float(box.bottom))
        for job in jobs:
            job(c, w, h)
        c.save()
        buf.seek(0)
        page.merge_page(PdfReader(buf).pages[0])
    return writer


def place(pdf, mark, cache):
    """Where a mark goes: (x, y) for text, and the label's rect when it hangs on one."""
    page = int(mark.get("page", 1))
    label = mark.get("after") or mark.get("below")
    if not label:
        if "x" not in mark or "y" not in mark:
            raise SystemExit(f"stamp: a mark needs a place: \"x\" and \"y\", or \"after\"/\"below\" a label: {json.dumps(mark, ensure_ascii=False)}")
        return float(mark["x"]), float(mark["y"]), None
    key = (page, label)
    if key not in cache:
        cache[key] = find(pdf, label, [page])
    hits = cache[key]
    nth = int(mark.get("nth", 1))
    if len(hits) < nth:
        raise SystemExit(f"stamp: {label!r} was not found on page {page}" + (f" {nth} times" if nth > 1 else "") +
                         ". Run `stamp.py words` on that page to see what is there.")
    l, b, r, t = hits[nth - 1]["rect"]
    size = float(mark.get("size", 10))
    if mark.get("after"):
        x, y = r + 6, b + max(0.0, (t - b - size) / 2) + size * 0.2
    else:
        x, y = l, b - size * 1.3
    return x + float(mark.get("dx", 0)), y + float(mark.get("dy", 0)), (l, b, r, t)


def write(src, dest, marks):
    from reportlab.lib.utils import ImageReader
    painters, cache = {}, {}
    for m in marks:
        page = int(m.get("page", 1))
        x, y, _ = place(src, m, cache)
        if m.get("check"):
            s = float(m.get("size", 10))
            job = lambda c, w, h, x=x, y=y, s=s: draw_check(c, x, y - s * 0.15, x + s, y + s * 0.85)
        elif m.get("image"):
            if not os.path.isfile(m["image"]):
                raise SystemExit(f"stamp: no such picture: {m['image']}")
            img = ImageReader(m["image"])
            iw, ih = img.getSize()
            width = float(m.get("width", iw))
            height = float(m.get("height", width * ih / iw))
            job = lambda c, w, h, x=x, y=y, img=img, width=width, height=height: c.drawImage(img, x, y, width, height, mask="auto")
        elif "text" in m:
            job = lambda c, w, h, x=x, y=y, m=m: draw_text(c, x, y, m["text"], float(m.get("size", 10)), bool(m.get("bold")),
                                                          float(m.get("gray", 0)), float(m.get("angle", 0)), m.get("width"))
        else:
            raise SystemExit(f"stamp: a mark needs \"text\", \"check\" or \"image\": {json.dumps(m, ensure_ascii=False)}")
        painters.setdefault(page, []).append(job)
    writer = overlay(src, dest, painters)
    with open(dest, "wb") as fh:
        writer.write(fh)
    return {"marks": len(marks), "pages": sorted(painters), "written": dest}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Write text, ticks and pictures on the pages of a PDF.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("find"); s.add_argument("pdf"); s.add_argument("text"); s.add_argument("--page", type=int)
    s = sub.add_parser("words"); s.add_argument("pdf"); s.add_argument("--page", type=int, default=1)
    s = sub.add_parser("write"); s.add_argument("pdf"); s.add_argument("output"); s.add_argument("--marks", required=True)
    a = ap.parse_args()
    if a.cmd == "find":
        print(json.dumps(find(a.pdf, a.text, [a.page] if a.page else None), ensure_ascii=False, indent=1))
    elif a.cmd == "words":
        print(json.dumps(page_words(a.pdf, a.page), ensure_ascii=False))
    else:
        try:
            marks = json.load(open(a.marks, encoding="utf8"))
        except (OSError, ValueError) as e:
            raise SystemExit(f"stamp: cannot read {a.marks}: {e}")
        if isinstance(marks, dict):
            marks = [marks]
        print(json.dumps(write(a.pdf, a.output, marks), ensure_ascii=False))
