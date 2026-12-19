//! In-process neural OCR: PaddleOCR **PP-OCRv4** (text detection + recognition)
//! run through ONNX Runtime (`ort`). Unlike the `tesseract` path, this needs no
//! external program — the models are local files and onnxruntime is linked into
//! the binary, so recognition is fully offline.
//!
//! Pipeline: DBNet detector → probability map → connected-component boxes →
//! per-box CRNN/SVTR recogniser → CTC greedy decode against the PP-OCR charset.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use image::imageops::FilterType;
use image::RgbImage;
use ort::session::Session;
use ort::value::Tensor;

use crate::media::ImageInfo;

/// HuggingFace repo hosting the shared detector and per-language recognisers.
const MODEL_REPO: &str = "https://huggingface.co/xberg-io/paddleocr-onnx-models/resolve/main";

/// The shared text detector: PaddleOCR PP-OCRv4 mobile (DBNet), as published by
/// the RapidOCR project (Apache-2.0).
const DET_URL: &str = "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.2/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_mobile.onnx";

/// Supported recognition languages (script groups). The detector is shared; only
/// the recogniser + dictionary are language-specific. `latin` covers ~80
/// languages including English, Turkish and all Western-European scripts.
pub const LANGS: &[&str] = &[
    "latin",
    "english",
    "chinese",
    "unified", // PP-OCRv5 multilingual: CJK + Japanese + English in one model
    "eslav",   // Cyrillic (Russian, Ukrainian, ...)
    "greek",
    "arabic",
    "devanagari", // Hindi, Marathi, ...
    "korean",
    "tamil",
    "telugu",
    "thai",
];

/// Normalise a user-supplied language to a supported script group, mapping common
/// aliases (e.g. `cyrillic` -> `eslav`, `japanese` -> `unified`).
fn canonical_lang(lang: &str) -> &str {
    match lang {
        "cyrillic" | "russian" | "ru" => "eslav",
        "en" | "eng" => "english",
        "zh" | "ch" | "cn" => "chinese",
        "japan" | "japanese" | "ja" | "jp" | "multilingual" => "unified",
        "hindi" | "hi" => "devanagari",
        "ar" => "arabic",
        "ko" => "korean",
        "el" => "greek",
        other => other,
    }
}

/// Repository sub-path for a language's recogniser (`model.onnx` + `dict.txt`).
/// Most live under `rec/<lang>/`; the unified model lives elsewhere.
fn lang_repo_path(lang: &str) -> String {
    match lang {
        "unified" => "v2/rec/unified_mobile".to_string(),
        other => format!("rec/{other}"),
    }
}

// Detection preprocessing constants (PaddleOCR defaults).
const DET_LIMIT_SIDE: u32 = 960;
const DET_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const DET_STD: [f32; 3] = [0.229, 0.224, 0.225];
// DB post-processing thresholds.
const DET_BIN_THRESH: f32 = 0.3;
const DET_BOX_THRESH: f32 = 0.6;
const DET_UNCLIP_RATIO: f32 = 1.5;
// Recognition input height; width is derived from the crop's aspect ratio.
const REC_HEIGHT: u32 = 48;
const REC_MAX_WIDTH: u32 = 2000;

/// A loaded PP-OCRv4 detector + recogniser and its character set.
pub struct NeuralOcr {
    det: Session,
    rec: Session,
    /// CTC label map: index 0 is the blank, then the dictionary, then a space.
    charset: Vec<String>,
}

/// Axis-aligned box in original-image pixel coordinates.
#[derive(Clone, Copy)]
struct BBox {
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
}

impl BBox {
    fn cy(&self) -> f32 {
        (self.y0 + self.y1) as f32 / 2.0
    }
    fn height(&self) -> u32 {
        self.y1.saturating_sub(self.y0)
    }
}

