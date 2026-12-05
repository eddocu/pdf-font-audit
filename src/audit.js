// The checks: fonts, colour, page sizes, PDF/A and PDF/X claims, encryption. No Node imports: pass the file's
// bytes and an `inflate` (zlib bytes in, bytes out) and it runs anywhere, a browser included.
import { Dict, Lexer, Name, Op, PdfError, PdfFile, PdfString, Ref, Stream, isName, latin1, nameOf } from "./pdf-reader.js";

/** Named page sizes in PDF points, portrait (width, height). */
export const PAGE_SIZES = {
  letter: [612, 792],
  legal: [612, 1008],
  tabloid: [792, 1224],
  executive: [522, 756],
  a3: [841.89, 1190.55],
  a4: [595.28, 841.89],
  a5: [419.53, 595.28],
  b5: [498.9, 708.66],
};
/** How each named size reads in messages. */
export const SIZE_LABELS = { letter: "US Letter", legal: "US Legal", tabloid: "Tabloid", executive: "Executive", a3: "A3", a4: "A4", a5: "A5", b5: "B5" };
const sizeLabel = (s) => SIZE_LABELS[s.name] ?? (s.name && !/\d/.test(s.name) ? s.name : `${round(s.width)} x ${round(s.height)} pt`);

/** How far a page may be from a named size and still be it (points; 3 pt is about 1 mm). */
export const SIZE_TOLERANCE = 3;

/** The 14 fonts every PDF reader has had to provide. Not embedding them was once fine; submission systems now refuse it. */
const STANDARD_14 = new Set([
  "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic", "Helvetica", "Helvetica-Bold", "Helvetica-Oblique",
  "Helvetica-BoldOblique", "Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique", "Symbol", "ZapfDingbats",
]);

/** Content streams larger than this are not scanned for colour operators (bytes, decoded). */
const MAX_CONTENT = 64 * 1024 * 1024;
/** Type 3 glyph procedures read to tell bitmap glyphs from drawn ones. */
const TYPE3_SAMPLE = 16;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const round = (v) => Math.round(v * 100) / 100;

/** The name a page size goes by, or null. Either orientation counts. */
export function sizeName(width, height) {
  const [w, h] = width <= height ? [width, height] : [height, width];
  for (const [name, [pw, ph]] of Object.entries(PAGE_SIZES)) {
    if (Math.abs(w - pw) <= SIZE_TOLERANCE && Math.abs(h - ph) <= SIZE_TOLERANCE) return name;
  }
  return null;
}

/**
 * Parses a page size the way --page-size takes it: a name (letter, a4...), `WxHmm`, `WxHin` or `WxH` in points.
 * @returns {{name: string, width: number, height: number} | null}
 */
