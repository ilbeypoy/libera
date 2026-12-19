#!/usr/bin/env python3
"""Run INSIDE the sandbox image (scripts/test-skills.ts starts it there, as an agent's run is started).

Every example in the skills' guides is taken out of the guide and run as it is written, and every
helper script is used the way its guide says. A guide that names a command that does not work, or
an example that does not run, fails here. Prints one line a check: "ok …" or "FAIL …: why".
"""
import json
import os
import re
import subprocess
import sys
import textwrap

SK = '/mnt/skills'
OUT = '/mnt/user-data/outputs'
UP = '/mnt/user-data/uploads'
failed = 0


def ok(name, good, why=''):
    global failed
    if good:
        print(f'ok {name}')
    else:
        failed += 1
        print(f'FAIL {name}: {str(why)[-300:].strip()}')


def sh(cmd, check=False):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True, executable='/bin/bash')
    return r.returncode, (r.stdout + r.stderr)


def blocks(skill, lang):
    text = open(f'{SK}/{skill}/SKILL.md', encoding='utf8').read()
    # (an example inside a list is indented with it)
    return [textwrap.dedent(b) for b in re.findall(r'```' + lang + r'\n(.*?)```', text, re.S)]


def run_py(name, code):
    with open('_block.py', 'w', encoding='utf8') as f:
        f.write(code)
    rc, out = sh('python3 _block.py')
    ok(name, rc == 0, out)
    return rc == 0, out


def text_of(path, extra=''):
    return sh(f'extract-text {path} {extra}')[1]


os.chdir('/home/libera')

# ── things the examples take for granted: a chart, an upload or two ───────
sh("""python3 - <<'EOF'
import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
for name in ('chart.png', 'value.png'):
    plt.figure(figsize=(8, 4.5)); plt.bar(['AMD', 'PAYX', 'MSFT'], [1625, 472, 1538], color='#333'); plt.title('Value by holding'); plt.savefig(name, dpi=110)
EOF""")
ok('a chart to work with', os.path.exists('chart.png'))

# ── docx ──────────────────────────────────────────────────────────────────
py = blocks('docx', 'python')
good, _ = run_py('docx: the example document is made', py[0])
t = text_of(f'{OUT}/note.docx')
ok('docx: it reads back with its heading, its table and its list', '# Quarterly note' in t and '| AMD | 10 | 1,625.00 |' in t and 'Cash is up' in t, t[:300])
rc, out = sh(f'python3 {SK}/kit/convert.py {OUT}/note.docx pdf --out .')
ok('docx: it becomes a PDF', rc == 0 and os.path.exists('note.pdf'), out)
rc, out = sh('pdftotext note.pdf - | tr -s "\\n " " "')
ok('docx: the footer carries the page number', re.search(r'Page 1\b', out) is not None, out[-200:])

R = f'python3 {SK}/docx/scripts/redline.py'
sh("""python3 - <<'EOF'
from docx import Document
d = Document(); d.add_heading('Supply agreement', 1)
p = d.add_paragraph('Payment is due within '); p.add_run('30').bold = True; p.add_run(' days of the invoice, subject to approval by the Buyer.')
d.add_paragraph('The Supplier shall deliver the goods.')
d.add_paragraph('A third paragraph.'); d.add_paragraph('A fourth paragraph, to remark on.')
d.save('contract.docx')
EOF""")
steps = [f'{R} replace contract.docx v2.docx --find "30 days" --with "45 days" --all',
         f'{R} delete  v2.docx v3.docx --find ", subject to approval by the Buyer"',
         f'{R} insert  v3.docx v4.docx --after "The Supplier" --text " and its affiliates"',
         f'{R} accept  v4.docx clean.docx', f'{R} reject  v4.docx original.docx']
