//! PDF text extraction (pure Rust, via the `pdf-extract` crate).
//!
//! Text is extracted; embedded images are not (no OCR). A page
//! selection can be supplied (`--pages 3-5,8`); without it the whole document is
//! extracted.

use std::fs;
use std::io::Cursor;
use std::path::Path;

use crate::media::ImageInfo;
use crate::{ExtractError, Limits};

/// Extract text from a PDF. `pages` is a 1-based selection (already expanded);
/// `None` means the whole document. Out-of-range pages are skipped.
pub fn extract_pdf(
    path: &Path,
    pages: Option<&[u32]>,
    limits: &Limits,
) -> Result<String, ExtractError> {
    let out = match pages {
        None => pdf_extract::extract_text(path).map_err(map_pdf_err)?,
        Some(want) => {
            let by_page = pdf_extract::extract_text_by_pages(path).map_err(map_pdf_err)?;
            let total = by_page.len() as u32;
            let selected: Vec<String> = want
                .iter()
                .filter(|&&p| p >= 1 && p <= total)
                .map(|&p| by_page[(p - 1) as usize].clone())
                .collect();
            selected.join("\n")
        }
    };
    limits.check_total("pdf", &out)?;
    Ok(out)
}

/// Map a `pdf-extract` error to ours, giving encryption a clear message instead
/// of the library's confusing "the supplied password is incorrect".
fn map_pdf_err<E: std::fmt::Display>(e: E) -> ExtractError {
    let msg = e.to_string();
    let low = msg.to_ascii_lowercase();
    if low.contains("password") || low.contains("decrypt") || low.contains("encrypt") {
        ExtractError::Other("pdf: file is password-protected (cannot extract text)".to_string())
    } else {
        ExtractError::Other(format!("pdf: {msg}"))
    }
}

/// Extract embedded images from a PDF (XObject image streams) into `media_dir`.
/// JPEG (`DCTDecode`) and JPEG2000 (`JPXDecode`) streams are written as-is;
/// raw/`FlateDecode` images are re-encoded to PNG. Each image records the 1-based
/// page it appears on. Unsupported colour spaces / filters are skipped.
pub fn extract_pdf_media(path: &Path, media_dir: &Path) -> Result<Vec<ImageInfo>, ExtractError> {
    let mut doc =
        lopdf::Document::load(path).map_err(|e| ExtractError::Other(format!("pdf: {e}")))?;
    // Encrypted PDFs: an empty user password is common (permissions-only
    // encryption); try it so the images decode, otherwise report clearly rather
    // than emitting garbage.
    if doc.is_encrypted() {
        if doc.decrypt("").is_err() {
            return Err(ExtractError::Other(
                "pdf: file is password-protected; cannot extract images".to_string(),
            ));
        }
    }
    fs::create_dir_all(media_dir)?;

    let mut images = Vec::new();
    let mut seq = 0u32;
    let mut skipped = 0u32;
    let mut seen: std::collections::HashSet<(u32, u16)> = std::collections::HashSet::new();
    for (page_num, page_id) in doc.get_pages() {
        let page_imgs = match doc.get_page_images(page_id) {
            Ok(v) => v,
            Err(_) => continue,
        };
        for img in page_imgs {
            // The same image object can be placed on several pages (e.g. a header
            // logo) — extract each only once, attributed to its first page.
            if !seen.insert((img.id.0, img.id.1)) {
                continue;
            }
            let filters = img.filters.clone().unwrap_or_default();
            let has = |f: &str| filters.iter().any(|x| x == f);
            let (ext, mime, bytes): (&str, &str, Vec<u8>) = if has("DCTDecode") {
                ("jpg", "image/jpeg", img.content.to_vec())
            } else if has("JPXDecode") {
                ("jp2", "image/jp2", img.content.to_vec())
            } else {
                match raw_to_png(&doc, &img) {
                    Some(png) => ("png", "image/png", png),
                    None => {
                        // Exotic filter / colour space (e.g. indexed palette,
                        // CCITT fax) we don't decode — count it so the skip is
                        // never silent.
                        skipped += 1;
                        continue;
                    }
                }
            };
            seq += 1;
            let id = format!("img{seq}");
            let file = format!("{id}.{ext}");
            fs::write(media_dir.join(&file), &bytes)?;
            images.push(ImageInfo {
                id,
                file,
                source: format!("page {page_num} object {}_{}", img.id.0, img.id.1),
                mime: mime.to_string(),
                page: Some(page_num),
                ocr: None,
                ocr_confidence: None,
            });
        }
    }
    if skipped > 0 {
        eprintln!(
            "warning: pdf: skipped {skipped} image(s) with an unsupported colour space / filter \
             (e.g. indexed palette, CCITT fax)"
        );
    }
    Ok(images)
}

