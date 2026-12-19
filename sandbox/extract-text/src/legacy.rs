//! Word 97-2003 (`.doc`) and Excel 97-2003 (`.xls`).
//!
//! Both are OLE2 Compound File containers holding a single binary stream. The
//! `cfb` crate opens the container; everything inside it is parsed here, so the
//! only thing gained from outside the crate is the directory structure of the
//! file — no external program and no format-specific dependency.
//!
//! `.doc` text lives in the WordDocument stream but is *not* contiguous: the
//! piece table in the Table stream maps character positions to offsets, and
//! each piece is either 8-bit or UTF-16. `.xls` is a flat sequence of BIFF8
//! records whose strings live in a shared string table that may straddle
//! CONTINUE record boundaries.

use std::io::Read;
use std::path::Path;

use crate::{ExtractError, Limits};

fn other(msg: impl std::fmt::Display) -> ExtractError {
    ExtractError::Other(msg.to_string())
}

/// Read one named stream out of a compound file.
fn stream(comp: &mut cfb::CompoundFile<std::fs::File>, name: &str) -> Option<Vec<u8>> {
    let mut s = comp.open_stream(name).ok()?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn u16le(b: &[u8], at: usize) -> u16 {
    if at + 2 > b.len() {
        return 0;
    }
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn u32le(b: &[u8], at: usize) -> u32 {
    if at + 4 > b.len() {
        return 0;
    }
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

// ---------------------------------------------------------------------------
// .doc — Word 97-2003
// ---------------------------------------------------------------------------

pub fn extract_doc(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let mut comp = cfb::open(path).map_err(|e| other(format!("doc: {e}")))?;
    let doc = stream(&mut comp, "WordDocument")
        .ok_or_else(|| other("doc: no WordDocument stream (not a Word 97-2003 file?)"))?;
    if u16le(&doc, 0) != 0xA5EC {
        return Err(other("doc: bad FIB signature (not a Word 97-2003 file?)"));
    }
    // Bit 9 of the FIB flags picks which of the two table streams is live.
    let table_name = if (u16le(&doc, 0x0A) >> 9) & 1 == 1 { "1Table" } else { "0Table" };
    let table = stream(&mut comp, table_name)
        .or_else(|| stream(&mut comp, if table_name == "1Table" { "0Table" } else { "1Table" }))
        .ok_or_else(|| other("doc: no table stream"))?;

    let fc_clx = u32le(&doc, 0x01A2) as usize;
    let lcb_clx = u32le(&doc, 0x01A6) as usize;
    let pieces = piece_table(&table, fc_clx, lcb_clx)
        .ok_or_else(|| other("doc: could not read the piece table"))?;

    let mut raw = String::new();
    for p in pieces {
        raw.push_str(&piece_text(&doc, &p));
    }
    let out = clean_doc_text(&raw);
    limits.check_total("doc", &out)?;
    Ok(out)
}

/// One run of text: where it starts in the WordDocument stream, how many
/// characters it covers, and whether those characters are 8-bit or UTF-16.
struct Piece {
    offset: usize,
    chars: usize,
    compressed: bool,
}

/// Parse the CLX at `fc..fc+lcb` of the table stream into text pieces.
///
/// The CLX is a sequence of optional `Prc` blocks (formatting, skipped) ending
/// in a `Pcdt`, which holds a `PlcPcd`: `n+1` character positions followed by
/// `n` 8-byte piece descriptors.
fn piece_table(table: &[u8], fc: usize, lcb: usize) -> Option<Vec<Piece>> {
    let clx = table.get(fc..fc.checked_add(lcb)?)?;
    let mut i = 0usize;
    // Skip any leading Prc blocks to reach the Pcdt.
    while i < clx.len() {
        match clx[i] {
            0x01 => {
                let cb = u16le(clx, i + 1) as usize;
                i = i.checked_add(3)?.checked_add(cb)?;
            }
            0x02 => {
                i += 1;
                break;
            }
            _ => return None,
        }
    }
    let lcb_pcdt = u32le(clx, i) as usize;
    i += 4;
    let plc = clx.get(i..i.checked_add(lcb_pcdt)?)?;
    if plc.len() < 4 {
        return None;
    }
    // lcb = 4*(n+1) + 8*n  =>  n = (lcb - 4) / 12
    let n = (plc.len() - 4) / 12;
    let cps_end = 4 * (n + 1);
    let mut pieces = Vec::with_capacity(n);
    for k in 0..n {
        let cp_start = u32le(plc, 4 * k) as usize;
        let cp_end = u32le(plc, 4 * (k + 1)) as usize;
        let pcd = cps_end + 8 * k;
        let fc_raw = u32le(plc, pcd + 2);
        // Bit 30 set means the run is 8-bit; the real offset is then halved.
        let compressed = fc_raw & 0x4000_0000 != 0;
        let mut offset = (fc_raw & 0x3FFF_FFFF) as usize;
        if compressed {
            offset /= 2;
        }
        pieces.push(Piece {
            offset,
            chars: cp_end.saturating_sub(cp_start),
            compressed,
        });
    }
    Some(pieces)
}

fn piece_text(doc: &[u8], p: &Piece) -> String {
    if p.compressed {
        let end = p.offset.saturating_add(p.chars).min(doc.len());
        doc.get(p.offset..end)
            .map(|b| b.iter().map(|&c| cp1252_doc(c)).collect())
            .unwrap_or_default()
    } else {
        let end = p.offset.saturating_add(p.chars * 2).min(doc.len());
        let bytes = doc.get(p.offset..end).unwrap_or(&[]);
        let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    }
}

/// Word's 8-bit runs are Windows-1252 with a handful of typographic characters
/// in the 0x80..0x9F range that Latin-1 leaves as controls.
fn cp1252_doc(b: u8) -> char {
    match b {
        0x82 => '\u{201A}', 0x83 => '\u{0192}', 0x84 => '\u{201E}', 0x85 => '\u{2026}',
        0x86 => '\u{2020}', 0x87 => '\u{2021}', 0x88 => '\u{02C6}', 0x89 => '\u{2030}',
        0x8A => '\u{0160}', 0x8B => '\u{2039}', 0x8C => '\u{0152}', 0x91 => '\u{2018}',
        0x92 => '\u{2019}', 0x93 => '\u{201C}', 0x94 => '\u{201D}', 0x95 => '\u{2022}',
        0x96 => '\u{2013}', 0x97 => '\u{2014}', 0x98 => '\u{02DC}', 0x99 => '\u{2122}',
        0x9A => '\u{0161}', 0x9B => '\u{203A}', 0x9C => '\u{0153}', 0x9F => '\u{0178}',
        0x80 => '\u{20AC}',
        other => other as char,
    }
}

/// Turn Word's control characters into text structure.
///
/// `\r` ends a paragraph, `\x07` ends a table cell, `\x0b` is a line break.
/// A field is `\x13 instruction \x14 result \x15`: the instruction is machinery
/// (`HYPERLINK "http://…"`) and is dropped, the result is what the reader sees
/// and is kept.
fn clean_doc_text(raw: &str) -> String {
    let mut paras: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_field_instruction = false;

    for ch in raw.chars() {
        match ch {
            '\u{13}' => in_field_instruction = true,
            '\u{14}' | '\u{15}' => in_field_instruction = false,
            _ if in_field_instruction => {}
            '\r' | '\u{0c}' => paras.push(std::mem::take(&mut cur)),
            '\u{07}' => cur.push('\t'), // cell / row end
            '\u{0b}' => cur.push('\n'), // line break inside a paragraph
            '\u{1e}' => cur.push('-'),  // non-breaking hyphen
            '\u{1f}' => {}              // optional hyphen: invisible
            '\u{a0}' => cur.push(' '),  // non-breaking space
            // Remaining control codes mark embedded objects and note anchors.
            c if (c as u32) < 0x20 && c != '\t' && c != '\n' => {}
            c => cur.push(c),
        }
    }
    paras.push(cur);

    let body = paras
        .iter()
        .map(|p| p.trim_end())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    body.trim().to_string()
}

// ---------------------------------------------------------------------------
// .xls — Excel 97-2003 (BIFF8)
// ---------------------------------------------------------------------------

/// Extract an Excel 97-2003 workbook as `## Sheet: name` blocks of tab-joined
/// rows — the same shape `xlsx`, `ods` and `csv` produce.
pub fn extract_xls(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let sheets = parse_xls(path)?;
    let mut blocks = Vec::new();
    for (name, rows) in sheets {
        if rows.is_empty() {
            blocks.push(format!("## Sheet: {name}"));
        } else {
            let body = rows.iter().map(|r| r.join("\t")).collect::<Vec<_>>().join("\n");
            blocks.push(format!("## Sheet: {name}\n\n{body}"));
        }
    }
    let out = crate::zip_formats::collapse_blank_lines(&blocks.join("\n\n"));
    limits.check_total("xls", &out)?;
    Ok(out)
}

/// Structured rows for `--tables`.
pub fn extract_xls_tables(
    path: &Path,
    _limits: &Limits,
) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    parse_xls(path)
}

/// Upper bound on a row's column count, matching the xlsx path: the row/column
/// indices come from the file and must not be able to drive a huge allocation.
const MAX_COLS: usize = 16_384;
const MAX_ROWS: usize = 1_048_576;

/// One BIFF record: id, and the payload with any CONTINUE records appended.
struct Record {
    id: u16,
    data: Vec<u8>,
    /// Byte offset in `data` where each CONTINUE segment begins. The shared
    /// string table needs these: a string may straddle a boundary, and the
    /// 8-bit/UTF-16 flag is restated at the start of the continuation.
    breaks: Vec<usize>,
}

/// Split a BIFF stream into records, folding CONTINUE (0x003C) into its owner.
fn records(stream: &[u8]) -> Vec<Record> {
    let mut out: Vec<Record> = Vec::new();
    let mut i = 0usize;
    while i + 4 <= stream.len() {
        let id = u16le(stream, i);
        let len = u16le(stream, i + 2) as usize;
        let start = i + 4;
        let end = start.saturating_add(len).min(stream.len());
        let payload = &stream[start..end];
        if id == 0x003C {
            // CONTINUE: belongs to the previous record.
            if let Some(prev) = out.last_mut() {
                prev.breaks.push(prev.data.len());
                prev.data.extend_from_slice(payload);
            }
        } else {
            out.push(Record { id, data: payload.to_vec(), breaks: Vec::new() });
        }
        i = end;
        if len == 0 && id == 0 {
            break; // padding
        }
    }
    out
}

pub(crate) fn parse_xls(path: &Path) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    let mut comp = cfb::open(path).map_err(|e| other(format!("xls: {e}")))?;
    let book = stream(&mut comp, "Workbook")
        .or_else(|| stream(&mut comp, "Book"))
        .ok_or_else(|| other("xls: no Workbook stream (not an Excel 97-2003 file?)"))?;

    let recs = records(&book);
    // Sheet names and where each sheet's records begin in the stream.
    let mut sheet_defs: Vec<(u32, String)> = Vec::new();
    let mut sst: Vec<String> = Vec::new();
    for r in &recs {
        match r.id {
            0x0085 => {
                // BOUNDSHEET: position(4) visibility(1) type(1) then a short string.
                let pos = u32le(&r.data, 0);
                let name = short_string(&r.data, 6).unwrap_or_default();
                sheet_defs.push((pos, name));
            }
            0x00FC => sst = parse_sst(r),
            _ => {}
        }
    }
    if sheet_defs.is_empty() {
        return Err(other("xls: no sheets in workbook"));
    }

    // Cells carry no sheet id, so walk the raw stream from each sheet's BOF.
    let mut out = Vec::new();
    for (pos, name) in &sheet_defs {
        let from = *pos as usize;
        let slice = book.get(from..).unwrap_or(&[]);
        out.push((name.clone(), sheet_rows(slice, &sst)));
    }
    Ok(out)
}

/// Collect one sheet's cells, stopping at its EOF record.
fn sheet_rows(slice: &[u8], sst: &[String]) -> Vec<Vec<String>> {
    let mut cells: Vec<(usize, usize, String)> = Vec::new();
    for r in records(slice) {
        match r.id {
            0x000A => break, // EOF: end of this sheet
            0x00FD => {
                // LABELSST: row col xf isst
                let idx = u32le(&r.data, 6) as usize;
                if let Some(s) = sst.get(idx) {
                    push_cell(&mut cells, &r.data, s.clone());
                }
            }
            0x0204 => {
                // LABEL: an inline string rather than an SST index.
                if let Some(s) = long_string(&r.data, 6) {
                    push_cell(&mut cells, &r.data, s);
                }
            }
            0x027E => {
                let v = rk_value(u32le(&r.data, 6));
                push_cell(&mut cells, &r.data, fmt_num(v));
            }
            0x00BD => {
                // MULRK: one row, a run of columns, each with its own RK.
                let row = u16le(&r.data, 0) as usize;
                let col0 = u16le(&r.data, 2) as usize;
                let n = r.data.len().saturating_sub(6) / 6;
                for k in 0..n {
                    let v = rk_value(u32le(&r.data, 4 + k * 6 + 2));
                    push_at(&mut cells, row, col0 + k, fmt_num(v));
                }
            }
            0x0203 => {
                // NUMBER: an IEEE double.
                if r.data.len() >= 14 {
                    let mut b = [0u8; 8];
                    b.copy_from_slice(&r.data[6..14]);
                    push_cell(&mut cells, &r.data, fmt_num(f64::from_bits(u64::from_le_bytes(b))));
                }
            }
            0x0006 => {
                // FORMULA: a cached numeric result, unless the sentinel marks a
                // string/bool/error result (a STRING record then follows).
                if r.data.len() >= 14 && u16le(&r.data, 12) != 0xFFFF {
                    let mut b = [0u8; 8];
                    b.copy_from_slice(&r.data[6..14]);
                    push_cell(&mut cells, &r.data, fmt_num(f64::from_bits(u64::from_le_bytes(b))));
                }
            }
            _ => {}
        }
    }
    build_rows(cells)
}

fn push_cell(cells: &mut Vec<(usize, usize, String)>, data: &[u8], text: String) {
    push_at(cells, u16le(data, 0) as usize, u16le(data, 2) as usize, text);
}

fn push_at(cells: &mut Vec<(usize, usize, String)>, row: usize, col: usize, text: String) {
    if row < MAX_ROWS && col < MAX_COLS && !text.is_empty() {
        // Control characters would corrupt the tab-separated grid.
        let text = text
            .chars()
            .map(|c| if c == '\n' || c == '\t' || c == '\r' { ' ' } else { c })
            .collect();
        cells.push((row, col, text));
    }
}

/// Lay sparse cells out into a dense grid, padding gaps like the xlsx path.
fn build_rows(cells: Vec<(usize, usize, String)>) -> Vec<Vec<String>> {
    let Some(max_row) = cells.iter().map(|c| c.0).max() else {
        return Vec::new();
    };
    let mut rows: Vec<Vec<String>> = vec![Vec::new(); max_row + 1];
    for (r, c, text) in cells {
        let row = &mut rows[r];
        if row.len() <= c {
            row.resize(c + 1, String::new());
        }
        row[c] = text;
    }
    while rows.last().is_some_and(|r| r.iter().all(|c| c.is_empty())) {
        rows.pop();
    }
    rows
}

/// BIFF's packed number: either a 30-bit signed integer or the top 30 bits of a
/// double, optionally divided by 100.
fn rk_value(rk: u32) -> f64 {
    let v = if rk & 2 != 0 {
        ((rk as i32) >> 2) as f64
    } else {
        f64::from_bits(((rk & 0xFFFF_FFFC) as u64) << 32)
    };
    if rk & 1 != 0 {
        v / 100.0
    } else {
        v
    }
}

/// Render a number the way the spreadsheet formats show it: whole values keep
/// no decimal point, matching what the xlsx extractor emits from `<v>`.
fn fmt_num(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        let s = format!("{v}");
        s
    }
}

