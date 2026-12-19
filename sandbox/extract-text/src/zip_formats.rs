//! Extractors for the ZIP-container formats: docx, xlsx, pptx, odt, epub.
//!
//! All of these are ZIP archives whose payload is XML (or, for epub, XHTML).
//! We open the archive once, pull the relevant parts, and walk them with
//! quick-xml. Element names are matched on their *local* name so namespace
//! prefixes (`w:`, `a:`, `r:`, ...) don't matter.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use quick_xml::events::{BytesRef, BytesStart, BytesText, Event};
use quick_xml::Reader;

use crate::{ExtractError, Limits};

pub(crate) type Zip = zip::ZipArchive<File>;

// ---------------------------------------------------------------------------
// ZIP / XML helpers
// ---------------------------------------------------------------------------

pub(crate) fn open_zip(path: &Path) -> Result<Zip, ExtractError> {
    let file = File::open(path)?;
    zip::ZipArchive::new(file).map_err(|e| ExtractError::Zip(format!("zip error: {e}")))
}

/// Read a single archive entry as UTF-8 (lossy), honouring the per-entry size
/// cap and the optional compression-ratio bomb threshold. Returns `Ok(None)`
/// when the entry is absent.
pub(crate) fn read_entry(
    zip: &mut Zip,
    name: &str,
    limits: &Limits,
) -> Result<Option<String>, ExtractError> {
    let limit = limits.max_entry_bytes;
    match zip.by_name(name) {
        Ok(f) => {
            let compressed = f.compressed_size();
            let mut buf = Vec::new();
            f.take(limit.saturating_add(1)).read_to_end(&mut buf)?;
            if buf.len() as u64 > limit {
                return Err(ExtractError::SizeCap(format!(
                    "{name}: entry exceeds per-entry size cap; pass --max-entry-bytes N to raise the cap"
                )));
            }
            // Reject decompression bombs: an entry whose decompressed size dwarfs
            // its compressed size beyond the configured ratio.
            if let Some(ratio) = limits.max_ratio {
                if compressed > 0 && buf.len() as u64 > compressed.saturating_mul(ratio) {
                    return Err(ExtractError::SizeCap(format!(
                        "{name}: decompression ratio exceeds the bomb threshold ({ratio}x)"
                    )));
                }
            }
            Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
        }
        Err(zip::result::ZipError::FileNotFound) => Ok(None),
        Err(e) => Err(ExtractError::Zip(format!("zip error reading {name}: {e}"))),
    }
}

/// Local part of a (possibly prefixed) XML name: `w:t` -> `t`.
pub(crate) fn local(name: &[u8]) -> &[u8] {
    match name.iter().position(|&b| b == b':') {
        Some(i) => &name[i + 1..],
        None => name,
    }
}

/// Fetch an attribute by exact (prefixed) key, e.g. `b"name"` or `b"text:c"`.
fn attr(e: &BytesStart, key: &[u8]) -> Option<String> {
    for a in e.attributes().flatten() {
        if a.key.as_ref() == key {
            return a.unescape_value().ok().map(|c| c.into_owned());
        }
    }
    None
}

/// Fetch an attribute by local name, e.g. local `id` matches `text:outline-level`.
fn attr_local(e: &BytesStart, key: &[u8]) -> Option<String> {
    for a in e.attributes().flatten() {
        if local(a.key.as_ref()) == key {
            return a.unescape_value().ok().map(|c| c.into_owned());
        }
    }
    None
}

/// The OPC relationship id (`r:id`): an attribute whose local name is `id` and
/// that carries a namespace prefix (to avoid matching a bare numeric `id`).
fn rel_id(e: &BytesStart) -> Option<String> {
    for a in e.attributes().flatten() {
        let k = a.key.as_ref();
        if k.contains(&b':') && local(k) == b"id" {
            return a.unescape_value().ok().map(|c| c.into_owned());
        }
    }
    None
}

fn new_reader(xml: &str) -> Reader<&[u8]> {
    let mut r = Reader::from_str(xml);
    let cfg = r.config_mut();
    cfg.check_end_names = false;
    // Tolerate loose markup (e.g. unmatched end tags in epub XHTML) instead of
    // aborting mid-document.
    cfg.allow_unmatched_ends = true;
    r
}

fn xml_err(fmt: &str, e: quick_xml::Error) -> ExtractError {
    ExtractError::Xml(format!("{fmt}: xml error at {e}"))
}

/// Charset-decode a text node into an owned `String`. Entity references arrive
/// as separate `GeneralRef` events in quick-xml 0.38, so a text node never
/// contains escapes — a plain decode is enough.
fn decode_text(e: &BytesText, fmt: &str) -> Result<String, ExtractError> {
    e.decode()
        .map(|c| c.into_owned())
        .map_err(|err| ExtractError::Xml(format!("{fmt}: xml error at {err}")))
}

/// The five XML-predefined entities. Hardcoded so behaviour is independent of
/// quick-xml's `escape-html` feature (which we enable for epub).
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

/// Resolve a character/general entity reference for the strict-XML formats
/// (docx, odt, xlsx, pptx). In quick-xml 0.38 these arrive as standalone
/// `GeneralRef` events. Numeric refs and the five XML-predefined names resolve;
/// any other named entity is dropped.
fn resolve_ref(e: &BytesRef, fmt: &str) -> Result<String, ExtractError> {
    if let Some(ch) = e
        .resolve_char_ref()
        .map_err(|err| ExtractError::Xml(format!("{fmt}: xml error at {err}")))?
    {
        return Ok(ch.to_string());
    }
    let name = e
        .decode()
        .map_err(|err| ExtractError::Xml(format!("{fmt}: xml error at {err}")))?;
    Ok(xml5(&name).unwrap_or("").to_string())
}

/// Resolve an entity for epub XHTML using the full HTML5 named-entity set plus
/// numeric refs (`&copy;` -> ©, `&nbsp;` -> U+00A0 which whitespace-collapses to
/// a space). Unknown names are dropped.
fn resolve_ref_html5(e: &BytesRef, fmt: &str) -> Result<String, ExtractError> {
    if let Some(ch) = e
        .resolve_char_ref()
        .map_err(|err| ExtractError::Xml(format!("{fmt}: xml error at {err}")))?
    {
        return Ok(ch.to_string());
    }
    let name = e
        .decode()
        .map_err(|err| ExtractError::Xml(format!("{fmt}: xml error at {err}")))?;
    Ok(quick_xml::escape::resolve_html5_entity(&name)
        .unwrap_or("")
        .to_string())
}

// ---------------------------------------------------------------------------
// OPC relationships (.rels) — shared by xlsx and pptx
// ---------------------------------------------------------------------------

/// Parse a `_rels/*.rels` part into a map of relationship id -> target.
fn parse_rels(xml: &str) -> Result<HashMap<String, String>, ExtractError> {
    let mut map = HashMap::new();
    let mut reader = new_reader(xml);
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"Relationship" => {
                if let (Some(id), Some(target)) = (attr(&e, b"Id"), attr(&e, b"Target")) {
                    map.insert(id, target);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("opc: rels parse error: {e}"))),
            _ => {}
        }
    }
    Ok(map)
}

