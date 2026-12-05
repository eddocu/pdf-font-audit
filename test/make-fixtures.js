// Hand-made fixtures, one per thing the audit checks. Run `npm run fixtures` to write them to test/fixtures/ so they
// can be opened in any viewer; the tests build them in memory.
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { PdfWriter } from "./pdf-writer.js";

export const A4 = [595.28, 841.89];
export const LETTER = [612, 792];

/** A stand-in font program: the audit checks that one is there, not what is in it. */
const FONT_PROGRAM = "\x00\x01\x00\x00 not a real font, only bytes standing in for one";

const xmp = (part, conformance) =>
  `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n` +
  `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n` +
  `<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="${part}" pdfaid:conformance="${conformance}"/>\n` +
  `</rdf:RDF>\n</x:xmpmeta>\n<?xpacket end="w"?>`;

/**
 * A document from a spec:
 *   fonts: { F1: "embedded-subset" | "embedded-full" | "standard" | "type3-bitmap" | "type3-drawn" | "cid-embedded" }
 *   pages: [{ size: [w, h], content: string, images?: { Im1: colorSpace (PDF syntax) } }]
 *   pdfa?: [part, conformance], outputIntent?: boolean, encrypt?: string (an Encrypt dict body)
 */
export function makePdf({ fonts = { F1: "embedded-subset" }, pages, pdfa, outputIntent = false, encrypt, version = "1.7" }) {
  const w = new PdfWriter();
  const catalog = w.reserve();
  const pagesNum = w.reserve();
  const fontRefs = Object.entries(fonts).map(([key, kind]) => `/${key} ${fontObject(w, kind)} 0 R`).join(" ");
  const kids = pages.map((p) => {
    const content = w.stream("", p.content ?? "");
    const xo = Object.entries(p.images ?? {}).map(([name, cs]) => {
      const pixels = cs.includes("CMYK") || cs.includes("/N 4") ? "\x00\x00\x00\xff" : cs.includes("Gray") ? "\x80" : "\xff\x00\x00";
      const csValue = cs.startsWith("ICC:") ? `[/ICCBased ${w.stream(`/N ${cs.slice(4)}`, "icc")} 0 R]` : cs;
      return `/${name} ${w.stream(`/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace ${csValue}`, pixels)} 0 R`;
    });
    const [pw, ph] = p.size ?? A4;
    return w.add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${pw} ${ph}] /Contents ${content} 0 R ` +
      `/Resources << /Font << ${fontRefs} >> ${xo.length ? `/XObject << ${xo.join(" ")} >>` : ""} >> >>`);
  });
  w.set(pagesNum, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  const md = pdfa ? ` /Metadata ${w.stream("/Type /Metadata /Subtype /XML", Buffer.from(xmp(...pdfa), "utf8").toString("latin1"))} 0 R` : "";
  const oi = outputIntent ? ` /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) >>]` : "";
  w.set(catalog, `<< /Type /Catalog /Pages ${pagesNum} 0 R${md}${oi} >>`);
  const enc = encrypt ? `/Encrypt ${w.add(encrypt)} 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>] ` : "";
  const buf = w.toBuffer(catalog, enc);
  return version === "1.7" ? buf : Buffer.from(buf.toString("latin1").replace("%PDF-1.7", `%PDF-${version}`), "latin1");
}

function fontObject(w, kind) {
  const descriptor = (file) =>
    w.add(`<< /Type /FontDescriptor /FontName /X /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80${file ?? ""} >>`);
  switch (kind) {
    case "embedded-subset":
      return w.add(`<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Inter /FirstChar 32 /LastChar 126 /FontDescriptor ${descriptor(` /FontFile2 ${w.stream("", FONT_PROGRAM)} 0 R`)} 0 R >>`);
    case "embedded-full":
      return w.add(`<< /Type /Font /Subtype /Type1 /BaseFont /Garamond /FontDescriptor ${descriptor(` /FontFile3 ${w.stream("/Subtype /Type1C", FONT_PROGRAM)} 0 R`)} 0 R >>`);
    case "standard":
      return w.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    case "unembedded-truetype":
      return w.add(`<< /Type /Font /Subtype /TrueType /BaseFont /Arial,Bold /FontDescriptor ${descriptor()} 0 R >>`);
    case "cid-embedded": {
      const desc = w.add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /QWERTY+NotoSansJP /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptor(` /FontFile2 ${w.stream("", FONT_PROGRAM)} 0 R`)} 0 R >>`);
      return w.add(`<< /Type /Font /Subtype /Type0 /BaseFont /QWERTY+NotoSansJP /Encoding /Identity-H /DescendantFonts [${desc} 0 R] >>`);
    }
    case "type3-bitmap": {
      // A 1-bit 8 x 8 glyph drawn as an inline picture, the way dvips writes bitmap fonts.
      const proc = w.stream("", "8 0 0 0 8 8 d1 q 8 0 0 8 0 0 cm BI /W 8 /H 8 /IM true /BPC 1 /D [1 0] ID \xff\x81\x81\x81\x81\x81\x81\xff EI Q");
      return w.add(`<< /Type /Font /Subtype /Type3 /Name /T3Bitmap /FontBBox [0 0 8 8] /FontMatrix [0.125 0 0 0.125 0 0] /CharProcs << /a ${proc} 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [8] >>`);
    }
    case "type3-drawn": {
      const proc = w.stream("", "1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f");
      return w.add(`<< /Type /Font /Subtype /Type3 /Name /T3Drawn /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a ${proc} 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>`);
    }
    default:
      throw new Error(`unknown font kind ${kind}`);
  }
}

