//! DOCX -> Markdown extraction.
//!
//! Word documents are deeply nested, so we first parse the relevant parts into a
//! tiny in-memory tree and then walk it recursively. The conversion rules:
//!   * bold/italic runs -> `**`/`*`/`***` markers (applied per `<w:t>` node),
//!   * `Heading1..6` paragraph styles -> `#`..`######`, any `w:numPr` -> `- `,
//!   * tables -> GitHub pipe tables, hyperlinks -> `[text](url)`,
//!   * headers (before) and footers (after) the body, footnotes/endnotes blocks,
//!   * `[^id]` / `[^eid]` note markers, fields reduced to their cached result.
//! The assembled output has runs of 3+ newlines collapsed to 2 and is trimmed.

use std::collections::HashMap;
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;

use crate::zip_formats::{collapse_blank_lines, local, open_zip, read_entry, resolve};
use crate::{ExtractError, Limits};

// ---------------------------------------------------------------------------
// Tiny XML tree
// ---------------------------------------------------------------------------

enum Node {
    Elem(Element),
    Text(String),
}

struct Element {
    name: Vec<u8>,                 // local name, original case
    attrs: Vec<(Vec<u8>, String)>, // (full key incl. prefix, value)
    children: Vec<Node>,
}

impl Element {
    fn local(&self) -> &[u8] {
        &self.name
    }

    /// First child element with the given local name.
    fn child(&self, name: &[u8]) -> Option<&Element> {
        self.elements().find(|e| e.local() == name)
    }

    fn elements(&self) -> impl Iterator<Item = &Element> {
        self.children.iter().filter_map(|n| match n {
            Node::Elem(e) => Some(e),
            Node::Text(_) => None,
        })
    }

    /// Attribute by local key name (`b"val"` matches `w:val`).
    fn attr(&self, key: &[u8]) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| local(k) == key)
            .map(|(_, v)| v.as_str())
    }

    /// The relationship id (`r:id`): a prefixed attribute whose local name is `id`.
    fn rel_id(&self) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k.contains(&b':') && local(k) == b"id")
            .map(|(_, v)| v.as_str())
    }
}

/// Maximum element nesting kept in the tree. Word documents nest a few dozen
/// levels at most; beyond this the input is hostile or broken. The cap matters
/// because the tree is walked — and dropped — recursively, so an unbounded depth
/// overflows the stack (a 7 KB docx with 60k nested `<w:sdt>` was enough).
/// Structure past the cap is dropped, which is reported on stderr rather than
/// silently losing content.
const MAX_TREE_DEPTH: usize = 256;

/// Parse an XML document into a tree, resolving entity references inline
/// (numeric + the five XML-predefined names; unknown named entities dropped).
fn parse_tree(xml: &str) -> Element {
    let mut reader = Reader::from_str(xml);
    let cfg = reader.config_mut();
    cfg.check_end_names = false;
    cfg.allow_unmatched_ends = true;

    let mut stack: Vec<Element> = vec![Element {
        name: b"#root".to_vec(),
        attrs: vec![],
        children: vec![],
    }];
    // Elements opened past MAX_TREE_DEPTH are not pushed; we only remember how
    // many are outstanding so their end tags stay balanced with the real stack.
    let mut over_depth = 0usize;
    let mut flattened = false;

    // Each text event / entity reference is kept as its OWN text node (not
    // merged), because emphasis markers are wrapped around each emitted segment
    // individually (e.g. "220&apos;s" -> "**220****'****s**").
    let push_text = |stack: &mut Vec<Element>, t: &str| {
        if t.is_empty() {
            return;
        }
        stack.last_mut().unwrap().children.push(Node::Text(t.to_string()));
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let attrs = e
                    .attributes()
                    .flatten()
                    .map(|a| {
                        (
                            a.key.as_ref().to_vec(),
                            a.unescape_value().map(|c| c.into_owned()).unwrap_or_default(),
                        )
                    })
                    .collect();
                if stack.len() >= MAX_TREE_DEPTH {
                    // Too deep: stop building structure here but keep parsing so
                    // the end tags stay balanced and the rest of the part is read.
                    over_depth += 1;
                    flattened = true;
                } else {
                    stack.push(Element {
                        name: local(e.name().as_ref()).to_vec(),
                        attrs,
                        children: vec![],
                    });
                }
            }
            Ok(Event::End(_)) => {
                if over_depth > 0 {
                    over_depth -= 1;
                } else if stack.len() > 1 {
                    let node = stack.pop().unwrap();
                    stack.last_mut().unwrap().children.push(Node::Elem(node));
                }
            }
            Ok(Event::Empty(e)) => {
                let attrs = e
                    .attributes()
                    .flatten()
                    .map(|a| {
                        (
                            a.key.as_ref().to_vec(),
                            a.unescape_value().map(|c| c.into_owned()).unwrap_or_default(),
                        )
                    })
                    .collect();
                let node = Element {
                    name: local(e.name().as_ref()).to_vec(),
                    attrs,
                    children: vec![],
                };
                stack.last_mut().unwrap().children.push(Node::Elem(node));
            }
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.decode() {
                    push_text(&mut stack, &t);
                }
            }
            Ok(Event::GeneralRef(e)) => {
                let resolved = if let Ok(Some(ch)) = e.resolve_char_ref() {
                    ch.to_string()
                } else if let Ok(name) = e.decode() {
                    xml5(&name).unwrap_or("").to_string()
                } else {
                    String::new()
                };
                push_text(&mut stack, &resolved);
            }
            Ok(Event::Eof) => break,
            Ok(_) => {} // comments, CDATA, declarations, etc.
            Err(_) => break, // tolerate malformed markup
        }
    }

    if flattened {
        eprintln!(
            "warning: docx: element nesting exceeded {MAX_TREE_DEPTH} levels; \
             content nested deeper than that was skipped"
        );
    }
    // Close any still-open elements.
    while stack.len() > 1 {
        let node = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(Node::Elem(node));
    }
    stack.pop().unwrap()
}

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

