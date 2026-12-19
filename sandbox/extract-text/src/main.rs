//! `extract-text`: CLI front-end for the `extract_text` library.
//!
//! Extract plain text from documents: Word, Excel, PowerPoint, OpenDocument,
//! epub, rtf, html, notebooks, PDF, plain text, subtitles and images (by OCR).
//! The format is inferred from the extension unless `--format` overrides
//! it. The extracted text is written to stdout with no trailing newline.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, ValueEnum};
use extract_text::{extract, Format, Limits};

#[derive(Parser)]
#[command(
    name = "extract-text",
    version,
    about = "Plain text out of documents: docx, doc, odt, odp, ods, epub, xlsx, xls, pptx, rtf, html, ipynb, pdf, txt, md, csv, tsv, srt, vtt, zip and images (OCR). PATH is a file, a directory, or - for stdin."
)]
struct Cli {
    /// The path to the input file. Optional only with --fetch-models, which
    /// downloads models instead of processing a document.
    path: Option<PathBuf>,

    /// Override the format instead of inferring from the file extension
    #[arg(long, value_enum)]
    format: Option<FormatArg>,

    /// PDF only: pages to extract, e.g. "3-5,8,10-12" (1-based). Ignored for
    /// every other format. Without it the whole document is extracted.
    #[arg(long, value_name = "RANGES")]
    pages: Option<String>,

    /// Extract embedded images into this directory and report them. For
    /// zip-based formats (docx, pptx, xlsx, odt, epub).
    #[arg(long, value_name = "DIR")]
    media_dir: Option<PathBuf>,

    /// Emit structured JSON: {"text": ..., "images": [{id, file, mime, ...}]}.
    /// The `images` array is always present (empty when the document has none),
    /// so a consumer can tell whether the source had images.
    #[arg(long)]
    json: bool,

    /// Read the text in images (OCR). For a document it needs --media-dir, where
    /// the document's images are put first; an image given as the input needs
    /// nothing else. Fills each image's `ocr` field, so image text can be read
    /// without loading the image.
    #[arg(long)]
    ocr: bool,

    /// OCR language / script group. For the neural engine: a script group such
    /// as "latin" (default; ~80 languages incl. English & Turkish), "unified"
    /// (CJK + Japanese + English; alias "japanese"), "eslav" (Cyrillic),
    /// "arabic", "chinese", "korean", "greek", "devanagari", "tamil", "telugu",
    /// "thai". Non-bundled languages are downloaded once and cached. For the
    /// tesseract engine: a tesseract code like "eng"/"tur".
    #[arg(long, value_name = "LANG", default_value = "latin")]
    ocr_lang: String,

    /// OCR engine: "neural" (PaddleOCR PP-OCRv4 via ONNX Runtime, in-process and
    /// offline, higher accuracy) or "tesseract" (shells out to the tesseract
    /// CLI). Neural needs the model files (see --ocr-models-dir).
    #[arg(long, value_enum, default_value = "neural")]
    ocr_engine: OcrEngine,

    /// Directory holding the neural OCR models (`det.onnx` and
    /// `rec/<lang>/model.onnx` + `dict.txt`). Defaults to a `models` directory
    /// next to the executable, then `./models`.
    #[arg(long, value_name = "DIR")]
    ocr_models_dir: Option<PathBuf>,

    /// Never fetch a missing OCR model; fail with the download URL instead.
    ///
    /// By default a script group that is not on disk is downloaded once and
    /// cached. That is the convenient behaviour, but it means an outbound HTTPS
    /// request can happen mid-run — undesirable in an air-gapped or otherwise
    /// locked-down deployment, where a predictable failure is worth more than
    /// the convenience. Pre-populate the cache with --fetch-models.
    #[arg(long)]
    no_download: bool,

    /// Download OCR models and exit, instead of processing a document.
    ///
    /// Takes a comma-separated list of script groups, or `all`. Intended for
    /// warming the model cache ahead of time — in a container build, or before
    /// deploying somewhere with no outbound network — so that no run ever has
    /// to fetch anything. <PATH> is ignored.
    #[arg(long, value_name = "LANGS")]
    fetch_models: Option<String>,

    /// Apply tighter hardening caps against hostile inputs.
    ///
    /// The zip-format extractors (docx, odt, epub, xlsx, pptx) can enforce a
    /// per-entry decompressed-size cap, a compression-ratio bomb threshold, and
    /// a total-extracted-text cap. By default only a 1 GiB per-entry cap is
    /// active so large legitimate inputs are never refused; this flag enables
    /// all three conservative caps (64 MiB per entry, 32 MiB total, 200x ratio)
    /// — useful when parsing untrusted files. Wins over --max-entry-bytes when
    /// both are given.
    #[arg(long)]
    strict_limits: bool,