impl NeuralOcr {
    /// Load the shared detector plus the recogniser for `lang` from `models_dir`
    /// (`det.onnx` + `rec/<lang>/model.onnx` + `rec/<lang>/dict.txt`). If the
    /// language's recogniser is not present it is downloaded once from the model
    /// repo and cached, after which everything runs offline.
    pub fn load(models_dir: &Path, lang: &str) -> Result<Self, String> {
        Self::load_with(models_dir, lang, true)
    }

    /// As [`NeuralOcr::load`], but `allow_download = false` refuses to fetch a
    /// missing recogniser and reports where to put it instead — for deployments
    /// that must never make an outbound request mid-run.
    pub fn load_with(models_dir: &Path, lang: &str, allow_download: bool) -> Result<Self, String> {
        let lang = canonical_lang(lang);
        let det_path = ensure_detector(models_dir, allow_download)?;
        let det = Session::builder()
            .and_then(|mut b| b.commit_from_file(&det_path))
            .map_err(|e| format!("ocr: loading {}: {e}", det_path.display()))?;

        let (rec_path, dict_path) = ensure_lang_model(models_dir, lang, allow_download)?;
        let mut rec = Session::builder()
            .and_then(|mut b| b.commit_from_file(&rec_path))
            .map_err(|e| format!("ocr: loading {}: {e}", rec_path.display()))?;
        let dict = std::fs::read_to_string(&dict_path)
            .map_err(|e| format!("ocr: reading {}: {e}", dict_path.display()))?;

        let dict_lines: Vec<String> = dict.lines().map(str::to_string).collect();
        if dict_lines.is_empty() {
            return Err(format!("ocr: empty dictionary at {}", dict_path.display()));
        }

        // Different PaddleOCR exports pad the CTC charset differently (some map
        // class index straight to the dictionary line, others prepend a blank
        // and/or append a space). Probe the model's real class count and build a
        // matching charset — so any of these conventions works, and a genuinely
        // mismatched model/dict fails loudly instead of emitting garbage.
        let real_c = probe_rec_classes(&mut rec)?;
        let charset = build_charset(dict_lines, real_c).map_err(|extra| {
            format!(
                "ocr: model/dictionary mismatch — recogniser '{}' outputs {real_c} classes, \
                 dictionary '{}' has {extra}; wrong dict for this model?",
                rec_path.display(),
                dict_path.display(),
            )
        })?;
        Ok(NeuralOcr { det, rec, charset })
    }

    /// Recognise all text in one image file, returned as lines (`\n`-joined,
    /// words within a line space-joined). Empty string when nothing is found.
    /// Recognise all text in one image. Returns the text and the mean per-glyph
    /// confidence in `[0,1]` (the softmax probability at each chosen class), or
    /// `None` when nothing was recognised.
    pub fn recognize_file(&mut self, path: &Path) -> Result<(String, Option<f32>), String> {
        // Guess the codec from the file's content, not its name: an upload may
        // arrive with no extension (or the wrong one), and `image::open` would
        // otherwise refuse a perfectly readable PNG.
        let img = image::ImageReader::open(path)
            .map_err(|e| format!("ocr: open {}: {e}", path.display()))?
            .with_guessed_format()
            .map_err(|e| format!("ocr: reading {}: {e}", path.display()))?
            .decode()
            .map_err(|e| format!("ocr: decoding {}: {e}", path.display()))?
            .to_rgb8();

        let mut boxes = self.detect(&img)?;
        if boxes.is_empty() {
            return Ok((String::new(), None));
        }
        // Reading order: group boxes into lines by vertical position, then sort
        // left-to-right within each line.
        boxes.sort_by(|a, b| a.cy().partial_cmp(&b.cy()).unwrap_or(std::cmp::Ordering::Equal));

        let mut out_lines: Vec<String> = Vec::new();
        let mut conf_sum = 0.0f64;
        let mut conf_n = 0usize;
        let mut push_line = |eng: &mut Self, line: &mut Vec<BBox>, img: &RgbImage| -> Result<(), String> {
            let (t, s, n) = eng.render_line(img, line)?;
            if !t.is_empty() {
                out_lines.push(t);
                conf_sum += s;
                conf_n += n;
            }
            Ok(())
        };
        let mut line: Vec<BBox> = Vec::new();
        let mut line_cy = 0.0f32;
        for b in boxes {
            let h = b.height().max(1) as f32;
            if line.is_empty() || (b.cy() - line_cy).abs() <= 0.6 * h {
                line.push(b);
                line_cy = line.iter().map(|x| x.cy()).sum::<f32>() / line.len() as f32;
            } else {
                push_line(self, &mut line, &img)?;
                line = vec![b];
                line_cy = b.cy();
            }
        }
        if !line.is_empty() {
            push_line(self, &mut line, &img)?;
        }
        let conf = (conf_n > 0).then(|| (conf_sum / conf_n as f64) as f32);
        Ok((out_lines.join("\n"), conf))
    }

