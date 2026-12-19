//! extract_text: extract plain text from common document formats.
//!
//! The public surface is what the CLI needs: a `Format` enum, decompression/output
//! `Limits`, and a single `extract` entry point that dispatches per format.

use std::fmt;
use std::path::Path;

pub mod docx;
pub mod html_ipynb;
pub mod legacy;
pub mod media;
pub mod ocr;
pub mod ocr_neural;
pub mod pdf;
pub mod plain;
pub mod render;
pub mod rtf;
pub mod zip_formats;

/// Input formats understood by the extractor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Docx,
    Odt,
    Epub,
    Xlsx,
    Pptx,
    Rtf,
    Html,
    Ipynb,
    /// PDF: the text layer (see `pdf.rs`); images and page rendering are separate.
    Pdf,
    /// Plain text / Markdown: content passes through.
    Text,
    /// Comma/semicolon/tab-separated values, rendered like a spreadsheet.
    Csv,
    /// A bare raster image. It has no text layer, so its text comes from OCR.
    Image,
    /// OpenDocument spreadsheet, rendered like xlsx.
    Ods,
    /// OpenDocument presentation, rendered like pptx.
    Odp,
    /// Subtitle / transcript track (`srt`, `vtt`).
    Subtitles,
    /// A plain zip archive: unpacked and processed as a directory of documents.
    Zip,
    /// Word 97-2003 (OLE2 compound file).
    Doc,
    /// Excel 97-2003 (OLE2 compound file, BIFF8).
    Xls,
}

impl Format {
    /// Infer from a (lower-cased) file extension, e.g. `"docx"`.
    pub fn from_ext(ext: &str) -> Option<Format> {
        match ext.to_ascii_lowercase().as_str() {
            "docx" => Some(Format::Docx),
            "odt" => Some(Format::Odt),
            "epub" => Some(Format::Epub),
            "xlsx" => Some(Format::Xlsx),
            "pptx" => Some(Format::Pptx),
            "rtf" => Some(Format::Rtf),
            "html" | "htm" => Some(Format::Html),
            "ipynb" => Some(Format::Ipynb),
            "pdf" => Some(Format::Pdf),
            "txt" | "text" | "md" | "markdown" | "log" => Some(Format::Text),
            "csv" | "tsv" | "tab" => Some(Format::Csv),
            "ods" => Some(Format::Ods),
            "odp" => Some(Format::Odp),
            "srt" | "vtt" | "webvtt" => Some(Format::Subtitles),
            "zip" => Some(Format::Zip),
            "doc" => Some(Format::Doc),
            "xls" | "xlt" => Some(Format::Xls),
            "png" | "jpg" | "jpeg" | "jpe" | "gif" | "bmp" | "tif" | "tiff" | "webp" => {
                Some(Format::Image)
            }
            _ => None,
        }
    }

    /// True for the container formats that are really ZIP archives.
    pub fn is_zip(self) -> bool {
        matches!(
            self,
            Format::Docx
                | Format::Odt
                | Format::Epub
                | Format::Xlsx
                | Format::Pptx
                | Format::Ods
                | Format::Odp
        )
    }
}

/// Guess the format from the file's *content* (magic bytes), for inputs with no
/// extension, a wrong extension, or piped stdin. Returns `None` if unrecognised.
pub fn sniff_format(path: &Path) -> Option<Format> {
    use std::io::Read;
    let mut head = [0u8; 16];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let head = &head[..n];
    if head.starts_with(b"%PDF") {
        return Some(Format::Pdf);
    }
    if head.starts_with(b"{\\rtf") {
        return Some(Format::Rtf);
    }
    if head.starts_with(b"WEBVTT") {
        return Some(Format::Subtitles);
    }
    // OLE2 compound file: Word and Excel share the container, so the streams
    // inside it decide which one this is.
    if head.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") {
        return sniff_ole2(path);
    }
    if head.starts_with(b"PK\x03\x04") {
        return sniff_zip(path);
    }
    // Raster images, so an input with no extension (a blob handed to the tool by
    // a caller that never had a filename) is recognised rather than rejected.
    if head.starts_with(b"\x89PNG\r\n\x1a\n")
        || head.starts_with(b"\xff\xd8\xff")
        || head.starts_with(b"GIF87a")
        || head.starts_with(b"GIF89a")
        || head.starts_with(b"BM")
        || head.starts_with(b"II*\x00")
        || head.starts_with(b"MM\x00*")
        || (head.starts_with(b"RIFF") && head.len() >= 12 && &head[8..12] == b"WEBP")
    {
        return Some(Format::Image);
    }
    // Text-based formats: look at the start of the content.
    let mut buf = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(4096)
        .read_to_end(&mut buf)
        .ok()?;
    let s = String::from_utf8_lossy(&buf);
    let t = s.trim_start();
    if t.starts_with('{') && s.contains("\"cells\"") && s.contains("\"nbformat\"") {
        return Some(Format::Ipynb);
    }
    let low = t.to_ascii_lowercase();
    if t.starts_with('<') || low.contains("<html") || low.contains("<!doctype") {
        return Some(Format::Html);
    }
    None
}