/// Resolve a relationship target against the base directory of the part that
/// owns the .rels file (e.g. base `xl/`, target `worksheets/sheet1.xml`).
pub(crate) fn resolve(base: &str, target: &str) -> String {
    // An absolute target ("/xl/worksheets/sheet1.xml") is relative to the zip
    // root, not to `base`.
    if let Some(abs) = target.strip_prefix('/') {
        return abs.to_string();
    }
    let mut parts: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
    for seg in target.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

/// Directory portion of a zip path: `OEBPS/content.opf` -> `OEBPS`.
fn dir_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[..i],
        None => "",
    }
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

pub fn extract_xlsx(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;

    let workbook = read_entry(&mut zip, "xl/workbook.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("xlsx: missing xl/workbook.xml".into()))?;
    let sheets = parse_workbook(&workbook)?;
    if sheets.is_empty() {
        return Err(ExtractError::Xml(
            "xlsx: no <sheet> elements in workbook.xml".into(),
        ));
    }

    let rels = read_entry(&mut zip, "xl/_rels/workbook.xml.rels", limits)?
        .map(|x| parse_rels(&x))
        .transpose()
        .map_err(|_| ExtractError::Xml("xlsx: rels parse error".into()))?
        .unwrap_or_default();

    let shared = read_entry(&mut zip, "xl/sharedStrings.xml", limits)?
        .map(|x| parse_shared_strings(&x))
        .transpose()
        .map_err(|_| ExtractError::Xml("xlsx: sharedStrings parse error".into()))?
        .unwrap_or_default();

    let mut blocks = Vec::new();
    for (name, rid) in sheets {
        let target = match rels.get(&rid) {
            Some(t) => resolve("xl", t),
            None => continue,
        };
        let ws = match read_entry(&mut zip, &target, limits)? {
            Some(x) => x,
            None => continue,
        };
        let mut rows = parse_worksheet(&ws, &shared)?;
        // Drop trailing empty rows so blank tails don't bloat the output.
        while rows.last().is_some_and(|r| r.is_empty()) {
            rows.pop();
        }
        // A sheet with no body rows contributes only its heading line.
        if rows.is_empty() {
            blocks.push(format!("## Sheet: {name}"));
        } else {
            blocks.push(format!("## Sheet: {name}\n\n{}", rows.join("\n")));
        }
    }

    let out = collapse_blank_lines(&blocks.join("\n\n"));
    limits.check_total("xlsx", &out)?;
    Ok(out)
}

/// Structured extraction for `--tables`: each sheet as `(name, rows)` where a row
/// is a `Vec` of cell strings — preserving the column structure that the flat
/// text output flattens. Reuses the same worksheet parse as [`extract_xlsx`].
pub fn extract_xlsx_tables(
    path: &Path,
    limits: &Limits,
) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    let mut zip = open_zip(path)?;
    let workbook = read_entry(&mut zip, "xl/workbook.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("xlsx: missing xl/workbook.xml".into()))?;
    let sheets = parse_workbook(&workbook)?;
    let rels = read_entry(&mut zip, "xl/_rels/workbook.xml.rels", limits)?
        .map(|x| parse_rels(&x))
        .transpose()
        .map_err(|_| ExtractError::Xml("xlsx: rels parse error".into()))?
        .unwrap_or_default();
    let shared = read_entry(&mut zip, "xl/sharedStrings.xml", limits)?
        .map(|x| parse_shared_strings(&x))
        .transpose()
        .map_err(|_| ExtractError::Xml("xlsx: sharedStrings parse error".into()))?
        .unwrap_or_default();

    let mut out = Vec::new();
    for (name, rid) in sheets {
        let Some(t) = rels.get(&rid) else { continue };
        let target = resolve("xl", t);
        let ws = match read_entry(&mut zip, &target, limits)? {
            Some(x) => x,
            None => continue,
        };
        let mut rows = parse_worksheet(&ws, &shared)?;
        while rows.last().is_some_and(|r| r.is_empty()) {
            rows.pop();
        }
        // The flat rows are tab-joined cells; split them back into columns.
        let cells: Vec<Vec<String>> = rows
            .iter()
            .map(|r| r.split('\t').map(str::to_string).collect())
            .collect();
        out.push((name, cells));
    }
    Ok(out)
}

/// Sheets in workbook order: `(name, r:id)`.
fn parse_workbook(xml: &str) -> Result<Vec<(String, String)>, ExtractError> {
    let mut reader = new_reader(xml);
    let mut sheets = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"sheet" => {
                let name = attr(&e, b"name").unwrap_or_default();
                if let Some(rid) = rel_id(&e) {
                    sheets.push((name, rid));
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("xlsx: workbook.xml parse error: {e}"))),
            _ => {}
        }
    }
    Ok(sheets)
}

/// Shared string table: one entry per `<si>`, concatenating its `<t>` runs.
fn parse_shared_strings(xml: &str) -> Result<Vec<String>, ExtractError> {
    let mut reader = new_reader(xml);
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_si = false;
    let mut in_t = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local(e.name().as_ref()) {
                b"si" => {
                    in_si = true;
                    cur.clear();
                }
                b"t" => in_t = true,
                _ => {}
            },
            Ok(Event::End(e)) => match local(e.name().as_ref()) {
                b"si" => {
                    in_si = false;
                    out.push(std::mem::take(&mut cur));
                }
                b"t" => in_t = false,
                _ => {}
            },
            Ok(Event::Text(e)) if in_si && in_t => {
                cur.push_str(&decode_text(&e, "xlsx")?);
            }
            Ok(Event::GeneralRef(e)) if in_si && in_t => {
                cur.push_str(&resolve_ref(&e, "xlsx")?);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("xlsx: sharedStrings parse error: {e}"))),
            _ => {}
        }
    }
    Ok(out)
}

/// One string per row, cells tab-joined.
fn parse_worksheet(xml: &str, shared: &[String]) -> Result<Vec<String>, ExtractError> {
    let mut reader = new_reader(xml);
    let mut rows: Vec<String> = Vec::new();
    let mut cells: Vec<(usize, String)> = Vec::new(); // (column index, text)

    let mut cell_type = String::new();
    let mut cell_buf = String::new();
    let mut col = 0usize; // 1-based column of the current cell
    let mut in_v = false;
    let mut in_is_t = false; // inside <is>...<t>
    let mut in_is = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local(e.name().as_ref()) {
                b"row" => cells.clear(),
                b"c" => {
                    cell_type = attr(&e, b"t").unwrap_or_default();
                    // The `r` reference (e.g. "C5") gives the column; without it,
                    // fall back to the next sequential column.
                    col = attr(&e, b"r")
                        .and_then(|r| column_index(&r))
                        .unwrap_or(col + 1);
                    cell_buf.clear();
                }
                b"v" => in_v = true,
                b"is" => in_is = true,
                b"t" if in_is => in_is_t = true,
                _ => {}
            },
            Ok(Event::End(e)) => match local(e.name().as_ref()) {
                b"row" => rows.push(build_row(&cells)),
                b"c" => {
                    let text = match cell_type.as_str() {
                        "s" => cell_buf
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|i| shared.get(i))
                            .cloned()
                            .unwrap_or_default(),
                        "b" => {
                            if cell_buf.trim() == "1" {
                                "TRUE".to_string()
                            } else {
                                "FALSE".to_string()
                            }
                        }
                        _ => cell_buf.clone(),
                    };
                    // Newlines/tabs inside a cell would corrupt the TSV grid;
                    // normalise every control char to a single space.
                    let text = text
                        .chars()
                        .map(|c| if c == '\n' || c == '\t' || c == '\r' { ' ' } else { c })
                        .collect::<String>();
                    cells.push((col, text));
                }
                b"v" => in_v = false,
                b"is" => in_is = false,
                b"t" if in_is => in_is_t = false,
                _ => {}
            },
            Ok(Event::Text(e)) if in_v || in_is_t => {
                cell_buf.push_str(&decode_text(&e, "xlsx")?);
            }
            Ok(Event::GeneralRef(e)) if in_v || in_is_t => {
                cell_buf.push_str(&resolve_ref(&e, "xlsx")?);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("xlsx: worksheet parse error at {e}"))),
            _ => {}
        }
    }
    Ok(rows)
}

