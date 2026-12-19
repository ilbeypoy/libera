//! Embedded-image extraction for the AI/JSON output mode.
//!
//! Zip-based documents (docx, pptx, xlsx, odt, epub) store their images as plain
//! files inside the archive (`word/media/…`, `ppt/media/…`, `Pictures/…`, …). We
//! copy those out to a media directory and return a manifest so a downstream AI
//! pipeline can (a) know images exist and (b) load the originals on demand.

use std::fs;
use std::io::Read;
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::Value;

use crate::zip_formats::open_zip;
use crate::{ExtractError, Format};

/// One extracted image, referenced by `id` from the text and the manifest.
pub struct ImageInfo {
    pub id: String,
    /// File name written under the media directory.
    pub file: String,
    /// Source path inside the document archive (for provenance).
    pub source: String,
    pub mime: String,
    /// 1-based page the image appears on (PDF only).
    pub page: Option<u32>,
    /// Recognised text (OCR), when available.
    pub ocr: Option<String>,
    /// Mean OCR confidence in `[0,1]` (neural engine only); low values flag text
    /// a consumer should treat with suspicion.
    pub ocr_confidence: Option<f64>,
}

/// Extract embedded images for any supported format, dispatching to the right
/// extractor so that non-zip formats (ipynb, html, rtf) are no longer blind to
/// their images. PDF is handled separately (see `pdf::extract_pdf_media`).
pub fn extract_media_any(
    path: &Path,
    format: Format,
    media_dir: &Path,
) -> Result<Vec<ImageInfo>, ExtractError> {
    match format {
        Format::Ipynb => extract_media_ipynb(path, media_dir),
        Format::Html => extract_media_html(path, media_dir),
        Format::Rtf => extract_media_rtf(path, media_dir),
        // Zip-based formats (docx/odt/epub/xlsx/pptx); Pdf never reaches here.
        _ => extract_media(path, media_dir),
    }
}

/// Extract every embedded image from a zip-based document into `media_dir`,
/// returning the manifest. Non-zip inputs yield an empty list.
pub fn extract_media(path: &Path, media_dir: &Path) -> Result<Vec<ImageInfo>, ExtractError> {
    let mut zip = match open_zip(path) {
        Ok(z) => z,
        Err(_) => return Ok(Vec::new()), // not a zip (rtf/html/pdf/ipynb): no embedded media here
    };
    fs::create_dir_all(media_dir)?;

    let mut images = Vec::new();
    let mut seq = 0u32;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| ExtractError::Zip(format!("media: {e}")))?;
        if !entry.is_file() {
            continue;
        }
        let source = entry.name().to_string();
        // Skip the auto-generated ODF preview thumbnail (not document content).
        if source.starts_with("Thumbnails/") {
            continue;
        }
        let ext = source
            .rsplit('.')
            .next()
            .filter(|e| !e.contains('/'))
            .unwrap_or("")
            .to_ascii_lowercase();
        let Some(mime) = image_mime(&ext) else {
            continue;
        };

        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        seq += 1;
        let id = format!("img{seq}");
        let file = format!("{id}.{ext}");
        fs::write(media_dir.join(&file), &buf)?;
        images.push(ImageInfo {
            id,
            file,
            source,
            mime: mime.to_string(),
            page: None,
            ocr: None,
            ocr_confidence: None,
        });
    }
    Ok(images)
}

// ---------------------------------------------------------------------------
// Non-zip formats: ipynb (base64 outputs/attachments), html (data-URI / local
// <img>), rtf (\pict hex). These previously returned no images, so a consumer
// was wrongly told the document had none.
// ---------------------------------------------------------------------------