#[cfg(test)]
mod sniff_tests {
    use super::{sniff_format, Format};
    use std::io::Write;

    fn tmp(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("sniff_{}_{name}", std::process::id()));
        std::fs::File::create(&p).unwrap().write_all(bytes).unwrap();
        p
    }

    #[test]
    fn sniffs_by_content() {
        assert_eq!(sniff_format(&tmp("pdf", b"%PDF-1.7\nxxx")), Some(Format::Pdf));
        assert_eq!(sniff_format(&tmp("rtf", br"{\rtf1\ansi hi}")), Some(Format::Rtf));
        assert_eq!(
            sniff_format(&tmp("html", b"<html><body>x</body></html>")),
            Some(Format::Html)
        );
        assert_eq!(sniff_format(&tmp("doc", b"  <!DOCTYPE html>")), Some(Format::Html));
        assert_eq!(
            sniff_format(&tmp("nb", br#"{"cells":[],"nbformat":4}"#)),
            Some(Format::Ipynb)
        );
        assert_eq!(sniff_format(&tmp("txt", b"just plain text")), None);
        // Images are recognised from magic bytes, so an extensionless upload works.
        assert_eq!(
            sniff_format(&tmp("noext", b"\x89PNG\r\n\x1a\n\x00\x00")),
            Some(Format::Image)
        );
        assert_eq!(sniff_format(&tmp("j", b"\xff\xd8\xff\xe0xx")), Some(Format::Image));
        assert_eq!(sniff_format(&tmp("g", b"GIF89a__")), Some(Format::Image));
    }
}

/// Distinguish Word from Excel by the stream each one stores its body in.
fn sniff_ole2(path: &Path) -> Option<Format> {
    let comp = cfb::open(path).ok()?;
    let has = |n: &str| comp.exists(n);
    if has("WordDocument") {
        Some(Format::Doc)
    } else if has("Workbook") || has("Book") {
        Some(Format::Xls)
    } else {
        None // PowerPoint 97-2003 and other OLE2 documents are not supported
    }
}

/// Distinguish the ZIP-container formats by their well-known internal parts.
fn sniff_zip(path: &Path) -> Option<Format> {
    use std::io::Read;
    let mut zip = zip_formats::open_zip(path).ok()?;
    // ODF/EPUB carry a `mimetype` entry naming the exact type.
    if let Ok(mut f) = zip.by_name("mimetype") {
        let mut m = String::new();
        let _ = f.read_to_string(&mut m);
        if m.contains("opendocument.text") {
            return Some(Format::Odt);
        }
        if m.contains("opendocument.spreadsheet") {
            return Some(Format::Ods);
        }
        if m.contains("opendocument.presentation") {
            return Some(Format::Odp);
        }
        if m.contains("epub") {
            return Some(Format::Epub);
        }
    }
    // OOXML has no mimetype entry; identify by the main part's path.
    for (name, fmt) in [
        ("word/document.xml", Format::Docx),
        ("xl/workbook.xml", Format::Xlsx),
        ("ppt/presentation.xml", Format::Pptx),
    ] {
        if zip.by_name(name).is_ok() {
            return Some(fmt);
        }
    }
    // A zip that is not one of the office containers is just an archive of
    // files; the caller unpacks it and processes the contents.
    Some(Format::Zip)
}

/// Decompression and output caps applied while extracting.
///
/// The default is permissive: a 1 GiB per-zip-entry cap, with the total-output
/// cap and compression-ratio bomb check disabled so that large legitimate inputs
/// are not refused. [`Limits::strict`] enables tighter conservative caps for
/// parsing untrusted input.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Per-zip-entry decompressed-size cap, in bytes.
    pub max_entry_bytes: u64,
    /// Total extracted-text cap, in bytes (`None` = disabled).
    pub max_total_bytes: Option<u64>,
    /// Compression-ratio bomb threshold (`None` = disabled).
    pub max_ratio: Option<u64>,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_entry_bytes: 1 << 30, // 1 GiB
            max_total_bytes: None,
            max_ratio: None,
        }
    }
}