// ---------------------------------------------------------------------------
// Relationships (.rels) with type + order
// ---------------------------------------------------------------------------

struct Rel {
    id: String,
    rtype: String,
    target: String,
}

fn parse_rels(xml: &str) -> Vec<Rel> {
    let tree = parse_tree(xml);
    let root = tree.elements().next();
    let mut rels = Vec::new();
    if let Some(root) = root {
        for r in root.elements() {
            if r.local() == b"Relationship" {
                rels.push(Rel {
                    id: r.attr(b"Id").unwrap_or_default().to_string(),
                    rtype: r.attr(b"Type").unwrap_or_default().to_string(),
                    target: r.attr(b"Target").unwrap_or_default().to_string(),
                });
            }
        }
    }
    rels
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

struct Ctx<'a> {
    links: &'a HashMap<String, String>,
    footnote_refs: &'a mut Vec<String>,
    endnote_refs: &'a mut Vec<String>,
    /// In-archive image source path -> manifest id. When set, image drawings
    /// emit `[image: id]` markers inline.
    image_ids: Option<&'a HashMap<String, String>>,
}

pub fn extract_docx(
    path: &Path,
    limits: &Limits,
    image_ids: Option<&HashMap<String, String>>,
) -> Result<String, ExtractError> {
    let mut zip = open_zip(path)?;
    let cap = limits;

    let doc = read_entry(&mut zip, "word/document.xml", cap)?
        .ok_or_else(|| ExtractError::Zip("docx: missing word/document.xml".into()))?;

    let rels = read_entry(&mut zip, "word/_rels/document.xml.rels", cap)?
        .map(|x| parse_rels(&x))
        .unwrap_or_default();
    let links: HashMap<String, String> = rels
        .iter()
        .map(|r| (r.id.clone(), r.target.clone()))
        .collect();

    let footnotes = read_entry(&mut zip, "word/footnotes.xml", cap)?
        .map(|x| parse_notes(&x))
        .unwrap_or_default();
    let endnotes = read_entry(&mut zip, "word/endnotes.xml", cap)?
        .map(|x| parse_notes(&x))
        .unwrap_or_default();

    let mut sections: Vec<String> = Vec::new();

    // Headers, in rels order, before the body.
    for rel in rels.iter().filter(|r| r.rtype.ends_with("/header")) {
        if let Some(part) = read_entry(&mut zip, &resolve("word", &rel.target), cap)? {
            let text = render_part(&part, &links, image_ids);
            if !text.is_empty() {
                sections.push(text);
            }
        }
    }

    // Body (collects the note references in document order).
    let mut footnote_refs = Vec::new();
    let mut endnote_refs = Vec::new();
    {
        let tree = parse_tree(&doc);
        let container = find_container(&tree);
        let mut ctx = Ctx {
            links: &links,
            footnote_refs: &mut footnote_refs,
            endnote_refs: &mut endnote_refs,
            image_ids,
        };
        let body = render_blocks(container, &mut ctx).join("\n\n");
        if !body.is_empty() {
            sections.push(body);
        }
    }

    // Footers, in rels order, after the body.
    for rel in rels.iter().filter(|r| r.rtype.ends_with("/footer")) {
        if let Some(part) = read_entry(&mut zip, &resolve("word", &rel.target), cap)? {
            let text = render_part(&part, &links, image_ids);
            if !text.is_empty() {
                sections.push(text);
            }
        }
    }

    // Footnote then endnote definition blocks, referenced ones only, in order.
    let foot_defs = note_defs(&footnote_refs, &footnotes, "");
    if !foot_defs.is_empty() {
        sections.push(foot_defs);
    }
    let end_defs = note_defs(&endnote_refs, &endnotes, "e");
    if !end_defs.is_empty() {
        sections.push(end_defs);
    }

    // The whole assembled document is trimmed of leading and trailing whitespace.
    let out = collapse_blank_lines(&sections.join("\n\n"))
        .trim()
        .to_string();
    limits.check_total("docx", &out)?;
    Ok(out)
}

