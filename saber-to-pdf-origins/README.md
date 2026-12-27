# Saber to PDF

Converts notes from the [Saber](https://github.com/saber-notes/saber) app to PDFs made of real text and vector paths.

`dist/saber-to-pdf.html` is the whole app: one file, no server. Open it by double-clicking, or put it on any static host.
Its content security policy blocks all network access, so notes never leave the browser.

Checked against Saber 1.38.0 (note format 19). When Saber moves on, update `SABER` in `src/pdf.js`, the version box and footer in `src/index.html`, and `src/format.html`.

Mostly created by AI. Provided as is, without any guarantee; use at your own risk.

## Accepts
- `.sba`, a `.zip` of several `.sba` files, and `.sbn2` / `.sbn` (select numbered attachments such as `note.sbn2.0` together with the note)

## What ends up in the PDF
| In the note | In the PDF |
|---|---|
| Pens, shape pen, highlighter | Filled Bézier paths; highlighter uses real transparency |
| Pencil | Vector path at 60% opacity, without the grain texture |
| Typed text | Selectable text with embedded fonts. Saber places it slightly lower on Windows; pick the matching option |
| Imported PDF pages | Copied as is, including text, form values and web links |
| SVG pictures | Vectors |
| Photos and screenshots | Embedded at their stored resolution |
| Emoji, CJK, Devanagari | Small images that still copy as text |

## Build
    npm install
    npm run build

Source: `src/note.js` (file format), `src/stroke.js` (ink outlines), `src/text.js` (text layout), `src/pdf.js` (PDF output), `src/app.js` (page), `src/format.html` (the page explaining the file format).

## Licences of bundled parts
pdf-lib, fontkit, fflate, jsPDF, svg2pdf.js, and the stroke algorithm from perfect_freehand: MIT.
Neucha, Dekko, Fira Mono, Atkinson Hyperlegible Next: SIL Open Font License. DejaVu Sans: Bitstream Vera licence. Full texts are built into the page's footer.