    /// Override the per-zip-entry decompressed-size cap (default 1 GiB). The
    /// total-output cap and the compression-ratio check stay disabled, so this
    /// bounds memory per zip entry only. Ignored for non-zip formats (rtf, html,
    /// ipynb) and when --strict-limits is set
    #[arg(long, value_name = "BYTES")]
    max_entry_bytes: Option<u64>,

    /// Return only a line range of the extracted text, e.g. "1-200", "500-",
    /// "-100", or "42" (1-based, inclusive). Lets an AI page through a large
    /// document instead of loading it whole. `meta.total_lines` (with --json)
    /// tells it how many lines exist. Applies after extraction, to every format.
    #[arg(long, value_name = "A-B", allow_hyphen_values = true)]
    lines: Option<String>,

    /// Suppress the "large output" notice printed to stderr for big documents.
    #[arg(long)]
    quiet: bool,

    /// Emit a slimmer JSON object: drop redundant/derivable meta counters,
    /// keeping only `text`, `images[].{id,file,ocr}`, and the meta fields a
    /// consumer can't derive (`media_scanned`, `total_lines`, `truncated`,
    /// `ocr`). Saves tokens on batch/large runs. Implies --json.
    #[arg(long)]
    minimal: bool,

    /// Also emit spreadsheet cell structure as JSON (xlsx only): a `tables` array
    /// of `{sheet, rows}` where each row is an array of cells — so a consumer
    /// reads columns exactly instead of the flattened text. Implies --json.
    #[arg(long)]
    tables: bool,

    /// Render these PDF pages to PNG (into --media-dir as `page-N.png`) so a
    /// vision model can see charts/layout that text/OCR miss. Same spec as
    /// --pages, e.g. "1", "3-5,8". Needs libpdfium.so (see --pdfium-lib). The
    /// rendered pages are added to the `images` manifest and OCR'd with --ocr.
    #[arg(long, value_name = "RANGES")]
    render_page: Option<String>,

    /// Path to libpdfium.so for --render-page (default: next to the executable,
    /// then a system-installed pdfium).
    #[arg(long, value_name = "PATH")]
    pdfium_lib: Option<PathBuf>,
}

/// Line/size thresholds beyond which the output is flagged "large" so a consumer
/// knows to read it in ranges (via --lines) rather than all at once.
const LARGE_LINES: usize = 2000;
const LARGE_BYTES: usize = 100_000;

#[derive(Clone, Copy, PartialEq, ValueEnum)]
enum OcrEngine {
    Neural,
    Tesseract,
}

#[derive(Clone, Copy, ValueEnum)]
enum FormatArg {
    Docx,
    Odt,
    Epub,
    Xlsx,
    Pptx,
    Rtf,
    Html,
    Htm,
    Ipynb,
    Pdf,
    Txt,
    Md,
    Csv,
    Tsv,
    Image,
    Ods,
    Odp,
    Srt,
    Vtt,
    Zip,
    Doc,
    Xls,
}

impl From<FormatArg> for Format {
    fn from(f: FormatArg) -> Self {
        match f {
            FormatArg::Docx => Format::Docx,
            FormatArg::Odt => Format::Odt,
            FormatArg::Epub => Format::Epub,
            FormatArg::Xlsx => Format::Xlsx,
            FormatArg::Pptx => Format::Pptx,
            FormatArg::Rtf => Format::Rtf,
            FormatArg::Html | FormatArg::Htm => Format::Html,
            FormatArg::Ipynb => Format::Ipynb,
            FormatArg::Pdf => Format::Pdf,
            FormatArg::Txt | FormatArg::Md => Format::Text,
            FormatArg::Csv | FormatArg::Tsv => Format::Csv,
            FormatArg::Image => Format::Image,
            FormatArg::Ods => Format::Ods,
            FormatArg::Odp => Format::Odp,
            FormatArg::Srt | FormatArg::Vtt => Format::Subtitles,
            FormatArg::Zip => Format::Zip,
            FormatArg::Doc => Format::Doc,
            FormatArg::Xls => Format::Xls,
        }
    }
}

/// One processed input file: the (possibly line-sliced) text plus the structured
/// JSON object.
struct One {
    text: String,
    json: serde_json::Value,
}