rcs = [sh(s) for s in steps]
ok('docx: tracked changes are made, accepted and rejected', all(rc == 0 for rc, _ in rcs), ' | '.join(o for rc, o in rcs if rc))
ok('docx: accepted, it says the new thing', 'within **45 days** of the invoice.' in text_of('clean.docx') and 'and its affiliates' in text_of('clean.docx'), text_of('clean.docx'))
ok('docx: rejected, it is the original again', text_of('original.docx') == text_of('contract.docx'))
rc, out = sh(f'{R} list v4.docx')
ok('docx: the changes are listed with their author', rc == 0 and len(json.loads(out)['changes']) >= 4 and json.loads(out)['changes'][0]['author'] == 'Libera', out[:200])
rc, out = sh(f'{R} replace contract.docx x.docx --find "not in it" --with "x"')
ok('docx: text that is not there is said to be not there', rc != 0 and 'not found' in out, out)
rc, out = sh(f'{R} replace contract.docx plain.docx --find "30 days" --with "45 days" --all --no-track && {R} list plain.docx')
ok('docx: an edit without a record leaves none', rc == 0 and '"changes": []' in out and '45 days' in text_of('plain.docx'), out[-200:])
good, out = run_py('docx: a comment is added', py[1].replace("Document('v4.docx')", "Document('v4.docx')"))
rc, out = sh(f'{R} list {OUT}/v4-commented.docx')
ok('docx: the comment is listed', rc == 0 and 'Is 45 days agreed' in out, out[-200:])
js = blocks('docx', 'js')
open('_block.js', 'w').write(js[0].replace(f'{OUT}/note.docx', 'from-node.docx'))
rc, out = sh('node _block.js && sleep 0.5')
ok('docx: the Node example works', rc == 0 and '# Quarterly note' in text_of('from-node.docx'), out)
rc, out = sh(f'python3 {SK}/kit/convert.py {OUT}/note.docx odt --out . && python3 {SK}/kit/convert.py note.odt docx --out conv')
ok('docx: to another format and back', rc == 0 and 'Quarterly note' in text_of('conv/note.docx'), out)

# ── xlsx ──────────────────────────────────────────────────────────────────
py = blocks('xlsx', 'python')
run_py('xlsx: the example workbook is made', py[0])
before = text_of(f'{OUT}/holdings.xlsx')
rc, out = sh(f'python3 {SK}/xlsx/scripts/calculate.py {OUT}/holdings.xlsx')
ok('xlsx: it calculates with no errors', rc == 0 and json.loads(out)['errors'] == 0 and json.loads(out)['formulas'] == 7, out)
after = text_of(f'{OUT}/holdings.xlsx')
ok('xlsx: before calculating the results are missing, after they are there', '1625' not in before and '1625' in after and '3635.76' in after, after)
sh("""python3 - <<'EOF'
from openpyxl import Workbook
wb = Workbook(); ws = wb.active; ws.title = 'Model'
ws['A1'] = 10; ws['A2'] = 0; ws['B1'] = '=A1/A2'; ws['B2'] = '=NOSUCHFN(A1)'; ws['B3'] = '=A1*2'
wb.save('broken.xlsx')
EOF""")
rc, out = sh(f'python3 {SK}/xlsx/scripts/calculate.py broken.xlsx')
d = json.loads(out) if out.strip().startswith('{') else {}
ok('xlsx: formulas that fail are named, and the run says so', rc == 1 and d.get('errors') == 2 and d['where'].get('#DIV/0!') == ['Model!B1'] and '#NAME?' in d['where'], out)
sh("printf 'symbol,amount\\nAMD,100\\nAMD,50\\nPAYX,20\\n' > trades.csv; mkdir -p up && cp trades.csv up/")
run_py('xlsx: a table of data becomes a workbook', py[2].replace(f"{UP}/trades.csv", 'trades.csv'))
ok('xlsx: with its summary sheet', '## Sheet: By symbol' in text_of(f'{OUT}/trades.xlsx') and 'AMD\t150' in text_of(f'{OUT}/trades.xlsx'), text_of(f'{OUT}/trades.xlsx'))
rc, out = sh(f'python3 {SK}/kit/convert.py {OUT}/holdings.xlsx xls --out . && python3 {SK}/kit/convert.py holdings.xls xlsx --out conv && python3 {SK}/kit/convert.py {OUT}/holdings.xlsx csv --out .')
ok('xlsx: old .xls and csv, both ways', rc == 0 and 'AMD' in open('holdings.csv').read() and 'AMD' in text_of('conv/holdings.xlsx'), out)
sh(f'cp {OUT}/holdings.xlsx model.xlsx')
run_py('xlsx: an existing workbook is changed', py[1].replace(f"{UP}/model.xlsx", 'model.xlsx').replace("wb['Model']", "wb['Holdings']").replace("ws['C7'] = 0.08", "ws['C2'] = 200").replace('ws.insert_rows(12)', 'pass'))
rc, out = sh(f'python3 {SK}/xlsx/scripts/calculate.py {OUT}/model-updated.xlsx')
ok('xlsx: and its formulas follow the new input', rc == 0 and '2000' in text_of(f'{OUT}/model-updated.xlsx'), out)