const TEXT = (colour = "0 0 0 1 k") => `BT ${colour} /F1 12 Tf 72 720 Td (Submission ready?) Tj ET`;

/** Everything a portal asks for: embedded subset font, CMYK, A4, PDF/A-2b claimed with an output intent. */
export const cleanPdf = () => makePdf({ pages: [{ content: TEXT() }, { content: TEXT() }], pdfa: [2, "B"], outputIntent: true });
/** Helvetica not embedded, RGB text, US Letter. */
export const unembeddedPdf = () => makePdf({ fonts: { F1: "standard", F2: "embedded-subset" }, pages: [{ size: LETTER, content: TEXT("1 0 0 rg") }] });
/** A Type 3 font with bitmap glyphs (and one drawn). */
export const type3Pdf = () => makePdf({ fonts: { F1: "type3-bitmap", F2: "type3-drawn" }, pages: [{ content: "BT /F1 12 Tf 72 720 Td (a) Tj ET" }] });
/** Pictures in RGB, ICC CMYK and grey. */
export const imagesPdf = () => makePdf({
  pages: [{ content: `${TEXT()} q 100 0 0 100 72 500 cm /Im1 Do Q`, images: { Im1: "/DeviceRGB", Im2: "ICC:4", Im3: "/DeviceGray" } }],
});
/** A Letter page and an A4 page. */
export const mixedSizesPdf = () => makePdf({ pages: [{ size: LETTER, content: TEXT() }, { size: A4, content: TEXT() }, { size: [A4[1], A4[0]], content: TEXT() }] });
/** Encrypted with the standard handler, printing and copying not allowed (the dict only: the audit reads structure). */
export const encryptedPdf = () => makePdf({
  pages: [{ content: TEXT() }],
  encrypt: "<< /Filter /Standard /V 2 /R 3 /Length 128 /P -3392 /O <00> /U <00> >>",
});
/** PDF/A-1b claimed, yet a font is not embedded and RGB is used with no output intent. */
export const falsePdfaPdf = () => makePdf({ fonts: { F1: "standard" }, pages: [{ content: TEXT("0 0 1 rg") }], pdfa: [1, "B"], version: "1.4" });
/** A CID font (Type 0) embedded as a subset. */
export const cidPdf = () => makePdf({ fonts: { F1: "cid-embedded", F2: "unembedded-truetype" }, pages: [{ content: TEXT("0.5 g") }] });