/// Report a fatal error and produce the process exit code.
///
/// The message always goes to stderr, as it always has. When the caller asked
/// for JSON, the same failure is *also* written to stdout as
/// `{"error": {"code", "message"}}` — a program driving this tool should not
/// have to dig prose out of stderr to find out what went wrong, and an empty
/// stdout is indistinguishable from a document that extracted to nothing.
fn fail(json_mode: bool, code: &str, message: impl std::fmt::Display) -> ExitCode {
    let message = message.to_string();
    eprintln!("error: {message}");
    if json_mode {
        let doc = serde_json::json!({ "error": { "code": code, "message": message } });
        let _ = io::stdout().write_all(
            serde_json::to_string_pretty(&doc)
                .unwrap_or_else(|_| r#"{"error":{"code":"internal"}}"#.to_string())
                .as_bytes(),
        );
    }
    ExitCode::FAILURE
}

/// Classify a failure into a stable machine-readable code, so a caller can
/// branch on the kind of problem without matching on the message text.
fn error_code(msg: &str) -> &'static str {
    let m = msg.to_ascii_lowercase();
    if m.contains("password") {
        "password_protected"
    } else if m.contains("size cap") || m.contains("bomb threshold") {
        "size_cap_exceeded"
    } else if m.contains("could not determine the format") {
        "unknown_format"
    } else if m.contains("media extraction failed") {
        "media_failed"
    } else if m.contains("ocr") {
        "ocr_failed"
    } else if m.contains("render") {
        "render_failed"
    } else {
        "extraction_failed"
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    // Whether the caller wants structured output; failures follow the same
    // contract as successes so a driver never has to parse stderr.
    let json_mode = cli.json || cli.minimal || cli.tables;

    // --fetch-models warms the cache and exits; no document is processed.
    if let Some(spec) = cli.fetch_models.as_deref() {
        let models = resolve_models_dir(cli.ocr_models_dir.as_deref());
        return match extract_text::ocr_neural::fetch_models(&models, spec) {
            Ok(n) => {
                eprintln!("fetched {n} model(s) into {}", models.display());
                ExitCode::SUCCESS
            }
            Err(e) => fail(json_mode, "download_failed", e),
        };
    }

    // Limits are shared across a batch: --strict-limits wins over --max-entry-bytes.
    let limits = if cli.strict_limits {
        Limits::strict()
    } else if let Some(bytes) = cli.max_entry_bytes {
        Limits {
            max_entry_bytes: bytes,
            ..Limits::default()
        }
    } else {
        Limits::default()
    };

    // Parse the optional PDF page selection once (shared across a batch).
    let pages = match cli.pages.as_deref() {
        Some(spec) => match extract_text::pdf::parse_pages(spec) {
            Ok(p) => Some(p),
            Err(msg) => return fail(json_mode, "invalid_argument", msg),
        },
        None => None,
    };

    // `-` reads the document from stdin into a temp file the extractors can open.
    // The temp file is removed when `_stdin_tmp` drops at the end of main.
    let Some(cli_path) = cli.path.clone() else {
        return fail(
            json_mode,
            "invalid_argument",
            "no input given; pass a file, a directory, or `-` for stdin",
        );
    };
    let mut _stdin_tmp: Option<TempFile> = None;
    let input_path: PathBuf = if cli_path.as_os_str() == "-" {
        match read_stdin_to_temp() {
            Ok(t) => {
                let p = t.path.clone();
                _stdin_tmp = Some(t);
                p
            }
            Err(e) => return fail(json_mode, "io_error", e),
        }
    } else {
        cli_path
    };

    if !input_path.exists() {
        return fail(
            json_mode,
            "file_not_found",
            format!("file not found: {}", input_path.display()),
        );
    }

    // A directory is processed as a batch: every supported file in one call.
    if input_path.is_dir() {
        return run_batch(&input_path, &cli, &limits, pages.as_deref());
    }

    // Single file: resolve the format (flag > extension > content sniff).
    let format = match resolve_format(&input_path, cli.format) {
        Ok(f) => f,
        Err(e) => return fail(json_mode, "unknown_format", e),
    };

    // A plain archive is a container of documents: unpack it to a temp
    // directory and run the same batch path a directory input takes. The
    // directory is removed when `_tmp` drops at the end of main.
    if format == Format::Zip {
        let dir = std::env::temp_dir().join(format!(
            "extract-text-zip-{}-{:08x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        ));
        let _tmp = TempDir { path: dir.clone() };
        match extract_text::zip_formats::unpack_zip(&input_path, &dir, &limits) {
            Ok(0) => return fail(json_mode, "empty_archive", "zip: archive contains no files"),
            Ok(_) => {}
            Err(e) => return fail(json_mode, error_code(&e.to_string()), e),
        }
        return run_batch(&dir, &cli, &limits, pages.as_deref());
    }
    if cli.pages.is_some() && format != Format::Pdf {
        eprintln!("warning: --pages only applies to PDF input; ignoring it");
    }
    if cli.tables && !matches!(format, Format::Xlsx | Format::Csv | Format::Ods | Format::Xls) {
        eprintln!(
            "warning: --tables only applies to xlsx/xls/ods/csv input; no `tables` will be emitted"
        );
    }

    let one = match run_one(
        &input_path,
        format,
        &cli,
        &limits,
        pages.as_deref(),
        cli.media_dir.as_deref(),
    ) {
        Ok(o) => o,
        Err(e) => return fail(json_mode, error_code(&e), e),
    };
    let bytes = if json_mode {
        serde_json::to_string_pretty(&one.json)
            .unwrap_or_else(|_| "{}".to_string())
            .into_bytes()
    } else {
        one.text.into_bytes()
    };
    if io::stdout().write_all(&bytes).is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

/// Process one input file into its text and structured JSON. `media_dir` is the
/// (already per-file) directory images are written to, or `None` to skip them.
fn run_one(
    path: &Path,
    format: Format,
    cli: &Cli,
    limits: &Limits,
    pages: Option<&[u32]>,
    media_dir: Option<&Path>,
) -> Result<One, String> {
    // Extract embedded images first (when requested) so the text extractor can
    // emit `[image: id]` markers that reference the manifest. PDF images come
    // from XObject streams; the other formats from zip media entries.
    // Where OCR looks for image files. Normally that is --media-dir, but a bare
    // image input is already a file on disk and can be read in place: requiring
    // a media directory to copy it into itself would be pure ceremony.
    let mut ocr_dir: PathBuf = media_dir.map(Path::to_path_buf).unwrap_or_default();

    let mut images = if format == Format::Image {
        // The input *is* the image: register it directly.
        let file = path
            .file_name()
            .and_then(|f| f.to_str())
            .unwrap_or("input")
            .to_string();
        if let Some(dir) = media_dir {
            // Copy it in so the manifest paths stay relative to --media-dir,
            // matching how every other format reports its images.
            std::fs::create_dir_all(dir).map_err(|e| format!("media dir: {e}"))?;
            std::fs::copy(path, dir.join(&file)).map_err(|e| format!("copying image: {e}"))?;
        } else {
            ocr_dir = path.parent().unwrap_or(Path::new(".")).to_path_buf();
        }
        vec![extract_text::media::ImageInfo {
            id: "img1".to_string(),
            file,
            source: path.display().to_string(),
            mime: image_mime_of(path).to_string(),
            page: None,
            ocr: None,
            ocr_confidence: None,
        }]
    } else {
        match media_dir {
            Some(dir) => {
                let result = if format == Format::Pdf {
                    extract_text::pdf::extract_pdf_media(path, dir)
                } else {
                    extract_text::media::extract_media_any(path, format, dir)
                };
                result.map_err(|e| format!("media extraction failed: {e}"))?
            }
            None => Vec::new(),
        }
    };

    // Render PDF pages to PNG and add them to the manifest (so --ocr reads them
    // too). This captures charts/layout that text extraction and XObject images
    // miss.
    if let Some(spec) = cli.render_page.as_deref() {
        let Some(dir) = media_dir else {
            return Err("--render-page requires --media-dir".to_string());
        };
        if format != Format::Pdf {
            eprintln!("warning: --render-page only applies to PDF input; ignoring it");
        } else {
            let want = extract_text::pdf::parse_pages(spec)?;
            let lib = resolve_pdfium_lib(cli.pdfium_lib.as_deref());
            let rendered =
                extract_text::render::render_pages(path, &want, dir, lib.as_deref())?;
            for (page, file) in rendered {
                let id = format!("img{}", images.len() + 1);
                images.push(extract_text::media::ImageInfo {
                    id,
                    file,
                    source: format!("page {page} (rendered)"),
                    mime: "image/png".to_string(),
                    page: Some(page),
                    ocr: None,
                    ocr_confidence: None,
                });
            }
            // A rendered page is the whole page, so it supersedes any embedded
            // images on that same page: drop those so a full-page scan isn't
            // OCR'd and emitted twice (once as its XObject, once as the render).
            let rendered_pages: std::collections::HashSet<u32> = images
                .iter()
                .filter(|im| im.source.ends_with("(rendered)"))
                .filter_map(|im| im.page)
                .collect();
            images.retain(|im| {
                im.source.ends_with("(rendered)")
                    || im.page.map_or(true, |p| !rendered_pages.contains(&p))
            });
            // Re-number ids after dropping (PDF has no inline `[image: id]`
            // markers, so renumbering is safe) to avoid gaps like a lone `img2`.
            for (i, im) in images.iter_mut().enumerate() {
                im.id = format!("img{}", i + 1);
            }
        }
    }
    // Optional OCR of the extracted images. The neural engine runs in-process
    // (PaddleOCR via ONNX Runtime); tesseract shells out to the CLI.
    if cli.ocr {
        if media_dir.is_none() && format != Format::Image {
            return Err("--ocr requires --media-dir".to_string());
        }
        let dir = ocr_dir.as_path();
        match cli.ocr_engine {
            OcrEngine::Neural => {
                let models = resolve_models_dir(cli.ocr_models_dir.as_deref());
                extract_text::ocr_neural::ocr_images_neural(
                    &mut images,
                    dir,
                    &models,
                    &cli.ocr_lang,
                    !cli.no_download,
                )?
            }
            OcrEngine::Tesseract => {
                extract_text::ocr::ocr_images(&mut images, dir, &cli.ocr_lang)?
            }
        };
    }

    let image_ids: std::collections::HashMap<String, String> = images
        .iter()
        .map(|im| (im.source.clone(), im.id.clone()))
        .collect();

    let opts = extract_text::Options {
        pages,
        image_ids: media_dir.map(|_| &image_ids),
    };

    let mut text = extract(path, format, limits, &opts)
        .map_err(|e| format!("extraction failed: {e}"))?;

    // Scanned PDFs have no text layer, so `extract` yields nothing. If OCR ran,
    // reconstruct the text from the page images' recognised text, in page order.
    // A bare image has no text layer at all: its text is whatever OCR read.
    if format == Format::Image {
        if cli.ocr {
            text = images
                .iter()
                .filter_map(|im| im.ocr.as_deref())
                .collect::<Vec<_>>()
                .join("\n\n");
        } else {
            eprintln!(
                "warning: this input is an image and has no text layer; \
                 re-run with --ocr to recognise its text"
            );
        }
    }
    if format == Format::Pdf && text.trim().is_empty() {
        if cli.ocr {
            let mut pages: Vec<(u32, &str)> = images
                .iter()
                .filter_map(|im| im.ocr.as_deref().map(|o| (im.page.unwrap_or(0), o)))
                .collect();
            pages.sort_by_key(|&(p, _)| p);
            text = pages.iter().map(|&(_, o)| o).collect::<Vec<_>>().join("\n\n");
        } else {
            // Point an automated caller at the fix instead of leaving it puzzled
            // by empty output from a scanned document.
            eprintln!(
                "warning: this PDF has no text layer (likely scanned); \
                 re-run with --ocr --media-dir DIR to recognise the text"
            );
        }
    }

    // Inline a short OCR preview next to each image marker, so the text reads
    // "[image: img1] (recognised snippet…)". The full OCR stays in the manifest.
    if cli.ocr {
        for im in &images {
            if let Some(ocr) = &im.ocr {
                let snippet = ocr.split_whitespace().collect::<Vec<_>>().join(" ");
                let preview: String = snippet.chars().take(80).collect();
                let dots = if snippet.chars().count() > 80 { "…" } else { "" };
                text = text.replace(
                    &format!("[image: {}]", im.id),
                    &format!("[image: {}] ({preview}{dots})", im.id),
                );
            }
        }
    }

    // Measure the whole extracted document before any line-range slicing, so a
    // consumer always learns the true scale (total_lines) even when it only
    // asked for a slice.
    let total_lines = count_lines(&text);
    let total_bytes = text.len();
    let large = total_lines > LARGE_LINES || total_bytes > LARGE_BYTES;

    // Warn up front (on stderr, so stdout stays clean) when the document is big,
    // pointing the reader at --lines for range reads.
    if large && !cli.quiet {
        eprintln!(
            "notice: large output — {total_lines} lines, {} ({} images). \
             Read a range with --lines A-B (e.g. --lines 1-500), \
             or --json for a meta block.",
            human_bytes(total_bytes),
            images.len()
        );
    }

    // Apply an optional line-range selection so callers can page through.
    let range = match cli.lines.as_deref() {
        Some(spec) => Some(parse_line_range(spec, total_lines)?),
        None => None,
    };
    let text = match range {
        Some((start, end)) => text
            .lines()
            .skip(start - 1)
            .take(end - start + 1)
            .collect::<Vec<_>>()
            .join("\n"),
        None => text,
    };

    // Tell an AI consumer which OCR engine/language produced the image text.
    let ocr_meta = cli.ocr.then(|| {
        let engine = match cli.ocr_engine {
            OcrEngine::Neural => "neural",
            OcrEngine::Tesseract => "tesseract",
        };
        (engine.to_string(), cli.ocr_lang.clone())
    });

    // Structured spreadsheet cells for --tables (xlsx only).
    let tables = if cli.tables
        && matches!(format, Format::Xlsx | Format::Csv | Format::Ods | Format::Xls)
    {
        let sheets = match format {
            Format::Csv => extract_text::plain::extract_csv_tables(path, limits),
            Format::Ods => extract_text::zip_formats::extract_ods_tables(path, limits),
            Format::Xls => extract_text::legacy::extract_xls_tables(path, limits),
            _ => extract_text::zip_formats::extract_xlsx_tables(path, limits),
        };
        match sheets {
            Ok(sheets) => Some(serde_json::Value::Array(
                sheets
                    .iter()
                    .map(|(name, rows)| serde_json::json!({ "sheet": name, "rows": rows }))
                    .collect(),
            )),
            Err(e) => {
                eprintln!("warning: tables: {e}");
                None
            }
        }
    } else {
        None
    };

    let json = build_json(
        &text,
        &images,
        total_lines,
        large,
        range,
        ocr_meta,
        // A bare image input is always "scanned": the image is the input, so an
        // empty images list would never be the right reading here.
        media_dir.is_some() || format == Format::Image,
        cli.minimal,
        tables,
    );
    Ok(One { text, json })
}

/// Resolve the format: an explicit `--format` wins; otherwise try the extension,
/// then fall back to sniffing the file's content (also covers stdin, which has
/// no extension).
fn resolve_format(path: &Path, explicit: Option<FormatArg>) -> Result<Format, String> {
    if let Some(f) = explicit {
        return Ok(Format::from(f));
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if let Some(f) = Format::from_ext(ext) {
            return Ok(f);
        }
    }
    extract_text::sniff_format(path)
        .ok_or_else(|| format!("could not determine the format of {}; pass --format", path.display()))
}

/// A temp file removed from disk when this handle is dropped.
struct TempFile {
    path: PathBuf,
}
impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// A temp directory removed recursively when this handle is dropped.
struct TempDir {
    path: PathBuf,
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Read all of stdin into a uniquely named temp file so the file-based
/// extractors can open it.
fn read_stdin_to_temp() -> Result<TempFile, String> {
    use std::io::Read;
    let mut buf = Vec::new();
    io::stdin()
        .read_to_end(&mut buf)
        .map_err(|e| format!("reading stdin: {e}"))?;
    // A name derived only from the pid is predictable, so on a shared machine
    // another user can pre-create it as a symlink and redirect our write.
    // `create_new` (O_EXCL) refuses to follow or clobber an existing path, and
    // the nanosecond component keeps repeat runs from colliding with themselves.
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "extract-text-stdin-{}-{nonce:08x}",
        std::process::id()
    ));
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| format!("creating stdin temp file: {e}"))?;
    f.write_all(&buf)
        .map_err(|e| format!("writing stdin temp file: {e}"))?;
    Ok(TempFile { path })
}

/// Recursively collect regular files under `dir`, sorted for a stable order.
fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        // `symlink_metadata` does not follow links: a symlink pointing back at an
        // ancestor would otherwise be walked over and over, processing the same
        // files dozens of times until the OS link limit stopped it.
        let Ok(md) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if md.is_dir() {
            collect_files(&p, out);
        } else if md.is_file() {
            out.push(p);
        }
    }
}