/// An XLUnicodeString with a one-byte character count (used by BOUNDSHEET).
fn short_string(data: &[u8], at: usize) -> Option<String> {
    let cch = *data.get(at)? as usize;
    read_string(data, at + 1, cch).map(|(s, _)| s)
}

/// An XLUnicodeString with a two-byte character count (used by LABEL).
fn long_string(data: &[u8], at: usize) -> Option<String> {
    let cch = u16le(data, at) as usize;
    read_string(data, at + 2, cch).map(|(s, _)| s)
}

/// Read `cch` characters starting at the flags byte in `at`. Returns the text
/// and the offset just past it.
fn read_string(data: &[u8], at: usize, cch: usize) -> Option<(String, usize)> {
    let grbit = *data.get(at)?;
    let wide = grbit & 0x01 != 0;
    let rich = grbit & 0x08 != 0;
    let ext = grbit & 0x04 != 0;
    let mut i = at + 1;
    let mut runs = 0usize;
    let mut ext_len = 0usize;
    if rich {
        runs = u16le(data, i) as usize;
        i += 2;
    }
    if ext {
        ext_len = u32le(data, i) as usize;
        i += 4;
    }
    let bytes = if wide { cch * 2 } else { cch };
    let end = i.checked_add(bytes)?.min(data.len());
    let chunk = data.get(i..end)?;
    let text = if wide {
        let units: Vec<u16> = chunk.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        chunk.iter().map(|&b| cp1252_doc(b)).collect()
    };
    Some((text, end + runs * 4 + ext_len))
}

