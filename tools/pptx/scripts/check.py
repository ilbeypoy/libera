#!/usr/bin/env python3
"""Look for what goes wrong in a presentation before anyone sees it.

    python3 /mnt/skills/pptx/scripts/check.py deck.pptx

It cannot look at the slides, so it measures them:

  off the slide   a shape that reaches past an edge of the slide
  too much text   a text box whose text, at its font size, needs more room than the box has
  overlap         two text boxes lying on top of each other
  empty           a placeholder left with nothing in it (a blank title, a blank body)
  small text      text under 12 pt, which a room cannot read
  pages           the deck drawn by LibreOffice has a different number of pages than slides

Prints one JSON object: {"slides": N, "problems": [{"slide": 2, "what": "...", "shape": "...", "detail": "..."}]}.
The exit code is 1 when there are problems. "too much text" is an estimate from the font
size and the size of the box: treat it as a reason to shorten the text or enlarge the box.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile

from pptx import Presentation
from pptx.util import Emu

sys.path.insert(0, "/mnt/skills/kit")

EMU_PT = 12700


def font_points(shape, para):
    for run in para.runs:
        if run.font.size:
            return run.font.size.pt
    if para.font.size:
        return para.font.size.pt
    if shape.is_placeholder:
        t = str(shape.placeholder_format.type)
        return 40.0 if "TITLE" in t else 24.0 if "SUBTITLE" in t else 20.0
    return 18.0


def needed_height(shape):
    """Points of height the text needs at its font size, wrapping at the box width."""
    tf = shape.text_frame
    width = max(1.0, (shape.width - (tf.margin_left or 91440) - (tf.margin_right or 91440)) / EMU_PT)
    total, smallest = 0.0, None
    for para in tf.paragraphs:
        size = font_points(shape, para)
        text = "".join(r.text for r in para.runs)
        if text.strip():
            smallest = size if smallest is None else min(smallest, size)
        per_line = max(1, int(width / (size * 0.5)))          # an average letter is about half its height wide
        lines = max(1, -(-len(text) // per_line))
        total += lines * size * 1.2
    return total, smallest


def check(path, render=True):
    prs = Presentation(path)
    W, H = prs.slide_width, prs.slide_height
    problems = []

    def add(n, what, shape, detail):
        problems.append({"slide": n, "what": what, "shape": shape.name if shape is not None else None, "detail": detail})

    for n, slide in enumerate(prs.slides, 1):
        boxes = []
        for shape in slide.shapes:
            if shape.width is None or shape.left is None:
                continue
            l, t, r, b = shape.left, shape.top, shape.left + shape.width, shape.top + shape.height
            slack = 9144  # a hundredth of an inch
            if l < -slack or t < -slack or r > W + slack or b > H + slack:
                over = max(-l, -t, r - W, b - H)
                add(n, "off the slide", shape, f"reaches {Emu(over).inches:.2f} in past an edge")
            if not getattr(shape, "has_text_frame", False) or not shape.has_text_frame:
                continue
            text = shape.text_frame.text.strip()
            if shape.is_placeholder and not text:
                kind = str(shape.placeholder_format.type).split(".")[-1].split(" ")[0].lower()
                if kind not in ("slide_number", "date", "footer"):
                    add(n, "empty", shape, f"the {kind} placeholder has no text: fill it or delete it")
                continue
            if not text:
                continue
            need, smallest = needed_height(shape)
            tf = shape.text_frame
            room = (shape.height - (tf.margin_top or 45720) - (tf.margin_bottom or 45720)) / EMU_PT
            shrinks = tf.auto_size is not None and "TEXT_TO_FIT_SHAPE" in str(tf.auto_size)
            if room > 0 and need > room * 1.15 and not shrinks:
                add(n, "too much text", shape, f"needs about {need:.0f} pt of height, the box has {room:.0f} pt")
            if smallest is not None and smallest < 12 and shape.name not in ('Footer', 'Slide number', 'Byline'):
                add(n, "small text", shape, f"{smallest:g} pt")
            boxes.append((shape, l, t, r, b))
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, al, at, ar, ab = boxes[i]
                c, cl, ct, cr, cb = boxes[j]
                w, h = min(ar, cr) - max(al, cl), min(ab, cb) - max(at, ct)
                if w > 0 and h > 0:
                    smaller = min((ar - al) * (ab - at), (cr - cl) * (cb - ct)) or 1
                    if w * h / smaller > 0.2:
                        add(n, "overlap", a, f'lies over "{c.name}"')
    result = {"slides": len(prs.slides), "problems": problems}
    if render:
        try:
            from convert import convert
            out = tempfile.mkdtemp(prefix="deck-", dir=os.path.dirname(os.path.abspath(path)) or ".")
            pdf = convert(path, "pdf", out)
            info = subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout
            pages = int([l.split()[1] for l in info.splitlines() if l.startswith("Pages:")][0])
            result["pages"] = pages
            if pages != len(prs.slides):
                problems.append({"slide": None, "what": "pages", "shape": None,
                                 "detail": f"{len(prs.slides)} slides were drawn as {pages} pages"})
            subprocess.run(["rm", "-rf", out])
        except SystemExit as e:
            result["render"] = str(e)
    return result


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Measure a presentation for layout problems.")
    ap.add_argument("deck")
    ap.add_argument("--no-render", action="store_true", help="skip drawing it with LibreOffice (faster)")
    a = ap.parse_args()
    r = check(a.deck, render=not a.no_render)
    print(json.dumps(r, ensure_ascii=False, indent=1))
    sys.exit(1 if r["problems"] else 0)
