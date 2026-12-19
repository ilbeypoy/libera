//! Plain-text and delimiter-separated inputs: `txt`, `md`, `csv`, `tsv`.
//!
//! These carry no container, so extraction is mostly decoding — plus, for
//! csv/tsv, splitting the grid the same way the xlsx extractor does (tab-joined
//! cells, one row per line) so a consumer sees one consistent table shape
//! whichever format the data arrived in.

use std::fs;
use std::path::Path;

use crate::{ExtractError, Limits};

/// Decode a plain-text payload, falling back to a legacy single-byte codepage
/// when the bytes are not valid UTF-8.
///
/// Files exported from Windows are routinely Windows-1254 / ISO-8859-9 rather
/// than UTF-8, and lossy UTF-8 decoding turns every Turkish letter into `?`
/// (`Öğrenci` becomes `??renci`) — silent corruption of exactly the characters
/// that matter. Windows-1254 is a superset of ISO-8859-9 and differs from
/// Windows-1252 only at six Icelandic code points, so it is the safest default
/// for European text. The assumption is reported on stderr, never hidden.
fn decode_text(raw: &[u8], what: &str) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        Err(_) => {
            eprintln!(
                "warning: {what}: not valid UTF-8; decoded as Windows-1254 \
                 (Turkish/Latin legacy codepage)"
            );
            raw.iter().map(|&b| cp1254(b)).collect()
        }
    }
}

/// Map one Windows-1254 byte to its Unicode character. Bytes below 0x80 are
/// ASCII; 0xA0..=0xFF follow ISO-8859-9; 0x80..=0x9F are the CP1252 extras with
/// the Turkish substitutions applied.
fn cp1254(b: u8) -> char {
    match b {
        0x00..=0x7F => b as char,
        // CP1252/1254 punctuation block.
        0x80 => '\u{20AC}', 0x82 => '\u{201A}', 0x83 => '\u{0192}', 0x84 => '\u{201E}',
        0x85 => '\u{2026}', 0x86 => '\u{2020}', 0x87 => '\u{2021}', 0x88 => '\u{02C6}',
        0x89 => '\u{2030}', 0x8A => '\u{0160}', 0x8B => '\u{2039}', 0x8C => '\u{0152}',
        0x91 => '\u{2018}', 0x92 => '\u{2019}', 0x93 => '\u{201C}', 0x94 => '\u{201D}',
        0x95 => '\u{2022}', 0x96 => '\u{2013}', 0x97 => '\u{2014}', 0x98 => '\u{02DC}',
        0x99 => '\u{2122}', 0x9A => '\u{0161}', 0x9B => '\u{203A}', 0x9C => '\u{0153}',
        0x9F => '\u{0178}',
        // ISO-8859-9 diverges from Latin-1 at exactly these six positions.
        0xD0 => '\u{011E}', // Ğ
        0xDD => '\u{0130}', // İ
        0xDE => '\u{015E}', // Ş
        0xF0 => '\u{011F}', // ğ
        0xFD => '\u{0131}', // ı
        0xFE => '\u{015F}', // ş
        // Everything else matches Latin-1, where the byte is the code point.
        other => char::from_u32(other as u32).unwrap_or('\u{FFFD}'),
    }
}

/// Read a plain-text document. Content passes through unchanged apart from
/// newline normalisation, so Markdown keeps its formatting.
pub fn extract_text_file(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let raw = fs::read(path)?;
    let out = decode_text(&raw, "text").replace("\r\n", "\n").replace('\r', "\n");
    limits.check_total("text", &out)?;
    Ok(out)
}

/// Extract a csv/tsv file as tab-joined rows — the same shape `extract_xlsx`
/// produces, so downstream code handles one table representation.
pub fn extract_csv(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let rows = parse_delimited(path)?;
    let out = rows
        .iter()
        .map(|r| r.join("\t"))
        .collect::<Vec<_>>()
        .join("\n");
    limits.check_total("csv", &out)?;
    Ok(out)
}

/// Structured rows for `--tables`, mirroring [`crate::zip_formats::extract_xlsx_tables`].
/// The sheet is named after the file so the output shape matches xlsx exactly.
pub fn extract_csv_tables(
    path: &Path,
    _limits: &Limits,
) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("sheet")
        .to_string();
    Ok(vec![(name, parse_delimited(path)?)])
}