/// Render a header/footer part (no note collection).
fn render_part(
    xml: &str,
    links: &HashMap<String, String>,
    image_ids: Option<&HashMap<String, String>>,
) -> String {
    let tree = parse_tree(xml);
    let container = find_container(&tree);
    let mut fnr = Vec::new();
    let mut enr = Vec::new();
    let mut ctx = Ctx {
        links,
        footnote_refs: &mut fnr,
        endnote_refs: &mut enr,
        image_ids,
    };
    render_blocks(container, &mut ctx).join("\n\n")
}

/// The block container: the first `<w:body>` / `<w:hdr>` / `<w:ftr>` element,
/// else the document's top element.
fn find_container(root: &Element) -> &Element {
    fn search(e: &Element) -> Option<&Element> {
        if matches!(e.local(), b"body" | b"hdr" | b"ftr") {
            return Some(e);
        }
        for c in e.elements() {
            if let Some(found) = search(c) {
                return Some(found);
            }
        }
        None
    }
    search(root)
        .or_else(|| root.elements().next())
        .unwrap_or(root)
}

/// Render the block-level children (paragraphs and tables) of a container.
fn render_blocks(container: &Element, ctx: &mut Ctx) -> Vec<String> {
    let mut blocks = Vec::new();
    for el in container.elements() {
        match el.local() {
            b"p" => blocks.push(render_paragraph(el, ctx)),
            b"tbl" => blocks.push(render_table(el, ctx)),
            b"sdt" => {
                if let Some(content) = el.child(b"sdtContent") {
                    blocks.extend(render_blocks(content, ctx));
                }
            }
            _ => {}
        }
    }
    blocks
}

fn render_paragraph(p: &Element, ctx: &mut Ctx) -> String {
    let prefix = paragraph_prefix(p);
    let mut body = String::new();
    render_inline(p, ctx, true, false, &mut body);
    format!("{prefix}{body}")
}

/// Heading prefix (`# `..`###### `) or list prefix (`- `), heading taking
/// precedence. Empty when the paragraph is plain.
fn paragraph_prefix(p: &Element) -> String {
    let Some(ppr) = p.child(b"pPr") else {
        return String::new();
    };
    if let Some(level) = ppr
        .child(b"pStyle")
        .and_then(|s| s.attr(b"val"))
        .and_then(heading_level)
    {
        return format!("{} ", "#".repeat(level));
    }
    if ppr.child(b"numPr").is_some() {
        return "- ".to_string();
    }
    String::new()
}

/// `Heading` + optional whitespace + a single digit 1-6 (case-insensitive).
fn heading_level(val: &str) -> Option<usize> {
    let lower = val.to_ascii_lowercase();
    let rest = lower.strip_prefix("heading")?.trim_start();
    let mut chars = rest.chars();
    let d = chars.next()?;
    if chars.next().is_none() && ('1'..='6').contains(&d) {
        Some(d as usize - '0' as usize)
    } else {
        None
    }
}