/// Excel's hard column limit (`XFD`). An A1-style reference beyond this is
/// treated as corrupt rather than expanded into an enormous row.
const MAX_COLUMNS: usize = 16_384;

/// 1-based column index from an A1-style reference (`"C5"` -> 3). `None` if it
/// has no leading letters.
fn column_index(r: &str) -> Option<usize> {
    let mut n = 0usize;
    let mut any = false;
    for c in r.chars() {
        if c.is_ascii_alphabetic() {
            n = n * 26 + (c.to_ascii_uppercase() as usize - 'A' as usize + 1);
            any = true;
            // A hostile/corrupt `r` such as "AAAAAAAAAAAAA1" would otherwise grow
            // past 10^18 and make `build_row` try to allocate that many fields.
            // Excel's own maximum is XFD (16384), so anything beyond it is not a
            // real column reference: fall back to sequential numbering.
            if n > MAX_COLUMNS {
                return None;
            }
        } else {
            break;
        }
    }
    any.then_some(n)
}

/// Build a tab-joined row, padding gaps between sparse cells with empty fields.
fn build_row(cells: &[(usize, String)]) -> String {
    // Clamped as a second line of defence: the row width is attacker-controlled
    // through the cell `r` attributes, so `vec![_; max]` must never be unbounded.
    let max = cells
        .iter()
        .map(|(c, _)| *c)
        .max()
        .unwrap_or(0)
        .min(MAX_COLUMNS);
    let mut fields = vec![String::new(); max];
    for (c, text) in cells {
        if *c >= 1 && *c <= max {
            fields[c - 1] = text.clone();
        }
    }
    fields.join("\t")
}

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

pub fn extract_pptx(
    path: &Path,
    limits: &Limits,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;
    let cap = limits;

    let pres = read_entry(&mut zip, "ppt/presentation.xml", cap)?
        .ok_or_else(|| ExtractError::Zip("pptx: missing ppt/presentation.xml".into()))?;
    let slide_rids = parse_presentation(&pres)?;

    let rels = read_entry(&mut zip, "ppt/_rels/presentation.xml.rels", cap)?
        .map(|x| parse_rels(&x))
        .transpose()?
        .unwrap_or_default();

    let mut slides = Vec::new();
    for (idx, rid) in slide_rids.iter().enumerate() {
        let body = match rels.get(rid) {
            Some(t) => {
                let slide_path = resolve("ppt", t);
                match read_entry(&mut zip, &slide_path, cap)? {
                    Some(x) => {
                        // Load the slide's own rels (for image r:embed) on demand.
                        let (slide_rels, slide_base) = if image_ids.is_some() {
                            let dir = dir_of(&slide_path).to_string();
                            let fname = slide_path.rsplit('/').next().unwrap_or("");
                            let rpath = format!("{dir}/_rels/{fname}.rels");
                            let sr = read_entry(&mut zip, &rpath, cap)?
                                .and_then(|r| parse_rels(&r).ok())
                                .unwrap_or_default();
                            (sr, dir)
                        } else {
                            (HashMap::new(), String::new())
                        };
                        parse_slide(&x, &slide_rels, image_ids, &slide_base)?
                    }
                    None => String::new(),
                }
            }
            None => String::new(),
        };
        let n = idx + 1;
        if body.is_empty() {
            slides.push(format!("## Slide {n}"));
        } else {
            slides.push(format!("## Slide {n}\n\n{body}"));
        }
    }

    let out = collapse_blank_lines(&slides.join("\n\n"));
    limits.check_total("pptx", &out)?;
    Ok(out)
}

/// Collapse any run of 3+ consecutive newlines down to exactly two, so there is
/// never more than one blank line (matches docx/pptx assembly).
pub(crate) fn collapse_blank_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut nl = 0u32;
    for ch in s.chars() {
        if ch == '\n' {
            nl += 1;
            if nl <= 2 {
                out.push('\n');
            }
        } else {
            nl = 0;
            out.push(ch);
        }
    }
    out
}

/// Slide relationship ids, in presentation order.
fn parse_presentation(xml: &str) -> Result<Vec<String>, ExtractError> {
    let mut reader = new_reader(xml);
    let mut rids = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"sldId" => {
                if let Some(rid) = rel_id(&e) {
                    rids.push(rid);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("pptx: presentation.xml parse error: {e}"))),
            _ => {}
        }
    }
    Ok(rids)
}

/// Render a slide body: each top-level `<p:spTree>` child is a block (joined by
/// a blank line); within a block every descendant `<a:p>` paragraph is rendered
/// and joined by a single newline (this naturally flattens tables and groups).
fn parse_slide(
    xml: &str,
    slide_rels: &HashMap<String, String>,
    image_ids: Option<&HashMap<String, String>>,
    slide_base: &str,
) -> Result<String, ExtractError> {
    let mut reader = new_reader(xml);
    let mut blocks: Vec<String> = Vec::new();
    let mut block_paras: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut depth: i32 = 0;
    let mut sptree_depth: Option<i32> = None;
    let mut in_block = false;
    let mut in_p = false;
    let mut in_t = false; // inside <a:t> (of a run or a field)
    let mut block_image: Option<String> = None; // image id found in the current block

    // Resolve an <a:blip r:embed> to a manifest id via the slide's rels.
    let blip_id = |e: &BytesStart| -> Option<String> {
        let ids = image_ids?;
        let embed = attr_local(e, b"embed")?;
        let target = slide_rels.get(&embed)?;
        ids.get(&resolve(slide_base, target)).cloned()
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                depth += 1;
                match local(e.name().as_ref()) {
                    b"spTree" => sptree_depth = Some(depth),
                    b"p" if in_block => {
                        in_p = true;
                        cur.clear();
                    }
                    b"t" if in_p => in_t = true,
                    b"blip" => {
                        if block_image.is_none() {
                            block_image = blip_id(&e);
                        }
                    }
                    _ => {
                        // An immediate child of spTree opens a new block.
                        if sptree_depth == Some(depth - 1) {
                            in_block = true;
                            block_paras.clear();
                            block_image = None;
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                match local(e.name().as_ref()) {
                    b"p" if in_p => {
                        in_p = false;
                        if !cur.is_empty() {
                            block_paras.push(std::mem::take(&mut cur));
                        }
                    }
                    b"t" if in_p => in_t = false,
                    _ => {}
                }
                depth -= 1;
                // Returning to spTree level closes the current top-level block.
                if sptree_depth == Some(depth) && in_block {
                    in_block = false;
                    if !block_paras.is_empty() {
                        blocks.push(block_paras.join("\n"));
                    } else if let Some(id) = block_image.take() {
                        blocks.push(format!("[image: {id}]"));
                    }
                }
            }
            Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"blip" => {
                if block_image.is_none() {
                    block_image = blip_id(&e);
                }
            }
            Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"br" => {
                if in_p {
                    cur.push('\n');
                }
            }
            Ok(Event::Text(e)) if in_t => {
                cur.push_str(&decode_text(&e, "pptx")?);
            }
            Ok(Event::GeneralRef(e)) if in_t => {
                cur.push_str(&resolve_ref(&e, "pptx")?);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("pptx: slide parse error at {e}"))),
            _ => {}
        }
    }
    Ok(blocks.join("\n\n"))
}

