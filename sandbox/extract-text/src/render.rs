//! PDF page rasterisation for `--render-page`.
//!
//! OCR and text extraction lose charts, figures, layout and signatures — things
//! only visible in the rendered page. This renders selected PDF pages to PNG so a
//! vision-capable consumer can actually *see* them. It binds the pdfium library
//! (C++) at run time via `dlopen`, so the binary builds without it and only needs
//! `libpdfium.so` present when this feature is used.

use std::path::Path;

use pdfium_render::prelude::*;

/// Target width (px) for the rendered page; height follows the aspect ratio.
const RENDER_WIDTH: i32 = 1400;

/// Render the given 1-based `pages` of `pdf` to `page-<N>.png` files under
/// `out_dir`. Returns `(page_number, file_name)` for each page written.
pub fn render_pages(
    pdf: &Path,
    pages: &[u32],
    out_dir: &Path,
    lib_path: Option<&Path>,
) -> Result<Vec<(u32, String)>, String> {
    let pdfium = Pdfium::new(bind(lib_path)?);
    let doc = pdfium
        .load_pdf_from_file(pdf, None)
        .map_err(|e| format!("render: opening pdf: {e}"))?;
    std::fs::create_dir_all(out_dir).map_err(|e| format!("render: {e}"))?;

    let total = doc.pages().len();
    let cfg = PdfRenderConfig::new().set_target_width(RENDER_WIDTH);
    let mut out = Vec::new();
    for &p in pages {
        if p == 0 || p > total as u32 {
            continue; // out of range — skip quietly (parse already validated form)
        }
        let page = doc
            .pages()
            .get((p - 1) as u16)
            .map_err(|e| format!("render: page {p}: {e}"))?;
        let image = page
            .render_with_config(&cfg)
            .map_err(|e| format!("render: page {p}: {e}"))?
            .as_image();
        let name = format!("page-{p}.png");
        image
            .save(out_dir.join(&name))
            .map_err(|e| format!("render: writing {name}: {e}"))?;
        out.push((p, name));
    }
    Ok(out)
}

/// Bind pdfium: prefer an explicit/near-exe `libpdfium.so`, then fall back to a
/// system-installed library, with a clear error if neither is found.
fn bind(lib_path: Option<&Path>) -> Result<Box<dyn PdfiumLibraryBindings>, String> {
    if let Some(p) = lib_path {
        if let Ok(b) = Pdfium::bind_to_library(p) {
            return Ok(b);
        }
    }
    Pdfium::bind_to_system_library().map_err(|_| {
        "render: could not load pdfium; place libpdfium.so next to the executable \
         or pass --pdfium-lib PATH (get it from github.com/bblanchon/pdfium-binaries)"
            .to_string()
    })
}