/// Render the inline content of a paragraph/run container into `out`.
/// `markers` toggles bold/italic emphasis; `cell` switches tab/break to spaces.
fn render_inline(parent: &Element, ctx: &mut Ctx, markers: bool, cell: bool, out: &mut String) {
    for el in parent.elements() {
        match el.local() {
            b"r" => render_run(el, ctx, markers, cell, out),
            b"hyperlink" => render_hyperlink(el, ctx, markers, cell, out),
            // Office Math (OMML) runs carry text in <m:t>; treat them like runs.
            b"ins" | b"smartTag" | b"fldSimple" | b"oMath" | b"oMathPara" => {
                render_inline(el, ctx, markers, cell, out)
            }
            b"sdt" => {
                if let Some(content) = el.child(b"sdtContent") {
                    render_inline(content, ctx, markers, cell, out);
                }
            }
            b"del" => {} // tracked deletion: excluded
            _ => {}
        }
    }
}

fn render_run(r: &Element, ctx: &mut Ctx, markers: bool, cell: bool, out: &mut String) {
    let rpr = r.child(b"rPr");
    let marker = if markers {
        match (flag_on(rpr, b"b"), flag_on(rpr, b"i")) {
            (true, true) => "***",
            (true, false) => "**",
            (false, true) => "*",
            (false, false) => "",
        }
    } else {
        ""
    };

    for el in r.elements() {
        match el.local() {
            b"t" => {
                // Wrap each emitted text segment individually (matches the
                // reference's per-text-node emphasis).
                for n in &el.children {
                    if let Node::Text(text) = n {
                        if !text.is_empty() {
                            out.push_str(marker);
                            out.push_str(text);
                            out.push_str(marker);
                        }
                    }
                }
            }
            b"tab" => out.push(if cell { ' ' } else { '\t' }),
            b"br" => out.push(if cell { ' ' } else { '\n' }),
            b"cr" => {}
            b"footnoteReference" => {
                if let Some(id) = el.attr(b"id") {
                    out.push_str(&format!("[^{id}]"));
                    ctx.footnote_refs.push(id.to_string());
                }
            }
            b"endnoteReference" => {
                if let Some(id) = el.attr(b"id") {
                    out.push_str(&format!("[^e{id}]"));
                    ctx.endnote_refs.push(id.to_string());
                }
            }
            // Text boxes (inside a drawing/pict/AlternateContent) contribute
            // their inner paragraphs as blocks; embedded pictures emit a marker.
            b"drawing" | b"pict" | b"object" | b"AlternateContent" => {
                render_textbox_into(el, ctx, out);
                if let Some(id) = image_marker(el, ctx) {
                    out.push_str(&format!("[image: {id}]"));
                }
            }
            _ => {}
        }
    }
}

/// If image markers are enabled and this drawing embeds a picture, resolve its
/// `<a:blip r:embed>` through the relationships to a manifest id.
fn image_marker(el: &Element, ctx: &Ctx) -> Option<String> {
    let ids = ctx.image_ids?;
    fn find_blip<'a>(el: &'a Element) -> Option<&'a str> {
        if el.local() == b"blip" {
            if let Some(rid) = el.attr(b"embed") {
                return Some(rid);
            }
        }
        el.elements().find_map(find_blip)
    }
    let rid = find_blip(el)?;
    let target = ctx.links.get(rid)?;
    let source = resolve("word", target);
    ids.get(&source).cloned()
}

/// Find `<w:txbxContent>` text boxes and append their paragraphs (as blocks,
/// blank-line separated). For `<mc:AlternateContent>` only the first branch
/// (preferring `mc:Choice`) is used, so the DrawingML/VML duplicate isn't
/// emitted twice.
fn render_textbox_into(el: &Element, ctx: &mut Ctx, out: &mut String) {
    match el.local() {
        b"AlternateContent" => {
            if let Some(branch) = el.child(b"Choice").or_else(|| el.child(b"Fallback")) {
                render_textbox_into(branch, ctx, out);
            }
        }
        b"txbxContent" => {
            let text = render_blocks(el, ctx).join("\n\n");
            if !text.is_empty() {
                if !out.is_empty() {
                    out.push_str("\n\n");
                }
                out.push_str(&text);
            }
        }
        _ => {
            for child in el.elements() {
                render_textbox_into(child, ctx, out);
            }
        }
    }
}

