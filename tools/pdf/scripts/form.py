#!/usr/bin/env python3
"""Fill in a PDF form.

    python3 /mnt/skills/pdf/scripts/form.py fields application.pdf
    python3 /mnt/skills/pdf/scripts/form.py fill   application.pdf filled.pdf --values values.json
    python3 /mnt/skills/pdf/scripts/form.py fill   application.pdf filled.pdf --set "Full name=Ada Yılmaz" --set "Agree=yes"
    python3 /mnt/skills/pdf/scripts/form.py fill   application.pdf filled.pdf --values values.json --flatten

`fields` prints every field the form has, as JSON: its name, what it is (text, checkbox,
radio, choice, signature), what it holds now, the page it is on, where on the page
(`rect`: left, bottom, right, top in points from the bottom-left corner), and for a
checkbox, a radio group or a list, the values it accepts (`options`).

`fill` writes the values. `values.json` is {"field name": value}. For a checkbox give
true/false (or "yes"/"no"); for a radio group or a list give one of its `options`.
A name that is not in the form, or a value a field does not accept, stops the run with a
message that says which.

Without `--flatten` the form stays a form: the person who opens it can still change the
answers. With `--flatten` the answers are drawn onto the pages and the fields are removed,
so nothing can be changed; this is also the form to use when letters such as ğ, ş, ı, İ
must look right in every viewer, because the answers are then drawn here with a font that
has them.

No fields at all means the PDF is a picture of a form, not a form: write on it with
stamp.py instead.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from pypdf import PdfReader, PdfWriter  # noqa: E402
from pypdf.generic import NameObject  # noqa: E402

YES = {"yes", "true", "on", "x", "1", "evet"}
MULTILINE = 1 << 12


def inherited(node, key):
    """A field's properties may sit on it or on any of its parents: the nearest one counts."""
    while node is not None:
        if key in node:
            return node[key]
        node = node["/Parent"].get_object() if "/Parent" in node else None
    return None


def kind(f):
    ft = inherited(f, "/FT")
    flags = int(inherited(f, "/Ff") or 0)
    if ft == "/Tx":
        return "text"
    if ft == "/Sig":
        return "signature"
    if ft == "/Ch":
        return "choice"
    if ft == "/Btn":
        if flags & (1 << 16):
            return "button"
        return "radio" if flags & (1 << 15) else "checkbox"
    return "unknown"


def choice_pair(o):
    """An entry of a list is its value, or a pair [value, what the reader is shown]."""
    o = o.get_object() if hasattr(o, "get_object") else o
    return (str(o[0]), str(o[1])) if isinstance(o, list) else (str(o), str(o))


def on_state(widget):
    """The name a checkbox or radio button answers to when it is ticked."""
    ap = widget.get("/AP")
    normal = ap.get("/N") if ap is not None else None
    names = [k for k in (normal.keys() if normal is not None else []) if k != "/Off"]
    return names[0].lstrip("/") if names else None


def full_name(widget):
    """A field's name is every part from the top of its tree down, joined by dots."""
    parts, node = [], widget
    while node is not None:
        if "/T" in node:
            parts.append(str(node["/T"]))
        node = node["/Parent"].get_object() if "/Parent" in node else None
    return ".".join(reversed(parts))


def fields(reader):
    """One entry per field. `widgets` are the places it is drawn (a radio group has one per button)."""
    out, seen = [], {}
    for pno, page in enumerate(reader.pages, 1):
        for ref in page.get("/Annots") or []:
            w = ref.get_object()
            if w.get("/Subtype") != "/Widget":
                continue
            name = full_name(w)
            k = kind(w)
            rect = [round(float(x), 1) for x in w.get("/Rect", [0, 0, 0, 0])]
            place = {"page": pno, "rect": rect}
            if k in ("checkbox", "radio"):
                place["on"] = on_state(w)
            if name in seen:
                seen[name]["widgets"].append(place)
                continue
            e = {"name": name, "type": k, "page": pno, "rect": rect, "widgets": [place]}
            v = inherited(w, "/V")
            if v is not None:
                e["value"] = str(v).lstrip("/") if k in ("checkbox", "radio") else str(v)
            if k == "choice":
                pairs = [choice_pair(o) for o in (inherited(w, "/Opt") or [])]
                e["options"] = [value for value, _ in pairs]
                if any(value != shown for value, shown in pairs):
                    e["shown"] = dict(pairs)
            if k == "text" and int(inherited(w, "/Ff") or 0) & MULTILINE:
                e["lines"] = "many"
            if inherited(w, "/TU") is not None:
                e["label"] = str(inherited(w, "/TU"))
            if inherited(w, "/MaxLen") is not None:
                e["max"] = int(inherited(w, "/MaxLen"))
            seen[name] = e
            out.append(e)
    for e in out:
        if e["type"] in ("checkbox", "radio"):
            e["options"] = sorted({w["on"] for w in e["widgets"] if w.get("on")})
    return out


def public(e):
    """What `fields` prints: the widgets folded into the entry."""
    d = {k: v for k, v in e.items() if k != "widgets"}
    if len(e["widgets"]) > 1:
        d["places"] = [{k: v for k, v in w.items() if v is not None} for w in e["widgets"]]
    return d