    /// Recognise every box on one line (sorted left-to-right) and space-join.
    fn render_line(&mut self, img: &RgbImage, line: &mut [BBox]) -> Result<(String, f64, usize), String> {
        line.sort_by_key(|b| b.x0);
        let mut parts = Vec::new();
        let mut conf_sum = 0.0f64;
        let mut conf_n = 0usize;
        for b in line.iter() {
            let w = b.x1.saturating_sub(b.x0);
            let h = b.y1.saturating_sub(b.y0);
            if w < 3 || h < 3 {
                continue;
            }
            let crop = image::imageops::crop_imm(img, b.x0, b.y0, w, h).to_image();
            let (text, s, n) = self.recognize_crop(&crop)?;
            if !text.is_empty() {
                parts.push(text);
                conf_sum += s;
                conf_n += n;
            }
        }
        Ok((parts.join(" "), conf_sum, conf_n))
    }

    /// Run the DB detector and turn its probability map into text boxes.
    fn detect(&mut self, img: &RgbImage) -> Result<Vec<BBox>, String> {
        let (ow, oh) = (img.width(), img.height());

        // Resize so the long side is <= DET_LIMIT_SIDE and both sides are
        // multiples of 32 (the network's stride).
        let scale = if ow.max(oh) > DET_LIMIT_SIDE {
            DET_LIMIT_SIDE as f32 / ow.max(oh) as f32
        } else {
            1.0
        };
        let rw = round32((ow as f32 * scale) as u32);
        let rh = round32((oh as f32 * scale) as u32);
        let resized = image::imageops::resize(img, rw, rh, FilterType::Triangle);

        // NCHW, ImageNet-normalised.
        let mut input = vec![0f32; (3 * rw * rh) as usize];
        let plane = (rw * rh) as usize;
        for (x, y, px) in resized.enumerate_pixels() {
            let idx = (y * rw + x) as usize;
            for c in 0..3 {
                input[c * plane + idx] = (px[c] as f32 / 255.0 - DET_MEAN[c]) / DET_STD[c];
            }
        }
        let shape = [1i64, 3, rh as i64, rw as i64];
        let tensor = Tensor::from_array((shape, input)).map_err(|e| format!("ocr det: {e}"))?;
        let outputs = self
            .det
            .run(ort::inputs![tensor])
            .map_err(|e| format!("ocr det run: {e}"))?;
        let out = outputs.iter().next().ok_or("ocr det: no output")?.1;
        let (_, prob) = out
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("ocr det out: {e}"))?;
        // Guard against an unexpected output size so the box scan can't index
        // out of bounds (never observed with PP-OCR det, but a swapped-in model
        // must not be able to crash the tool).
        if prob.len() < (rw as usize * rh as usize) {
            return Ok(Vec::new());
        }