/// Process every supported file in a directory in one invocation. With
/// `--json`/`--minimal` the result is a JSON array of per-file objects (each
/// carrying its `file` path); otherwise each file's text is printed under a
/// `# path` header. Unrecognised files are skipped; a per-file failure warns but
/// does not abort the batch.
fn run_batch(dir: &Path, cli: &Cli, limits: &Limits, pages: Option<&[u32]>) -> ExitCode {
    let mut files = Vec::new();
    collect_files(dir, &mut files);

    let want_json = cli.json || cli.minimal || cli.tables;
    let mut results: Vec<serde_json::Value> = Vec::new();
    let mut plain = String::new();

    for path in &files {
        let format = match resolve_format(path, cli.format) {
            Ok(f) => f,
            Err(_) => continue, // unrecognised file type — skip it
        };
        if format == Format::Zip {
            // Nested archives are not unpacked recursively: that turns a small
            // input into an unbounded one. Say so rather than skipping quietly.
            eprintln!(
                "warning: {}: nested archive not unpacked; extract it and pass the folder",
                path.strip_prefix(dir).unwrap_or(path).display()
            );
            continue;
        }
        let rel = path.strip_prefix(dir).unwrap_or(path);
        // Per-file media subdir so images from different files never collide.
        let media = cli.media_dir.as_ref().map(|base| base.join(rel));
        match run_one(path, format, cli, limits, pages, media.as_deref()) {
            Ok(one) => {
                if want_json {
                    let mut obj = one.json;
                    obj["file"] = serde_json::Value::String(rel.display().to_string());
                    results.push(obj);
                } else {
                    plain.push_str(&format!("# {}\n", rel.display()));
                    plain.push_str(&one.text);
                    plain.push_str("\n\n");
                }
            }
            Err(e) => eprintln!("warning: {}: {e}", rel.display()),
        }
    }

    let bytes = if want_json {
        serde_json::to_string_pretty(&serde_json::Value::Array(results))
            .unwrap_or_else(|_| "[]".to_string())
            .into_bytes()
    } else {
        plain.trim_end().as_bytes().to_vec()
    };
    if io::stdout().write_all(&bytes).is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

/// Locate `libpdfium.so`: an explicit `--pdfium-lib` wins; otherwise search a few
/// conventional spots (next to the executable, a sibling `lib/`, the cwd).
/// `None` lets the renderer fall back to a system library.
fn resolve_pdfium_lib(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        return Some(p.to_path_buf());
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        candidates.push(dir.join("libpdfium.so"));
        candidates.push(dir.join("lib/libpdfium.so"));
    }
    candidates.push(PathBuf::from("lib/libpdfium.so"));
    candidates.push(PathBuf::from("libpdfium.so"));
    candidates.into_iter().find(|p| p.is_file())
}