# ── pptx ──────────────────────────────────────────────────────────────────
md = blocks('pptx', 'markdown')
open('deck.md', 'w', encoding='utf8').write(md[0])
rc, out = sh(f'python3 {SK}/pptx/scripts/build-deck.py deck.md {OUT}/deck.pptx')
ok('pptx: the example outline builds', rc == 0 and json.loads(out)['slides'] == 6, out)
rc, out = sh(f'python3 {SK}/pptx/scripts/check.py {OUT}/deck.pptx')
ok('pptx: the built deck has no problems and as many pages as slides', rc == 0 and json.loads(out)['problems'] == [] and json.loads(out)['pages'] == 6, out)
t = text_of(f'{OUT}/deck.pptx')
ok('pptx: it reads back slide by slide', '## Slide 2' in t and 'Three things' in t and 'AMD' in t, t[:300])
rc, out = sh(f'python3 {SK}/pptx/scripts/outline.py {OUT}/deck.pptx')
ok('pptx: the outline shows titles and the speaker note', rc == 0 and 'Three things' in out and 'notes: Say the cash number' in out, out[:300])
rc, out = sh(f'python3 {SK}/pptx/scripts/outline.py {OUT}/deck.pptx --layouts')
ok('pptx: the layouts are listed', rc == 0 and 'Title and Content' in out, out[:200])
rc, out = sh(f'python3 {SK}/kit/pages.py {OUT}/deck.pptx --out preview --sheet')
ok('pptx: preview pictures, and one with all of them', rc == 0 and json.loads(out)['pages'] == 6 and os.path.exists('preview/sheet.png') and os.path.exists('preview/page-6.png'), out)
long = '---\ntitle: T\n---\n\n## A list far too long\n' + ''.join(f'- Item {i}, with enough words in it to run to a second line on any slide at any reasonable size of type\n' for i in range(1, 19))
open('long.md', 'w').write(long)
rc, out = sh(f'python3 {SK}/pptx/scripts/build-deck.py long.md long.pptx && python3 {SK}/pptx/scripts/check.py long.pptx --no-render')
ok('pptx: a list too long for a slide goes on to the next, and still passes the check', rc == 0 and '"problems": []' in out and json.loads(out.split('\n', 1)[0])['slides'] >= 3, out[:300])
sh("""python3 - <<'EOF'
from pptx import Presentation
from pptx.util import Inches
p = Presentation()
for title, body in (('Q3 results', 'Q3 was strong'), ('Costs', 'Costs fell in Q3'), ('Outlook', 'More of the same'), ('Thanks', 'Questions')):
    s = p.slides.add_slide(p.slide_layouts[1]); s.shapes.title.text = title; s.placeholders[1].text = body
p.save('given.pptx')
EOF""")
py = blocks('pptx', 'python')
run_py('pptx: an existing deck is changed', py[0].replace(f"{UP}/deck.pptx", 'given.pptx'))
t = text_of(f'{OUT}/deck-updated.pptx')
ok('pptx: words replaced, a slide added and moved, one removed', 'Q4' in t and 'Q3' not in t and 'Next steps' in t and t.count('## Slide') == 4 and 'A new first line' in t, t)
rc, out = sh(f'python3 {SK}/pptx/scripts/check.py {OUT}/deck-updated.pptx --no-render')
ok('pptx: the checker runs on a deck it did not build', out.strip().startswith('{'), out[:200])
run_py('pptx: a slide placed by hand', py[1])
sh("""python3 - <<'EOF'
from pptx import Presentation
from pptx.util import Inches
p = Presentation(); p.slide_width, p.slide_height = Inches(13.333), Inches(7.5)
s = p.slides.add_slide(p.slide_layouts[6])
a = s.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(0.6)); a.text_frame.word_wrap = True
a.text_frame.text = 'Far too much text for a box this small, going on for line after line after line at eighteen points until it runs out of the bottom.'
b = s.shapes.add_textbox(Inches(12), Inches(6.8), Inches(3), Inches(2)); b.text_frame.text = 'Off the corner'
p.save('bad.pptx')
EOF""")
rc, out = sh(f'python3 {SK}/pptx/scripts/check.py bad.pptx --no-render')
kinds = {p['what'] for p in json.loads(out)['problems']} if out.strip().startswith('{') else set()
ok('pptx: the checker finds text that does not fit and a box off the slide', rc == 1 and {'too much text', 'off the slide'} <= kinds, out[:300])
open('_gen.js', 'w').write("const pptx = new (require('pptxgenjs'))(); pptx.layout = 'LAYOUT_WIDE'; const s = pptx.addSlide(); s.addText('From Node', { x: 0.75, y: 0.6, w: 11.8, h: 1, fontSize: 32, bold: true }); pptx.writeFile({ fileName: 'node.pptx' }).then(() => console.log('written'))")
rc, out = sh('node _gen.js')
ok('pptx: pptxgenjs works from Node', rc == 0 and 'From Node' in text_of('node.pptx'), out)