/// The shared string table. Strings may straddle a CONTINUE boundary, and the
/// continuation restates the 8-bit/UTF-16 flag, so segment starts are honoured.
fn parse_sst(r: &Record) -> Vec<String> {
    let unique = u32le(&r.data, 4) as usize;
    let mut out = Vec::with_capacity(unique.min(1 << 20));
    let mut i = 8usize;
    while out.len() < unique && i + 3 <= r.data.len() {
        let cch = u16le(&r.data, i) as usize;
        let Some((mut text, mut next)) = read_string(&r.data, i + 2, cch) else {
            break;
        };
        // If the string ran past the next CONTINUE boundary, the remainder was
        // written with a fresh flags byte; re-read the tail from there.
        if let Some(&brk) = r.breaks.iter().find(|&&b| b > i && b < next) {
            let taken = chars_before(&r.data, i + 2, brk);
            let rest = cch.saturating_sub(taken);
            if rest > 0 {
                if let Some((tail, tail_end)) = read_string(&r.data, brk, rest) {
                    text = format!("{}{}", head_text(&r.data, i + 2, brk), tail);
                    next = tail_end;
                }
            }
        }
        out.push(text);
        i = next;
    }
    out
}

/// How many characters of a string fit before a CONTINUE boundary.
fn chars_before(data: &[u8], at: usize, brk: usize) -> usize {
    let wide = data.get(at).is_some_and(|g| g & 0x01 != 0);
    let body = at + 1;
    let bytes = brk.saturating_sub(body);
    if wide {
        bytes / 2
    } else {
        bytes
    }
}