/// Split a csv/tsv file into rows of fields, honouring RFC 4180 quoting: a
/// quoted field may contain the delimiter, newlines, and `""` for a literal
/// quote. The delimiter is taken from the extension, falling back to whichever
/// of `,` / `;` / `\t` dominates the first line.
fn parse_delimited(path: &Path) -> Result<Vec<Vec<String>>, ExtractError> {
    let raw = fs::read(path)?;
    let text = decode_text(&raw, "csv");
    // A UTF-8 BOM would otherwise become part of the first header cell.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let delim = pick_delimiter(path, text);

    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"'); // "" is an escaped quote
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == delim {
            row.push(std::mem::take(&mut field));
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(c);
        }
    }
    // A file with no trailing newline still has a final field/row to flush.
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    // Drop trailing blank rows so a trailing newline doesn't add an empty line.
    while rows.last().is_some_and(|r| r.iter().all(|f| f.is_empty())) {
        rows.pop();
    }
    Ok(rows)
}

/// `.tsv` is tab-separated by definition; for `.csv` the separator is whichever
/// candidate appears most on the first line (European exports often use `;`).
fn pick_delimiter(path: &Path, text: &str) -> char {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "tsv" || ext == "tab" {
        return '\t';
    }
    let first = text.lines().next().unwrap_or("");
    [',', ';', '\t']
        .into_iter()
        .max_by_key(|&d| first.matches(d).count())
        .filter(|&d| first.contains(d))
        .unwrap_or(',')
}

#[cfg(test)]
mod tests {
    use super::{decode_text, parse_delimited};

    /// Turkish files saved on Windows are Latin-5/CP1254, not UTF-8; lossy UTF-8
    /// decoding used to replace every Turkish letter with U+FFFD.
    #[test]
    fn decodes_turkish_legacy_codepage() {
        // "Öğrenci şifresi çalıştı, İstanbul" in ISO-8859-9.
        let bytes = b"\xd6\xf0renci \xfeifresi \xe7al\xfd\xfet\xfd, \xddstanbul";
        assert_eq!(
            decode_text(bytes, "test"),
            "Öğrenci şifresi çalıştı, İstanbul"
        );
        // Valid UTF-8 must be passed straight through, untouched.
        assert_eq!(decode_text("Öğrenci".as_bytes(), "test"), "Öğrenci");
    }
    use std::io::Write;

    fn tmp(name: &str, body: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("csv_{}_{name}", std::process::id()));
        std::fs::File::create(&p).unwrap().write_all(body.as_bytes()).unwrap();
        p
    }

    #[test]
    fn parses_quoting_and_embedded_separators() {
        let p = tmp("q.csv", "ad,not\n\"Yılmaz, Ali\",85\n\"o \"\"dedi\"\"\",90\n");
        assert_eq!(
            parse_delimited(&p).unwrap(),
            vec![
                vec!["ad", "not"],
                vec!["Yılmaz, Ali", "85"],
                vec!["o \"dedi\"", "90"],
            ]
        );
    }

    #[test]
    fn detects_semicolon_and_tab() {
        let p = tmp("s.csv", "a;b;c\n1;2;3");
        assert_eq!(parse_delimited(&p).unwrap()[0], vec!["a", "b", "c"]);
        let p = tmp("t.tsv", "a\tb\n1\t2");
        assert_eq!(parse_delimited(&p).unwrap()[1], vec!["1", "2"]);
    }

    #[test]
    fn strips_bom_and_trailing_blank_rows() {
        let p = tmp("b.csv", "\u{feff}ad,not\nAli,5\n\n");
        let rows = parse_delimited(&p).unwrap();
        assert_eq!(rows[0][0], "ad", "BOM must not stick to the first cell");
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn quoted_field_may_span_lines() {
        let p = tmp("m.csv", "a,b\n\"iki\nsatir\",x");
        assert_eq!(parse_delimited(&p).unwrap()[1], vec!["iki\nsatir", "x"]);
    }
}

// ---------------------------------------------------------------------------
// SRT / WebVTT — subtitle and transcript tracks
// ---------------------------------------------------------------------------