// ---------------------------------------------------------------------------
// ODT
// ---------------------------------------------------------------------------

pub fn extract_odt(
    path: &Path,
    limits: &Limits,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;
    let content = read_entry(&mut zip, "content.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("odt: missing content.xml".into()))?;
    let out = collapse_blank_lines(&parse_odt(&content, image_ids)?);
    limits.check_total("odt", &out)?;
    Ok(out)
}

/// Blocks (paragraphs, `#`-prefixed headings, `- ` bullets, and pipe tables)
/// joined by a blank line.
fn parse_odt(
    xml: &str,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut reader = new_reader(xml);
    let mut blocks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut depth_p = 0u32; // inside text:p / text:h
    let mut heading_level = 0u32; // >0 while inside a text:h
    let mut note_depth = 0u32; // skip note bodies
    let mut list_depth = 0u32; // nesting of <text:list>
    // Inside `<office:text>`, the document body. A form control is also called
    // `text` (`<form:text>`): it is told apart by its prefix, so a form field in
    // the middle of a document does not end the body.
    let is_form = |name: &[u8]| name.starts_with(b"form:");
    let mut in_text = false;

    // Table state.
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut cell_paras: Vec<String> = Vec::new();
    let mut in_table = 0u32;
    let mut in_cell = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local(e.name().as_ref()) {
                b"text" if !is_form(e.name().as_ref()) => in_text = true, // <office:text>
                b"note" => note_depth += 1,
                b"table" if note_depth == 0 && in_text => {
                    in_table += 1;
                    table_rows.clear();
                }
                b"table-row" if in_table > 0 => cur_row.clear(),
                b"table-cell" if in_table > 0 => {
                    in_cell = true;
                    cell_paras.clear();
                }
                b"list" if note_depth == 0 && in_text => list_depth += 1,
                b"p" if note_depth == 0 && in_text => {
                    depth_p += 1;
                    cur.clear();
                }
                b"h" if note_depth == 0 && in_text => {
                    depth_p += 1;
                    heading_level = attr_local(&e, b"outline-level")
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(1);
                    cur.clear();
                }
                // <draw:image xlink:href="Pictures/…"> -> inline marker.
                b"image" if in_text => {
                    if let Some(id) = image_ids
                        .and_then(|ids| attr_local(&e, b"href").and_then(|h| ids.get(&h).cloned()))
                    {
                        let marker = format!("[image: {id}]");
                        if in_cell {
                            cell_paras.push(marker);
                        } else if depth_p > 0 {
                            cur.push_str(&marker);
                        } else {
                            blocks.push(marker);
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::End(e)) => match local(e.name().as_ref()) {
                b"text" if !is_form(e.name().as_ref()) => in_text = false, // </office:text>
                b"note" => note_depth = note_depth.saturating_sub(1),
                b"table" if in_table > 0 => {
                    in_table -= 1;
                    blocks.push(render_odt_table(&table_rows));
                }
                b"table-row" if in_table > 0 => {
                    table_rows.push(std::mem::take(&mut cur_row));
                }
                b"table-cell" if in_table > 0 => {
                    in_cell = false;
                    let text = std::mem::take(&mut cell_paras).join(" ").trim().replace('|', "│");
                    cur_row.push(text);
                }
                b"list" if list_depth > 0 => list_depth = list_depth.saturating_sub(1),
                b"p" if note_depth == 0 && depth_p > 0 => {
                    depth_p -= 1;
                    let text = std::mem::take(&mut cur);
                    if in_cell {
                        cell_paras.push(text);
                    } else if list_depth > 0 {
                        // Paragraphs inside a list render as indented "- " bullets.
                        let indent = "  ".repeat((list_depth - 1) as usize);
                        blocks.push(format!("{indent}- {text}"));
                    } else {
                        blocks.push(text);
                    }
                }
                b"h" if note_depth == 0 && depth_p > 0 => {
                    depth_p -= 1;
                    let prefix = "#".repeat(heading_level.max(1) as usize);
                    let text = format!("{prefix} {}", std::mem::take(&mut cur));
                    if in_cell {
                        cell_paras.push(text);
                    } else {
                        blocks.push(text);
                    }
                    heading_level = 0;
                }
                _ => {}
            },
            // Self-closing <draw:image/> -> inline marker.
            Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"image" && in_text => {
                if let Some(id) = image_ids
                    .and_then(|ids| attr_local(&e, b"href").and_then(|h| ids.get(&h).cloned()))
                {
                    let marker = format!("[image: {id}]");
                    if in_cell {
                        cell_paras.push(marker);
                    } else if depth_p > 0 {
                        cur.push_str(&marker);
                    } else {
                        blocks.push(marker);
                    }
                }
            }
            Ok(Event::Empty(e)) if note_depth == 0 && depth_p > 0 => {
                match local(e.name().as_ref()) {
                    b"tab" => cur.push('\t'),
                    b"line-break" => cur.push('\n'),
                    b"s" => {
                        let n = attr_local(&e, b"c").and_then(|v| v.parse().ok()).unwrap_or(1u32);
                        for _ in 0..n {
                            cur.push(' ');
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) if note_depth == 0 && depth_p > 0 => {
                cur.push_str(&decode_text(&e, "odt")?);
            }
            Ok(Event::GeneralRef(e)) if note_depth == 0 && depth_p > 0 => {
                cur.push_str(&resolve_ref(&e, "odt")?);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(xml_err("odt", e)),
            _ => {}
        }
    }
    let _ = in_table;
    Ok(blocks.join("\n\n"))
}

/// Render odt table rows as a GitHub pipe table (header row, `--- ` separator
/// sized to the first row, then the rest).
fn render_odt_table(rows: &[Vec<String>]) -> String {
    if rows.is_empty() {
        return String::new();
    }
    let mut out: Vec<String> = Vec::with_capacity(rows.len() + 1);
    out.push(format!("| {} |", rows[0].join(" | ")));
    out.push(format!("| {} |", vec!["---"; rows[0].len()].join(" | ")));
    for row in &rows[1..] {
        out.push(format!("| {} |", row.join(" | ")));
    }
    out.join("\n")
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

pub fn extract_epub(
    path: &Path,
    limits: &Limits,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;

    let container = read_entry(&mut zip, "META-INF/container.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("epub: missing META-INF/container.xml".into()))?;
    let opf_path = parse_container(&container)?
        .ok_or_else(|| ExtractError::Xml("epub: no <rootfile full-path> in container.xml".into()))?;

    let opf = read_entry(&mut zip, &opf_path, limits)?
        .ok_or_else(|| ExtractError::Zip(format!("epub: missing OPF {opf_path}")))?;
    let (manifest, spine) = parse_opf(&opf)?;
    let base = dir_of(&opf_path);

    let mut blocks = Vec::new();
    for idref in spine {
        let href = match manifest.get(&idref) {
            Some(h) => h,
            None => continue,
        };
        let target = resolve(base, href);
        if let Some(doc) = read_entry(&mut zip, &target, limits)? {
            // Each spine document's trailing whitespace (its last block) is
            // trimmed; interior blocks keep theirs. `<img src>` resolves against
            // the document's own directory.
            let text = xhtml_to_markdown(&doc, dir_of(&target), image_ids)?;
            let text = text.trim_end();
            if !text.is_empty() {
                blocks.push(text.to_string());
            }
        }
    }

    let out = collapse_blank_lines(&blocks.join("\n\n"));
    limits.check_total("epub", &out)?;
    Ok(out)
}

/// The first `<rootfile full-path=...>` in container.xml.
fn parse_container(xml: &str) -> Result<Option<String>, ExtractError> {
    let mut reader = new_reader(xml);
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) if local(e.name().as_ref()) == b"rootfile" => {
                return Ok(attr_local(&e, b"full-path"));
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("epub: container.xml parse error: {e}"))),
            _ => {}
        }
    }
    Ok(None)
}

/// Manifest (`id -> href`) and spine (ordered `idref`s, skipping `linear="no"`).
fn parse_opf(xml: &str) -> Result<(HashMap<String, String>, Vec<String>), ExtractError> {
    let mut reader = new_reader(xml);
    let mut manifest = HashMap::new();
    let mut spine = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => match local(e.name().as_ref()) {
                b"item" => {
                    if let (Some(id), Some(href)) = (attr(&e, b"id"), attr(&e, b"href")) {
                        manifest.insert(id, href);
                    }
                }
                b"itemref" => {
                    if attr(&e, b"linear").as_deref() != Some("no") {
                        if let Some(idref) = attr(&e, b"idref") {
                            spine.push(idref);
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(ExtractError::Xml(format!("epub: OPF parse error: {e}"))),
            _ => {}
        }
    }
    Ok((manifest, spine))
}

/// Convert an XHTML document into block text: `<h1..6>` become `#`-prefixed
/// markdown headings, other block elements become plain paragraphs, blocks are
/// joined by a blank line. `<script>`/`<style>` content is dropped.
/// Emit an `[image: id]` marker for an `<img src>` / SVG `<image xlink:href>`,
/// resolving the reference against the document directory.
fn emit_img_marker(
    e: &BytesStart,
    base_dir: &str,
    image_ids: Option<&HashMap<String, String>>,
    cur: &mut String,
) {
    let Some(ids) = image_ids else { return };
    if let Some(src) = attr_local(e, b"src").or_else(|| attr_local(e, b"href")) {
        let source = resolve(base_dir, &src);
        if let Some(id) = ids.get(&source) {
            cur.push_str(&format!("[image: {id}]"));
        }
    }
}

pub(crate) fn xhtml_to_markdown(
    xml: &str,
    base_dir: &str,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut reader = new_reader(xml);
    let mut blocks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut skip_depth = 0u32; // inside script/style

    // Table state (rendered as a GitHub pipe table, like docx/odt).
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut in_table = 0u32;

    // Emphasis depth, so a `<br>` inside bold/italic closes and reopens the
    // markers (each line is wrapped individually).
    let mut bold_depth = 0u32;
    let mut italic_depth = 0u32;
    let open_marker = |b: u32, i: u32| -> &'static str {
        match (b > 0, i > 0) {
            (true, true) => "***",
            (true, false) => "**",
            (false, true) => "*",
            (false, false) => "",
        }
    };

    // Push the block as-is (trailing whitespace preserved; leading whitespace is
    // already suppressed by push_collapsed): trailing spaces are kept on epub
    // block lines.
    // (start position in `cur`, href) for an open <a>; resolved into
    // `[text](href)` at the closing tag.
    let mut link_stack: Vec<(usize, String)> = Vec::new();
    let mut at_line_start = false; // suppress leading whitespace right after a <br>
    let mut need_reopen = false; // emphasis closed at a <br>, reopen on next content
    let mut list_depth = 0u32; // inside <ul>/<ol>: items are "- " lines in one block
    let mut after_list = false; // a block right after </ul> joins with a single \n

    let flush = |blocks: &mut Vec<String>, cur: &mut String, link_stack: &mut Vec<(usize, String)>| {
        // Interior blocks keep their trailing spaces; only the file's LAST block
        // is trimmed (handled by the caller's trim_end).
        if !cur.is_empty() {
            blocks.push(std::mem::take(cur));
        }
        link_stack.clear(); // links never span block boundaries
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local(e.name().as_ref()).to_ascii_lowercase();
                match name.as_slice() {
                    // <head> (title/meta/style/script) is metadata — excluded.
                    b"script" | b"style" | b"head" => skip_depth += 1,
                    b"table" => {
                        if after_list {
                            cur.push('\n');
                            after_list = false;
                        } else {
                            flush(&mut blocks, &mut cur, &mut link_stack);
                        }
                        in_table += 1;
                        table_rows.clear();
                    }
                    b"tr" if in_table > 0 => cur_row.clear(),
                    b"td" | b"th" if in_table > 0 => {
                        // Links never span cells; dropping them here keeps the
                        // recorded offsets consistent with the cleared buffer.
                        link_stack.clear();
                        cur.clear();
                    }
                    b"ul" | b"ol" if in_table == 0 => {
                        if after_list {
                            cur.push('\n');
                            after_list = false;
                        } else {
                            flush(&mut blocks, &mut cur, &mut link_stack);
                        }
                        list_depth += 1;
                    }
                    b"li" if list_depth > 0 => {
                        if !cur.is_empty() {
                            cur.push('\n');
                        }
                        cur.push_str("- ");
                    }
                    b"h1" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6" if in_table == 0 && list_depth == 0 => {
                        if after_list {
                            cur.push('\n');
                            after_list = false;
                        } else {
                            flush(&mut blocks, &mut cur, &mut link_stack);
                        }
                        let level = (name[1] - b'0') as usize;
                        cur.push_str(&"#".repeat(level));
                        cur.push(' ');
                    }
                    b"strong" | b"b" => {
                        cur.push_str("**");
                        bold_depth += 1;
                        at_line_start = true; // trim space right after the marker
                    }
                    b"em" | b"i" => {
                        cur.push('*');
                        italic_depth += 1;
                        at_line_start = true;
                    }
                    b"a" => {
                        let href = attr_local(&e, b"href").unwrap_or_default();
                        link_stack.push((cur.len(), href));
                    }
                    b"img" => emit_img_marker(&e, base_dir, image_ids, &mut cur),
                    n if is_block(n) && in_table == 0 && list_depth == 0 => {
                        if after_list {
                            cur.push('\n'); // tight join after a list
                            after_list = false;
                        } else {
                            flush(&mut blocks, &mut cur, &mut link_stack);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let name = local(e.name().as_ref()).to_ascii_lowercase();
                match name.as_slice() {
                    b"script" | b"style" | b"head" => skip_depth = skip_depth.saturating_sub(1),
                    b"table" if in_table > 0 => {
                        in_table -= 1;
                        blocks.push(render_odt_table(&table_rows));
                        table_rows.clear();
                    }
                    b"tr" if in_table > 0 => table_rows.push(std::mem::take(&mut cur_row)),
                    b"td" | b"th" if in_table > 0 => {
                        link_stack.clear();
                        cur_row.push(std::mem::take(&mut cur).trim().replace('|', "│"));
                    }
                    b"strong" | b"b" => {
                        bold_depth = bold_depth.saturating_sub(1);
                        // If a <br> already closed the marker, don't re-close it.
                        if need_reopen {
                            need_reopen = false;
                        } else {
                            cur.push_str("**");
                        }
                    }
                    b"em" | b"i" => {
                        italic_depth = italic_depth.saturating_sub(1);
                        if need_reopen {
                            need_reopen = false;
                        } else {
                            cur.push('*');
                        }
                    }
                    b"a" => {
                        if let Some((start, href)) = link_stack.pop() {
                            // `cur` may have been cleared and refilled since the
                            // <a> opened (a table cell does exactly that), so
                            // `start` can land inside a multi-byte character.
                            // `split_off` panics on that, hence the boundary
                            // check alongside the range check.
                            if start <= cur.len() && cur.is_char_boundary(start) && !href.is_empty()
                            {
                                let inner = cur.split_off(start);
                                let inner = inner.trim();
                                if inner.is_empty() {
                                    // A link with no text renders its target as plain text.
                                    cur.push_str(&href);
                                } else {
                                    cur.push_str(&format!("[{inner}]({href})"));
                                }
                            }
                        }
                    }
                    b"ul" | b"ol" if in_table == 0 => {
                        list_depth = list_depth.saturating_sub(1);
                        if list_depth == 0 {
                            // Keep the list in `cur`; the next block joins tightly.
                            after_list = true;
                        }
                    }
                    b"li" if list_depth > 0 => {} // item text stays in the list block
                    n if (is_block(n) || n.starts_with(b"h") && n.len() == 2)
                        && in_table == 0
                        && list_depth == 0 =>
                    {
                        flush(&mut blocks, &mut cur, &mut link_stack)
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e))
                if matches!(
                    local(e.name().as_ref()).to_ascii_lowercase().as_slice(),
                    b"img" | b"image"
                ) =>
            {
                emit_img_marker(&e, base_dir, image_ids, &mut cur);
            }
            Ok(Event::Empty(e)) if local(e.name().as_ref()).eq_ignore_ascii_case(b"br") => {
                if in_table > 0 {
                    // Inside a table cell a line break becomes a space.
                    cur.push(' ');
                    continue;
                }
                // Close open emphasis before the line break; reopen lazily when
                // the next content arrives, so an empty line gets no markers.
                if need_reopen {
                    cur.push('\n'); // consecutive <br>: empty line, already closed
                } else {
                    let m = open_marker(bold_depth, italic_depth);
                    cur.push_str(m);
                    cur.push('\n');
                    need_reopen = !m.is_empty();
                }
                at_line_start = true;
            }
            Ok(Event::Text(e)) if skip_depth == 0 => {
                let mut t = decode_text(&e, "epub")?;
                if at_line_start {
                    t = t.trim_start().to_string();
                    if !t.is_empty() {
                        at_line_start = false;
                    }
                }
                if !t.is_empty() && need_reopen {
                    cur.push_str(open_marker(bold_depth, italic_depth));
                    need_reopen = false;
                }
                push_collapsed(&mut cur, &t);
            }
            Ok(Event::GeneralRef(e)) if skip_depth == 0 => {
                let t = resolve_ref_html5(&e, "epub")?;
                if need_reopen && !t.is_empty() {
                    cur.push_str(open_marker(bold_depth, italic_depth));
                    need_reopen = false;
                }
                push_collapsed(&mut cur, &t);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(xml_err("epub", e)),
            _ => {}
        }
    }
    flush(&mut blocks, &mut cur, &mut link_stack);
    Ok(blocks.join("\n\n"))
}

fn is_block(name: &[u8]) -> bool {
    matches!(
        name,
        b"p" | b"div"
            | b"li"
            | b"tr"
            | b"br"
            | b"section"
            | b"article"
            | b"header"
            | b"footer"
            | b"blockquote"
            | b"pre"
            | b"ul"
            | b"ol"
            | b"table"
            | b"title"
    )
}

/// Append `text` to `buf`, collapsing internal whitespace runs to single spaces.
fn push_collapsed(buf: &mut String, text: &str) {
    let mut last_ws = buf.ends_with(' ') || buf.ends_with('\n') || buf.is_empty();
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

#[cfg(test)]
mod hostile_input_tests {
    use super::*;
    use std::io::Write;

    /// Build a zip in a temp file from `(name, contents)` pairs.
    fn make_zip(tag: &str, entries: &[(&str, &str)]) -> std::path::PathBuf {
        let path = std::env::temp_dir()
            .join(format!("extract_hostile_{}_{tag}.zip", std::process::id()));
        let file = File::create(&path).unwrap();
        let mut w = zip::ZipWriter::new(file);
        let opts: zip::write::FileOptions<()> =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, body) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap();
        path
    }

    /// A cell reference far past Excel's XFD limit used to drive
    /// `vec![String::new(); 2.4e18]` and abort the process.
    #[test]
    fn absurd_column_reference_does_not_allocate_unbounded() {
        let path = make_zip(
            "xlsx",
            &[
                (
                    "xl/workbook.xml",
                    r#"<workbook xmlns:r="u"><sheets><sheet name="S" r:id="r1"/></sheets></workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<Relationships><Relationship Id="r1" Type="t" Target="worksheets/s.xml"/></Relationships>"#,
                ),
                (
                    "xl/worksheets/s.xml",
                    r#"<worksheet><sheetData><row><c r="AAAAAAAAAAAAA1" t="str"><v>boom</v></c></row></sheetData></worksheet>"#,
                ),
            ],
        );
        let out = extract_xlsx(&path, &Limits::default()).expect("must not abort");
        assert!(out.contains("boom"), "cell text kept: {out:?}");
        let _ = std::fs::remove_file(&path);
    }

    /// A form field in the middle of an odt is also an element called `text`.
    /// It must not end the document body: what follows it is still read.
    #[test]
    fn odt_text_after_a_form_field_is_kept() {
        let path = make_zip(
            "odt_form",
            &[(
                "content.xml",
                r#"<office:document-content xmlns:office="o" xmlns:text="t" xmlns:form="f"><office:body><office:text><text:p>Before the field</text:p><form:form><form:text form:name="n"></form:text></form:form><text:p>After the field</text:p></office:text></office:body></office:document-content>"#,
            )],
        );
        let out = extract_odt(&path, &Limits::default(), None).expect("a plain odt");
        assert!(out.contains("Before the field"), "{out:?}");
        assert!(out.contains("After the field"), "the body went on after the form field: {out:?}");
        let _ = std::fs::remove_file(&path);
    }

    /// The column cap must not disturb ordinary sparse sheets.
    #[test]
    fn normal_column_references_still_work() {
        assert_eq!(column_index("A1"), Some(1));
        assert_eq!(column_index("C5"), Some(3));
        assert_eq!(column_index("XFD1"), Some(16_384)); // Excel's last column
        assert_eq!(column_index("XFE1"), None); // one past it: not a real ref
        assert_eq!(build_row(&[(1, "a".into()), (3, "c".into())]), "a\t\tc");
    }

    /// An `<a>` opened in one table cell and closed in another left a byte
    /// offset that landed mid-character, panicking `String::split_off`.
    #[test]
    fn link_spanning_table_cells_does_not_panic() {
        let xhtml = r#"<html><body><table><tr>
            <td>abc<a href="h">x</td><td>ÜÜ</a></td></tr></table></body></html>"#;
        let out = xhtml_to_markdown(xhtml, "", None).expect("must not panic");
        assert!(out.contains("ÜÜ"), "cell text kept: {out:?}");
    }

    /// The same shape through the real epub entry point.
    #[test]
    fn epub_with_link_spanning_cells_extracts() {
        let path = make_zip(
            "epub",
            &[
                ("mimetype", "application/epub+zip"),
                (
                    "META-INF/container.xml",
                    r#"<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>"#,
                ),
                (
                    "c.opf",
                    r#"<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>"#,
                ),
                (
                    "ch1.xhtml",
                    r#"<html><body><table><tr><td>abc<a href="h">x</td><td>ÜÜ</a></td></tr></table></body></html>"#,
                ),
            ],
        );
        let out = extract_epub(&path, &Limits::default(), None).expect("must not panic");
        assert!(out.contains("ÜÜ"), "got: {out:?}");
        let _ = std::fs::remove_file(&path);
    }
}

// ---------------------------------------------------------------------------
// ODS / ODP — the other two OpenDocument bodies, sharing odt's machinery
// ---------------------------------------------------------------------------

/// Cap on how many times one row definition may be repeated, so a crafted
/// `table:number-rows-repeated="1048576"` cannot blow up memory.
const MAX_REPEAT_ROWS: usize = 65_536;

/// A `table:number-*-repeated` count, defaulting to 1 and never zero.
fn repeat_of(e: &BytesStart, key: &[u8]) -> usize {
    attr_local(e, key)
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(1)
        .max(1)
}

/// Extract an OpenDocument **spreadsheet** as `## Sheet: name` blocks of
/// tab-joined rows — the exact shape [`extract_xlsx`] produces, so a consumer
/// handles one spreadsheet representation regardless of which suite wrote it.
pub fn extract_ods(path: &Path, limits: &Limits) -> Result<String, ExtractError> {
    let mut blocks = Vec::new();
    for (name, rows) in parse_ods(path, limits)? {
        if rows.is_empty() {
            blocks.push(format!("## Sheet: {name}"));
        } else {
            let body = rows.iter().map(|r| r.join("\t")).collect::<Vec<_>>().join("\n");
            blocks.push(format!("## Sheet: {name}\n\n{body}"));
        }
    }
    let out = collapse_blank_lines(&blocks.join("\n\n"));
    limits.check_total("ods", &out)?;
    Ok(out)
}

/// Structured rows for `--tables`, mirroring [`extract_xlsx_tables`].
pub fn extract_ods_tables(
    path: &Path,
    limits: &Limits,
) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    parse_ods(path, limits)
}

/// Per-sheet state while walking an ODS `content.xml`.
#[derive(Default)]
struct OdsSheet {
    rows: Vec<Vec<String>>,
    row: Vec<String>,
    /// Empty cells seen but deliberately not materialised yet (see below).
    pending_cols: usize,
}

impl OdsSheet {
    /// Record one cell, honouring its repeat count.
    ///
    /// ODF compresses runs of identical cells with `table:number-columns-repeated`,
    /// and a sheet routinely ends with one blank cell repeated 16384 times.
    /// Expanding that blindly is the ODF equivalent of a zip bomb, so a run of
    /// blanks is only materialised once something non-empty follows it — a
    /// trailing run is simply dropped at end of row.
    fn push_cell(&mut self, text: String, repeat: usize) {
        if text.is_empty() {
            self.pending_cols = self.pending_cols.saturating_add(repeat);
            return;
        }
        for _ in 0..self.pending_cols.min(MAX_COLUMNS) {
            self.row.push(String::new());
        }
        self.pending_cols = 0;
        for _ in 0..repeat.min(MAX_COLUMNS) {
            self.row.push(text.clone());
        }
    }

    fn end_row(&mut self, repeat: usize) {
        let finished = std::mem::take(&mut self.row);
        self.pending_cols = 0;
        if finished.is_empty() {
            self.rows.push(Vec::new()); // one blank row, never the repeat count
        } else {
            for _ in 0..repeat.min(MAX_REPEAT_ROWS) {
                self.rows.push(finished.clone());
            }
        }
    }

    fn finish(&mut self) -> Vec<Vec<String>> {
        while self.rows.last().is_some_and(|r| r.iter().all(|c| c.is_empty())) {
            self.rows.pop();
        }
        std::mem::take(&mut self.rows)
    }
}

/// Walk `content.xml` of an ODS into `(sheet name, rows of cells)`.
fn parse_ods(path: &Path, limits: &Limits) -> Result<Vec<(String, Vec<Vec<String>>)>, ExtractError> {
    let mut zip = open_zip(path)?;
    let content = read_entry(&mut zip, "content.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("ods: missing content.xml".into()))?;
    let mut reader = new_reader(&content);

    let mut sheets: Vec<(String, Vec<Vec<String>>)> = Vec::new();
    let mut sheet = OdsSheet::default();
    let mut cur = String::new();
    let mut paras: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut in_p = false;
    let mut cell_repeat = 1usize;
    let mut row_repeat = 1usize;
    let mut depth_table = 0u32;

    /// Cell text with the control characters that would corrupt the grid removed.
    fn flatten(paras: &[String]) -> String {
        paras
            .join(" ")
            .chars()
            .map(|c| if c == '\n' || c == '\t' || c == '\r' { ' ' } else { c })
            .collect()
    }

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local(e.name().as_ref()) {
                b"table" => {
                    depth_table += 1;
                    if depth_table == 1 {
                        sheet = OdsSheet::default();
                        sheets.push((attr_local(&e, b"name").unwrap_or_default(), Vec::new()));
                    }
                }
                b"table-row" if depth_table > 0 => {
                    sheet.row.clear();
                    sheet.pending_cols = 0;
                    row_repeat = repeat_of(&e, b"number-rows-repeated");
                }
                b"table-cell" | b"covered-table-cell" if depth_table > 0 => {
                    in_cell = true;
                    paras.clear();
                    cell_repeat = repeat_of(&e, b"number-columns-repeated");
                }
                b"p" | b"h" if in_cell => {
                    in_p = true;
                    cur.clear();
                }
                _ => {}
            },
            // An empty sheet is written self-closing; xlsx still lists it, so
            // this one must too rather than vanishing from the output.
            Ok(Event::Empty(e)) if depth_table == 0 && local(e.name().as_ref()) == b"table" => {
                sheets.push((attr_local(&e, b"name").unwrap_or_default(), Vec::new()));
            }
            // A blank cell is written self-closing, so it never sees an End event.
            Ok(Event::Empty(e)) if depth_table > 0 => {
                match local(e.name().as_ref()) {
                    b"table-cell" | b"covered-table-cell" => {
                        sheet.push_cell(String::new(), repeat_of(&e, b"number-columns-repeated"));
                    }
                    b"table-row" => sheet.end_row(repeat_of(&e, b"number-rows-repeated")),
                    b"s" if in_p => cur.push(' '),
                    b"tab" if in_p => cur.push(' '),
                    _ => {}
                }
            }
            Ok(Event::End(e)) => match local(e.name().as_ref()) {
                b"p" | b"h" if in_p => {
                    in_p = false;
                    paras.push(std::mem::take(&mut cur));
                }
                b"table-cell" | b"covered-table-cell" if in_cell => {
                    in_cell = false;
                    sheet.push_cell(flatten(&paras), cell_repeat);
                }
                b"table-row" if depth_table > 0 => sheet.end_row(row_repeat),
                b"table" if depth_table > 0 => {
                    depth_table -= 1;
                    if depth_table == 0 {
                        if let Some(last) = sheets.last_mut() {
                            last.1 = sheet.finish();
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_p => cur.push_str(&decode_text(&e, "ods")?),
            Ok(Event::GeneralRef(e)) if in_p => cur.push_str(&resolve_ref(&e, "ods")?),
            Ok(Event::Eof) => break,
            Err(e) => return Err(xml_err("ods", e)),
            _ => {}
        }
    }
    Ok(sheets)
}

/// Extract an OpenDocument **presentation** as `## Slide N` blocks, matching the
/// shape [`extract_pptx`] produces.
pub fn extract_odp(
    path: &Path,
    limits: &Limits,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;
    let content = read_entry(&mut zip, "content.xml", limits)?
        .ok_or_else(|| ExtractError::Zip("odp: missing content.xml".into()))?;
    let mut reader = new_reader(&content);

    let mut slides: Vec<String> = Vec::new();
    let mut paras: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_page = false;
    let mut depth_p = 0u32;

    // <draw:image xlink:href="Pictures/…"> resolves to a manifest id, as in odt.
    let marker_for = |e: &BytesStart| -> Option<String> {
        image_ids
            .and_then(|ids| attr_local(e, b"href").and_then(|h| ids.get(&h).cloned()))
            .map(|id| format!("[image: {id}]"))
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local(e.name().as_ref()) {
                b"page" => {
                    in_page = true;
                    paras.clear();
                }
                b"p" | b"h" if in_page => {
                    depth_p += 1;
                    cur.clear();
                }
                b"image" if in_page => {
                    if let Some(m) = marker_for(&e) {
                        paras.push(m);
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(e)) => match local(e.name().as_ref()) {
                // An empty slide is self-closing; pptx still numbers it.
                b"page" => slides.push(format!("## Slide {}", slides.len() + 1)),
                b"image" if in_page => {
                    if let Some(m) = marker_for(&e) {
                        paras.push(m);
                    }
                }
                b"tab" if depth_p > 0 => cur.push('\t'),
                b"line-break" if depth_p > 0 => cur.push('\n'),
                b"s" if depth_p > 0 => {
                    let n = attr_local(&e, b"c").and_then(|v| v.parse().ok()).unwrap_or(1u32);
                    for _ in 0..n.min(1000) {
                        cur.push(' ');
                    }
                }
                _ => {}
            },
            Ok(Event::End(e)) => match local(e.name().as_ref()) {
                b"page" if in_page => {
                    in_page = false;
                    let n = slides.len() + 1;
                    let body = paras.join("\n");
                    if body.trim().is_empty() {
                        slides.push(format!("## Slide {n}"));
                    } else {
                        slides.push(format!("## Slide {n}\n\n{body}"));
                    }
                }
                b"p" | b"h" if depth_p > 0 => {
                    depth_p -= 1;
                    let text = std::mem::take(&mut cur);
                    if !text.is_empty() {
                        paras.push(text);
                    }
                }
                _ => {}
            },
            Ok(Event::Text(e)) if depth_p > 0 => cur.push_str(&decode_text(&e, "odp")?),
            Ok(Event::GeneralRef(e)) if depth_p > 0 => cur.push_str(&resolve_ref(&e, "odp")?),
            Ok(Event::Eof) => break,
            Err(e) => return Err(xml_err("odp", e)),
            _ => {}
        }
    }
    let out = collapse_blank_lines(&slides.join("\n\n"));
    limits.check_total("odp", &out)?;
    Ok(out)
}

/// Unpack a plain `.zip` into `dest` so its contents can be processed as a
/// directory. Entry names are resolved with `enclosed_name`, which refuses
/// absolute paths and `..` components — without that, a crafted archive could
/// write outside `dest` ("zip slip"). The per-entry size cap still applies.
pub fn unpack_zip(path: &Path, dest: &Path, limits: &Limits) -> Result<usize, ExtractError> {
    use std::io::copy;

    let mut zip = open_zip(path)?;
    std::fs::create_dir_all(dest)?;
    let mut written = 0usize;
    let mut skipped = 0usize;

    for i in 0..zip.len() {
        let entry = zip
            .by_index(i)
            .map_err(|e| ExtractError::Zip(format!("zip: {e}")))?;
        if !entry.is_file() {
            continue;
        }
        // `enclosed_name` returns None for anything that would escape `dest`.
        let Some(rel) = entry.enclosed_name() else {
            skipped += 1;
            continue;
        };
        if entry.size() > limits.max_entry_bytes {
            return Err(ExtractError::SizeCap(format!(
                "{}: entry exceeds per-entry size cap; pass --max-entry-bytes N to raise the cap",
                rel.display()
            )));
        }
        let out = dest.join(&rel);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = std::fs::File::create(&out)?;
        copy(&mut entry.take(limits.max_entry_bytes), &mut f)?;
        written += 1;
    }
    if skipped > 0 {
        eprintln!("warning: zip: skipped {skipped} entry/entries with an unsafe path");
    }
    Ok(written)
}
