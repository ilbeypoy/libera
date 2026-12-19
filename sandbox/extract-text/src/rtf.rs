//! RTF text extraction.
//!
//! A small RTF tokenizer: it walks control words / control symbols / groups and
//! emits the literal text, dropping non-content destinations (font tables, style
//! sheets, headers/footers, field instructions, ...). `\par` ends a paragraph;
//! paragraphs are joined by a blank line.

use std::fs;
use std::path::Path;

use crate::zip_formats::collapse_blank_lines;
use crate::{ExtractError, Limits};

/// Destination control words whose entire group is non-content and skipped.
const SKIP_DESTINATIONS: &[&str] = &[
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "header",
    "headerl",
    "headerr",
    "headerf",
    "footer",
    "footerl",
    "footerr",
    "footerf",
    "themedata",
    "colorschememapping",
    "datastore",
    "latentstyles",
    "listtable",
    "listoverridetable",
    "rsidtbl",
    "filetbl",
    "pgdsctbl",
    "wgrffmtfilter",
    "generator",
    "fldinst",
    "pict",
    "object",
    "xmlnstbl",
];

pub fn extract_rtf(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let bytes = fs::read(path)?;
    let out = parse_rtf(&bytes);
    let out = collapse_blank_lines(&out.join("\n\n")).trim().to_string();
    limits.check_total("rtf", &out)?;
    Ok(out)
}

#[derive(Clone)]
struct GroupState {
    /// Whether text in this group (and children, unless overridden) is skipped.
    skip: bool,
}

/// Mutable state threaded through the RTF scan.
struct RtfState {
    paras: Vec<String>,
    cur: String,
    stack: Vec<GroupState>,
    /// After `\*`, the next destination control word makes the group skippable.
    pending_optional: bool,
    /// `\ucN` — number of fallback characters to skip after each `\uN`.
    uc: i32,
    /// Remaining fallback characters still to be skipped.
    uc_skip: i32,
}

impl RtfState {
    fn cur_skip(&self) -> bool {
        self.stack.last().map(|s| s.skip).unwrap_or(false)
    }
    /// Emit one literal character, unless we're inside a skipped destination or
    /// still consuming `\uN` fallback characters.
    fn emit(&mut self, ch: char) {
        if self.uc_skip > 0 {
            self.uc_skip -= 1;
        } else if !self.cur_skip() {
            self.cur.push(ch);
        }
    }
}

/// Returns the paragraphs of literal text.
fn parse_rtf(bytes: &[u8]) -> Vec<String> {
    let mut st = RtfState {
        paras: Vec::new(),
        cur: String::new(),
        stack: vec![GroupState { skip: false }],
        pending_optional: false,
        uc: 1,
        uc_skip: 0,
    };

    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'{' => {
                let parent = st.cur_skip();
                st.stack.push(GroupState { skip: parent });
                st.pending_optional = false;
                st.uc_skip = 0; // a group boundary ends fallback skipping
                i += 1;
            }
            b'}' => {
                st.stack.pop();
                if st.stack.is_empty() {
                    st.stack.push(GroupState { skip: false });
                }
                st.uc_skip = 0;
                i += 1;
            }
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    break;
                }
                let c = bytes[i];
                if c.is_ascii_alphabetic() {
                    // Control word: letters then optional signed number.
                    let start = i;
                    while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word = std::str::from_utf8(&bytes[start..i]).unwrap_or("");
                    // Optional numeric parameter.
                    let num_start = i;
                    if i < bytes.len() && (bytes[i] == b'-' || bytes[i].is_ascii_digit()) {
                        if bytes[i] == b'-' {
                            i += 1;
                        }
                        while i < bytes.len() && bytes[i].is_ascii_digit() {
                            i += 1;
                        }
                    }
                    let param = std::str::from_utf8(&bytes[num_start..i]).unwrap_or("");
                    // A single trailing space is the control-word delimiter.
                    if i < bytes.len() && bytes[i] == b' ' {
                        i += 1;
                    }
                    handle_control_word(word, param, &mut st);
                } else {
                    // Control symbol.
                    match c {
                        b'\'' => {
                            // Hex byte escape: \'hh, decoded as raw Latin-1.
                            let h = bytes.get(i + 1..i + 3);
                            i += 3.min(bytes.len() - i);
                            if let Some(h) = h {
                                if let Ok(s) = std::str::from_utf8(h) {
                                    if let Ok(v) = u8::from_str_radix(s, 16) {
                                        st.emit(v as char);
                                    }
                                }
                            }
                        }
                        b'*' => {
                            st.pending_optional = true;
                            i += 1;
                        }
                        b'\\' | b'{' | b'}' => {
                            st.emit(c as char);
                            i += 1;
                        }
                        b'~' => {
                            st.emit('\u{00A0}');
                            i += 1;
                        }
                        b'-' | b'_' => {
                            i += 1;
                        }
                        b'\r' | b'\n' => {
                            i += 1;
                        }
                        _ => {
                            i += 1;
                        }
                    }
                }
            }
            b'\r' | b'\n' => {
                // Raw line breaks in the RTF stream are not content.
                i += 1;
            }
            _ => {
                // Raw bytes are interpreted as Latin-1 (code point == byte).
                st.emit(b as char);
                i += 1;
            }
        }
    }

    if !st.cur.is_empty() {
        st.paras.push(std::mem::take(&mut st.cur));
    }
    st.paras
}

fn handle_control_word(word: &str, param: &str, st: &mut RtfState) {
    // First token in a group decides if it's a skippable destination.
    if SKIP_DESTINATIONS.contains(&word) || (st.pending_optional && is_destination(word)) {
        if let Some(top) = st.stack.last_mut() {
            top.skip = true;
        }
    }
    st.pending_optional = false;

    // `\uc` and `\u` manage Unicode-fallback skipping and must run even mid-skip.
    match word {
        "uc" => {
            if let Ok(n) = param.parse::<i32>() {
                st.uc = n.max(0);
            }
            return;
        }
        "u" => {
            if let Ok(n) = param.parse::<i32>() {
                let cp = if n < 0 { (n + 65536) as u32 } else { n as u32 };
                if let Some(ch) = char::from_u32(cp) {
                    if !st.cur_skip() {
                        st.cur.push(ch);
                    }
                }
            }
            st.uc_skip = st.uc; // skip the fallback characters that follow
            return;
        }
        _ => {}
    }

    // Any other control word consumes one Unicode-fallback slot.
    if st.uc_skip > 0 {
        st.uc_skip -= 1;
        return;
    }
    if st.cur_skip() {
        return;
    }

    match word {
        "par" | "sect" => st.paras.push(std::mem::take(&mut st.cur)),
        "line" => st.cur.push('\n'),
        "tab" => st.cur.push('\t'),
        "cell" | "nestcell" => st.cur.push('\t'),
        // Table rows are tab-separated cells joined by a single newline (one
        // block), not a blank-line paragraph break.
        "row" | "nestrow" => st.cur.push('\n'),
        "emdash" => st.cur.push('\u{2014}'),
        "endash" => st.cur.push('\u{2013}'),
        "lquote" => st.cur.push('\u{2018}'),
        "rquote" => st.cur.push('\u{2019}'),
        "ldblquote" => st.cur.push('\u{201C}'),
        "rdblquote" => st.cur.push('\u{201D}'),
        "bullet" => st.cur.push('\u{2022}'),
        _ => {}
    }
}

/// Control words that act as destinations when introduced by `\*`.
fn is_destination(_word: &str) -> bool {
    // Any unknown `\*\word` group is a custom destination we don't render.
    true
}
