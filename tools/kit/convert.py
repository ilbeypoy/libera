#!/usr/bin/env python3
"""Turn an office file into another format with LibreOffice, without a screen.

    python3 /mnt/skills/kit/convert.py report.docx pdf
    python3 /mnt/skills/kit/convert.py old.doc docx --out /home/libera/work
    python3 /mnt/skills/kit/convert.py deck.pptx pdf --out /mnt/user-data/outputs

Formats that make sense: pdf, docx, xlsx, pptx, odt, ods, odp, rtf, html, txt, csv.
The result is written next to the input (or into --out) under the same name with the
new ending, and its path is printed. Nothing is printed but that path, so it can be
captured: `pdf=$(python3 /mnt/skills/kit/convert.py a.docx pdf)`.
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile


def office(args, timeout):
    """Run LibreOffice once with a profile of its own, and throw the profile away."""
    profile = tempfile.mkdtemp(prefix="lo-")
    try:
        cmd = ["soffice", "--headless", "--norestore", "--nolockcheck",
               f"-env:UserInstallation=file://{profile}"] + args
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    finally:
        shutil.rmtree(profile, ignore_errors=True)


def convert(src, fmt, out_dir=None, timeout=240):
    src = os.path.abspath(src)
    if not os.path.isfile(src):
        raise SystemExit(f"convert: no such file: {src}")
    out_dir = os.path.abspath(out_dir or os.path.dirname(src))
    os.makedirs(out_dir, exist_ok=True)
    want = os.path.join(out_dir, os.path.splitext(os.path.basename(src))[0] + "." + fmt.split(":")[0])
    if os.path.abspath(want) == src:
        raise SystemExit("convert: the file already has that format")
    before = os.path.getmtime(want) if os.path.exists(want) else None
    try:
        run = office(["--convert-to", fmt, "--outdir", out_dir, src], timeout)
    except subprocess.TimeoutExpired:
        raise SystemExit(f"convert: LibreOffice did not finish in {timeout} s")
    made = os.path.exists(want) and os.path.getmtime(want) != before
    if not made:
        said = (run.stderr or run.stdout or "").strip().splitlines()[-3:]
        raise SystemExit("convert: nothing was written. LibreOffice said: " + " | ".join(said or ["nothing"]))
    return want


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Convert an office file with LibreOffice.")
    ap.add_argument("input")
    ap.add_argument("format", help="pdf, docx, xlsx, pptx, odt, ods, odp, rtf, html, txt, csv")
    ap.add_argument("--out", help="folder for the result (default: next to the input)")
    ap.add_argument("--timeout", type=int, default=240)
    a = ap.parse_args()
    print(convert(a.input, a.format, a.out, a.timeout))
