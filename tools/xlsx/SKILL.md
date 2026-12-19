---
name: xlsx
description: Make and change Excel workbooks (.xlsx) — tables, models with live formulas, formatting, charts — calculate them and check them for errors; convert csv and old .xls.
---

# Excel workbooks

To **read** one, use the `reading` skill (`extract-text book.xlsx`, or pandas when you will compute).
This is for making and changing them. The library is **openpyxl**.

## Three rules

1. **A number that follows from other numbers is a formula.** Write `=B2*C2`, not the product you worked
   out in Python. The person who opens the workbook changes an input and expects the rest to move.
2. **Calculate it before you hand it over.** openpyxl writes formulas as text with no results; whoever
   opens the file in something that does not calculate sees empty cells. `calculate.py` (below) fills in
   the results and tells you which formulas fail.
3. **Calculate last.** Opening the workbook with openpyxl again and saving it throws the results away.
   Do all your writing and formatting, save, then calculate, and touch nothing after.

## Making a workbook

```python
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.formatting.rule import CellIsRule
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

wb = Workbook()
ws = wb.active
ws.title = 'Holdings'

ws.append(['Symbol', 'Shares', 'Price', 'Value', 'Weight'])
rows = [('AMD', 10, 162.50), ('PAYX', 4, 118.00), ('MSFT', 3, 512.92)]
for i, (symbol, shares, price) in enumerate(rows, start=2):
    ws.append([symbol, shares, price, f'=B{i}*C{i}', f'=D{i}/$D${len(rows) + 2}'])
last = len(rows) + 1
total = last + 1
ws[f'A{total}'] = 'Total'
ws[f'D{total}'] = f'=SUM(D2:D{last})'

# the look: a header that stays put, numbers that read as money and percentages
for cell in ws[1]:
    cell.font = Font(bold=True, color='FFFFFF')
    cell.fill = PatternFill('solid', fgColor='222222')
    cell.alignment = Alignment(horizontal='center')
ws.freeze_panes = 'A2'
for row in ws.iter_rows(min_row=2, max_row=total):
    row[2].number_format = '#,##0.00'
    row[3].number_format = '#,##0.00'
    row[4].number_format = '0.0%'
ws[f'A{total}'].font = ws[f'D{total}'].font = Font(bold=True)
for col, width in zip('ABCDE', (12, 10, 12, 14, 10)):
    ws.column_dimensions[col].width = width

# a weight above 60% stands out
ws.conditional_formatting.add(f'E2:E{last}', CellIsRule(operator='greaterThan', formula=['0.6'], font=Font(color='C00000', bold=True)))

# a cell that only takes values from a list
choice = DataValidation(type='list', formula1='"Buy,Hold,Sell"', allow_blank=True)
ws.add_data_validation(choice)
ws['G1'] = 'Decision'
choice.add(f'G2:G{last}')

chart = BarChart()
chart.title = 'Value by holding'
chart.add_data(Reference(ws, min_col=4, min_row=1, max_row=last), titles_from_data=True)
chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=last))
ws.add_chart(chart, 'I2')

wb.save('/mnt/user-data/outputs/holdings.xlsx')
```

```bash
python3 /mnt/skills/xlsx/scripts/calculate.py /mnt/user-data/outputs/holdings.xlsx
# {"file": "...", "sheets": 1, "formulas": 7, "errors": 0}
```

`"errors"` must be 0. Otherwise it lists the cells, by kind:

| It says | Usually |
|---|---|
| `#REF!` | the formula points at a cell or sheet that is not there (a row was removed, a name is misspelled) |
| `#DIV/0!` | a divisor is zero or empty: guard it, `=IF(B3=0,"",A3/B3)` |
| `#NAME?` | a function name LibreOffice and Excel do not share, or text without quotes |
| `#VALUE!` | arithmetic on text: a number stored as a string |
| `#N/A` | a lookup found nothing |
| `"empty"` | a formula that came to nothing at all: often a reference to a blank cell |

Fix the formula in your script, write the workbook again, calculate again.

## A model somebody will work with

- **Inputs on a sheet of their own** (`Inputs` or `Assumptions`), each with a label and its unit; every
  other sheet refers to them. No typed number inside a formula: `=B5*(1+Inputs!$B$3)`, not `=B5*1.05`.
- **One thing per column, one period per column or row, all the way across.** No merged cells in a table,
  no blank rows inside one.
- **The custom is:** typed inputs in blue (`Font(color='0000FF')`), formulas in black. Follow it; people
  who read models expect it.
- **Dates are dates** (`datetime.date`), with a `number_format` such as `'yyyy-mm-dd'` or `'mmm yyyy'`.
- **Negative numbers in brackets** for money: `'#,##0;(#,##0)'`. Percentages as `'0.0%'`.
- **A check row** where the figures must agree (`=D12-SUM(D2:D11)` should be 0). Say in your answer that
  it is there and what it shows.
- Keep to functions both Excel and LibreOffice have (`SUM`, `SUMIFS`, `INDEX`/`MATCH`, `XLOOKUP`, `IF`,
  `IFERROR`, `ROUND`, `NPV`, `IRR`, `PMT`). `calculate.py` reports `#NAME?` for one that is not.

## Changing a workbook somebody gave you

```python
from openpyxl import load_workbook
wb = load_workbook('/mnt/user-data/uploads/model.xlsx')      # keep_vba=True for an .xlsm
ws = wb['Model']
ws['C7'] = 0.08                                              # change an input
ws.insert_rows(12)                                           # formulas elsewhere are NOT shifted for you
wb.save('/mnt/user-data/outputs/model-updated.xlsx')         # a new name: never over the upload
```

Then `calculate.py` on the new file. Know what openpyxl does not carry over: it keeps cells, formulas,
styles, charts it made itself and most settings, but **pictures, shapes and some charts made in Excel are
dropped** when it saves. If the workbook has those, tell the user what was lost, or change only what you
must and say so. Never round-trip a formatted workbook through pandas: `df.to_excel` writes values only,
and the formulas and formatting are gone.

## From a table of data

```python
import pandas as pd
df = pd.read_csv('/mnt/user-data/uploads/trades.csv')
with pd.ExcelWriter('/mnt/user-data/outputs/trades.xlsx', engine='openpyxl') as xl:
    df.to_excel(xl, sheet_name='Trades', index=False)
    summary = df.groupby('symbol', as_index=False)['amount'].sum()
    summary.to_excel(xl, sheet_name='By symbol', index=False)
    ws = xl.sheets['Trades']
    ws.freeze_panes = 'A2'
    ws.auto_filter.ref = ws.dimensions
```

An old `.xls` into one you can edit: `python3 /mnt/skills/kit/convert.py old.xls xlsx`.
A sheet as a PDF or a CSV: `python3 /mnt/skills/kit/convert.py book.xlsx pdf` (or `csv`: the first sheet).

## Before you hand it over

1. `calculate.py` says `"errors": 0`.
2. `extract-text book.xlsx` and read the numbers: are the totals what they should be? Is a column empty
   that should not be?
3. It is in `/mnt/user-data/outputs/`, and you called `present_files`.

Say what is in the workbook: which sheets, where the inputs are, what the check shows.