        // Map detected boxes (in resized space) back to original coordinates.
        let ratio_w = rw as f32 / ow as f32;
        let ratio_h = rh as f32 / oh as f32;
        Ok(boxes_from_probmap(prob, rw, rh)
            .into_iter()
            .filter_map(|b| unclip_to_original(b, rw, rh, ratio_w, ratio_h, ow, oh))
            .collect())
    }

    /// Recognise a single cropped text line via the CRNN head + CTC decode.
    fn recognize_crop(&mut self, crop: &RgbImage) -> Result<(String, f64, usize), String> {
        let (cw, ch) = (crop.width().max(1), crop.height().max(1));
        let new_w = ((REC_HEIGHT as f32 * cw as f32 / ch as f32).round() as u32)
            .clamp(REC_HEIGHT / 2, REC_MAX_WIDTH);
        let resized = image::imageops::resize(crop, new_w, REC_HEIGHT, FilterType::Triangle);

        // NCHW, normalised to [-1, 1].
        let mut input = vec![0f32; (3 * new_w * REC_HEIGHT) as usize];
        let plane = (new_w * REC_HEIGHT) as usize;
        for (x, y, px) in resized.enumerate_pixels() {
            let idx = (y * new_w + x) as usize;
            for c in 0..3 {
                input[c * plane + idx] = (px[c] as f32 / 255.0 - 0.5) / 0.5;
            }
        }
        let shape = [1i64, 3, REC_HEIGHT as i64, new_w as i64];
        let tensor = Tensor::from_array((shape, input)).map_err(|e| format!("ocr rec: {e}"))?;
        // Own the logits so the mutable borrow of `self.rec` (held by `outputs`)
        // ends before we read `self.charset` in the decode.
        let logits: Vec<f32> = {
            let outputs = self
                .rec
                .run(ort::inputs![tensor])
                .map_err(|e| format!("ocr rec run: {e}"))?;
            let out = outputs.iter().next().ok_or("ocr rec: no output")?.1;
            let (_, data) = out
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("ocr rec out: {e}"))?;
            data.to_vec()
        };

        // Output is [1, T, C]; C is the charset size, so T = len / C.
        let c = self.charset.len();
        if c == 0 || logits.len() < c {
            return Ok((String::new(), 0.0, 0));
        }
        let t = logits.len() / c;
        Ok(self.ctc_decode(&logits, t, c))
    }

    /// Greedy CTC decode: per timestep argmax, drop repeats and blanks (idx 0).
    /// Greedy CTC decode → `(text, confidence_sum, glyph_count)`. The confidence
    /// of each emitted glyph is the softmax probability at its class; the caller
    /// averages `sum / count` for a mean confidence.
    fn ctc_decode(&self, logits: &[f32], t: usize, c: usize) -> (String, f64, usize) {
        let mut out = String::new();
        let mut conf_sum = 0.0f64;
        let mut conf_n = 0usize;
        let mut prev = usize::MAX;
        for step in 0..t {
            let row = &logits[step * c..step * c + c];
            let mut best = 0usize;
            let mut best_v = f32::MIN;
            for (i, &v) in row.iter().enumerate() {
                if v > best_v {
                    best_v = v;
                    best = i;
                }
            }
            if best != prev && best != 0 {
                if let Some(ch) = self.charset.get(best) {
                    out.push_str(ch);
                    conf_sum += best_v as f64;
                    conf_n += 1;
                }
            }
            prev = best;
        }
        (out, conf_sum, conf_n)
    }
}

/// Ensure the recogniser + dictionary for `lang` exist under
/// `models_dir/rec/<lang>/`, downloading them once from the model repo if not.
/// Make sure the shared detector is in `models_dir`, fetching it once when that
/// is allowed. Every language needs it. Returns its path.
fn ensure_detector(models_dir: &Path, allow_download: bool) -> Result<PathBuf, String> {
    let det = models_dir.join("det.onnx");
    if det.is_file() {
        return Ok(det);
    }
    if !allow_download {
        return Err(format!(
            "ocr: the text detector is missing and --no-download is set. Fetch it with \
             `extract-text --fetch-models latin`, or download {DET_URL} to {}",
            det.display()
        ));
    }
    std::fs::create_dir_all(models_dir)
        .map_err(|e| format!("ocr: cannot create {}: {e}", models_dir.display()))?;
    eprintln!("notice: downloading the OCR text detector (one-time)…");
    download(DET_URL, &det)?;
    Ok(det)
}