/// Resolve where the neural OCR models live: an explicit `--ocr-models-dir`
/// wins; otherwise prefer a `models` directory beside the executable, then fall
/// back to `./models` in the current directory.
fn resolve_models_dir(explicit: Option<&std::path::Path>) -> PathBuf {
    if let Some(dir) = explicit {
        return dir.to_path_buf();
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let beside = parent.join("models");
            if beside.join("det.onnx").is_file() {
                return beside;
            }
        }
    }
    PathBuf::from("models")
}

/// MIME type for a bare image input, from its extension (content sniffing has
/// already accepted it as an image by the time this is called).
fn image_mime_of(path: &Path) -> &'static str {
    // Content first: an extensionless upload must still be labelled correctly.
    if let Ok(mut f) = std::fs::File::open(path) {
        use std::io::Read;
        let mut head = [0u8; 12];
        if let Ok(n) = f.read(&mut head) {
            let h = &head[..n];
            if h.starts_with(b"\x89PNG") {
                return "image/png";
            } else if h.starts_with(b"\xff\xd8\xff") {
                return "image/jpeg";
            } else if h.starts_with(b"GIF8") {
                return "image/gif";
            } else if h.starts_with(b"BM") {
                return "image/bmp";
            } else if h.starts_with(b"II*\x00") || h.starts_with(b"MM\x00*") {
                return "image/tiff";
            } else if h.starts_with(b"RIFF") && h.len() >= 12 && &h[8..12] == b"WEBP" {
                return "image/webp";
            }
        }
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" | "jpe" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "webp" => "image/webp",
        _ => "image/png",
    }
}