/**
 * The clean file rewritten the way newer writers save: objects packed in a Flate object stream and a
 * cross-reference stream with a PNG predictor, then an incremental update that changes the page size to Letter.
 */
export function objectStreamPdf() {
  const objs = {
    1: "<< /Type /Catalog /Pages 2 0 R >>",
    2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    5: "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>",
  };
  const packed = [1, 2, 3, 5];
  let header = "";
  let body = "";
  for (const n of packed) {
    header += `${n} ${body.length} `;
    body += `${objs[n]}\n`;
  }
  const stmData = deflateSync(Buffer.from(header + body, "latin1"));
  let out = "%PDF-1.5\n%\xe2\xe3\xcf\xd3\n";
  const offsets = {};
  const content = TEXT();
  offsets[4] = out.length;
  out += `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`;
  offsets[6] = out.length;
  const bin = Buffer.concat([Buffer.from(out, "latin1"), Buffer.from(`6 0 obj\n<< /Type /ObjStm /N ${packed.length} /First ${header.length} /Filter /FlateDecode /Length ${stmData.length} >>\nstream\n`, "latin1"), stmData, Buffer.from("\nendstream\nendobj\n", "latin1")]);
  // The xref stream, object 7: rows of [type 1 byte, field 4 bytes, field 2 bytes], PNG "Up" predicted.
  const xrefAt = bin.length;
  const rows = [];
  const row = (t, a, b) => [t, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >>> 8) & 255, b & 255];
  rows.push(row(0, 0, 65535));
  for (let n = 1; n <= 7; n++) {
    if (n === 4) rows.push(row(1, offsets[4], 0));
    else if (n === 6) rows.push(row(1, offsets[6], 0));
    else if (n === 7) rows.push(row(1, xrefAt, 0));
    else rows.push(row(2, 6, packed.indexOf(n)));
  }
  const predicted = [];
  let prev = new Array(7).fill(0);
  for (const r of rows) {
    predicted.push(2, ...r.map((v, i) => (v - prev[i] + 256) & 255));
    prev = r;
  }
  const xdata = deflateSync(Buffer.from(predicted));
  const xref = Buffer.concat([
    Buffer.from(`7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> /Length ${xdata.length} >>\nstream\n`, "latin1"),
    xdata,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`, "latin1"),
  ]);
  const base = Buffer.concat([bin, xref]);
  // Incremental update: page 3 again, now Letter, with a classic xref section pointing back with /Prev.
  const updAt = base.length;
  const upd = `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n`;
  const xrefAt2 = updAt + upd.length;
  const tail = `xref\n3 1\n${String(updAt).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 8 /Root 1 0 R /Prev ${xrefAt} >>\nstartxref\n${xrefAt2}\n%%EOF\n`;
  return Buffer.concat([base, Buffer.from(upd + tail, "latin1")]);
}

/** The clean file with every xref offset wrong: the reader has to rebuild it from the objects. */
export function brokenXrefPdf() {
  const s = cleanPdf().toString("latin1");
  return Buffer.from(s.replace(/(\d{10}) 00000 n/g, (_, o) => `${String(Number(o) + 7).padStart(10, "0")} 00000 n`), "latin1");
}

export const FIXTURES = {
  "clean-a4-pdfa2b.pdf": cleanPdf,
  "unembedded-letter-rgb.pdf": unembeddedPdf,
  "type3-fonts.pdf": type3Pdf,
  "images-rgb-cmyk-gray.pdf": imagesPdf,
  "mixed-page-sizes.pdf": mixedSizesPdf,
  "encrypted.pdf": encryptedPdf,
  "false-pdfa-claim.pdf": falsePdfaPdf,
  "cid-font.pdf": cidPdf,
  "object-streams-incremental.pdf": objectStreamPdf,
  "broken-xref.pdf": brokenXrefPdf,
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = fileURLToPath(new URL("fixtures/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  for (const [name, make] of Object.entries(FIXTURES)) writeFileSync(dir + name, make());
  console.log(`wrote ${Object.keys(FIXTURES).length} fixtures to ${dir}`);
}
