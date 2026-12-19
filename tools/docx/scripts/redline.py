#!/usr/bin/env python3
"""Tracked changes in a Word document: make them, list them, accept or reject them.

    redline.py list    in.docx
    redline.py replace in.docx out.docx --find "30 days" --with "45 days" [--all] [--author "Libera"]
    redline.py delete  in.docx out.docx --find "subject to approval"
    redline.py insert  in.docx out.docx --after "the Supplier" --text " and its affiliates"
    redline.py insert  in.docx out.docx --before "Signed" --text "Draft. "
    redline.py accept  in.docx out.docx          # the document as if every change was accepted
    redline.py reject  in.docx out.docx          # the document as it was before the changes
    redline.py replace in.docx out.docx --find "teh" --with "the" --all --no-track   # a plain edit, no record

A change made here shows in Word (and LibreOffice) under Review like one made by hand:
struck-through text for what went, underlined text for what came, with the author and the time.
The text is searched as the reader sees it, so it is found even when Word has cut it into
several pieces with different formatting. The new text takes the formatting of the first
piece it replaces. Body text and tables are covered; headers, footers, footnotes and text
boxes are not.

Run it by its full path: python3 /mnt/skills/docx/scripts/redline.py …
"""
import argparse
import copy
import datetime
import json
import sys

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

SPACE = "{http://www.w3.org/XML/1998/namespace}space"
T, DEL_T, TAB, BR, R, P = (qn("w:t"), qn("w:delText"), qn("w:tab"), qn("w:br"), qn("w:r"), qn("w:p"))
INS, DEL, RPR, PPR = qn("w:ins"), qn("w:del"), qn("w:rPr"), qn("w:pPr")


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Ids:
    """Every tracked change carries a number of its own; continue after the highest in use."""

    def __init__(self, body):
        used = [int(e.get(qn("w:id"))) for e in body.iter() if e.tag in (INS, DEL) and (e.get(qn("w:id")) or "").isdigit()]
        self.last = max(used, default=0)

    def next(self):
        self.last += 1
        return str(self.last)


def mark(tag, ids, author, when):
    e = OxmlElement(tag)
    e.set(qn("w:id"), ids.next())
    e.set(qn("w:author"), author)
    e.set(qn("w:date"), when)
    return e


def deleted(run):
    """Is this run inside a deletion (text the reader no longer sees)?"""
    p = run.getparent()
    while p is not None and p.tag != P:
        if p.tag == DEL:
            return True
        p = p.getparent()
    return False


def visible_runs(par):
    return [r for r in par.iter(R) if not deleted(r)]


def content(run):
    return [c for c in run if c.tag != RPR]


def piece_text(c):
    if c.tag == T:
        return c.text or ""
    if c.tag == TAB:
        return "\t"
    if c.tag == BR:
        return "\n"
    return ""


def one_piece_per_run(run):
    """Cut a run that holds several pieces (text, tab, break …) into runs of one piece each."""
    kids = content(run)
    if len(kids) <= 1:
        return [run]
    made, here = [run], run
    for c in kids[1:]:
        new = OxmlElement("w:r")
        rpr = run.find(RPR)
        if rpr is not None:
            new.append(copy.deepcopy(rpr))
        run.remove(c)
        new.append(c)
        here.addnext(new)
        here = new
        made.append(new)
    return made


def split_run(run, at):
    """Cut a run holding one piece of text in two at character `at`; returns the second half."""
    t = run.find(T)
    text = t.text or ""
    second = copy.deepcopy(run)
    t.text, second.find(T).text = text[:at], text[at:]
    for e in (t, second.find(T)):
        e.set(SPACE, "preserve")
    run.addnext(second)
    return second


def text_of(par):
    return "".join(piece_text(c) for r in visible_runs(par) for c in content(r))


def isolate(par, start, end):
    """Rearrange the paragraph so that characters [start, end) are whole runs; return those runs."""
    for r in list(visible_runs(par)):
        one_piece_per_run(r)
    got, pos = [], 0
    for r in list(visible_runs(par)):
        kids = content(r)
        n = len(piece_text(kids[0])) if kids else 0
        a, b = pos, pos + n
        pos = b
        if n == 0 or b <= start or a >= end:
            continue
        if kids[0].tag == T:
            if a < start:
                r = split_run(r, start - a)
                a = start
            if b > end:
                split_run(r, end - a)
        got.append(r)
    return got