/// Count lines the way a reader would: 0 for empty, otherwise one per line. The
/// extracted text never has a trailing newline, so this is `lines().count()`.
fn count_lines(s: &str) -> usize {
    if s.is_empty() {
        0
    } else {
        s.lines().count()
    }
}

/// Human-readable byte size, e.g. `12.3 KB`, for the stderr notice.
fn human_bytes(n: usize) -> String {
    if n >= 1 << 20 {
        format!("{:.1} MB", n as f64 / (1 << 20) as f64)
    } else if n >= 1 << 10 {
        format!("{:.1} KB", n as f64 / (1 << 10) as f64)
    } else {
        format!("{n} B")
    }
}

/// Parse a 1-based inclusive line range: `"A-B"`, `"A-"` (to end), `"-B"` (from
/// start), or `"A"` (single line). Clamped to `[1, total]`.
fn parse_line_range(spec: &str, total: usize) -> Result<(usize, usize), String> {
    let spec = spec.trim();
    let total = total.max(1);
    let (start, end) = match spec.split_once('-') {
        None => {
            let n: usize = spec
                .parse()
                .map_err(|_| format!("invalid line number '{spec}'"))?;
            (n, n)
        }
        Some((a, b)) => {
            let a = a.trim();
            let b = b.trim();
            let start = if a.is_empty() {
                1
            } else {
                a.parse().map_err(|_| format!("invalid line range '{spec}'"))?
            };
            let end = if b.is_empty() {
                total
            } else {
                b.parse().map_err(|_| format!("invalid line range '{spec}'"))?
            };
            (start, end)
        }
    };
    if start == 0 {
        return Err(format!("invalid line range '{spec}' (lines are 1-based)"));
    }
    if end < start {
        return Err(format!("invalid line range '{spec}' (end before start)"));
    }
    if start > total {
        return Err(format!(
            "line range '{spec}' starts past the end (document has {total} lines)"
        ));
    }
    Ok((start, end.min(total)))
}

