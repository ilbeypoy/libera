#!/usr/bin/env python3
"""What is in a presentation, slide by slide, with the names and numbers needed to edit it.

    python3 /mnt/skills/pptx/scripts/outline.py deck.pptx            # a readable listing
    python3 /mnt/skills/pptx/scripts/outline.py deck.pptx --json     # the same as JSON
    python3 /mnt/skills/pptx/scripts/outline.py deck.pptx --layouts  # the layouts a new slide can use

For every slide: its layout, and every shape on it with its index (`slide.shapes[i]`), its
name, what it is, where it sits (inches from the top-left corner: left, top, width, height)
and the start of its text. Placeholders also show their `idx`, the number python-pptx finds
them by: `slide.placeholders[idx]`.
"""
import argparse
import json
import sys

from pptx import Presentation
from pptx.util import Emu


def inches(v):
    return round(Emu(v or 0).inches, 2)


def kind(shape):
    if shape.is_placeholder:
        return "placeholder:" + str(shape.placeholder_format.type).split(".")[-1].split(" ")[0].lower()
    if shape.shape_type is None:
        return "shape"
    return str(shape.shape_type).split(".")[-1].split(" ")[0].lower()


def text(shape):
    if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
        return shape.text_frame.text
    if getattr(shape, "has_table", False) and shape.has_table:
        return " | ".join(c.text for c in shape.table.rows[0].cells)
    return ""


def describe(shape, i):
    d = {"i": i, "name": shape.name, "kind": kind(shape),
         "box": [inches(shape.left), inches(shape.top), inches(shape.width), inches(shape.height)]}
    if shape.is_placeholder:
        d["idx"] = shape.placeholder_format.idx
    t = text(shape)
    if t:
        d["text"] = t
    if getattr(shape, "has_table", False) and shape.has_table:
        d["table"] = [len(shape.table.rows), len(shape.table.columns)]
    if getattr(shape, "has_chart", False) and shape.has_chart:
        d["chart"] = str(shape.chart.chart_type).split(".")[-1].split(" ")[0].lower()
    return d


def outline(path):
    prs = Presentation(path)
    slides = []
    for n, slide in enumerate(prs.slides, 1):
        notes = slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else ""
        # a deck built from an outline keeps its heading in a box named Title (or Section)
        named = next((s.text_frame.text for s in slide.shapes if s.name in ("Title", "Section") and s.has_text_frame), None)
        slides.append({"slide": n, "layout": slide.slide_layout.name,
                       "title": slide.shapes.title.text if slide.shapes.title is not None else named,
                       "shapes": [describe(s, i) for i, s in enumerate(slide.shapes)],
                       **({"notes": notes} if notes else {})})
    layouts = [{"i": i, "name": l.name,
                "placeholders": [{"idx": p.placeholder_format.idx, "name": p.name,
                                  "type": str(p.placeholder_format.type).split(".")[-1].split(" ")[0].lower()}
                                 for p in l.placeholders]}
               for i, l in enumerate(prs.slide_layouts)]
    return {"size": [inches(prs.slide_width), inches(prs.slide_height)], "slides": slides, "layouts": layouts}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="List what is in a presentation.")
    ap.add_argument("deck")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--layouts", action="store_true")
    a = ap.parse_args()
    o = outline(a.deck)
    if a.json:
        print(json.dumps(o, ensure_ascii=False, indent=1))
        sys.exit()
    print(f"{len(o['slides'])} slides, {o['size'][0]} x {o['size'][1]} in")
    if a.layouts:
        for l in o["layouts"]:
            print(f"layout {l['i']}: {l['name']}")
            for p in l["placeholders"]:
                print(f"    idx {p['idx']:<3} {p['type']:<14} {p['name']}")
        sys.exit()
    for s in o["slides"]:
        print(f"\nslide {s['slide']}  [{s['layout']}]  {s['title'] or '(no title)'}")
        for sh in s["shapes"]:
            first = (sh.get("text") or "").replace("\n", " / ")
            first = first[:70] + ("…" if len(first) > 70 else "")
            idx = f" idx {sh['idx']}" if "idx" in sh else ""
            print(f"  [{sh['i']}] {sh['kind']}{idx}  \"{sh['name']}\"  at {sh['box'][0]},{sh['box'][1]}  size {sh['box'][2]} x {sh['box'][3]}  {first}")
        if s.get("notes"):
            print(f"  notes: {s['notes'][:80]}")
