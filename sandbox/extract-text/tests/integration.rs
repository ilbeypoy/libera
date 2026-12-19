//! Integration tests exercising the public `extract` API on small, hermetic
//! inputs written to a temp directory. These are golden-style regression guards:
//! the expected outputs are the extractor's defined behaviour and should not
//! drift as the code evolves.

use std::path::PathBuf;

use extract_text::{extract, Format, Limits, Options};

/// Write `content` to a uniquely named temp file with `ext` and return its path.
fn temp_file(name: &str, ext: &str, content: &[u8]) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("extract_it_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{name}.{ext}"));
    std::fs::write(&path, content).unwrap();
    path
}

fn run(path: &PathBuf, format: Format) -> String {
    extract(path, format, &Limits::default(), &Options::default()).unwrap()
}

#[test]
fn html_blocks_split_on_lines() {
    let p = temp_file(
        "basic",
        "html",
        b"<html><body><p>Hello</p><p>World</p></body></html>",
    );
    assert_eq!(run(&p, Format::Html), "Hello\nWorld");
}

#[test]
fn html_entities_and_ampersand() {
    // A bare ampersand is literal; &amp; and &nbsp; resolve.
    let p = temp_file("ents", "html", b"<p>AT&T &amp; me&nbsp;too</p>");
    assert_eq!(run(&p, Format::Html), "AT&T & me too");
}

#[test]
fn html_script_style_dropped() {
    let p = temp_file(
        "script",
        "html",
        b"<p>A<script>var x=1;</script>B</p><style>.c{}</style>",
    );
    assert_eq!(run(&p, Format::Html), "A B");
}

#[test]
fn ipynb_markdown_and_code() {
    let nb = r##"{"cells":[
        {"cell_type":"markdown","source":["# Title"]},
        {"cell_type":"code","source":["print(1)"]},
        {"cell_type":"raw","source":["ignored"]}
    ],"nbformat":4}"##;
    let p = temp_file("nb", "ipynb", nb.as_bytes());
    assert_eq!(run(&p, Format::Ipynb), "# Title\n\n```\nprint(1)\n```");
}

#[test]
fn rtf_paragraphs_and_unicode() {
    // \u351 is 'ş'; \'e9 is 'é' (Latin-1). \uc1 sets one fallback char to skip.
    let rtf = br"{\rtf1\ansi\uc1 Line one\par Line two \u351?\par}";
    let p = temp_file("doc", "rtf", rtf);
    assert_eq!(run(&p, Format::Rtf), "Line one\n\nLine two ş");
}

#[test]
fn format_inference_from_extension() {
    assert_eq!(Format::from_ext("DOCX"), Some(Format::Docx));
    assert_eq!(Format::from_ext("htm"), Some(Format::Html));
    assert_eq!(Format::from_ext("pdf"), Some(Format::Pdf));
    assert_eq!(Format::from_ext("xyz"), None);
}

#[test]
fn trailing_whitespace_trimmed() {
    // The public contract: no trailing newline / whitespace.
    let p = temp_file("trail", "html", b"<p>x</p>\n\n   ");
    let out = run(&p, Format::Html);
    assert_eq!(out, out.trim_end());
    assert!(out.ends_with('x'));
}

// --- Formats added for document-ingestion use (plain text, csv, images) ------

#[test]
fn plain_text_and_markdown_pass_through() {
    let p = temp_file("notes", "md", b"# Baslik\n\n- madde\n");
    assert_eq!(run(&p, Format::Text), "# Baslik\n\n- madde");
    // CRLF is normalised so downstream line counting is consistent.
    let p = temp_file("crlf", "txt", b"a\r\nb\r\n");
    assert_eq!(run(&p, Format::Text), "a\nb");
}

#[test]
fn csv_renders_as_tab_joined_rows_like_xlsx() {
    let p = temp_file("g", "csv", "ad,not\n\"Yilmaz, Ali\",85\n".as_bytes());
    assert_eq!(run(&p, Format::Csv), "ad\tnot\nYilmaz, Ali\t85");
}

#[test]
fn image_has_no_text_layer() {
    // 1x1 png; the CLI fills the text in from OCR, the library yields nothing.
    let png: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52,
    ];
    let p = temp_file("img", "png", png);
    assert_eq!(run(&p, Format::Image), "");
}

#[test]
fn new_extensions_and_magic_bytes_are_recognised() {
    use extract_text::sniff_format;
    assert_eq!(Format::from_ext("md"), Some(Format::Text));
    assert_eq!(Format::from_ext("TSV"), Some(Format::Csv));
    assert_eq!(Format::from_ext("JPEG"), Some(Format::Image));
    // An upload with no extension must still be identified from its bytes.
    let p = temp_file("blob", "", b"\x89PNG\r\n\x1a\n\x00\x00");
    assert_eq!(sniff_format(&p), Some(Format::Image));
}

#[test]
fn subtitles_keep_timestamps_and_drop_repeats() {
    let srt = b"1\n00:00:01,000 --> 00:00:04,000\nbir\n\n2\n00:00:04,000 --> 00:00:08,000\nbir\n\n3\n00:00:08,000 --> 00:00:09,000\niki\n";
    let p = temp_file("t", "srt", srt);
    // The middle cue repeats the previous line, as rolling captions do.
    assert_eq!(run(&p, Format::Subtitles), "[00:00:01] bir\n[00:00:08] iki");
}

#[test]
fn subtitle_extensions_and_magic_bytes() {
    use extract_text::sniff_format;
    assert_eq!(Format::from_ext("vtt"), Some(Format::Subtitles));
    assert_eq!(Format::from_ext("SRT"), Some(Format::Subtitles));
    let p = temp_file("cue", "", b"WEBVTT\n\n00:01.000 --> 00:02.000\nselam\n");
    assert_eq!(sniff_format(&p), Some(Format::Subtitles));
}

#[test]
fn zip_is_a_container_not_a_document() {
    // `extract` must refuse it outright; the CLI unpacks and batches instead.
    assert_eq!(Format::from_ext("zip"), Some(Format::Zip));
    let p = temp_file("c", "zip", b"PK\x03\x04");
    assert!(extract(&p, Format::Zip, &Limits::default(), &Options::default()).is_err());
}