export function parsePageSize(text) {
  const t = String(text).trim().toLowerCase();
  if (PAGE_SIZES[t]) return { name: t, width: PAGE_SIZES[t][0], height: PAGE_SIZES[t][1] };
  const m = /^(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*(mm|in|pt)?$/.exec(t);
  if (!m) return null;
  const k = m[3] === "mm" ? 72 / 25.4 : m[3] === "in" ? 72 : 1;
  return { name: t, width: Number(m[1]) * k, height: Number(m[2]) * k };
}

const sameSize = (a, b) => {
  const [aw, ah] = a.width <= a.height ? [a.width, a.height] : [a.height, a.width];
  const [bw, bh] = b.width <= b.height ? [b.width, b.height] : [b.height, b.width];
  return Math.abs(aw - bw) <= SIZE_TOLERANCE && Math.abs(ah - bh) <= SIZE_TOLERANCE;
};

/** Colour families, as the report counts them. */
const FAMILIES = ["rgb", "cmyk", "gray", "spot", "lab", "other"];
const emptyCounts = () => Object.fromEntries(FAMILIES.map((f) => [f, 0]));

/**
 * Audits one PDF.
 * @param {Uint8Array | ArrayBuffer} bytes
 * @param {{inflate: (zlibBytes: Uint8Array) => Uint8Array, maxPages?: number}} options
 */
export function auditPdf(bytes, { inflate, maxPages = Infinity } = {}) {
  if (typeof inflate !== "function") throw new TypeError("auditPdf needs an inflate function");
  const pdf = new PdfFile(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { inflate });
  const catalog = pdf.catalog;
  const encrypted = pdf.encrypted ? encryptionInfo(pdf) : null;

  const fonts = new Map(); // key -> font record
  const fontKeyOf = new WeakMap();
  let synthetic = 0;
  const images = { ...emptyCounts(), mask: 0, unknown: 0 };
  const vector = emptyCounts();
  let deviceColour = false;
  const rgbImagePages = new Set();
  const rgbVectorPages = new Set();
  const formFonts = new Map(); // form num -> Set of font keys it reaches
  const seenImages = new Set();
  const scannedContent = new Set();

  const keyOf = (ref, dict) => {
    if (ref instanceof Ref) return `r${ref.num}`;
    if (!fontKeyOf.has(dict)) fontKeyOf.set(dict, `d${++synthetic}`);
    return fontKeyOf.get(dict);
  };

  /** A colour space's family; `res` resolves names from a Resources /ColorSpace dict. */
  const family = (cs, res, depth = 0) => {
    cs = pdf.get(cs);
    if (depth > 8 || cs == null) return "other";
    if (cs instanceof Name) {
      switch (cs.name) {
        case "DeviceRGB": case "RGB": deviceColour = true; return "rgb";
        case "DeviceCMYK": case "CMYK": deviceColour = true; return "cmyk";
        case "DeviceGray": case "G": deviceColour = true; return "gray";
        case "Pattern": return null;
        default: {
          const named = pdf.val(pdf.val(res, "ColorSpace"), cs.name);
          return named == null ? "other" : family(named, res, depth + 1);
        }
      }
    }
    if (Array.isArray(cs) && cs.length) {
      const kind = nameOf(pdf.get(cs[0]));
      switch (kind) {
        case "ICCBased": {
          const n = pdf.val(pdf.get(cs[1]), "N");
          return n === 4 ? "cmyk" : n === 3 ? "rgb" : n === 1 ? "gray" : "other";
        }
        case "CalRGB": return "rgb";
        case "CalGray": return "gray";
        case "CalCMYK": return "cmyk";
        case "Lab": return "lab";
        case "Indexed": case "I": return family(cs[1], res, depth + 1);
        case "Separation": case "DeviceN": return "spot";
        case "Pattern": return cs.length > 1 ? family(cs[1], res, depth + 1) : null;
        case "DeviceRGB": case "DeviceCMYK": case "DeviceGray": return family(cs[0], res, depth + 1);
        default: return "other";
      }
    }
    return "other";
  };

  const countVector = (fam, page) => {
    if (!fam) return;
    vector[fam]++;
    if (fam === "rgb") rgbVectorPages.add(page);
  };

  const recordImage = (stream, ref, res, page) => {
    if (ref instanceof Ref) {
      if (seenImages.has(ref.num)) {
        if (rgbImagePages.has(`r${ref.num}`)) rgbImagePages.add(page);
        return;
      }
      seenImages.add(ref.num);
    }
    const d = stream instanceof Stream ? stream.dict : stream;
    if (pdf.val(d, "ImageMask") === true || pdf.val(d, "IM") === true) { images.mask++; return; }
    const cs = pdf.val(d, "ColorSpace") ?? pdf.val(d, "CS");
    if (cs == null) {
      // JPEG 2000 carries its own colour space.
      images.unknown++;
      return;
    }
    const fam = family(cs, res) ?? "other";
    images[fam]++;
    if (fam === "rgb") {
      rgbImagePages.add(page);
      if (ref instanceof Ref) rgbImagePages.add(`r${ref.num}`);
    }
  };

  const recordFont = (ref, page) => {
    const dict = pdf.get(ref);
    if (!(dict instanceof Dict)) return null;
    const key = keyOf(ref, dict);
    let f = fonts.get(key);
    if (!f) {
      f = describeFont(pdf, dict);
      f.pages = new Set();
      fonts.set(key, f);
      if (f.type === "Type3") {
        // A Type 3 font's glyphs are content streams with resources of their own.
        const t3res = pdf.val(dict, "Resources");
        const procs = pdf.val(dict, "CharProcs");
        if (procs instanceof Dict) {
          for (const k of procs.keys().slice(0, TYPE3_SAMPLE)) {
            const proc = pdf.get(procs.raw(k));
            if (!(proc instanceof Stream)) continue;
            const data = pdf.decode(proc);
            if (data && /(^|\s)BI(\s|$)/.test(latin1(data, 0, Math.min(data.length, 4096)))) f.bitmap = true;
          }
        }
        const xo = pdf.val(t3res, "XObject");
        if (xo instanceof Dict) for (const k of xo.keys()) if (isName(pdf.val(pdf.get(xo.raw(k)), "Subtype"), "Image")) f.bitmap = true;
      }
    }
    f.pages.add(page);
    return key;
  };

  /** Walks one resources dict and its content; returns the font keys it reaches. */
  const walk = (res, content, page, depth) => {
    const reached = new Set();
    if (depth > 24) return reached;
    res = pdf.get(res);
    const fontDict = pdf.val(res, "Font");
    if (fontDict instanceof Dict) {
      for (const k of fontDict.keys()) {
        const key = recordFont(fontDict.raw(k), page);
        if (key) reached.add(key);
      }
    }
    const xo = pdf.val(res, "XObject");
    if (xo instanceof Dict) {
      for (const k of xo.keys()) {
        const ref = xo.raw(k);
        const obj = pdf.get(ref);
        if (!(obj instanceof Stream)) continue;
        const sub = nameOf(pdf.val(obj, "Subtype"));
        if (sub === "Image") recordImage(obj, ref, res, page);
        else if (sub === "Form") for (const key of walkForm(obj, ref, page, depth + 1)) reached.add(key);
      }
    }
    const shadings = pdf.val(res, "Shading");
    if (shadings instanceof Dict) for (const k of shadings.keys()) countVector(family(pdf.val(pdf.get(shadings.raw(k)), "ColorSpace"), res), page);
    const patterns = pdf.val(res, "Pattern");
    if (patterns instanceof Dict) {
      for (const k of patterns.keys()) {
        const ref = patterns.raw(k);
        const p = pdf.get(ref);
        if (pdf.val(p, "PatternType") === 2) countVector(family(pdf.val(pdf.val(p, "Shading"), "ColorSpace"), res), page);
        else if (p instanceof Stream) for (const key of walkForm(p, ref, page, depth + 1)) reached.add(key);
      }
    }
    for (const c of content) scanContent(c, res, page);
    return reached;
  };

  const walkForm = (stream, ref, page, depth) => {
    const id = ref instanceof Ref ? ref.num : null;
    if (id !== null && formFonts.has(id)) {
      const keys = formFonts.get(id);
      for (const key of keys) fonts.get(key)?.pages.add(page);
      return keys;
    }
    if (id !== null) formFonts.set(id, new Set()); // a form that draws itself stops here
    const keys = walk(pdf.val(stream, "Resources"), [stream], page, depth);
    if (id !== null) formFonts.set(id, keys);
    return keys;
  };

  /** Colour operators in a content stream: rg/k/g and colour spaces set with cs, and inline pictures. */
  const scanContent = (stream, res, page) => {
    const parts = Array.isArray(stream) ? stream : [stream];
    for (const part of parts) {
      const s = pdf.get(part);
      if (!(s instanceof Stream)) continue;
      const id = part instanceof Ref ? part.num : null;
      if (id !== null) { if (scannedContent.has(id)) continue; scannedContent.add(id); }
      if (pdf.encrypted) continue; // encrypted content reads as noise
      let data;
      try { data = pdf.decode(s); } catch { data = null; }
      if (!data || data.length > MAX_CONTENT) continue;
      const lx = new Lexer(data, 0);
      let operands = [];
      for (;;) {
        let t;
        try { t = lx.next(); } catch { break; }
        if (t === undefined) break;
        if (!(t instanceof Op)) { operands.push(t); if (operands.length > 64) operands = operands.slice(-8); continue; }
        switch (t.op) {
          case "rg": case "RG": deviceColour = true; countVector("rgb", page); break;
          case "k": case "K": deviceColour = true; countVector("cmyk", page); break;
          case "g": case "G": deviceColour = true; countVector("gray", page); break;
          case "cs": case "CS": countVector(family(operands.at(-1), res), page); break;
          case "BI": {
            const map = new Map();
            for (;;) {
              const k = lx.next();
              if (k === undefined || (k instanceof Op && k.op === "ID")) break;
              if (k instanceof Name) map.set(k.name, lx.next());
            }
            const d = new Dict(map);
            recordImage(d, null, res, page);
            // Skip the picture's bytes to "EI" standing alone.
            let p = lx.pos + 1;
            const b = data;
            while (p + 2 < b.length && !((b[p] === 69 && b[p + 1] === 73) && (p === 0 || /\s/.test(String.fromCharCode(b[p - 1]))) && (p + 2 >= b.length || /\s/.test(String.fromCharCode(b[p + 2]))))) p++;
            lx.pos = p + 2;
            break;
          }
          default: break;
        }
        operands = [];
      }
    }
  };

  const allPages = pdf.pages();
  const pages = [];
  for (let i = 0; i < allPages.length && i < maxPages; i++) {
    const pg = allPages[i];
    const n = i + 1;
    pages.push({ page: n, ...pageBox(pdf, pg) });
    const contentsRef = pg.dict.raw("Contents");
    const contents = pdf.get(contentsRef);
    try {
      walk(pg.Resources, Array.isArray(contents) ? contents : contentsRef == null ? [] : [contentsRef], n, 0);
    } catch { /* a damaged page: what was read stands */ }
    // Annotations draw too: their normal appearance streams.
    const annots = pdf.val(pg.dict, "Annots");
    if (Array.isArray(annots)) {
      for (const a of annots) {
        const ap = pdf.val(pdf.get(a), "AP");
        const nRef = ap instanceof Dict ? ap.raw("N") : undefined;
        const normal = pdf.get(nRef);
        try {
          if (normal instanceof Stream) walkForm(normal, nRef, n, 1);
          else if (normal instanceof Dict) for (const k of normal.keys()) { const f = pdf.get(normal.raw(k)); if (f instanceof Stream) walkForm(f, normal.raw(k), n, 1); }
        } catch { /* skip a damaged appearance */ }
      }
    }
  }

  // Page sizes, grouped.
  const sizes = [];
  for (const p of pages) {
    const g = sizes.find((s) => sameSize(s, p));
    if (g) g.pages.push(p.page);
    else sizes.push({ name: sizeName(p.width, p.height), width: p.width, height: p.height, pages: [p.page] });
  }

  const fontList = [...fonts.values()].map((f) => ({ ...f, pages: [...f.pages].sort((a, b) => a - b) }))
    .sort((a, b) => (a.pages[0] ?? 0) - (b.pages[0] ?? 0) || a.name.localeCompare(b.name));

  const xmp = readXmp(pdf, catalog);
  const info = pdf.get(pdf.trailer.raw("Info"));
  const infoPdfx = info instanceof Dict && !pdf.encrypted ? textOf(pdf.get(info.raw("GTS_PDFXVersion"))) : null;
  const outputIntents = pdf.val(catalog, "OutputIntents");
  const intents = Array.isArray(outputIntents)
    ? outputIntents.map((o) => ({ subtype: nameOf(pdf.val(pdf.get(o), "S")), condition: textOf(pdf.val(pdf.get(o), "OutputConditionIdentifier")) }))
    : [];

  const pdfa = xmp.pdfa ? { claim: xmp.pdfa.claim, part: xmp.pdfa.part, conformance: xmp.pdfa.conformance } : null;
  const pdfx = xmp.pdfx ?? infoPdfx ?? null;
  const contradictions = [];
  if (pdfa) {
    if (encrypted) contradictions.push("encrypted");
    if (fontList.some((f) => !f.embedded)) contradictions.push("font-not-embedded");
    if (deviceColour && !intents.length) contradictions.push("device-colour-without-output-intent");
    if (pdfa.part === 1 && Number(pdf.headerVersion) > 1.4) contradictions.push("pdf-version-above-1.4");
  }

  const rgbPages = new Set([...rgbImagePages, ...rgbVectorPages].filter((p) => typeof p === "number"));
  return {
    version: versionOf(pdf, catalog),
    pages: allPages.length,
    pagesChecked: pages.length,
    repaired: pdf.repaired,
    revisions: pdf.revisions,
    encrypted,
    fonts: fontList,
    colour: {
      // Encrypted content streams read as noise: only pictures' and named colour spaces are counted.
      contentChecked: !pdf.encrypted,
      images,
      vector,
      rgbPages: [...rgbPages].sort((a, b) => a - b),
      model: colourModel(images, vector),
    },
    pageSizes: sizes,
    standards: {
      pdfa,
      pdfx,
      pdfua: xmp.pdfua,
      outputIntents: intents,
      contradictions,
    },
  };
}

function colourModel(images, vector) {
  const has = (f) => images[f] + vector[f] > 0;
  const rgb = has("rgb") || has("lab");
  const cmyk = has("cmyk") || has("spot");
  if (rgb && cmyk) return "mixed";
  if (rgb) return "rgb";
  if (cmyk) return "cmyk";
  if (has("gray")) return "gray";
  return "none";
}

const textOf = (v) => (v instanceof PdfString ? v.text() : v instanceof Name ? v.name : typeof v === "number" ? String(v) : null);

function versionOf(pdf, catalog) {
  const v = nameOf(pdf.val(catalog, "Version"));
  return v && Number(v) > Number(pdf.headerVersion) ? v : pdf.headerVersion;
}

function pageBox(pdf, pg) {
  const box = (b) => (Array.isArray(b) && b.length === 4 ? b.map((v) => num(pdf.get(v))) : null);
  const media = box(pg.MediaBox) ?? [0, 0, 612, 792];
  const crop = box(pg.CropBox);
  const norm = ([a, b, c, d]) => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  const m = norm(media);
  let [x0, y0, x1, y1] = m;
  if (crop) {
    const c = norm(crop);
    x0 = Math.max(x0, c[0]); y0 = Math.max(y0, c[1]); x1 = Math.min(x1, c[2]); y1 = Math.min(y1, c[3]);
    if (x1 <= x0 || y1 <= y0) [x0, y0, x1, y1] = m;
  }
  const unit = num(pdf.val(pg.dict, "UserUnit")) || 1;
  let width = (x1 - x0) * unit;
  let height = (y1 - y0) * unit;
  const rotate = ((num(pg.Rotate) % 360) + 360) % 360;
  if (rotate === 90 || rotate === 270) [width, height] = [height, width];
  return { width: round(width), height: round(height) };
}

/** What a font dict says about itself: type, embedding, subsetting. */
function describeFont(pdf, dict) {
  const type = nameOf(pdf.val(dict, "Subtype")) ?? "Unknown";
  let baseFont = nameOf(pdf.val(dict, "BaseFont"));
  let descriptor = pdf.val(dict, "FontDescriptor");
  let cidType = null;
  if (type === "Type0") {
    const desc = pdf.get((pdf.val(dict, "DescendantFonts") ?? [])[0]);
    cidType = nameOf(pdf.val(desc, "Subtype"));
    descriptor = pdf.val(desc, "FontDescriptor");
    baseFont ??= nameOf(pdf.val(desc, "BaseFont"));
  }
  if (type === "Type3") {
    baseFont ??= nameOf(pdf.val(dict, "Name"));
    return { name: baseFont ?? "(unnamed Type 3)", type, embedded: true, subset: false, file: null, standard14: false, bitmap: false };
  }
  let file = null;
  if (descriptor instanceof Dict) {
    if (descriptor.has("FontFile")) file = "Type1";
    else if (descriptor.has("FontFile2")) file = "TrueType";
    else if (descriptor.has("FontFile3")) file = nameOf(pdf.val(pdf.val(descriptor, "FontFile3"), "Subtype")) ?? "FontFile3";
  }
  const name = baseFont ?? "(unnamed)";
  const subset = /^[A-Z]{6}\+/.test(name);
  const plain = name.replace(/^[A-Z]{6}\+/, "");
  return {
    name,
    type: cidType ? `Type0/${cidType}` : type,
    embedded: file !== null,
    subset,
    file,
    standard14: file === null && STANDARD_14.has(plain),
  };
}

function encryptionInfo(pdf) {
  const enc = pdf.get(pdf.trailer.raw("Encrypt"));
  const p = num(pdf.val(enc, "P")) | 0;
  const r = num(pdf.val(enc, "R"));
  const bit = (n) => (p & (1 << (n - 1))) !== 0;
  return {
    filter: nameOf(pdf.val(enc, "Filter")),
    version: num(pdf.val(enc, "V")),
    revision: r,
    keyBits: num(pdf.val(enc, "Length")) || (num(pdf.val(enc, "V")) >= 5 ? 256 : 40),
    permissions: {
      print: bit(3),
      modify: bit(4),
      copy: bit(5),
      annotate: bit(6),
      fillForms: r >= 3 ? bit(9) : bit(6),
      assemble: r >= 3 ? bit(11) : bit(4),
      printHighQuality: r >= 3 ? bit(12) : bit(3),
    },
  };
}

/** The document's XMP packet: PDF/A, PDF/UA and PDF/X identification, as claimed. */
function readXmp(pdf, catalog) {
  const out = { pdfa: null, pdfua: null, pdfx: null };
  const md = pdf.val(catalog, "Metadata");
  if (!(md instanceof Stream) || pdf.encrypted && !isName(pdf.val(md, "Type"), "Metadata")) return out;
  let data;
  try { data = pdf.decode(md); } catch { return out; }
  if (!data) return out;
  const xml = new TextDecoder().decode(data);
  const field = (ns, fallbackPrefix, local) => {
    const prefixes = new Set([fallbackPrefix]);
    for (const m of xml.matchAll(/xmlns:([\w.-]+)\s*=\s*["']([^"']+)["']/g)) if (m[2] === ns) prefixes.add(m[1]);
    for (const p of prefixes) {
      const q = `${p}:${local}`.replace(/[.]/g, "\\.");
      const m = new RegExp(`${q}\\s*=\\s*["']([^"']*)["']`).exec(xml) ?? new RegExp(`<${q}>\\s*([^<]*?)\\s*</${q}>`).exec(xml);
      if (m) return m[1].trim();
    }
    return null;
  };
  const part = field("http://www.aiim.org/pdfa/ns/id/", "pdfaid", "part");
  if (part) {
    const conformance = field("http://www.aiim.org/pdfa/ns/id/", "pdfaid", "conformance");
    out.pdfa = { part: Number(part) || part, conformance: conformance ? conformance.toUpperCase() : null, claim: `PDF/A-${part}${conformance ? conformance.toLowerCase() : ""}` };
  }
  const ua = field("http://www.aiim.org/pdfua/ns/id/", "pdfuaid", "part");
  if (ua) out.pdfua = `PDF/UA-${ua}`;
  const x = field("http://www.npes.org/pdfx/ns/id/", "pdfxid", "GTS_PDFXVersion");
  if (x) out.pdfx = x;
  return out;
}

/** What a run requires; everything else is reported without failing. */
export const DEFAULT_POLICY = Object.freeze({
  requireEmbedded: false,
  noType3: false,
  noRgb: false,
  pageSize: null, // {name, width, height}
  sameSize: false,
  requirePdfa: false,
  noEncryption: false,
});

/** Every requirement on: what most submission portals ask. */
export const STRICT_POLICY = Object.freeze({ ...DEFAULT_POLICY, requireEmbedded: true, noType3: true, sameSize: true, noEncryption: true });

/**
 * Turns a report into checks, each pass, warn, fail or info, under a policy.
 * @returns {{checks: {id: string, status: string, message: string}[], pass: boolean}}
 */
export function evaluate(report, policy = DEFAULT_POLICY) {
  const checks = [];
  const add = (id, status, message, details) => checks.push({ id, status, message, ...(details ? { details } : {}) });
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  const missing = report.fonts.filter((f) => !f.embedded);
  if (!report.fonts.length) add("fonts-embedded", "info", "no fonts: the file has no text drawn with fonts (a scan or outlines)");
  else if (!missing.length) add("fonts-embedded", "pass", `all ${plural(report.fonts.length, "font")} embedded`);
  else {
    add("fonts-embedded", policy.requireEmbedded ? "fail" : "warn",
      `${plural(missing.length, "font")} not embedded: ${missing.map((f) => f.name).join(", ")}`,
      missing.map((f) => ({ font: f.name, pages: f.pages })));
  }

  const type3 = report.fonts.filter((f) => f.type === "Type3");
  if (type3.length) {
    const bitmap = type3.filter((f) => f.bitmap).length;
    add("type3", policy.noType3 ? "fail" : "warn",
      `${plural(type3.length, "Type 3 font")}${bitmap ? ` (${bitmap} with bitmap glyphs)` : ""}: they print and scale poorly and some portals refuse them`,
      type3.map((f) => ({ font: f.name, bitmap: !!f.bitmap, pages: f.pages })));
  } else if (report.fonts.length) add("type3", "pass", "no Type 3 fonts");

  const embedded = report.fonts.filter((f) => f.embedded && f.type !== "Type3");
  if (embedded.length) {
    const subset = embedded.filter((f) => f.subset).length;
    add("subset", "info", subset === embedded.length ? "every embedded font is a subset"
      : subset === 0 ? "every embedded font is embedded in full" : `${subset} of ${embedded.length} embedded fonts are subsets`);
  }

  const c = report.colour;
  const words = { rgb: "RGB", cmyk: "CMYK", mixed: "RGB and CMYK", gray: "greyscale only", none: "no colour found" };
  const rgbUse = c.images.rgb + c.vector.rgb + c.images.lab + c.vector.lab;
  add("colour", policy.noRgb && rgbUse ? "fail" : "info",
    `colour: ${words[c.model]}; pictures ${describeCounts(c.images)}; drawing ${c.contentChecked ? describeCounts(c.vector) : "not read (encrypted)"}`,
    rgbUse ? { rgbPages: c.rgbPages } : undefined);

  const sizes = report.pageSizes;
  const label = (s) => `${sizeLabel(s)} (${s.pages.length === 1 ? `page ${s.pages[0]}` : plural(s.pages.length, "page")})`;
  if (policy.pageSize) {
    const off = sizes.filter((s) => !sameSize(s, policy.pageSize));
    if (off.length) add("page-size", "fail", `pages not ${sizeLabel(policy.pageSize)}: ${off.map(label).join(", ")}`, off);
    else add("page-size", "pass", `every page is ${sizeLabel(policy.pageSize)}`);
  } else if (sizes.length > 1) {
    add("page-size", policy.sameSize ? "fail" : "warn", `mixed page sizes: ${sizes.map(label).join(", ")}`, sizes);
  } else if (sizes.length) add("page-size", "pass", `every page is ${sizeLabel(sizes[0])}`);

  const st = report.standards;
  if (st.pdfa) {
    const bad = st.contradictions;
    add("pdfa", bad.length ? "warn" : "info",
      `${st.pdfa.claim} claimed in the metadata (a claim, not a validation)${bad.length ? `; it cannot hold: ${bad.join(", ")}` : ""}`);
  } else add("pdfa", policy.requirePdfa ? "fail" : "info", "no PDF/A claim in the metadata");

  if (report.encrypted) {
    const p = report.encrypted.permissions;
    const denied = Object.entries(p).filter(([, v]) => !v).map(([k]) => k);
    add("encryption", policy.noEncryption ? "fail" : "warn",
      `encrypted (${report.encrypted.filter ?? "unknown"}, ${report.encrypted.keyBits}-bit)${denied.length ? `; not allowed: ${denied.join(", ")}` : ""}`);
  } else add("encryption", "pass", "not encrypted");

  return { checks, pass: !checks.some((k) => k.status === "fail") };
}

function describeCounts(counts) {
  const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
  return parts.length ? parts.join(", ") : "none";
}

export { PdfError };