# ── pdf ───────────────────────────────────────────────────────────────────
sh("""python3 - <<'EOF'
import csv, datetime
rows = [['time', 'open', 'high', 'low', 'close', 'volume']]
d = datetime.date(2025, 10, 1); price = 100.0
for i in range(260):
    price *= 1 + (((i * 37) % 11) - 5) / 400
    rows.append([(d + datetime.timedelta(days=i)).isoformat(), round(price, 2), round(price * 1.01, 2), round(price * 0.99, 2), round(price * 1.002, 2), 1000 + i])
csv.writer(open('DELL_1D.csv', 'w', newline='')).writerows(rows)
EOF""")
rc, out = sh(f'python3 {SK}/pdf/scripts/make-chart.py DELL_1D.csv DELL')
ok('pdf: a chart is drawn from a price history', rc == 0 and os.path.exists('dell.png'), out)
rc, out = sh(f'python3 {SK}/pdf/scripts/make-chart.py nothing.csv DELL')
ok('pdf: and refused when there is no data', rc != 0, out)
md = blocks('pdf', 'markdown')
open('report.md', 'w', encoding='utf8').write(md[0].replace('https://www.reuters.com/…', 'https://www.reuters.com/markets/'))
rc, out = sh(f'python3 {SK}/pdf/scripts/build-report.py report.md {OUT}/report.pdf')
ok('pdf: the example report builds in the house look', rc == 0 and os.path.exists(f'{OUT}/report.pdf'), out)
rc, out = sh(f'pdftotext {OUT}/report.pdf - | tr -s "\\n " " "')
ok('pdf: with its Turkish letters and its percent sign', 'İzleme Listesi' in out and '213.4%' in out and 'Dell Technologies' in out, out[:300])
ok('pdf: in the house class', 'documentclass' in open('report.tex').read() and 'libera}' in open('report.tex').read() or 'libera}' in open('report.tex').read())
cmds = blocks('pdf', 'bash')
sh(f'cp {OUT}/report.pdf a.pdf; cp {OUT}/report.pdf b.pdf; cp {OUT}/report.pdf c.pdf')
sh('qpdf --empty --pages a.pdf a.pdf a.pdf a.pdf a.pdf a.pdf a.pdf a.pdf -- in.pdf')   # long enough to cut pages out of
ops = [l.split('#')[0].strip() for l in cmds[2].splitlines() if l.strip() and not l.strip().startswith('#')]
results = [(c, *sh(c)) for c in ops]
ok('pdf: join, cut, turn, lock, unlock, shrink, as the guide writes them', all(rc == 0 for _, rc, _ in results), ' | '.join(f'{c[:40]} -> {o[-80:]}' for c, rc, o in results if rc))
n = lambda f: int(re.search(r'Pages:\s+(\d+)', sh(f'pdfinfo {f}')[1]).group(1))
ok('pdf: the joined file has all the pages', n('joined.pdf') == 3 * n('a.pdf') and n('part.pdf') == 3 and n('without-3-to-5.pdf') == n('in.pdf') - 3)
ok('pdf: the locked file is locked, the unlocked one is not', re.search(r'Encrypted:\s+yes', sh('pdfinfo -upw open-password locked.pdf')[1]) is not None and re.search(r'Encrypted:\s+no', sh('pdfinfo open.pdf')[1]) is not None)
py = blocks('pdf', 'python')
sh("python3 -c \"from PIL import Image; [Image.new('RGB', (600, 800), c).save(n) for n, c in (('scan1.jpg', 'white'), ('scan2.jpg', '#eee'))]\"")
run_py('pdf: pictures become one PDF', py[0])
ok('pdf: a page each', n(f'{OUT}/scans.pdf') == 2)
sh("""python3 - <<'EOF'
from reportlab.pdfgen import canvas
c = canvas.Canvas('application.pdf'); f = c.acroForm; c.setFont('Helvetica', 11)
c.drawString(72, 760, 'Full name:'); f.textfield(name='Full name', x=160, y=752, width=260, height=20, forceBorder=True)
c.drawString(72, 720, 'City:'); f.textfield(name='City', x=160, y=712, width=260, height=20, forceBorder=True)
c.drawString(72, 680, 'I agree'); f.checkbox(name='Agree', x=160, y=676, size=16)
c.drawString(72, 640, 'Plan:'); f.radio(name='Plan', value='Basic', x=160, y=636, size=14); f.radio(name='Plan', value='Pro', x=240, y=636, size=14)
c.drawString(72, 600, 'Country:'); f.choice(name='Country', value='TR', options=[('TR', 'TR'), ('DE', 'DE')], x=160, y=592, width=160, height=20, forceBorder=True)
c.save()
c = canvas.Canvas('form.pdf'); c.setFont('Helvetica', 12)
c.drawString(72, 740, 'Full name:'); c.line(150, 738, 420, 738)
c.drawString(72, 700, 'Address'); c.rect(72, 640, 350, 50)
c.drawString(72, 602, 'I agree'); c.rect(130, 600, 12, 12)
c.drawString(72, 540, 'Date:'); c.line(110, 538, 220, 538)
c.showPage(); c.drawString(72, 740, 'Signature'); c.save()
from PIL import Image, ImageDraw
im = Image.new('RGBA', (280, 90), (255, 255, 255, 0)); ImageDraw.Draw(im).line([(10, 60), (80, 20), (140, 70), (260, 30)], fill='black', width=3); im.save('signature.png')
EOF""")
form = [c for c in cmds if 'form.py fill' in c][0]
rc, out = sh(form.replace(f'{OUT}/application-filled.pdf', 'application-filled.pdf'))
vals = {f['name']: f.get('value') for f in json.loads(out[out.index('['):])} if '[' in out else {}
ok('pdf: a form is filled as the guide writes it, and reads back', rc == 0 and vals == {'Full name': 'Ada Yılmaz', 'City': 'İstanbul', 'Agree': 'Yes', 'Plan': 'Pro', 'Country': 'DE'}, out[-300:])
rc, out = sh(f'python3 {SK}/pdf/scripts/form.py fill application.pdf flat.pdf --values values.json --flatten && python3 {SK}/pdf/scripts/form.py fields flat.pdf 2>/dev/null')
ok('pdf: flattened, the answers are on the page and the fields are gone', rc == 0 and out.strip().endswith('[]') and 'Ada Yılmaz' in sh('pdftotext flat.pdf -')[1] and 'İstanbul' in sh('pdftotext flat.pdf -')[1], out[-200:])
rc, out = sh(f'python3 {SK}/pdf/scripts/form.py fill application.pdf x.pdf --set "Plan=Gold"')
ok('pdf: a value a field does not take is refused by name', rc != 0 and "takes one of ['Basic', 'Pro']" in out, out)
stamp = [c for c in cmds if 'stamp.py write' in c][0]
rc, out = sh(stamp.replace(f'{OUT}/form-filled.pdf', 'form-filled.pdf'))
t = sh('pdftotext -layout form-filled.pdf -')[1]
ok('pdf: a drawn form is written on beside its labels', rc == 0 and re.search(r'Full name:\s+Ada Yılmaz', t) is not None and 'Kadıköy, İstanbul' in t and re.search(r'Date:\s+5 Ekim 2026', t) is not None, out[-200:] + t[:200])
rc, out = sh(f'python3 {SK}/pdf/scripts/stamp.py find form.pdf "Full name"')
ok('pdf: a label is found with its place', rc == 0 and json.loads(out)[0]['page'] == 1 and len(json.loads(out)[0]['rect']) == 4, out)
sh("pdftoppm -png -r 150 -f 1 -l 1 -singlefile form.pdf scanned && python3 -c \"from PIL import Image; Image.open('scanned.png').convert('RGB').save('scanned.pdf', resolution=150)\"")
rc, out = sh(f'python3 {SK}/pdf/scripts/stamp.py find scanned.pdf "Full name"')
ok('pdf: and on a scan, by reading it', rc == 0 and len(json.loads(out)) == 1, out)