fn render_hyperlink(h: &Element, ctx: &mut Ctx, markers: bool, cell: bool, out: &mut String) {
    let url = h
        .rel_id()
        .and_then(|id| ctx.links.get(id))
        .filter(|u| !u.is_empty())
        .cloned();
    let mut inner = String::new();
    render_inline(h, ctx, markers, cell, &mut inner);
    match url {
        Some(u) => out.push_str(&format!("[{inner}]({u})")),
        None => out.push_str(&inner),
    }
}

/// `<w:b>`/`<w:i>` are on unless `w:val` is an explicit off value.
fn flag_on(rpr: Option<&Element>, name: &[u8]) -> bool {
    rpr.and_then(|r| r.child(name))
        .map(|el| !matches!(el.attr(b"val"), Some("0" | "false" | "off")))
        .unwrap_or(false)
}

fn render_table(tbl: &Element, ctx: &mut Ctx) -> String {
    let mut rows: Vec<String> = Vec::new();
    let mut header_cells = 0usize;

    for (i, tr) in tbl.elements().filter(|e| e.local() == b"tr").enumerate() {
        let cells: Vec<String> = tr
            .elements()
            .filter(|e| e.local() == b"tc")
            .map(|tc| render_cell(tc, ctx))
            .collect();
        if i == 0 {
            header_cells = cells.len();
        }
        rows.push(format!("| {} |", cells.join(" | ")));
    }

    if rows.is_empty() {
        return String::new();
    }

    // Insert the `| --- | ... |` separator after the header row.
    let sep = format!("| {} |", vec!["---"; header_cells].join(" | "));
    let mut out = Vec::with_capacity(rows.len() + 1);
    out.push(rows[0].clone());
    out.push(sep);
    out.extend(rows.into_iter().skip(1));
    out.join("\n")
}

/// A table cell: run formatting applies, but no heading/list prefix; tabs/breaks
/// become spaces, multiple paragraphs join with a space, `|` becomes `│`, and
/// the result is trimmed.
fn render_cell(tc: &Element, ctx: &mut Ctx) -> String {
    let mut paras: Vec<String> = Vec::new();
    for p in tc.elements().filter(|e| e.local() == b"p") {
        let mut s = String::new();
        render_inline(p, ctx, true, true, &mut s);
        if !s.trim().is_empty() {
            paras.push(s);
        }
    }
    paras.join(" ").trim().replace('|', "│")
}

// ---------------------------------------------------------------------------
// Footnotes / endnotes
// ---------------------------------------------------------------------------

/// Parse footnotes/endnotes into id -> plain text (no markers, paragraphs joined
/// by a single space).
fn parse_notes(xml: &str) -> HashMap<String, String> {
    let tree = parse_tree(xml);
    let mut map = HashMap::new();
    let mut fnr = Vec::new();
    let mut enr = Vec::new();
    // The notes live under <w:footnotes>/<w:endnotes>; find the container.
    let root = tree.elements().next().unwrap_or(&tree);
    for note in root.elements() {
        if matches!(note.local(), b"footnote" | b"endnote") {
            let Some(id) = note.attr(b"id") else { continue };
            let mut paras = Vec::new();
            let mut ctx = Ctx {
                links: &HashMap::new(),
                footnote_refs: &mut fnr,
                endnote_refs: &mut enr,
                image_ids: None,
            };
            for p in note.elements().filter(|e| e.local() == b"p") {
                let mut s = String::new();
                render_inline(p, &mut ctx, false, false, &mut s);
                if !s.is_empty() {
                    paras.push(s);
                }
            }
            map.insert(id.to_string(), paras.join(" "));
        }
    }
    map
}

/// Build the `[^id]: text` definition block for the referenced notes, in
/// first-reference order.
fn note_defs(refs: &[String], notes: &HashMap<String, String>, prefix: &str) -> String {
    let mut seen = Vec::new();
    let mut defs = Vec::new();
    for id in refs {
        if seen.contains(id) {
            continue;
        }
        seen.push(id.clone());
        if let Some(text) = notes.get(id) {
            defs.push(format!("[^{prefix}{id}]: {text}"));
        }
    }
    defs.join("\n")
}