impl Limits {
    /// Tighter hardening caps for untrusted input: bounded per-entry size, a
    /// total-output cap, and a compression-ratio bomb threshold.
    pub fn strict() -> Self {
        Limits {
            max_entry_bytes: 64 << 20, // 64 MiB
            max_total_bytes: Some(32 << 20),
            max_ratio: Some(200),
        }
    }

    /// Error out if `text` exceeds the configured total-output cap.
    pub(crate) fn check_total(&self, fmt: &str, text: &str) -> Result<(), ExtractError> {
        if let Some(cap) = self.max_total_bytes {
            if text.len() as u64 > cap {
                return Err(ExtractError::SizeCap(format!(
                    "{fmt}: extracted text exceeds size cap"
                )));
            }
        }
        Ok(())
    }
}

/// Everything that can go wrong during extraction.
#[derive(Debug)]
pub enum ExtractError {
    Io(std::io::Error),
    Zip(String),
    Xml(String),
    Json(String),
    SizeCap(String),
    Other(String),
}

impl fmt::Display for ExtractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ExtractError::Io(e) => write!(f, "i/o error: {e}"),
            ExtractError::Zip(m)
            | ExtractError::Xml(m)
            | ExtractError::Json(m)
            | ExtractError::SizeCap(m)
            | ExtractError::Other(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for ExtractError {}

impl From<std::io::Error> for ExtractError {
    fn from(e: std::io::Error) -> Self {
        ExtractError::Io(e)
    }
}

/// Optional, format-specific extraction inputs.
#[derive(Default)]
pub struct Options<'a> {
    /// PDF page selection (1-based); ignored for other formats.
    pub pages: Option<&'a [u32]>,
    /// Map of in-archive image source path (e.g. `word/media/image1.png`) to a
    /// manifest id (e.g. `img1`). When present, the extractor emits `[image: id]`
    /// markers inline where images occur, so the text shows where they are.
    pub image_ids: Option<&'a std::collections::HashMap<String, String>>,
}

/// Extract plain text from `path`, interpreting it as `format`.
///
/// The returned string has trailing whitespace trimmed and carries no trailing
/// newline.
pub fn extract(
    path: &Path,
    format: Format,
    limits: &Limits,
    opts: &Options,
) -> Result<String, ExtractError> {
    let text = match format {
        Format::Docx => docx::extract_docx(path, limits, opts.image_ids)?,
        Format::Odt => zip_formats::extract_odt(path, limits, opts.image_ids)?,
        Format::Epub => zip_formats::extract_epub(path, limits, opts.image_ids)?,
        Format::Xlsx => zip_formats::extract_xlsx(path, limits)?,
        Format::Pptx => zip_formats::extract_pptx(path, limits, opts.image_ids)?,
        Format::Rtf => rtf::extract_rtf(path, limits)?,
        Format::Html => html_ipynb::extract_html(path, limits)?,
        Format::Ipynb => html_ipynb::extract_ipynb(path, limits)?,
        // `pages` only applies to PDF; ignored for every other format.
        Format::Pdf => pdf::extract_pdf(path, opts.pages, limits)?,
        Format::Text => plain::extract_text_file(path, limits)?,
        Format::Subtitles => plain::extract_subtitles(path, limits)?,
        Format::Ods => zip_formats::extract_ods(path, limits)?,
        Format::Doc => legacy::extract_doc(path, limits)?,
        Format::Xls => legacy::extract_xls(path, limits)?,
        Format::Odp => zip_formats::extract_odp(path, limits, opts.image_ids)?,
        Format::Csv => plain::extract_csv(path, limits)?,
        // An image carries no text layer; the CLI fills this in from OCR.
        Format::Image => String::new(),
        // A zip is a container, not a document: the CLI unpacks and batches it.
        Format::Zip => {
            return Err(ExtractError::Other(
                "zip: archive is a container, not a document".into(),
            ))
        }
    };
    // The text goes out with trailing whitespace stripped and no trailing
    // newline.
    Ok(text.trim_end().to_string())
}
