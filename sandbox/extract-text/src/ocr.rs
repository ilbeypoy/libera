//! Optional OCR of extracted images, shelling out to the `tesseract` CLI.
//!
//! Populates each raster image's `ocr` field with recognised text — a "preview"
//! so a downstream AI can read what an image says without loading the original.
//! Requires `tesseract` to be installed (e.g. `apt install tesseract-ocr`).

use std::path::Path;
use std::process::Command;

use crate::media::ImageInfo;

/// Run OCR over the raster images in `images` (files live under `media_dir`),
/// filling in their `ocr` field. `lang` is a tesseract language spec such as
/// `"eng"`, `"tur"`, or `"eng+tur"`. Returns an error only if `tesseract` is
/// missing; a per-image failure just leaves that image's `ocr` empty.
pub fn ocr_images(images: &mut [ImageInfo], media_dir: &Path, lang: &str) -> Result<(), String> {
    let mut ran_any = false;
    for im in images.iter_mut() {
        if !is_raster(&im.mime) {
            continue; // vector formats (svg/emf/wmf) aren't OCR-able
        }
        let path = media_dir.join(&im.file);
        let output = Command::new("tesseract")
            .arg(&path)
            .arg("stdout")
            .args(["-l", lang])
            .output();
        match output {
            Ok(out) => {
                ran_any = true;
                if out.status.success() {
                    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !text.is_empty() {
                        im.ocr = Some(text);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(
                    "OCR requested but `tesseract` is not installed \
                     (e.g. `sudo apt install tesseract-ocr tesseract-ocr-eng`)"
                        .to_string(),
                );
            }
            Err(e) => return Err(format!("tesseract failed: {e}")),
        }
    }
    let _ = ran_any;
    Ok(())
}

fn is_raster(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/bmp" | "image/tiff" | "image/webp"
    )
}
