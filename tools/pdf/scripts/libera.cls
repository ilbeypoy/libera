%% libera.cls — Libera's standard IEEE-style report theme.
%%
%% A thin wrapper over IEEEtran that bakes in the house defaults so a report only
%% needs `\documentclass{libera}` + content (no preamble boilerplate).
%%   • default = SINGLE column (11pt); pass [twocolumn] for the two-column look
%%   • house colors lbup / lbdown / lbink (gain green / loss red / ink)
%%   • common packages preloaded (amsmath, graphicx, booktabs, xcolor, cite, url)
%%   • \lbfigwidth — a figure width that looks right in BOTH column modes
%% Baked read-only into the sandbox at /mnt/skills/pdf/scripts/ and found via
%% TEXINPUTS, so the AI never recreates it. Requires texlive-publishers (IEEEtran).
\NeedsTeXFormat{LaTeX2e}
\ProvidesClass{libera}[2026/06/27 v1.0 Libera IEEE-style report theme]

\newif\iflb@two \lb@twofalse
\DeclareOption{twocolumn}{\lb@twotrue}
\DeclareOption{onecolumn}{\lb@twofalse}
\DeclareOption*{\PassOptionsToClass{\CurrentOption}{IEEEtran}}
\ProcessOptions\relax

\iflb@two
  \LoadClass[conference,10pt]{IEEEtran}
\else
  \LoadClass[onecolumn,11pt]{IEEEtran}
\fi

%% UTF-8 + T1 + Latin Modern so Turkish (ş ğ ı İ ç ö ü Ş Ğ Ç Ö Ü) and other
%% accented glyphs render correctly — never as □ boxes. Load before anything else.
\RequirePackage[utf8]{inputenc}
\RequirePackage[T1]{fontenc}
\RequirePackage{lmodern}
%% underscore: a literal "_" typed in prose prints as an underscore instead of the
%% "Missing $ inserted" crash (the AI writes file/indicator names like SMA_50 in text).
\RequirePackage{underscore}
\RequirePackage{cite}
\RequirePackage{amsmath,amssymb}
\RequirePackage{graphicx}
\RequirePackage{booktabs}
\RequirePackage[table]{xcolor}
\RequirePackage{url}
%% float: gives the [H] specifier so figures/tables stay exactly where written and
%% never drift past the references (the classic single-column float problem).
%% placeins: \FloatBarrier as a belt-and-suspenders flush before the bibliography.
\RequirePackage{float}
\RequirePackage{placeins}
\RequirePackage{array}
%% longtable + calc + \real: a Markdown→pandoc report emits multi-page tables whose column
%% widths look like `(\columnwidth - 18\tabcolsep) * \real{0.0574}`. Without longtable those
%% tables don't exist, and without calc + a \real definition every width throws "Undefined
%% control sequence" (164 errors on the real run → collapsed/overflowing tables). Provide them.
\RequirePackage{longtable}
\RequirePackage{calc}
\providecommand{\real}[1]{#1}
\providecommand{\tightlist}{\setlength{\itemsep}{0pt}\setlength{\parskip}{0pt}}
%% Charts (dell.png, …) are written to the working dir; let \includegraphics find them there.
\graphicspath{{./}{/home/libera/}{/mnt/user-data/outputs/}}
%% hyperlinks so the mandated source LINKS in a report are real, clickable \href/\url.
\RequirePackage[hidelinks]{hyperref}
%% Robustness: the report's .tex body is written by hand, so make pdflatex tolerant of
%% the math/typographic Unicode that commonly appears (− × … → ≤ …) — render them
%% instead of failing with a "Unicode character ... not set up" error. (Turkish letters,
%% en/em dashes and curly quotes already work via T1.)
\DeclareUnicodeCharacter{2212}{\ensuremath{-}}            % − minus sign
\DeclareUnicodeCharacter{00D7}{\ensuremath{\times}}      % ×
\DeclareUnicodeCharacter{00F7}{\ensuremath{\div}}        % ÷
\DeclareUnicodeCharacter{2026}{\ldots}                   % …
\DeclareUnicodeCharacter{2192}{\ensuremath{\rightarrow}} % →
\DeclareUnicodeCharacter{2190}{\ensuremath{\leftarrow}}  % ←
\DeclareUnicodeCharacter{2191}{\ensuremath{\uparrow}}    % ↑
\DeclareUnicodeCharacter{2193}{\ensuremath{\downarrow}}  % ↓
\DeclareUnicodeCharacter{2248}{\ensuremath{\approx}}     % ≈
\DeclareUnicodeCharacter{2264}{\ensuremath{\leq}}        % ≤
\DeclareUnicodeCharacter{2265}{\ensuremath{\geq}}        % ≥
\DeclareUnicodeCharacter{2260}{\ensuremath{\neq}}        % ≠
\DeclareUnicodeCharacter{00B1}{\ensuremath{\pm}}         % ±
\DeclareUnicodeCharacter{2022}{\textbullet}              % •
\DeclareUnicodeCharacter{20BA}{TL}                       % ₺ (no glyph) → TL

%% House palette (matches the app's "Ledger" theme: color only for gain/loss).
\definecolor{lbup}{HTML}{1A7F37}
\definecolor{lbdown}{HTML}{CF222E}
\definecolor{lbink}{HTML}{111111}

%% A figure width that reads well in either mode: full column in two-column,
%% a centered 62% block in single-column. Use \includegraphics[width=\lbfigwidth]{…}.
\newlength{\lbfigwidth}
\iflb@two
  \setlength{\lbfigwidth}{\columnwidth}
\else
  \setlength{\lbfigwidth}{0.62\textwidth}
\fi

\endinput