/// The part of a split string that fell before the boundary.
fn head_text(data: &[u8], at: usize, brk: usize) -> String {
    let n = chars_before(data, at, brk);
    read_string(data, at, n).map(|(s, _)| s).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{clean_doc_text, cp1252_doc, fmt_num, read_string, rk_value};

    /// BIFF packs a number four different ways depending on two flag bits.
    #[test]
    fn decodes_every_rk_variant() {
        assert_eq!(rk_value(100 << 2 | 0b10), 100.0); // integer
        // The integer occupies the top 30 bits, so it is shifted into place.
        assert_eq!(rk_value(((-5i32) << 2) as u32 | 0b10), -5.0);
        assert_eq!(rk_value(12345 << 2 | 0b11), 123.45); // integer / 100
        // Float variant: the top 30 bits of an f64.
        let bits = (1.5f64).to_bits();
        assert_eq!(rk_value((bits >> 32) as u32 & 0xFFFF_FFFC), 1.5);
    }

    /// Whole values must not gain a decimal point, matching the xlsx output.
    #[test]
    fn formats_numbers_like_a_spreadsheet() {
        assert_eq!(fmt_num(85.0), "85");
        assert_eq!(fmt_num(-3.0), "-3");
        assert_eq!(fmt_num(0.785), "0.785");
    }

    /// A Word field is `\x13 instruction \x14 result \x15`; only the result is
    /// what the reader sees, so `HYPERLINK "http://…"` must not reach the text.
    #[test]
    fn drops_field_instructions_keeps_results() {
        let raw = "Bak: \u{13}HYPERLINK \"http://x/\"\u{14}buraya\u{15}\rson\r";
        assert_eq!(clean_doc_text(raw), "Bak: buraya\n\nson");
    }

    /// Word's control characters carry structure, not text.
    #[test]
    fn maps_word_control_characters() {
        // \x07 ends a cell, \r ends a paragraph, \x1f is an invisible hyphen.
        assert_eq!(clean_doc_text("a\u{07}b\u{07}\rc\u{1f}d\r"), "a\tb\n\ncd");
        // \x0b is a line break inside one paragraph, not a new paragraph.
        assert_eq!(clean_doc_text("bir\u{0b}iki\r"), "bir\niki");
    }

    /// Word's 8-bit runs are Windows-1252, where 0x92 is a curly apostrophe
    /// rather than a control character.
    #[test]
    fn decodes_cp1252_typography() {
        assert_eq!(cp1252_doc(0x92), '\u{2019}');
        assert_eq!(cp1252_doc(0x96), '\u{2013}');
        assert_eq!(cp1252_doc(b'A'), 'A');
        assert_eq!(cp1252_doc(0xE7), 'ç'); // Latin-1 range passes through
    }

    /// BIFF strings are 8-bit or UTF-16 depending on a flags byte.
    #[test]
    fn reads_both_string_widths() {
        // grbit 0x00 -> compressed, one byte per character.
        let data = [0x00, b'A', b'B', b'C'];
        assert_eq!(read_string(&data, 0, 3).unwrap().0, "ABC");
        // grbit 0x01 -> UTF-16LE.
        let data = [0x01, 0x41, 0x00, 0x42, 0x00];
        assert_eq!(read_string(&data, 0, 2).unwrap().0, "AB");
    }
}
