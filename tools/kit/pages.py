#!/usr/bin/env python3
"""Draw a document's pages as pictures, and say how many pages it has.

    python3 /mnt/skills/kit/pages.py deck.pptx                 # every slide: page-1.png, page-2.png …
    python3 /mnt/skills/kit/pages.py report.docx --pages 1-3   # some pages
    python3 /mnt/skills/kit/pages.py deck.pptx --sheet         # also sheet.png: all of them on one picture

Works on pdf, docx, pptx, xlsx and anything else LibreOffice opens (those are turned
into a PDF first). Pictures go to ./pages (or --out). Prints one JSON object:
{"pdf": …, "pages": N, "images": [...], "sheet": … }.
"""
import argparse
import glob
import json
import math
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from convert import convert  # noqa: E402


def page_count(pdf):
    out = subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout
    m = re.search(r"^Pages:\s+(\d+)", out, re.M)
    if not m:
        raise SystemExit(f"pages: cannot read {pdf}")
    return int(m.group(1))


def ranges(spec, last):
    """'1-3,7' -> [(1, 3), (7, 7)], clipped to the document."""
    got = []
    for part in spec.split(","):
        a, _, b = part.strip().partition("-")
        lo = int(a or 1)
        hi = int(b) if b else (last if "-" in part else lo)
        if lo <= last:
            got.append((max(1, lo), min(last, hi)))
    return got


def contact_sheet(images, dest, columns=4, width=420):
    from PIL import Image, ImageDraw
    thumbs = []
    for path in images:
        im = Image.open(path).convert("RGB")
        im.thumbnail((width, width * 2))
        thumbs.append(im)
    if not thumbs:
        return None
    columns = min(columns, len(thumbs))
    cell_h = max(t.height for t in thumbs) + 30
    rows = math.ceil(len(thumbs) / columns)
    sheet = Image.new("RGB", (columns * (width + 20) + 20, rows * cell_h + 20), "white")
    draw = ImageDraw.Draw(sheet)
    for i, t in enumerate(thumbs):
        x = 20 + (i % columns) * (width + 20)
        y = 20 + (i // columns) * cell_h
        sheet.paste(t, (x, y + 22))
        draw.rectangle([x, y + 22, x + t.width - 1, y + 22 + t.height - 1], outline="#999999")
        draw.text((x, y + 4), os.path.splitext(os.path.basename(images[i]))[0], fill="black")
    sheet.save(dest)
    return dest


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Draw a document's pages as PNG pictures.")
    ap.add_argument("input")
    ap.add_argument("--out", default="pages")
    ap.add_argument("--pages", help='e.g. "1-3,7" (default: all)')
    ap.add_argument("--dpi", type=int, default=80)
    ap.add_argument("--sheet", action="store_true", help="also make one picture with every page on it")
    a = ap.parse_args()

    os.makedirs(a.out, exist_ok=True)
    pdf = a.input if a.input.lower().endswith(".pdf") else convert(a.input, "pdf", a.out)
    n = page_count(pdf)
    for old in glob.glob(os.path.join(a.out, "page-*.png")):
        os.remove(old)
    for lo, hi in (ranges(a.pages, n) if a.pages else [(1, n)]):
        subprocess.run(["pdftoppm", "-png", "-r", str(a.dpi), "-f", str(lo), "-l", str(hi),
                        pdf, os.path.join(a.out, "page")], check=True)
    # pdftoppm pads the number (page-01.png); give them plain numbers and sort by them
    images = []
    for path in glob.glob(os.path.join(a.out, "page-*.png")):
        num = int(re.search(r"page-0*(\d+)\.png$", path).group(1))
        plain = os.path.join(a.out, f"page-{num}.png")
        if plain != path:
            os.replace(path, plain)
        images.append((num, plain))
    images = [p for _, p in sorted(images)]
    result = {"pdf": pdf, "pages": n, "images": images}
    if a.sheet:
        result["sheet"] = contact_sheet(images, os.path.join(a.out, "sheet.png"))
    print(json.dumps(result))
