# pdf-font-audit

Check a PDF before you submit it: fonts not embedded, Type 3 fonts, RGB pictures in a print job, the
wrong page size, a PDF/A claim the file cannot hold, encryption.

Journals, print shops, courts, grant portals and theses offices reject files for the same handful of
reasons, usually after the deadline. `pdf-font-audit` reports them in a second, on your machine, and fails
a CI job when a file breaks a rule you set.

```console
$ node bin/pdf-font-audit.js --require-embedded --page-size letter paper.pdf
paper.pdf: FAIL (PDF 1.4, 12 pages)
  FAIL  1 font not embedded: Helvetica
  ok    no Type 3 fonts
        every embedded font is a subset
        colour: RGB; pictures rgb 3; drawing rgb 41
  FAIL  pages not US Letter: A4 (12 pages)
  WARN  PDF/A-1b claimed in the metadata (a claim, not a validation); it cannot hold: font-not-embedded, device-colour-without-output-intent
  ok    not encrypted
$ echo $?
1
```

## What it checks

| Check | What it reports | Fails with |
|---|---|---|
| `fonts-embedded` | Every font that is not embedded, with the pages it is used on; standard 14 fonts (Helvetica, Times...) count too, since many submission rules want them embedded | `--require-embedded` |
| `type3` | Type 3 fonts, and which of them draw their glyphs as bitmaps (blurry when printed or zoomed) | `--no-type3` |
| `subset` | Which embedded fonts are subsets (`ABCDEF+Name`) and which are embedded whole | never (information) |
| `colour` | Pictures by colour space (RGB, CMYK, grey, spot, Lab; ICC profiles by their component count), colours set in page drawing, and the pages that use RGB | `--no-rgb` |
| `page-size` | Every page size, named (US Letter, A4, Legal, A3, A5...) with the pages of each; mixed sizes warn | `--page-size <size>`, `--same-size` |
| `pdfa` | A PDF/A, PDF/X or PDF/UA claim in the XMP metadata, and anything in the file that contradicts it | `--require-pdfa` (a claim must exist) |
| `encryption` | The security handler, key length and what the permissions forbid (print, copy, modify...) | `--no-encryption` |

It reads fonts, pictures and colours wherever a page uses them: page resources, form objects (nested),
patterns, shadings, inline pictures and annotations' appearances. It reads PDF 1.0 to 2.0, including
object streams, cross-reference streams and incremental updates (the newest revision wins), and it rebuilds
a damaged cross-reference table from the objects instead of giving up.

## Install

With Homebrew (macOS and Linux; it brings Node along):

```sh
brew install yeargun/tap/pdf-font-audit
pdf-font-audit --help
```

Or without installing, with Node 22.13 or later: `npx github:eddocu/pdf-font-audit --help` (it is not on the npm
registry yet, so `npx` runs it straight from this repository).

## Use

The examples use a clone (`node bin/pdf-font-audit.js`); with Homebrew, type `pdf-font-audit` instead.

```sh
git clone https://github.com/eddocu/pdf-font-audit && cd pdf-font-audit
node bin/pdf-font-audit.js file.pdf other.pdf               # files
node bin/pdf-font-audit.js --strict build/                  # every .pdf under a folder
cat file.pdf | node bin/pdf-font-audit.js -                 # stdin
node bin/pdf-font-audit.js --json build/ > report.json
```

Options:

```
Requirements (each fails the run when a file breaks it):
  --require-embedded      Every font embedded
  --no-type3              No Type 3 fonts
  --no-rgb                No RGB (or Lab) pictures or colours
  --page-size <size>      Every page this size: letter, a4, legal, a3, a5,
                          tabloid, executive, b5, or WxHmm / WxHin / WxH (points)
  --same-size             Every page the same size
  --require-pdfa          A PDF/A claim in the metadata
  --no-encryption         Not encrypted
  --strict                --require-embedded --no-type3 --same-size --no-encryption

Output:
  --json                  Print one JSON report on stdout
  --max-pages <n>         Check at most n pages per file
  -q, --quiet             Print only files that fail or could not be read
```

Without requirements every check is reported and the run passes. Sizes match within 3 points either way,
in portrait or landscape.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Every file meets the requirements |
| 1 | At least one file breaks a requirement |
| 2 | No file breaks one, but a file could not be read (or bad usage) |

### In CI

Fail a build when a PDF about to be submitted or printed is not ready:

```yaml
# .github/workflows/pdf-ready.yml
on: [pull_request]
jobs:
  pdf-ready:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with: { repository: eddocu/pdf-font-audit, path: .pdf-font-audit }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: node .pdf-font-audit/bin/pdf-font-audit.js --quiet --strict --page-size letter dist/
```

### As a library

```js
import { auditPdf, evaluate, parsePageSize, STRICT_POLICY } from "./src/index.js";

const audit = await auditPdf("paper.pdf"); // a path, Buffer or Uint8Array
const { pass, checks } = evaluate(audit, { ...STRICT_POLICY, pageSize: parsePageSize("a4") });
```

`src/audit.js` is the audit alone, with no Node imports: pass it the bytes and an `inflate(bytes)`
function (any zlib inflate), and it runs in a browser too.

### JSON

`--json` prints `{ tool, version, policy, files, summary }`. Each file has `pass`, the `checks`
(`id`, `status` of `pass`, `fail`, `warn` or `info`, `message`) and the full `audit`: `fonts` (name, type,
embedded, subset, font file kind, pages), `colour` (picture and drawing counts per colour space, RGB pages,
overall model), `pageSizes` (name, width and height in points, pages), `standards` (PDF/A part and
conformance, PDF/X, PDF/UA, output intents, contradictions) and `encrypted` (handler, key bits,
permissions). `summary` counts `files`, `passed`, `failed` and `errors`.

## What it does not do

- **It does not validate PDF/A.** It reads the claim in the XMP metadata and reports what plainly
  contradicts it: encryption, a font not embedded, device colour without an output intent, a PDF/A-1 file
  above PDF 1.4. A file with no contradictions can still fail a real validator (veraPDF) on hundreds of
  other rules: transparency, font widths, metadata sync, annotations. "PDF/A-2b claimed" means only that.
- It does not check that an embedded font program is complete or valid, or that every glyph used is in
  the subset.
- In encrypted files it reads the structure (fonts, pictures, sizes) but not the page drawing, so colours
  set in drawing are not counted.
- It does not measure ink coverage, picture resolution, bleed or trim boxes.
- Colour is counted by colour space: an RGB picture that is all grey still counts as RGB.

## Develop

```sh
npm test             # the audit and the CLI against generated fixtures
npm run fixtures     # write the fixtures to test/fixtures/ to open them in a viewer
```

The fixtures are written by `test/make-fixtures.js` as plain PDF, so you can read exactly what each one
contains in a text editor: fonts of every kind, pictures in each colour space, mixed page sizes, a false
PDF/A claim, an encrypted file, object streams with an incremental update and a damaged cross-reference
table.

Made by [Eddocu](https://eddocu.com), a document editor for PDFs and office files. MIT licensed.