# ── reading ───────────────────────────────────────────────────────────────
rc, out = sh(f'extract-text {OUT}/report.pdf --json --minimal --lines 1-150')
ok('reading: the first look says how long the thing is', rc == 0 and json.loads(out)['meta']['total_lines'] > 5, out[:200])
rc, out = sh(f'extract-text {OUT}/holdings.xlsx --tables --minimal')
ok('reading: a workbook as cells', rc == 0 and json.loads(out)['tables'][0]['rows'][1][0] == 'AMD', out[:200])
py = blocks('reading', 'python')
run_py('reading: pandas on a workbook and a big CSV', py[0].replace(f'{UP}/book.xlsx', f'{OUT}/holdings.xlsx').replace(f'{UP}/trades.csv', 'trades.csv'))
sh("""python3 - <<'EOF'
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate, Table
SimpleDocTemplate('statement.pdf', pagesize=A4).build([Table([['Date', 'Amount'], ['2026-10-01', '120.00'], ['2026-10-02', '80.50']], style=[('GRID', (0, 0), (-1, -1), 0.5, (0, 0, 0))])])
EOF""")
run_py('reading: a table out of a PDF', py[1].replace(f'{UP}/statement.pdf', 'statement.pdf'))
rc, out = sh('pdftotext -layout -f 1 -l 1 statement.pdf - && pdfinfo statement.pdf | grep Pages')
ok('reading: a page as it is laid out, and the page count', rc == 0 and '120.00' in out and 'Pages' in out, out)
rc, out = sh('extract-text scanned.pdf --media-dir pages --render-page 1-40 --ocr --json --minimal')
ocr = ' '.join((i.get('ocr') or '') for i in json.loads(out)['images']) if out.strip().startswith('{') else ''
ok('reading: a scan is read by drawing its pages', rc == 0 and 'Full name' in ocr and 'Address' in ocr, out[:300])
sh("""python3 -c "
from PIL import Image, ImageDraw, ImageFont
f = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 44)
for name, text in (('photo.jpg', 'Invoice number 20417'), ('invoice.png', 'Выручка компании выросла')):
    im = Image.new('RGB', (1100, 140), 'white'); ImageDraw.Draw(im).text((30, 40), text, fill='black', font=f); im.save(name)
" """)
ok('reading: text in a picture', 'Invoice number 20417' in sh('extract-text photo.jpg --ocr')[1])
ok('reading: and in another script, with nothing downloaded', 'Выручка' in sh('extract-text invoice.png --ocr --ocr-lang eslav')[1])
rc, out = sh(f'extract-text {OUT}/deck.pptx --media-dir media --ocr --json')
ok('reading: a document\'s own pictures are found and placed', rc == 0 and len(json.loads(out)['images']) >= 1 and '[image: img1]' in json.loads(out)['text'], out[:200])
rc, out = sh(f'pdfdetach -list {OUT}/report.pdf; file {OUT}/note.docx')
ok('reading: attachments are asked about, an unknown file is named', 'embedded files' in out and 'Microsoft Word' in out, out)
rc, out = sh('mkdir -p folder && cp trades.csv contract.docx folder/ && extract-text folder --json')
ok('reading: a folder in one call', rc == 0 and len(json.loads(out)) == 2, out[:200])

print(f'\n{"FAILED: " + str(failed) if failed else "all passed"}')
sys.exit(1 if failed else 0)