/// Returns the `(model.onnx, dict.txt)` paths.
fn ensure_lang_model(
    models_dir: &Path,
    lang: &str,
    allow_download: bool,
) -> Result<(PathBuf, PathBuf), String> {
    if !LANGS.contains(&lang) {
        return Err(format!(
            "ocr: unsupported language '{lang}'. Supported: {}",
            LANGS.join(", ")
        ));
    }
    let dir = models_dir.join("rec").join(lang);
    let rec = dir.join("model.onnx");
    let dict = dir.join("dict.txt");
    if rec.is_file() && dict.is_file() {
        return Ok((rec, dict));
    }

    if !allow_download {
        let repo_path = lang_repo_path(lang);
        return Err(format!(
            "ocr: '{lang}' model is missing and --no-download is set. Fetch it with \
             `extract-text --fetch-models {lang}`, or download \
             {MODEL_REPO}/{repo_path}/model.onnx and dict.txt into {}",
            dir.display()
        ));
    }
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("ocr: cannot create {}: {e}", dir.display()))?;
    eprintln!("notice: downloading '{lang}' OCR model (one-time)…");
    let repo_path = lang_repo_path(lang);
    download(&format!("{MODEL_REPO}/{repo_path}/model.onnx"), &rec)?;
    download(&format!("{MODEL_REPO}/{repo_path}/dict.txt"), &dict)?;
    Ok((rec, dict))
}

/// Fetch `url` to `dest` over HTTPS, in-process.
///
/// This used to shell out to `curl`, which made an external program a hard
/// requirement for every script group that is not bundled — in a crate whose
/// whole point is a self-contained binary. `ureq` links statically, so the
/// behaviour is unchanged and the dependency is gone.
fn download(url: &str, dest: &Path) -> Result<(), String> {
    let fetch = || -> Result<(), String> {
        let mut resp = ureq::get(url)
            .call()
            .map_err(|e| format!("ocr: fetching {url}: {e}"))?;
        let mut file = std::fs::File::create(dest)
            .map_err(|e| format!("ocr: creating {}: {e}", dest.display()))?;
        std::io::copy(&mut resp.body_mut().as_reader(), &mut file)
            .map_err(|e| format!("ocr: writing {}: {e}", dest.display()))?;
        Ok(())
    };
    match fetch() {
        Ok(()) if dest.is_file() => Ok(()),
        Ok(()) => Err(format!("ocr: {url} produced no file")),
        Err(e) => {
            // Never leave a truncated model behind: a half-written .onnx would
            // be picked up as valid on the next run.
            let _ = std::fs::remove_file(dest);
            Err(format!("{e}. Download it manually to {}", dest.display()))
        }
    }
}

/// Build a CTC charset of exactly `real_c` classes from the dictionary lines,
/// matching the model's padding convention (index 0 is always the CTC blank and
/// is skipped when decoding):
/// * `real_c == n`   -> classes are the dictionary lines as-is.
/// * `real_c == n+1` -> a blank is prepended.
/// * `real_c == n+2` -> a blank is prepended and a space appended.
///
/// `real_c == 0` means the probe couldn't read the shape; we fall back to the
/// dictionary lines rather than block. Any other count is a real mismatch and
/// returns `Err(description)`.
fn build_charset(dict: Vec<String>, real_c: usize) -> Result<Vec<String>, String> {
    let n = dict.len();
    if real_c == 0 || real_c == n {
        return Ok(dict);
    }
    match real_c.checked_sub(n) {
        Some(1) => {
            let mut cs = Vec::with_capacity(n + 1);
            cs.push(String::new()); // index 0 = blank
            cs.extend(dict);
            Ok(cs)
        }
        Some(2) => {
            let mut cs = Vec::with_capacity(n + 2);
            cs.push(String::new()); // index 0 = blank
            cs.extend(dict);
            cs.push(" ".to_string());
            Ok(cs)
        }
        _ => Err(format!("{n} entries")),
    }
}