def run_before(par, at):
    """The run that ends at character `at` (one is cut in two if `at` falls inside it); None at the very start."""
    for r in list(visible_runs(par)):
        one_piece_per_run(r)
    if at <= 0:
        return None
    pos, last = 0, None
    for r in list(visible_runs(par)):
        kids = content(r)
        n = len(piece_text(kids[0])) if kids else 0
        if n == 0:
            continue
        last = r
        if pos + n < at:
            pos += n
            continue
        if pos + n > at and kids[0].tag == T:
            split_run(r, at - pos)  # r keeps the first half
        return r
    return last


def new_run(text, like):
    r = OxmlElement("w:r")
    if like is not None and like.find(RPR) is not None:
        r.append(copy.deepcopy(like.find(RPR)))
    parts = text.split("\n")
    for i, part in enumerate(parts):
        if i:
            r.append(OxmlElement("w:br"))
        if part:
            t = OxmlElement("w:t")
            t.text = part
            t.set(SPACE, "preserve")
            r.append(t)
    return r


def outside_insertion(e):
    """An insertion cannot sit inside another one: step out to the outermost."""
    while e.getparent() is not None and e.getparent().tag == INS:
        e = e.getparent()
    return e


def strike(runs, ids, author, when):
    last = None
    for r in runs:
        d = mark("w:del", ids, author, when)
        r.addprevious(d)
        d.append(r)
        for t in r.iter(T):
            t.tag = DEL_T
            t.set(SPACE, "preserve")
        last = d
    return last


def matches(par, needle, every):
    text, found, i = text_of(par), [], 0
    while needle:
        i = text.find(needle, i)
        if i < 0:
            break
        found.append((i, i + len(needle)))
        if not every:
            break
        i += len(needle)
    return found


def edit(doc, a):
    body = doc.element.body
    ids, when, count = Ids(body), stamp(), 0
    needle = a.find or a.after or a.before
    for par in list(body.iter(P)):
        # last match first, so earlier positions in the paragraph stay true
        for start, end in reversed(matches(par, needle, a.all)):
            if a.cmd == "insert":
                at = end if a.after else start
                anchor = run_before(par, at)
                run = new_run(a.text, anchor if anchor is not None else next(iter(visible_runs(par)), None))
                piece = run if a.no_track else mark("w:ins", ids, a.author, when)
                if not a.no_track:
                    piece.append(run)
                if anchor is None:
                    ppr = par.find(PPR)
                    (ppr.addnext(piece) if ppr is not None else par.insert(0, piece))
                else:
                    outside_insertion(anchor).addnext(piece)
            else:
                runs = isolate(par, start, end)
                if not runs:
                    continue
                new = a.with_ if a.cmd == "replace" else ""
                if a.no_track:
                    if new:
                        runs[0].addprevious(new_run(new, runs[0]))
                    for r in runs:
                        r.getparent().remove(r)
                else:
                    first = copy.deepcopy(runs[0])
                    last = strike(runs, ids, a.author, when)
                    if new:
                        ins = mark("w:ins", ids, a.author, when)
                        ins.append(new_run(new, first))
                        outside_insertion(last).addnext(ins)
            count += 1
            if not a.all:
                break
        if count and not a.all:
            break
    if not count:
        raise SystemExit(f"redline: the text was not found: {needle!r}")
    doc.save(a.output)
    print(json.dumps({"changes": count, "tracked": not a.no_track, "written": a.output}))


def unwrap(e):
    parent = e.getparent()
    for child in list(e):
        e.addprevious(child)
    parent.remove(e)


def join_with_next(par):
    nxt = par.getnext()
    while nxt is not None and nxt.tag != P:
        nxt = nxt.getnext()
    if nxt is None:
        return
    for child in list(nxt):
        if child.tag != PPR:
            par.append(child)
    nxt.getparent().remove(nxt)


FORMAT_RECORDS = ("rPrChange", "pPrChange", "sectPrChange", "tblPrChange", "tblGridChange", "tcPrChange",
                  "trPrChange", "tblPrExChange", "numberingChange")
MOVE_MARKS = ("moveFromRangeStart", "moveFromRangeEnd", "moveToRangeStart", "moveToRangeEnd")