def settle(known, values):
    """Check every value against its field; return {name: the value as the form stores it}."""
    wrong = [n for n in values if n not in known]
    if wrong:
        raise SystemExit("form: no such field: " + ", ".join(repr(n) for n in wrong) + ". Run `form.py fields` for the names.")
    ready = {}
    for name, v in values.items():
        f = known[name]
        if f["type"] == "checkbox":
            on = v if isinstance(v, bool) else str(v).strip().lower() in YES or str(v) in f.get("options", [])
            ready[name] = (f["options"][0] if f.get("options") else "Yes") if on else "Off"
        elif f["type"] == "radio":
            if str(v) not in f.get("options", []):
                raise SystemExit(f"form: {name!r} takes one of {f.get('options')}, not {v!r}")
            ready[name] = str(v)
        elif f["type"] == "choice":
            by_shown = {shown: value for value, shown in f.get("shown", {}).items()}
            v = by_shown.get(str(v), str(v))  # what the reader is shown is accepted as well
            if f.get("options") and v not in f["options"]:
                raise SystemExit(f"form: {name!r} takes one of {f['options']}, not {v!r}")
            ready[name] = v
        elif f["type"] in ("signature", "button"):
            raise SystemExit(f"form: {name!r} is a {f['type']} field; it cannot be filled with text")
        else:
            if "max" in f and len(str(v)) > f["max"]:
                raise SystemExit(f"form: {name!r} holds at most {f['max']} characters")
            ready[name] = str(v)
    return ready


def draw_answers(src, known, answers):
    """Draw every answer where its field is, then take the fields away."""
    from reportlab.pdfbase.pdfmetrics import stringWidth
    import stamp
    regular, _ = stamp.fonts()
    painters = {}
    for name, f in known.items():
        v = answers.get(name, f.get("value"))
        if v in (None, "", "Off"):
            continue
        for w in f["widgets"]:
            l, b, r, t = w["rect"]
            if f["type"] == "checkbox":
                job = lambda c, pw, ph, box=(l, b, r, t): stamp.draw_check(c, *box)
            elif f["type"] == "radio":
                if w.get("on") != v:
                    continue
                job = lambda c, pw, ph, box=(l, b, r, t): stamp.draw_dot(c, *box)
            elif f["type"] in ("text", "choice"):
                text = f.get("shown", {}).get(v, v) if f["type"] == "choice" else v
                if f.get("lines") == "many":
                    size = 10.0
                    job = lambda c, pw, ph, l=l, t=t, r=r, text=text, size=size: stamp.draw_text(
                        c, l + 3, t - size - 2, text, size, width=r - l - 6)
                else:
                    size = max(6.0, min(11.0, (t - b) - 5))
                    while size > 6 and stringWidth(text, regular, size) > (r - l - 6):
                        size -= 0.5
                    job = lambda c, pw, ph, l=l, b=b, t=t, text=text, size=size: stamp.draw_text(
                        c, l + 3, b + ((t - b) - size) / 2 + size * 0.22, text, size)
            else:
                continue
            painters.setdefault(w["page"], []).append(job)
    writer = stamp.overlay(src, None, painters)
    writer.remove_annotations(subtypes="/Widget")
    if "/AcroForm" in writer._root_object:
        del writer._root_object[NameObject("/AcroForm")]
    return writer


def fill(src, dest, values, flatten):
    reader = PdfReader(src)
    known = {f["name"]: f for f in fields(reader)}
    if not known:
        raise SystemExit("form: this PDF has no fields. It is a picture of a form: use stamp.py to write on it.")
    ready = settle(known, values)
    if flatten:
        writer = draw_answers(src, known, ready)
    else:
        writer = PdfWriter()
        writer.append(reader)
        written = {n: v for n, v in ready.items() if known[n]["type"] in ("text", "choice")}
        for page in writer.pages:
            if "/Annots" not in page:
                continue
            if written:
                writer.update_page_form_field_values(page, written, auto_regenerate=False)
            # ticks and radio buttons: the field holds the chosen name, each button shows on or off
            for ref in page["/Annots"]:
                w = ref.get_object()
                name = full_name(w) if w.get("/Subtype") == "/Widget" else None
                if name not in ready or known[name]["type"] not in ("checkbox", "radio"):
                    continue
                chosen = ready[name]
                holder = w
                while "/T" not in holder and "/Parent" in holder:
                    holder = holder["/Parent"].get_object()
                holder[NameObject("/V")] = NameObject("/" + chosen)
                w[NameObject("/AS")] = NameObject("/" + chosen if chosen != "Off" and on_state(w) == chosen else "/Off")
        writer.set_need_appearances_writer(True)  # a viewer redraws the fields from their values
    with open(dest, "wb") as fh:
        writer.write(fh)
    return {"filled": len(ready), "flattened": bool(flatten), "written": dest}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="List and fill the fields of a PDF form.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("fields"); s.add_argument("pdf")
    s = sub.add_parser("fill"); s.add_argument("pdf"); s.add_argument("output")
    s.add_argument("--values", help='a JSON file: {"field name": value}')
    s.add_argument("--set", action="append", default=[], metavar="NAME=VALUE")
    s.add_argument("--flatten", action="store_true")
    a = ap.parse_args()
    if a.cmd == "fields":
        got = [public(e) for e in fields(PdfReader(a.pdf))]
        print(json.dumps(got, ensure_ascii=False, indent=1))
        if not got:
            print("form: no fields. This PDF is a picture of a form: use stamp.py to write on it.", file=sys.stderr)
    else:
        try:
            values = json.load(open(a.values, encoding="utf8")) if a.values else {}
        except (OSError, ValueError) as e:
            raise SystemExit(f"form: cannot read {a.values}: {e}")
        if not isinstance(values, dict):
            raise SystemExit('form: the values file must be one JSON object: {"field name": value}')
        for pair in a.set:
            name, eq, v = pair.partition("=")
            if not eq:
                raise SystemExit(f"form: --set wants NAME=VALUE, got {pair!r}")
            values[name] = v
        if not values:
            raise SystemExit("form: nothing to fill: give --values or --set")
        print(json.dumps(fill(a.pdf, a.output, values, a.flatten), ensure_ascii=False))