/// Run a tiny dummy input through the recogniser and return its class-count
/// (the last output dimension), used to validate the paired dictionary. Returns
/// 0 if the shape can't be read (validation then skipped rather than blocking).
fn probe_rec_classes(rec: &mut Session) -> Result<usize, String> {
    let (w, h) = (32usize, REC_HEIGHT as usize);
    let data = vec![0f32; 3 * w * h];
    let tensor = Tensor::from_array(([1i64, 3, h as i64, w as i64], data))
        .map_err(|e| format!("ocr rec probe: {e}"))?;
    let outputs = rec
        .run(ort::inputs![tensor])
        .map_err(|e| format!("ocr rec probe run: {e}"))?;
    let out = outputs.iter().next().ok_or("ocr rec probe: no output")?.1;
    let (shape, _) = out
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("ocr rec probe out: {e}"))?;
    // Output is [1, T, C]; the class count is the last dimension.
    Ok(shape.iter().last().map(|&d| d as usize).unwrap_or(0))
}

/// Round up to the nearest positive multiple of 32.
fn round32(v: u32) -> u32 {
    let r = ((v + 31) / 32) * 32;
    r.max(32)
}

/// Connected-component boxes over the thresholded probability map. Each returned
/// box is in resized-image coordinates and has already passed the score filter.
fn boxes_from_probmap(prob: &[f32], w: u32, h: u32) -> Vec<BBox> {
    let (wu, hu) = (w as usize, h as usize);
    let mut visited = vec![false; wu * hu];
    let mut boxes = Vec::new();
    let mut queue: VecDeque<usize> = VecDeque::new();

    for start in 0..wu * hu {
        if visited[start] || prob[start] < DET_BIN_THRESH {
            continue;
        }
        // Flood-fill this component (8-connectivity), tracking bbox + score.
        visited[start] = true;
        queue.push_back(start);
        let (mut minx, mut miny, mut maxx, mut maxy) = (wu, hu, 0usize, 0usize);
        let mut sum = 0f32;
        let mut count = 0u32;
        while let Some(p) = queue.pop_front() {
            let (px, py) = (p % wu, p / wu);
            minx = minx.min(px);
            miny = miny.min(py);
            maxx = maxx.max(px);
            maxy = maxy.max(py);
            sum += prob[p];
            count += 1;
            for dy in -1i32..=1 {
                for dx in -1i32..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = px as i32 + dx;
                    let ny = py as i32 + dy;
                    if nx < 0 || ny < 0 || nx >= wu as i32 || ny >= hu as i32 {
                        continue;
                    }
                    let np = ny as usize * wu + nx as usize;
                    if !visited[np] && prob[np] >= DET_BIN_THRESH {
                        visited[np] = true;
                        queue.push_back(np);
                    }
                }
            }
        }
        // Filter by mean confidence and minimum size.
        if count == 0 || sum / (count as f32) < DET_BOX_THRESH {
            continue;
        }
        if maxx - minx < 2 || maxy - miny < 2 {
            continue;
        }
        boxes.push(BBox {
            x0: minx as u32,
            y0: miny as u32,
            x1: maxx as u32,
            y1: maxy as u32,
        });
    }
    boxes
}

