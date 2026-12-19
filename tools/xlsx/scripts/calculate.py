#!/usr/bin/env python3
"""Work out every formula in a workbook, and report the ones that fail.

    python3 /mnt/skills/xlsx/scripts/calculate.py model.xlsx            # in place
    python3 /mnt/skills/xlsx/scripts/calculate.py model.xlsx --out checked.xlsx

A workbook written by openpyxl holds its formulas as text and no results: whoever opens
it in a viewer that does not calculate (a phone, a preview, a script reading values)
sees empty cells. This opens the workbook in LibreOffice, calculates all of it, saves it
with the results in place, then reads it back and prints one JSON object:

    {"file": …, "sheets": 3, "formulas": 42, "errors": 0}
    {"file": …, "formulas": 42, "errors": 2,
     "where": {"#DIV/0!": ["Summary!C7"], "#REF!": ["Model!F12"]}, "empty": ["Model!G3"]}

`where` lists the cells whose formula ends in an error. `empty` lists formulas that gave
nothing at all, which is usually a reference to a blank cell or a text result of "".
The exit code is 1 when there are errors, so a script can stop on them. Fix the
formulas and run it again until `errors` is 0.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

ERRORS = ("#DIV/0!", "#REF!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!", "Err:")

# LibreOffice keeps a stored result when it finds one. This setting tells it to calculate
# everything again on opening, for Excel files and for its own.
ALWAYS = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="ODFRecalcMode" oor:op="fuse"><value>0</value></prop></item>
</oor:items>
"""


def calculate(src, dest, timeout):
    profile = tempfile.mkdtemp(prefix="lo-calc-")
    work = tempfile.mkdtemp(prefix="calc-", dir=os.path.dirname(os.path.abspath(dest)) or ".")
    try:
        os.makedirs(os.path.join(profile, "user"))
        with open(os.path.join(profile, "user", "registrymodifications.xcu"), "w") as f:
            f.write(ALWAYS)
        run = subprocess.run(
            ["soffice", "--headless", "--norestore", "--nolockcheck", f"-env:UserInstallation=file://{profile}",
             "--convert-to", "xlsx:Calc MS Excel 2007 XML", "--outdir", work, os.path.abspath(src)],
            capture_output=True, text=True, timeout=timeout)
        made = os.path.join(work, os.path.splitext(os.path.basename(src))[0] + ".xlsx")
        if not os.path.exists(made):
            said = (run.stderr or run.stdout or "").strip().splitlines()[-3:]
            raise SystemExit("calculate: LibreOffice wrote nothing: " + " | ".join(said or ["no message"]))
        shutil.move(made, dest)
    except subprocess.TimeoutExpired:
        raise SystemExit(f"calculate: LibreOffice did not finish in {timeout} s")
    finally:
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(work, ignore_errors=True)


def report(path):
    from openpyxl import load_workbook
    formulas = load_workbook(path)                    # the formulas as written
    values = load_workbook(path, data_only=True)      # what they came to
    count, where, empty = 0, {}, []
    for ws in formulas.worksheets:
        vs = values[ws.title]
        for row in ws.iter_rows():
            for cell in row:
                if cell.data_type != "f":
                    continue
                count += 1
                got = vs[cell.coordinate].value
                at = f"{ws.title}!{cell.coordinate}"
                if got is None:
                    empty.append(at)
                elif isinstance(got, str) and got.startswith(ERRORS):
                    where.setdefault(got, []).append(at)
    out = {"file": path, "sheets": len(formulas.worksheets), "formulas": count,
           "errors": sum(len(v) for v in where.values())}
    if where:
        out["where"] = where
    if empty:
        out["empty"] = empty[:50]
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Calculate a workbook's formulas and report errors.")
    ap.add_argument("workbook")
    ap.add_argument("--out", help="write the calculated workbook here (default: over the input)")
    ap.add_argument("--timeout", type=int, default=180)
    a = ap.parse_args()
    if not os.path.isfile(a.workbook):
        raise SystemExit(f"calculate: no such file: {a.workbook}")
    dest = a.out or a.workbook
    calculate(a.workbook, dest, a.timeout)
    result = report(dest)
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(1 if result["errors"] else 0)
