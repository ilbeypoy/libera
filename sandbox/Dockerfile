# Libera per-chat code-execution sandbox image.
#
# Python + a full document toolchain (PDF / DOCX / PPTX / XLSX / data-analysis),
# LibreOffice (headless conversions + spreadsheet recalc) and Node.js (docx /
# pptxgenjs generators). Carries the bundled, read-only skills at /mnt/skills but
# NO application code and NO secrets — every run mounts only the chat's own dirs
# and (by default) runs with --network none, so the contents here are the entire
# attack surface. What a run sees: /mnt/user-data/uploads (ro),
# /mnt/user-data/outputs (rw), /home/libera (cwd), /mnt/skills (ro), /tmp.

# --- extract-text: documents to plain text ---------------------------------
# Built here from its source in this folder (sandbox/extract-text). The first
# build downloads a prebuilt ONNX Runtime and links it in, so the program reads
# the text in images with nothing else installed. Same Debian as the image below,
# so the program runs on its C library.
FROM rust:1-slim-trixie AS extract-text
RUN apt-get update && apt-get install -y --no-install-recommends g++ pkg-config libssl-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY extract-text/ .
# (where it was built is of no use inside the program)
ENV RUSTFLAGS="--remap-path-prefix=/usr/local/cargo/registry/src=deps --remap-path-prefix=/src=."
# (on a small machine: docker build --build-arg CARGO_BUILD_JOBS=2 … keeps the compiler's appetite down)
ARG CARGO_BUILD_JOBS
RUN cargo build --release --locked

FROM python:3.12-slim

# --- System packages -------------------------------------------------------
# poppler-utils : pdfinfo/pdffonts/pdftotext/pdftoppm/pdfimages/pdfdetach
# qpdf/ghostscript/tesseract-ocr : PDF transform + OCR
# texlive-*     : pdflatex (typeset PDFs)
# unzip/file/pandoc/jq : archive, file-type, doc-convert, JSON (requested toolkit)
# libreoffice-{writer,calc,impress} : headless .doc(x)/.ppt(x)/.xls(x) <-> pdf
#   conversion and XLSX formula recalculation (the docx/pptx/xlsx skills)
# nodejs/npm    : the `docx` and `pptxgenjs` generators
# fonts-*       : sane default fonts for office/pdf rendering
# build-essential/git/curl: the sandbox is a GENERAL compute environment, not a
# Python-only runner — the agent may compile C/C++ (gcc/g++/make), clone or pip-install
# from source, and pull data over the allowlist egress proxy.
RUN apt-get update && apt-get install -y --no-install-recommends \
        poppler-utils qpdf ghostscript tesseract-ocr \
        texlive-latex-base texlive-latex-recommended texlive-fonts-recommended \
        texlive-latex-extra texlive-publishers lmodern \
        unzip file pandoc jq \
        libreoffice-writer libreoffice-calc libreoffice-impress \
        fonts-liberation fonts-dejavu-core \
        nodejs npm \
        build-essential git curl wget ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# --- Python libraries ------------------------------------------------------
# Data: pandas/numpy/pyarrow/scipy. markitdown (Office->Markdown; [pdf] extra
# dropped — pdfminer.six pin collides with pdfplumber). PDF stack: pypdf,
# pdfplumber, reportlab, pdf2image, pytesseract, Pillow. Office editing:
# python-docx, odfpy (.ods), xlrd (.xls); openpyxl/python-pptx/defusedxml/lxml
# arrive via markitdown's extras.
RUN pip install --no-cache-dir \
        "pandas==2.2.3" \
        "numpy==2.1.3" \
        "pyarrow==18.1.0" \
        "scipy==1.14.1" \
        "markitdown[docx,pptx,xlsx]==0.1.6" \
        "pypdf==6.19.0" \
        "pdfplumber==0.11.4" \
        "reportlab==4.2.5" \
        "pdf2image==1.17.0" \
        "pytesseract==0.3.13" \
        "Pillow==11.0.0" \
        "python-docx==1.2.0" \
        "odfpy==1.4.1" \
        "xlrd==2.0.1" \
        "matplotlib==3.10.0" \
    && find /usr/local/lib/python3.12 -name '__pycache__' -type d -prune -exec rm -rf {} + \
    && rm -rf /root/.cache

