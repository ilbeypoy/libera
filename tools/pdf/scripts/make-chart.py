#!/usr/bin/env python3
"""House chart for Libera report PDFs — plots a stock's REAL price series.

This DEMANDS real data: it reads a CSV you already pulled with `data_fetch` (kind:"history")
and plots that stock's actual close + SMA50/SMA200 in the house monochrome style. There is NO
synthetic/placeholder fallback — a chart in a report must show real prices or it must fail.

Usage:
    python3 make-chart.py <csv_path> <TICKER> [out.png]

    # one ticker's history:
    #   data_fetch(kind:"history", symbol:"DELL", timeframe:"1D", from:"2026-01-01")
    #   -> writes e.g. DELL_1D.csv  (columns: time,open,high,low,close,volume)
    python3 make-chart.py DELL_1D.csv DELL        # -> dell.png

    # a combined multi-ticker file (has a `symbol` column) — pass the ticker to filter:
    python3 make-chart.py watchlist_1D.csv PLTR   # -> pltr.png

pdflatex includes the PNG directly:  \\includegraphics[width=\\lbfigwidth]{dell.png}
"""
import sys
import matplotlib
matplotlib.use("Agg")  # headless — no display in the sandbox
import matplotlib.pyplot as plt
import pandas as pd


def die(msg: str) -> None:
    # Loud, non-zero exit → the caller must NOT proceed as if a chart was produced.
    print(f"make-chart ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


if len(sys.argv) < 3:
    die("usage: make-chart.py <csv_path> <TICKER> [out.png] — a real data CSV is required")

csv_path, ticker = sys.argv[1], sys.argv[2]
out = sys.argv[3] if len(sys.argv) > 3 else f"{ticker.lower()}.png"

try:
    df = pd.read_csv(csv_path)
except Exception as e:  # noqa: BLE001
    die(f"could not read {csv_path}: {e} — fetch it first with data_fetch(kind:'history')")

if df.empty:
    die(f"{csv_path} is empty — no price rows to plot")

# Multi-ticker combined file → filter to this ticker (tolerate a .US / .EXCH suffix, any case).
for sym_col in ("symbol", "code", "Symbol", "Code"):
    if sym_col in df.columns:
        t = ticker.upper().split(".")[0]
        df = df[df[sym_col].astype(str).str.upper().str.split(".").str[0] == t]
        break

if df.empty:
    die(f"no rows for {ticker} in {csv_path}")

# Locate the close + time columns across the shapes EODHD/data_fetch can produce.
close_col = next((c for c in ("close", "adjusted_close", "adj_close", "Close", "adjClose") if c in df.columns), None)
if close_col is None:
    die(f"no close column in {csv_path} (columns: {list(df.columns)})")
time_col = next((c for c in ("time", "date", "datetime", "Date", "timestamp") if c in df.columns), None)

# Chronological order — an unsorted CSV would zigzag the line AND pick the wrong up/down accent
# color (up is decided from first vs last bar). data_fetch usually writes ascending, but don't assume.
if time_col is not None:
    df = df.sort_values(time_col, kind="stable").reset_index(drop=True)

price = pd.to_numeric(df[close_col], errors="coerce").dropna()
if len(price) < 2:
    die(f"only {len(price)} valid close values for {ticker} — not enough to chart")

if time_col is not None:
    x = pd.to_datetime(df.loc[price.index, time_col], errors="coerce")
    if x.notna().all():
        idx = x
    else:
        idx = range(len(price))
else:
    idx = range(len(price))
price = price.reset_index(drop=True)
xs = list(idx)

sma50 = price.rolling(50).mean()
sma200 = price.rolling(200).mean()
up = price.iloc[-1] >= price.iloc[0]

fig, ax = plt.subplots(figsize=(4.0, 2.3))
if sma200.notna().any():
    ax.plot(xs, sma200, color="#bdbdbd", lw=1.0, ls=(0, (1, 2)), label="SMA 200")
if sma50.notna().any():
    ax.plot(xs, sma50, color="#8a8a8a", lw=1.0, ls=(0, (4, 2)), label="SMA 50")
ax.plot(xs, price, color="#111111", lw=1.6, label=ticker.upper())
ax.fill_between(xs, price, price.min(), color=("#1A7F37" if up else "#CF222E"), alpha=0.06, linewidth=0)
ax.set_xlabel("Tarih" if time_col else "İşlem günü", fontsize=7.5)
ax.set_ylabel("Fiyat (USD)", fontsize=7.5)
ax.tick_params(labelsize=7, length=2)
for spine in ("top", "right"):
    ax.spines[spine].set_visible(False)
ax.grid(True, lw=0.3, alpha=0.28)
ax.legend(fontsize=6.5, frameon=False, loc="best", handlelength=1.8)
if time_col:
    fig.autofmt_xdate(rotation=0, ha="center")
fig.tight_layout(pad=0.3)
fig.savefig(out, dpi=200)  # PNG — included directly by pdflatex
print("wrote", out, f"({len(price)} real bars for {ticker.upper()})")