/// Decompress a raw (Flate) image stream and re-encode it as PNG. Handles 8-bit
/// RGB, grayscale, and CMYK; returns `None` for anything else.
fn raw_to_png(doc: &lopdf::Document, img: &lopdf::xobject::PdfImage) -> Option<Vec<u8>> {
    if img.bits_per_component.unwrap_or(8) != 8 {
        return None;
    }
    let data = doc.get_object(img.id).ok()?.as_stream().ok()?.decompressed_content().ok()?;
    let w = u32::try_from(img.width).ok()?;
    let h = u32::try_from(img.height).ok()?;
    let dynimg = match img.color_space.as_deref().unwrap_or("") {
        "DeviceRGB" | "CalRGB" | "RGB" => {
            image::DynamicImage::ImageRgb8(image::RgbImage::from_raw(w, h, data)?)
        }
        "DeviceGray" | "CalGray" | "G" => {
            image::DynamicImage::ImageLuma8(image::GrayImage::from_raw(w, h, data)?)
        }
        "DeviceCMYK" | "CMYK" => {
            // Convert 4-channel CMYK (0..255, 0 = no ink) to RGB. This is a
            // naive conversion (ignores any Decode array / ICC profile) but
            // recovers a usable image instead of dropping it.
            if data.len() < (w as usize * h as usize * 4) {
                return None;
            }
            let mut rgb = Vec::with_capacity(w as usize * h as usize * 3);
            for px in data.chunks_exact(4) {
                let (c, m, y, k) = (px[0] as u32, px[1] as u32, px[2] as u32, px[3] as u32);
                rgb.push((255 - (c + k).min(255)) as u8);
                rgb.push((255 - (m + k).min(255)) as u8);
                rgb.push((255 - (y + k).min(255)) as u8);
            }
            image::DynamicImage::ImageRgb8(image::RgbImage::from_raw(w, h, rgb)?)
        }
        _ => return None, // Indexed / ICCBased / Separation
    };
    let mut buf = Vec::new();
    dynimg
        .write_to(&mut Cursor::new(&mut buf), image::ImageFormat::Png)
        .ok()?;
    Some(buf)
}

/// Upper bound on how many pages one `--pages` / `--render-page` selection may
/// expand to. The spec is untrusted CLI input and the expansion is materialised
/// eagerly, so without a cap `--pages 1-4000000000` makes the process reserve
/// ~16 GB before it has even opened the file. No real PDF comes close to this.
const MAX_SELECTED_PAGES: usize = 100_000;

/// Parse a page selection like `"3-5,8,10-12"` into a deduplicated, ordered list
/// of 1-based page numbers.
pub fn parse_pages(spec: &str) -> Result<Vec<u32>, String> {
    let mut pages = Vec::new();
    for part in spec.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        match part.split_once('-') {
            Some((a, b)) => {
                let start: u32 = a
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid page range '{part}'"))?;
                let end: u32 = b
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid page range '{part}'"))?;
                if start == 0 || end < start {
                    return Err(format!("invalid page range '{part}'"));
                }
                let span = (end - start) as usize + 1;
                if span > MAX_SELECTED_PAGES || pages.len() + span > MAX_SELECTED_PAGES {
                    return Err(format!(
                        "page selection '{part}' is too large \
                         (at most {MAX_SELECTED_PAGES} pages may be selected at once)"
                    ));
                }
                pages.extend(start..=end);
            }
            None => {
                let n: u32 = part
                    .parse()
                    .map_err(|_| format!("invalid page number '{part}'"))?;
                if n == 0 {
                    return Err(format!("invalid page number '{part}'"));
                }
                if pages.len() + 1 > MAX_SELECTED_PAGES {
                    return Err(format!(
                        "page selection is too large \
                         (at most {MAX_SELECTED_PAGES} pages may be selected at once)"
                    ));
                }
                pages.push(n);
            }
        }
    }
    if pages.is_empty() {
        return Err("no pages selected".into());
    }
    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::parse_pages;

    #[test]
    fn ranges_and_singles() {
        assert_eq!(parse_pages("3-5,8").unwrap(), vec![3, 4, 5, 8]);
        assert_eq!(parse_pages("1").unwrap(), vec![1]);
        assert_eq!(parse_pages("2-2").unwrap(), vec![2]);
    }

    #[test]
    fn rejects_bad_specs() {
        assert!(parse_pages("0").is_err()); // 1-based
        assert!(parse_pages("5-2").is_err()); // reversed
        assert!(parse_pages("a").is_err()); // non-numeric
        assert!(parse_pages("").is_err()); // empty selection
    }

    /// A huge range must be refused up front rather than materialised: without
    /// the cap this reserved ~16 GB before the file was even opened.
    #[test]
    fn rejects_absurdly_large_selections() {
        assert!(parse_pages("1-4000000000").is_err());
        assert!(parse_pages("1-99999").is_ok()); // just under the cap
        assert!(parse_pages("1-100001").is_err()); // just over it
        // The cap also applies to the accumulated total across parts.
        assert!(parse_pages("1-60000,60001-120000").is_err());
    }
}