# --- Node generators (docx, pptxgenjs) -------------------------------------
RUN npm install -g docx pptxgenjs \
    && npm cache clean --force

# --- extract-text, with what it needs beside it ----------------------------
# /opt/extract-text holds the program, the OCR models (models/) and PDFium
# (lib/): it looks for both next to itself. A run has no network and a read-only
# disk, so every model is put in now. Each download is checked against the
# checksum its publisher gives; whose they are is in sandbox/extract-text/NOTICE.
COPY --from=extract-text /src/target/release/extract-text /opt/extract-text/extract-text
RUN set -eux; \
    ln -s /opt/extract-text/extract-text /usr/local/bin/extract-text; \
    case "$(dpkg --print-architecture)" in \
      amd64) pdfium=x64;   sum=49ab3afbd4e6c1e284b5f2898129c8bb8a10fd785c1c5392c8c1fc70242f9ced ;; \
      arm64) pdfium=arm64; sum=00551476a77fbc1a31c37573eadc9b63f1c366f65ad727539326927da083bb4d ;; \
      *) echo "there is no PDFium build for this processor"; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/pdfium.tgz "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F7920/pdfium-linux-${pdfium}.tgz"; \
    echo "${sum}  /tmp/pdfium.tgz" | sha256sum -c -; \
    mkdir -p /tmp/pdfium /opt/extract-text/lib/licenses; \
    tar -xzf /tmp/pdfium.tgz -C /tmp/pdfium; \
    cp /tmp/pdfium/lib/libpdfium.so /opt/extract-text/lib/; \
    cp /tmp/pdfium/licenses/* /opt/extract-text/lib/licenses/; \
    cp /tmp/pdfium/LICENSE /opt/extract-text/lib/licenses/pdfium-binaries.txt; \
    rm -rf /tmp/pdfium /tmp/pdfium.tgz; \
    extract-text --fetch-models all --ocr-models-dir /opt/extract-text/models; \
    echo "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9  /opt/extract-text/models/det.onnx" | sha256sum -c -; \
    chmod -R a+rX /opt/extract-text

# --- Skills (read-only at run time) ----------------------------------------
# /mnt/skills/<skill> holds each skill's SKILL.md and scripts, copied from the
# repository's tools/ by `npm run sandbox:build`.
COPY skills-bundle/ /mnt/skills/

# --- The folders a run sees ------------------------------------------------
# uploads (ro user files) + outputs (ai deliverables) live under /mnt/user-data;
# /home/libera is the writable working dir (cwd + HOME). The bind mounts at run
# time supply the real per-chat dirs; these just guarantee the mount points and
# give LibreOffice/Node a writable HOME profile location.
RUN mkdir -p /mnt/user-data/uploads /mnt/user-data/outputs /home/libera \
    && chmod 0777 /home/libera /mnt/user-data/outputs

# Every skill script is run by its full path and finds its own neighbours. PYTHONPATH
# and TEXINPUTS carry the pdf scripts' folder for the report builder (the house class
# and its template live there). NODE_PATH lets a script `require('docx')` /
# `require('pptxgenjs')` from the global install.
ENV HOME=/home/libera \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/mnt/skills/pdf/scripts \
    NODE_PATH=/usr/local/lib/node_modules \
    TEXINPUTS=.:/mnt/skills/pdf/scripts: \
    MPLCONFIGDIR=/tmp \
    OPENBLAS_NUM_THREADS=2 \
    OMP_NUM_THREADS=2

WORKDIR /home/libera

# No ENTRYPOINT: the runner passes an explicit argv (python -c / bash -c) each run.
CMD ["python3", "-c", "print('libera-sandbox ready')"]
