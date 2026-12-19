//! Standalone neural-OCR probe: recognise the text in a single image file.
//!
//! ```sh
//! cargo run --example ocr -- path/to/image.png [lang] [models_dir]
//! ```
//!
//! Uses the same in-process PaddleOCR pipeline as `extract-text --ocr`.
//! `lang` defaults to "latin" (English/Turkish/European); other script groups
//! (eslav, arabic, chinese, korean, …) are downloaded on first use.

use std::path::{Path, PathBuf};

use extract_text::ocr_neural::NeuralOcr;

fn main() {
    let mut args = std::env::args().skip(1);
    let image = args.next().expect("usage: ocr <image> [lang] [models_dir]");
    let lang = args.next().unwrap_or_else(|| "latin".to_string());
    let models = args
        .next()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("models"));

    let result = NeuralOcr::load(&models, &lang)
        .and_then(|mut engine| engine.recognize_file(Path::new(&image)));
    match result {
        Ok((text, conf)) => {
            println!("{text}");
            if let Some(c) = conf {
                eprintln!("[confidence: {c:.2}]");
            }
        }
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1);
        }
    }
}