/// Extract images embedded in a Jupyter notebook: cell `outputs[].data` and
/// `attachments` carrying `image/*` payloads (base64 for raster, text for SVG).
fn extract_media_ipynb(path: &Path, media_dir: &Path) -> Result<Vec<ImageInfo>, ExtractError> {
    let raw = fs::read(path)?;
    let nb: Value = serde_json::from_slice(&raw)
        .map_err(|e| ExtractError::Json(format!("ipynb media: {e}")))?;
    let mut images = Vec::new();
    let mut seq = 0u32;

    let mut consider = |mime_key: &str, val: &Value, src: String, out: &mut Vec<ImageInfo>| {
        let Some((ext, mime)) = mime_from_key(mime_key) else {
            return;
        };
        // SVG is stored as text/JSON-array; raster payloads are base64.
        let bytes = if mime == "image/svg+xml" {
            value_to_string(val).into_bytes()
        } else {
            match value_to_string(val)
                .split(',')
                .next_back()
                .and_then(b64_decode)
            {
                Some(b) if !b.is_empty() => b,
                _ => return,
            }
        };
        seq += 1;
        let id = format!("img{seq}");
        let file = format!("{id}.{ext}");
        if fs::create_dir_all(media_dir).is_err() || fs::write(media_dir.join(&file), &bytes).is_err()
        {
            return;
        }
        out.push(ImageInfo {
            id,
            file,
            source: src,
            mime: mime.to_string(),
            page: None,
            ocr: None,
            ocr_confidence: None,
        });
    };

    if let Some(cells) = nb.get("cells").and_then(Value::as_array) {
        for (ci, cell) in cells.iter().enumerate() {
            // Display/execute outputs: outputs[].data["image/*"].
            if let Some(outputs) = cell.get("outputs").and_then(Value::as_array) {
                for (oi, output) in outputs.iter().enumerate() {
                    if let Some(data) = output.get("data").and_then(Value::as_object) {
                        for (k, v) in data {
                            consider(k, v, format!("cell {ci} output {oi} {k}"), &mut images);
                        }
                    }
                }
            }
            // Markdown attachments: attachments[name]["image/*"].
            if let Some(atts) = cell.get("attachments").and_then(Value::as_object) {
                for (name, mimes) in atts {
                    if let Some(obj) = mimes.as_object() {
                        for (k, v) in obj {
                            consider(k, v, format!("cell {ci} attachment {name}"), &mut images);
                        }
                    }
                }
            }
        }
    }
    Ok(images)
}

/// Extract images referenced by `<img>` in an HTML file: inline `data:` URIs are
/// decoded, and local file references are copied from beside the HTML file.
fn extract_media_html(path: &Path, media_dir: &Path) -> Result<Vec<ImageInfo>, ExtractError> {
    let raw = fs::read(path)?;
    let html = String::from_utf8_lossy(&raw);
    let base_dir = path.parent().unwrap_or_else(|| Path::new("."));

    let mut reader = Reader::from_str(&html);
    let cfg = reader.config_mut();
    cfg.check_end_names = false;
    cfg.allow_unmatched_ends = true;
    cfg.allow_dangling_amp = true;

    let mut images = Vec::new();
    let mut seq = 0u32;
    loop {
        let ev = match reader.read_event() {
            Ok(e) => e,
            Err(_) => break,
        };
        let e = match &ev {
            Event::Empty(e) | Event::Start(e) => e,
            Event::Eof => break,
            _ => continue,
        };
        if local_lc(e.name().as_ref()) != b"img" {
            continue;
        }
        let Some(src) = e
            .attributes()
            .flatten()
            .find(|a| local_lc(a.key.as_ref()) == b"src")
            .and_then(|a| a.decode_and_unescape_value(reader.decoder()).ok())
            .map(|v| v.into_owned())
        else {
            continue;
        };

        // Two kinds of src: an inline data: URI, or a path to a local file.
        let (bytes, ext, mime) = if let Some(rest) = src.strip_prefix("data:") {
            // data:<mime>[;base64],<payload>
            let (meta, payload) = match rest.split_once(',') {
                Some(v) => v,
                None => continue,
            };
            let mime = meta.split(';').next().unwrap_or("");
            let Some((ext, mime)) = mime_from_key(mime) else {
                continue;
            };
            let bytes = if meta.contains("base64") {
                match b64_decode(payload) {
                    Some(b) => b,
                    None => continue,
                }
            } else {
                payload.as_bytes().to_vec()
            };
            (bytes, ext, mime)
        } else {
            // Local reference: ignore remote URLs, resolve the rest beside the file.
            if src.starts_with("http://") || src.starts_with("https://") || src.starts_with("//") {
                continue;
            }
            let file_ref = src.split(['?', '#']).next().unwrap_or(&src);
            // The src comes from the document, so it must not be able to reach
            // outside the directory the html itself lives in: `Path::join` with
            // an absolute path replaces the base entirely, and `..` walks up.
            if Path::new(file_ref).is_absolute()
                || Path::new(file_ref)
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                continue;
            }
            let ext = file_ref
                .rsplit('.')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let Some(mime) = image_mime(&ext) else {
                continue;
            };
            match fs::read(base_dir.join(file_ref)) {
                Ok(b) => (b, ext_static(&ext), mime),
                Err(_) => continue,
            }
        };

        seq += 1;
        let id = format!("img{seq}");
        let file = format!("{id}.{ext}");
        fs::create_dir_all(media_dir)?;
        fs::write(media_dir.join(&file), &bytes)?;
        // Keep the manifest small: record a short label for inline data URIs
        // rather than the (potentially huge) base64 payload.
        let source = if src.starts_with("data:") {
            format!("data:{mime} (inline #{seq})")
        } else {
            src
        };
        images.push(ImageInfo {
            id,
            file,
            source,
            mime: mime.to_string(),
            page: None,
            ocr: None,
            ocr_confidence: None,
        });
    }
    Ok(images)
}