/// Extract a subtitle/transcript track as `[HH:MM:SS] text` lines.
///
/// The timestamp is kept rather than dropped: it is the only link back to the
/// point in the media a line belongs to, and discarding it would be exactly the
/// kind of silent loss this crate avoids elsewhere. Auto-generated tracks repeat
/// each line as they roll, so consecutive duplicates collapse.
pub fn extract_subtitles(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let raw = fs::read(path)?;
    let body = decode_text(&raw, "subtitles").replace("\r\n", "\n").replace('\r', "\n");

    let mut out: Vec<String> = Vec::new();
    let mut last_text = String::new();
    let mut stamp: Option<String> = None;
    let mut lines: Vec<String> = Vec::new();

    // A cue is: [id] / "start --> end" / one or more text lines / blank line.
    let flush = |stamp: &mut Option<String>, lines: &mut Vec<String>, out: &mut Vec<String>, last: &mut String| {
        if lines.is_empty() {
            return;
        }
        let text = clean_cue(&lines.join(" "));
        lines.clear();
        if text.is_empty() || text == *last {
            return; // rolling captions repeat the same line every cue
        }
        match stamp {
            Some(t) => out.push(format!("[{t}] {text}")),
            None => out.push(text.clone()),
        }
        *last = text;
    };

    for line in body.lines() {
        let t = line.trim();
        if t.is_empty() {
            flush(&mut stamp, &mut lines, &mut out, &mut last_text);
            stamp = None;
            continue;
        }
        if t == "WEBVTT" || t.starts_with("NOTE ") || t.starts_with("STYLE") {
            continue;
        }
        if let Some(start) = cue_start(t) {
            // A new timing line ends the previous cue even without a blank line.
            flush(&mut stamp, &mut lines, &mut out, &mut last_text);
            stamp = Some(start);
            continue;
        }
        // A bare integer on its own is an SRT cue number, not content.
        if lines.is_empty() && stamp.is_none() && t.parse::<u32>().is_ok() {
            continue;
        }
        lines.push(t.to_string());
    }
    flush(&mut stamp, &mut lines, &mut out, &mut last_text);

    let out = out.join("\n");
    limits.check_total("subtitles", &out)?;
    Ok(out)
}

/// If `line` is a cue timing line, return its start time as `HH:MM:SS`.
/// Accepts both SRT (`00:00:01,000 --> …`) and WebVTT (`00:00:01.000 --> …`,
/// where the hour component is optional).
fn cue_start(line: &str) -> Option<String> {
    let start = line.split("-->").next()?.trim();
    if !line.contains("-->") {
        return None;
    }
    let hms = start.split(['.', ',']).next()?.trim();
    let parts: Vec<&str> = hms.split(':').collect();
    let nums: Option<Vec<u32>> = parts.iter().map(|p| p.parse::<u32>().ok()).collect();
    let nums = nums?;
    match nums.as_slice() {
        [h, m, s] => Some(format!("{h:02}:{m:02}:{s:02}")),
        [m, s] => Some(format!("00:{m:02}:{s:02}")), // VTT may omit the hour
        _ => None,
    }
}

/// Strip WebVTT inline markup: `<c.classname>`, karaoke timestamps like
/// `<00:00:01.000>`, and voice spans, turning `<v Ali>merhaba</v>` into
/// `Ali: merhaba` so the speaker survives.
fn clean_cue(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(open) = rest.find('<') {
        out.push_str(&rest[..open]);
        let Some(close) = rest[open..].find('>') else {
            break;
        };
        let tag = &rest[open + 1..open + close];
        // <v Speaker> carries who is talking; keep it as a "Name:" prefix.
        if let Some(name) = tag.strip_prefix("v ").or_else(|| tag.strip_prefix("v.")) {
            let name = name.split_whitespace().last().unwrap_or("").trim();
            if !name.is_empty() {
                out.push_str(name);
                out.push_str(": ");
            }
        }
        rest = &rest[open + close + 1..];
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod subtitle_tests {
    use super::{clean_cue, cue_start};

    #[test]
    fn reads_srt_and_vtt_timings() {
        assert_eq!(cue_start("00:01:02,500 --> 00:01:04,000").unwrap(), "00:01:02");
        assert_eq!(cue_start("00:01:02.500 --> 00:01:04.000").unwrap(), "00:01:02");
        assert_eq!(cue_start("01:02.500 --> 01:04.000").unwrap(), "00:01:02"); // no hour
        assert_eq!(cue_start("bu bir cumle"), None);
    }

    #[test]
    fn strips_vtt_markup_and_keeps_speaker() {
        assert_eq!(clean_cue("<v Hoca>bugün türev</v>"), "Hoca: bugün türev");
        assert_eq!(clean_cue("<c.yellow>renkli</c>"), "renkli");
        assert_eq!(clean_cue("bir<00:00:01.000> iki"), "bir iki");
    }
}