/// Expand a box (DB "unclip") and map it from resized to original coordinates.
fn unclip_to_original(
    b: BBox,
    rw: u32,
    rh: u32,
    ratio_w: f32,
    ratio_h: f32,
    ow: u32,
    oh: u32,
) -> Option<BBox> {
    let bw = (b.x1 - b.x0) as f32;
    let bh = (b.y1 - b.y0) as f32;
    // Vatti-offset approximation: distance = area * ratio / perimeter.
    let dist = (bw * bh) * DET_UNCLIP_RATIO / (2.0 * (bw + bh)).max(1.0);
    let x0 = (b.x0 as f32 - dist).clamp(0.0, rw as f32);
    let y0 = (b.y0 as f32 - dist).clamp(0.0, rh as f32);
    let x1 = (b.x1 as f32 + dist).clamp(0.0, rw as f32);
    let y1 = (b.y1 as f32 + dist).clamp(0.0, rh as f32);

    let ox0 = (x0 / ratio_w).clamp(0.0, ow as f32) as u32;
    let oy0 = (y0 / ratio_h).clamp(0.0, oh as f32) as u32;
    let ox1 = (x1 / ratio_w).clamp(0.0, ow as f32) as u32;
    let oy1 = (y1 / ratio_h).clamp(0.0, oh as f32) as u32;
    if ox1 <= ox0 || oy1 <= oy0 {
        return None;
    }
    Some(BBox {
        x0: ox0,
        y0: oy0,
        x1: ox1,
        y1: oy1,
    })
}

/// Fill each raster image's `ocr` field using the neural pipeline. Loads the
/// models once. A per-image failure is recorded as an error string but does not
/// abort the batch; a load failure aborts (returned as `Err`).
pub fn ocr_images_neural(
    images: &mut [ImageInfo],
    media_dir: &Path,
    models_dir: &Path,
    lang: &str,
    allow_download: bool,
) -> Result<(), String> {
    let mut engine = NeuralOcr::load_with(models_dir, lang, allow_download)?;
    for im in images.iter_mut() {
        if !is_raster(&im.mime) {
            continue;
        }
        let path = media_dir.join(&im.file);
        match engine.recognize_file(&path) {
            Ok((text, conf)) if !text.is_empty() => {
                im.ocr = Some(text);
                // The documented contract is a probability in [0,1]. PP-OCR rec
                // exports carry softmax in the graph so the argmax value already
                // is one, but a swapped-in model emitting raw logits must not be
                // able to publish a "confidence" of 7.3.
                im.ocr_confidence = conf.map(|c| {
                    let c = (c as f64).clamp(0.0, 1.0);
                    (c * 100.0).round() / 100.0
                });
            }
            Ok(_) => {}
            Err(e) => eprintln!("warning: {e}"),
        }
    }
    Ok(())
}

fn is_raster(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/bmp" | "image/tiff" | "image/webp"
    )
}

/// Pre-fetch recognisers so no later run has to reach the network.
///
/// `spec` is a comma-separated list of script groups or `all`. Groups already
/// present are left alone, so this is safe to re-run. Returns how many were
/// fetched.
pub fn fetch_models(models_dir: &Path, spec: &str) -> Result<usize, String> {
    let wanted: Vec<String> = if spec.trim().eq_ignore_ascii_case("all") {
        LANGS.iter().map(|s| s.to_string()).collect()
    } else {
        spec.split(',')
            .map(|s| canonical_lang(s.trim()).to_string())
            .filter(|s| !s.is_empty())
            .collect()
    };
    if wanted.is_empty() {
        return Err("--fetch-models: no language given".to_string());
    }
    // The detector is shared by every language, so it is fetched too.
    let mut n = 0;
    if !models_dir.join("det.onnx").is_file() {
        ensure_detector(models_dir, true)?;
        n += 1;
    }
    for lang in wanted {
        if !LANGS.contains(&lang.as_str()) {
            return Err(format!(
                "ocr: unsupported language '{lang}'. Supported: {}",
                LANGS.join(", ")
            ));
        }
        let dir = models_dir.join("rec").join(&lang);
        if dir.join("model.onnx").is_file() && dir.join("dict.txt").is_file() {
            continue; // already cached
        }
        eprintln!("fetching '{lang}'…");
        ensure_lang_model(models_dir, &lang, true)?;
        n += 1;
    }
    Ok(n)
}