/// Extract images embedded in RTF `{\pict ...}` groups (hex-encoded data).
fn extract_media_rtf(path: &Path, media_dir: &Path) -> Result<Vec<ImageInfo>, ExtractError> {
    let bytes = fs::read(path)?;
    let mut images = Vec::new();
    let mut seq = 0u32;

    let mut i = 0usize;
    while i < bytes.len() {
        // Find the next "\pict" control word.
        if bytes[i] == b'\\' && bytes[i + 1..].starts_with(b"pict") {
            // Capture the enclosing group by walking to its matching '}'. The
            // group opened with '{' just before this control word.
            let end = match_group_end(&bytes, i);
            let group = &bytes[i..end];
            if let Some((ext, mime, data)) = decode_rtf_pict(group) {
                if !data.is_empty() {
                    seq += 1;
                    let id = format!("img{seq}");
                    let file = format!("{id}.{ext}");
                    fs::create_dir_all(media_dir)?;
                    fs::write(media_dir.join(&file), &data)?;
                    images.push(ImageInfo {
                        id,
                        file,
                        source: format!("\\pict #{seq}"),
                        mime: mime.to_string(),
                        page: None,
                        ocr: None,
                        ocr_confidence: None,
                    });
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }
    Ok(images)
}

/// Given an index pointing inside a group, return the index just past the group's
/// matching close brace (or the end of input).
fn match_group_end(bytes: &[u8], from: usize) -> usize {
    let mut depth = 1i32; // we're already inside the '{' that preceded `from`
    let mut j = from;
    while j < bytes.len() {
        match bytes[j] {
            b'\\' => j += 2, // skip an escaped/control char pair
            b'{' => {
                depth += 1;
                j += 1;
            }
            b'}' => {
                depth -= 1;
                j += 1;
                if depth <= 0 {
                    return j;
                }
            }
            _ => j += 1,
        }
    }
    bytes.len()
}

/// Decode one `\pict` group: pick the blip type, then collect the trailing hex.
fn decode_rtf_pict(group: &[u8]) -> Option<(&'static str, &'static str, Vec<u8>)> {
    let text = String::from_utf8_lossy(group);
    let (ext, mime) = if text.contains("\\pngblip") {
        ("png", "image/png")
    } else if text.contains("\\jpegblip") {
        ("jpg", "image/jpeg")
    } else if text.contains("\\emfblip") {
        ("emf", "image/emf")
    } else if text.contains("\\wmetafile") {
        ("wmf", "image/wmf")
    } else {
        ("bin", "application/octet-stream")
    };
    // Hex data is everything after the last control word; collect hex-digit pairs
    // that appear as plain text, skipping control words, braces and whitespace.
    let mut hex = Vec::new();
    let mut i = 0;
    let g = group;
    while i < g.len() {
        match g[i] {
            b'\\' => {
                // Skip a control word or symbol.
                i += 1;
                if i < g.len() && g[i].is_ascii_alphabetic() {
                    while i < g.len() && (g[i].is_ascii_alphanumeric() || g[i] == b'-') {
                        i += 1;
                    }
                } else {
                    i += 1;
                }
            }
            b'{' | b'}' => i += 1,
            c if c.is_ascii_hexdigit() => {
                hex.push(c);
                i += 1;
            }
            _ => i += 1,
        }
    }
    let mut data = Vec::with_capacity(hex.len() / 2);
    let mut k = 0;
    while k + 1 < hex.len() {
        let hi = (hex[k] as char).to_digit(16)? as u8;
        let lo = (hex[k + 1] as char).to_digit(16)? as u8;
        data.push((hi << 4) | lo);
        k += 2;
    }
    Some((ext, mime, data))
}

/// Lower-cased local part (after any `:` prefix) of an XML/HTML name.
fn local_lc(name: &[u8]) -> Vec<u8> {
    let base = match name.iter().position(|&b| b == b':') {
        Some(p) => &name[p + 1..],
        None => name,
    };
    base.to_ascii_lowercase()
}

/// A JSON value that is either a string or an array of strings, joined.
fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

/// Map an `image/*` MIME string to a `(extension, canonical mime)` pair.
fn mime_from_key(key: &str) -> Option<(&'static str, &'static str)> {
    Some(match key.trim() {
        "image/png" => ("png", "image/png"),
        "image/jpeg" | "image/jpg" => ("jpg", "image/jpeg"),
        "image/gif" => ("gif", "image/gif"),
        "image/bmp" => ("bmp", "image/bmp"),
        "image/tiff" => ("tiff", "image/tiff"),
        "image/webp" => ("webp", "image/webp"),
        "image/svg+xml" => ("svg", "image/svg+xml"),
        _ => return None,
    })
}

/// Static extension string for a (already lower-cased) file extension.
fn ext_static(ext: &str) -> &'static str {
    match ext {
        "png" => "png",
        "jpg" | "jpeg" | "jpe" => "jpg",
        "gif" => "gif",
        "bmp" => "bmp",
        "tif" | "tiff" => "tiff",
        "webp" => "webp",
        "svg" => "svg",
        _ => "img",
    }
}

/// Minimal standard-alphabet base64 decoder (ignores whitespace/newlines and
/// stops at padding). Avoids pulling in a crate for a handful of call sites.
fn b64_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &c in s.as_bytes() {
        if c == b'=' {
            break;
        }
        let Some(v) = val(c) else {
            continue; // skip newlines/spaces and any stray characters
        };
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::b64_decode;

    #[test]
    fn decodes_standard_base64() {
        assert_eq!(b64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(b64_decode("").unwrap(), b"");
        // Whitespace/newlines inside the payload are ignored.
        assert_eq!(b64_decode("aGV\nsbG8=").unwrap(), b"hello");
    }

    #[test]
    fn decodes_png_magic() {
        // "iVBORw0KGgo=" is the start of every PNG (\x89PNG\r\n\x1a\n).
        assert_eq!(&b64_decode("iVBORw0KGgo=").unwrap()[..4], b"\x89PNG");
    }
}

/// Map a file extension to an image MIME type, or `None` if it isn't an image.
fn image_mime(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" | "jpe" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "emf" => "image/emf",
        "wmf" => "image/wmf",
        _ => return None,
    })
}
