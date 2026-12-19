//! HTML and Jupyter-notebook (.ipynb) extraction.
//!
//! These are the non-zip formats. HTML is flattened to block lines joined by a
//! single newline (script/style content dropped). An .ipynb is parsed as JSON;
//! markdown cells pass through, code cells are wrapped in ``` fences, raw cells
//! are skipped, and cells are joined by a blank line.

use std::fs;
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::Value;

use crate::{ExtractError, Limits};

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

pub fn extract_html(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let raw = fs::read(path)?;
    let html = String::from_utf8_lossy(&raw);
    let out = html_to_text(&html)?;
    limits.check_total("html", &out)?;
    Ok(out)
}

fn local(name: &[u8]) -> &[u8] {
    match name.iter().position(|&b| b == b':') {
        Some(i) => &name[i + 1..],
        None => name,
    }
}

/// Flatten HTML to text: block elements break lines, inline text is collapsed,
/// `<script>`/`<style>`/comment content is dropped. Lines joined by `\n`.
fn html_to_text(html: &str) -> Result<String, ExtractError> {
    let mut reader = Reader::from_str(html);
    let cfg = reader.config_mut();
    cfg.check_end_names = false;
    // Real-world HTML is full of unmatched end tags; tolerate them.
    cfg.allow_unmatched_ends = true;
    // A bare '&' (e.g. "Message & data", "AT&T") is literal text, not the start
    // of an entity — without this quick-xml errors and we'd truncate the page.
    cfg.allow_dangling_amp = true;

    let mut lines: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut skip_depth = 0u32;

    // A block boundary flushes the current line. Trailing spaces are *kept* on
    // the emitted line — the single trim happens later on the whole output, so
    // whitespace between blocks attaches to the preceding line.
    fn flush(lines: &mut Vec<String>, cur: &mut String) {
        if !cur.is_empty() {
            lines.push(std::mem::take(cur));
        }
    }

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local(e.name().as_ref()).to_ascii_lowercase();
                match name.as_slice() {
                    // Dropped script/style content still acts as a word boundary.
                    b"script" | b"style" => {
                        push_collapsed(&mut cur, " ");
                        skip_depth += 1;
                    }
                    n if is_block(n) => flush(&mut lines, &mut cur),
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let name = local(e.name().as_ref()).to_ascii_lowercase();
                if matches!(name.as_slice(), b"script" | b"style") {
                    skip_depth = skip_depth.saturating_sub(1);
                }
                // A block *end* does not flush.
            }
            Ok(Event::Empty(e)) => {
                let name = local(e.name().as_ref()).to_ascii_lowercase();
                match name.as_slice() {
                    b"br" => flush(&mut lines, &mut cur),
                    b"script" | b"style" => push_collapsed(&mut cur, " "),
                    _ => {}
                }
            }
            Ok(Event::Text(e)) if skip_depth == 0 => {
                let t = e
                    .decode()
                    .map_err(|err| ExtractError::Xml(format!("html: xml error at {err}")))?;
                push_collapsed(&mut cur, &t);
            }
            Ok(Event::GeneralRef(e)) if skip_depth == 0 => {
                // Entity text is appended raw (not whitespace-collapsed), so a
                // resolved `&nbsp;` space survives next to ordinary spaces.
                cur.push_str(&resolve_ref(&e));
            }
            Ok(Event::Eof) => break,
            // HTML is messy; tolerate malformed markup rather than aborting.
            Err(_) => break,
            _ => {}
        }
    }
    flush(&mut lines, &mut cur);
    Ok(lines.join("\n"))
}

/// The complete set of block elements that break lines. Everything else
/// (section, article, ul/ol, table, td, blockquote, pre, span, a, ...) is
/// inline and concatenates into the current line.
fn is_block(name: &[u8]) -> bool {
    matches!(
        name,
        b"p" | b"div" | b"br" | b"li" | b"tr" | b"h1" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6"
    )
}

/// Resolve a `&entity;` / `&#NN;` reference into its text; unknown named
/// entities are kept verbatim. (quick-xml 0.38 emits these as `GeneralRef`.)
fn resolve_ref(e: &quick_xml::events::BytesRef) -> String {
    // Numeric references resolve to their code point.
    if let Ok(Some(ch)) = e.resolve_char_ref() {
        return ch.to_string();
    }
    let name = match e.decode() {
        Ok(n) => n,
        Err(_) => return String::new(),
    };
    // The only named HTML entity resolved beyond the XML-predefined five is
    // `&nbsp;`, which becomes a plain space; others are left verbatim.
    if name == "nbsp" {
        return " ".to_string();
    }
    match xml5(&name) {
        Some(s) => s.to_string(),
        None => format!("&{name};"),
    }
}

/// The five XML-predefined entities (independent of any HTML5 feature).
fn xml5(name: &str) -> Option<&'static str> {
    match name {
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" => Some("'"),
        _ => None,
    }
}

/// Append `text`, collapsing whitespace runs to single spaces.
fn push_collapsed(buf: &mut String, text: &str) {
    let mut last_ws = buf.ends_with(' ') || buf.is_empty();
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !last_ws {
                buf.push(' ');
                last_ws = true;
            }
        } else {
            buf.push(ch);
            last_ws = false;
        }
    }
}

// ---------------------------------------------------------------------------
// IPYNB
// ---------------------------------------------------------------------------

pub fn extract_ipynb(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let raw = fs::read(path)?;
    let nb: Value = serde_json::from_slice(&raw)
        .map_err(|e| ExtractError::Json(format!("ipynb: json parse error: {e}")))?;

    let cells = nb
        .get("cells")
        .and_then(Value::as_array)
        .ok_or_else(|| ExtractError::Json("ipynb: missing 'cells' array".into()))?;

    let mut blocks: Vec<String> = Vec::new();
    for cell in cells {
        let cell_type = cell.get("cell_type").and_then(Value::as_str).unwrap_or("");
        let source = join_source(cell.get("source"));
        match cell_type {
            "markdown" => {
                if !source.is_empty() {
                    blocks.push(source);
                }
            }
            "code" => {
                if !source.is_empty() {
                    blocks.push(format!("```\n{source}\n```"));
                }
            }
            // raw (and anything else) is skipped.
            _ => {}
        }
    }

    let out = blocks.join("\n\n");
    limits.check_total("ipynb", &out)?;
    Ok(out)
}

/// A notebook cell `source` is either a string or an array of strings.
fn join_source(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}