#[cfg(test)]
mod tests {
    use super::{count_lines, human_bytes, parse_line_range};

    #[test]
    fn counts_lines() {
        assert_eq!(count_lines(""), 0);
        assert_eq!(count_lines("a"), 1);
        assert_eq!(count_lines("a\nb\nc"), 3);
    }

    #[test]
    fn parses_line_ranges() {
        assert_eq!(parse_line_range("10-20", 100).unwrap(), (10, 20));
        assert_eq!(parse_line_range("42", 100).unwrap(), (42, 42));
        assert_eq!(parse_line_range("90-", 100).unwrap(), (90, 100)); // open end
        assert_eq!(parse_line_range("-5", 100).unwrap(), (1, 5)); // open start
        assert_eq!(parse_line_range("50-999", 100).unwrap(), (50, 100)); // clamp end
    }

    #[test]
    fn rejects_bad_ranges() {
        assert!(parse_line_range("0", 100).is_err());
        assert!(parse_line_range("20-10", 100).is_err());
        assert!(parse_line_range("500", 100).is_err()); // past end
    }

    #[test]
    fn formats_bytes() {
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(2048), "2.0 KB");
    }
}

/// Build the structured `{meta, text, images}` JSON document. `meta` comes first
/// so a streaming consumer sees the scale (line/byte/image counts, a `large`
/// flag, and a human `notice`) before the body, and can decide to page with
/// `--lines`. `total_lines`/`range` describe the full document vs. the returned
/// slice; the other counts describe the returned `text`.
/// Build the `{meta, text, images}` document. In `minimal` mode only the fields
/// a consumer cannot cheaply derive itself are kept (dropping duplicated/derivable
/// counters), which saves tokens on batch/large runs.
#[allow(clippy::too_many_arguments)]
fn build_json(
    text: &str,
    images: &[extract_text::media::ImageInfo],
    total_lines: usize,
    large: bool,
    range: Option<(usize, usize)>,
    ocr: Option<(String, String)>,
    media_scanned: bool,
    minimal: bool,
    tables: Option<serde_json::Value>,
) -> serde_json::Value {
    use serde_json::{json, Value};

    // `truncated` states plainly that the text is a slice of a larger document.
    let truncated = range.map_or(false, |(s, e)| s > 1 || e < total_lines.max(1));

    let imgs: Vec<Value> = images
        .iter()
        .map(|im| {
            if minimal {
                json!({
                    "id": im.id,
                    "file": im.file,
                    "ocr": im.ocr,
                    "ocr_confidence": im.ocr_confidence,
                })
            } else {
                json!({
                    "id": im.id,
                    "file": im.file,
                    "source": im.source,
                    "mime": im.mime,
                    "page": im.page,
                    "ocr": im.ocr,
                    "ocr_confidence": im.ocr_confidence,
                })
            }
        })
        .collect();

    // `media_scanned` disambiguates an empty `images` list: false means images
    // were never looked for (no --media-dir), so a consumer must not conclude
    // "the document has no images" — it should re-run with --media-dir.
    let mut meta = if minimal {
        // Keep only what a consumer can't derive from `text`/`images` itself.
        json!({
            "total_lines": total_lines,
            "media_scanned": media_scanned,
            "truncated": truncated,
        })
    } else {
        let notice = large.then(|| {
            format!("Large document ({total_lines} lines). Read it in ranges with --lines A-B.")
        });
        json!({
            "lines": count_lines(text),
            "chars": text.chars().count(),
            "bytes": text.len(),
            "words": text.split_whitespace().count(),
            "total_lines": total_lines,
            "images": images.len(),
            "media_scanned": media_scanned,
            "truncated": truncated,
            "large": large,
            "notice": notice,
        })
    };
    // Only present when a slice was requested, so the consumer knows this is a
    // window into a larger document rather than the whole thing.
    if let Some((start, end)) = range {
        meta["range"] = json!({ "start": start, "end": end });
    }
    // Which OCR engine/language filled the image text (absent when no OCR ran).
    if let Some((engine, lang)) = ocr {
        meta["ocr"] = json!({ "engine": engine, "lang": lang });
    }

    let mut doc = json!({ "meta": meta, "text": text, "images": imgs });
    if let Some(t) = tables {
        doc["tables"] = t;
    }
    doc
}