def settle(doc, accept):
    """Accept (or reject) every tracked change in the body."""
    body = doc.element.body
    keep, drop = (INS, DEL) if accept else (DEL, INS)
    keep_move, drop_move = (qn("w:moveTo"), qn("w:moveFrom")) if accept else (qn("w:moveFrom"), qn("w:moveTo"))
    n = 0
    # paragraph marks and table rows first: they are markers inside properties, not wrappers
    for par in list(body.iter(P)):
        rpr = par.find(PPR).find(RPR) if par.find(PPR) is not None else None
        if rpr is None:
            continue
        gone = rpr.find(drop)
        for m in (rpr.find(INS), rpr.find(DEL)):
            if m is not None:
                rpr.remove(m)
                n += 1
        if gone is not None:
            join_with_next(par)
    for row in list(body.iter(qn("w:tr"))):
        trpr = row.find(qn("w:trPr"))
        if trpr is None:
            continue
        if trpr.find(drop) is not None:
            row.getparent().remove(row)
            n += 1
            continue
        for m in (trpr.find(INS), trpr.find(DEL)):
            if m is not None:
                trpr.remove(m)
                n += 1
    for e in [e for e in body.iter() if e.tag in (drop, drop_move)]:
        if e.getparent() is not None:
            e.getparent().remove(e)
            n += 1
    for e in [e for e in body.iter() if e.tag in (keep, keep_move)]:
        for t in e.iter(DEL_T):
            t.tag = T
        unwrap(e)
        n += 1
    for name in FORMAT_RECORDS:
        for e in list(body.iter(qn("w:" + name))):
            holder = e.getparent()
            if not accept and len(e):
                # the record holds the formatting as it was: put it back
                old = e[0]
                for child in list(holder):
                    # (a paragraph's own run formatting and its section are not part of the record)
                    if child is not e and not (holder.tag == PPR and child.tag in (RPR, qn("w:sectPr"))):
                        holder.remove(child)
                for child in list(old):
                    holder.append(child)
            if e.getparent() is not None:
                holder.remove(e)
            n += 1
    for name in MOVE_MARKS:
        for e in list(body.iter(qn("w:" + name))):
            e.getparent().remove(e)
    return n


def listing(doc):
    out = []
    for e in doc.element.body.iter():
        if e.tag in (INS, DEL, qn("w:moveFrom"), qn("w:moveTo")):
            text = "".join((t.text or "") for t in e.iter() if t.tag in (T, DEL_T))
            kind = {INS: "inserted", DEL: "deleted"}.get(e.tag, "moved")
            if e.getparent().tag == RPR:
                kind, text = kind + " paragraph mark", ""
            out.append({"id": e.get(qn("w:id")), "change": kind, "author": e.get(qn("w:author")),
                        "date": e.get(qn("w:date")), "text": text})
    notes = []
    for c in getattr(doc, "comments", []) or []:
        notes.append({"id": c.comment_id, "author": c.author, "text": c.text})
    return {"changes": out, "comments": notes}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Tracked changes in a Word document.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("list"); s.add_argument("input")
    for name in ("replace", "delete", "insert"):
        s = sub.add_parser(name)
        s.add_argument("input"); s.add_argument("output")
        if name == "insert":
            g = s.add_mutually_exclusive_group(required=True)
            g.add_argument("--after"); g.add_argument("--before")
            s.add_argument("--text", required=True)
        else:
            s.add_argument("--find", required=True)
            if name == "replace":
                s.add_argument("--with", dest="with_", required=True)
        s.add_argument("--all", action="store_true", help="every place it occurs, not only the first")
        s.add_argument("--author", default="Libera")
        s.add_argument("--no-track", action="store_true", help="edit without leaving a record")
    for name in ("accept", "reject"):
        s = sub.add_parser(name); s.add_argument("input"); s.add_argument("output")
    a = ap.parse_args()
    for k in ("find", "after", "before", "with_", "text"):
        if not hasattr(a, k):
            setattr(a, k, None)
    doc = Document(a.input)
    if a.cmd == "list":
        print(json.dumps(listing(doc), ensure_ascii=False, indent=1))
    elif a.cmd in ("accept", "reject"):
        n = settle(doc, a.cmd == "accept")
        doc.save(a.output)
        print(json.dumps({a.cmd + "ed": n, "written": a.output}))
    else:
        edit(doc, a)
