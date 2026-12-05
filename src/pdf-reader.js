// A small PDF object reader: enough of the file format to walk pages, resources, fonts, images and metadata.
// No Node imports, no dependencies: the caller passes `inflate` (zlib bytes in, bytes out), so the same file
// runs in Node and in a browser. It reads classic xref tables, xref streams, object streams and incremental
// updates, and rebuilds the xref by scanning the file when the table is broken.

export class Name {
  constructor(name) { this.name = name; }
}
export class PdfString {
  constructor(bytes, hex = false) { this.bytes = bytes; this.hex = hex; }
  /** The string as text: UTF-16BE with a BOM, UTF-8 with a BOM, otherwise PDFDocEncoding (latin1 is close enough). */
  text() {
    const b = this.bytes;
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      let s = "";
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
      return s;
    }
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
    let s = "";
    for (const c of b) s += String.fromCharCode(c);
    return s;
  }
}
export class Ref {
  constructor(num, gen) { this.num = num; this.gen = gen; }
  get key() { return `${this.num} ${this.gen}`; }
}
export class Dict {
  constructor(map = new Map()) { this.map = map; }
  has(key) { return this.map.has(key); }
  raw(key) { return this.map.get(key); }
  keys() { return [...this.map.keys()]; }
}
export class Stream {
  /** `start` and `end` are the raw (still encoded) data's offsets in the file. */
  constructor(dict, bytes, start, end) { this.dict = dict; this.bytes = bytes; this.start = start; this.end = end; }
  get raw() { return this.bytes.subarray(this.start, this.end); }
}
/** An operator in a content stream (`Tf`, `rg`, `BI`...). */
export class Op {
  constructor(op) { this.op = op; }
}

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of "()<>[]{}/%") DELIM[c.charCodeAt(0)] = 1;
const isDigit = (c) => c >= 48 && c <= 57;

export const isName = (v, name) => v instanceof Name && (name === undefined || v.name === name);
export const nameOf = (v) => (v instanceof Name ? v.name : null);

/** Tokens and objects from bytes, starting at `pos`. */
export class Lexer {
  constructor(bytes, pos = 0) { this.b = bytes; this.pos = pos; }

  skipSpace() {
    const b = this.b;
    for (;;) {
      while (this.pos < b.length && WS[b[this.pos]]) this.pos++;
      if (b[this.pos] !== 37) return; // %
      while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
    }
  }

  /** The next object, or an Op for a bare keyword; undefined at the end. `>>` and `]` come back as Ops. */
  next() {
    this.skipSpace();
    const b = this.b;
    if (this.pos >= b.length) return undefined;
    const c = b[this.pos];
    if (c === 47) return this.name();
    if (c === 40) return this.literal();
    if (c === 60) {
      if (b[this.pos + 1] === 60) { this.pos += 2; return this.dict(); }
      return this.hex();
    }
    if (c === 91) { this.pos++; return this.array(); }
    if (c === 62 && b[this.pos + 1] === 62) { this.pos += 2; return new Op(">>"); }
    if (c === 93) { this.pos++; return new Op("]"); }
    if (c === 123 || c === 125) { this.pos++; return new Op(String.fromCharCode(c)); }
    if (isDigit(c) || c === 43 || c === 45 || c === 46) return this.number();
    let s = "";
    while (this.pos < b.length && !WS[b[this.pos]] && !DELIM[b[this.pos]]) s += String.fromCharCode(b[this.pos++]);
    if (!s) { this.pos++; return new Op(String.fromCharCode(c)); }
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null") return null;
    return new Op(s);
  }

  number() {
    const b = this.b;
    let s = "";
    while (this.pos < b.length && (isDigit(b[this.pos]) || b[this.pos] === 43 || b[this.pos] === 45 || b[this.pos] === 46)) {
      s += String.fromCharCode(b[this.pos++]);
    }
    const n = Number(s.replace(/^([+-]?)-+/, "$1").replace(/(\..*)\./g, "$1"));
    return Number.isFinite(n) ? n : 0;
  }

  name() {
    const b = this.b;
    this.pos++;
    let s = "";
    while (this.pos < b.length && !WS[b[this.pos]] && !DELIM[b[this.pos]]) {
      if (b[this.pos] === 35 && this.pos + 2 < b.length) {
        const h = String.fromCharCode(b[this.pos + 1], b[this.pos + 2]);
        if (/^[0-9a-f]{2}$/i.test(h)) { s += String.fromCharCode(parseInt(h, 16)); this.pos += 3; continue; }
      }
      s += String.fromCharCode(b[this.pos++]);
    }
    return new Name(s);
  }

  literal() {
    const b = this.b;
    this.pos++;
    const out = [];
    let depth = 1;
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 92) {
        const e = b[this.pos++];
        if (e === 110) out.push(10);
        else if (e === 114) out.push(13);
        else if (e === 116) out.push(9);
        else if (e === 98) out.push(8);
        else if (e === 102) out.push(12);
        else if (e === 13) { if (b[this.pos] === 10) this.pos++; }
        else if (e === 10) { /* line continuation */ }
        else if (e >= 48 && e <= 55) {
          let v = e - 48;
          for (let k = 0; k < 2 && b[this.pos] >= 48 && b[this.pos] <= 55; k++) v = v * 8 + (b[this.pos++] - 48);
          out.push(v & 255);
        } else out.push(e);
        continue;
      }
      if (c === 40) depth++;
      else if (c === 41 && --depth === 0) break;
      out.push(c);
    }
    return new PdfString(Uint8Array.from(out));
  }

  hex() {
    const b = this.b;
    this.pos++;
    const out = [];
    let hi = -1;
    while (this.pos < b.length && b[this.pos] !== 62) {
      const c = b[this.pos++];
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
      if (v < 0) continue;
      if (hi < 0) hi = v;
      else { out.push((hi << 4) | v); hi = -1; }
    }
    if (hi >= 0) out.push(hi << 4);
    this.pos++;
    return new PdfString(Uint8Array.from(out), true);
  }

  array() {
    const out = [];
    for (;;) {
      const v = this.next();
      if (v === undefined || (v instanceof Op && v.op === "]")) return out;
      if (v instanceof Op && v.op === "R" && out.length >= 2) {
        const gen = out.pop();
        const num = out.pop();
        out.push(new Ref(num, gen));
        continue;
      }
      if (v instanceof Op && v.op === ">>") return out;
      out.push(v);
    }
  }

  dict() {
    const map = new Map();
    for (;;) {
      const k = this.next();
      if (k === undefined || (k instanceof Op && k.op === ">>")) return new Dict(map);
      if (!(k instanceof Name)) continue;
      let v = this.next();
      if (v instanceof Op && v.op === ">>") { map.set(k.name, null); return new Dict(map); }
      // `n g R`: look ahead for the R after two numbers.
      if (typeof v === "number" && Number.isInteger(v)) {
        const save = this.pos;
        const g = this.next();
        if (typeof g === "number") {
          const r = this.next();
          if (r instanceof Op && r.op === "R") v = new Ref(v, g);
          else this.pos = save;
        } else this.pos = save;
      }
      map.set(k.name, v instanceof Op ? null : v);
    }
  }
}

const latin1 = (bytes, from = 0, to = bytes.length) => {
  let s = "";
  for (let i = from; i < to; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, to)));
  return s;
};

/** Where `needle` (ASCII) last occurs in bytes before `before`, or -1. */
function lastIndexOf(bytes, needle, before = bytes.length) {
  const n = needle.length;
  outer: for (let i = Math.min(before, bytes.length) - n; i >= 0; i--) {
    for (let j = 0; j < n; j++) if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

function indexOf(bytes, needle, from = 0) {
  const n = needle.length;
  const first = needle.charCodeAt(0);
  outer: for (let i = from; i + n <= bytes.length; i++) {
    if (bytes[i] !== first) continue;
    for (let j = 1; j < n; j++) if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

export class PdfError extends Error {
  constructor(code, message) { super(message ?? code); this.code = code; this.name = "PdfError"; }
}

/** Decoded size limit for one stream (bytes): content streams and XMP, never pictures. */
const MAX_DECODED = 256 * 1024 * 1024;

export class PdfFile {
  /**
   * @param {Uint8Array} bytes
   * @param {{inflate: (zlibBytes: Uint8Array) => Uint8Array}} io
   */
  constructor(bytes, { inflate }) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    this.bytes = bytes;
    this.inflate = inflate;
    this.xref = new Map(); // num -> {type: 1, offset, gen} | {type: 2, stm, index}
    this.cache = new Map();
    this.objStms = new Map();
    this.trailer = new Dict();
    this.revisions = 0;
    this.repaired = false;
    const head = latin1(bytes, 0, Math.min(1024, bytes.length));
    const m = /%PDF-(\d\.\d)/.exec(head);
    if (!m) throw new PdfError("not-pdf", "not a PDF file");
    this.headerVersion = m[1];
    try {
      this.readXref();
      if (!this.trailer.has("Root") || !(this.get(this.trailer.raw("Root")) instanceof Dict)) throw new Error("no root");
    } catch {
      this.rebuildXref();
    }
    if (!(this.get(this.trailer.raw("Root")) instanceof Dict)) throw new PdfError("damaged", "no document catalog");
  }

  get encrypted() { return this.trailer.has("Encrypt") && this.trailer.raw("Encrypt") !== null; }

  readXref() {
    const b = this.bytes;
    const at = lastIndexOf(b, "startxref", b.length);
    if (at < 0) throw new Error("no startxref");
    const lx = new Lexer(b, at + 9);
    let offset = lx.next();
    const seen = new Set();
    let first = true;
    while (typeof offset === "number" && !seen.has(offset)) {
      seen.add(offset);
      this.revisions++;
      const trailer = this.readXrefAt(offset);
      if (first) { this.trailer = trailer; first = false; }
      // A hybrid file's xref stream (newer than the table it sits beside).
      const stm = trailer.raw("XRefStm");
      if (typeof stm === "number" && !seen.has(stm)) { seen.add(stm); try { this.readXrefAt(stm); } catch { /* the table still stands */ } }
      offset = trailer.raw("Prev");
    }
  }

  /** Reads the xref section at `offset` (entries already known from a newer section win); returns its trailer. */
  readXrefAt(offset) {
    const b = this.bytes;
    const lx = new Lexer(b, offset);
    lx.skipSpace();
    if (latin1(b, lx.pos, lx.pos + 4) === "xref") {
      lx.pos += 4;
      for (;;) {
        const startTok = lx.next();
        if (startTok instanceof Op && startTok.op === "trailer") break;
        const count = lx.next();
        if (typeof startTok !== "number" || typeof count !== "number") throw new Error("bad xref");
        lx.skipSpace();
        for (let i = 0; i < count; i++) {
          const line = latin1(b, lx.pos, lx.pos + 20);
          const m = /^(\d{1,10})\s+(\d{1,5})\s+([nf])/.exec(line);
          if (!m) throw new Error("bad xref entry");
          const num = startTok + i;
          if (!this.xref.has(num) && m[3] === "n") this.xref.set(num, { type: 1, offset: Number(m[1]), gen: Number(m[2]) });
          else if (!this.xref.has(num)) this.xref.set(num, { type: 0 });
          lx.pos += m[0].length;
          lx.skipSpace();
        }
      }
      const trailer = lx.next();
      if (!(trailer instanceof Dict)) throw new Error("bad trailer");
      return trailer;
    }
    // An xref stream.
    const obj = this.parseObjectAt(offset);
    if (!(obj instanceof Stream) || !isName(obj.dict.raw("Type"), "XRef")) throw new Error("bad xref stream");
    const data = this.decode(obj);
    const w = this.get(obj.dict.raw("W")).map((v) => this.get(v));
    const size = this.get(obj.dict.raw("Size"));
    const index = this.get(obj.dict.raw("Index")) ?? [0, size];
    const rowLen = w[0] + w[1] + w[2];
    let p = 0;
    const field = (n, dflt) => {
      if (!n) return dflt;
      let v = 0;
      for (let k = 0; k < n; k++) v = v * 256 + data[p++];
      return v;
    };
    for (let s = 0; s + 1 < index.length; s += 2) {
      const start = this.get(index[s]);
      const count = this.get(index[s + 1]);
      for (let i = 0; i < count && p + rowLen <= data.length; i++) {
        const type = field(w[0], 1);
        const f2 = field(w[1], 0);
        const f3 = field(w[2], 0);
        const num = start + i;
        if (this.xref.has(num)) continue;
        if (type === 1) this.xref.set(num, { type: 1, offset: f2, gen: f3 });
        else if (type === 2) this.xref.set(num, { type: 2, stm: f2, index: f3 });
        else this.xref.set(num, { type: 0 });
      }
    }
    return obj.dict;
  }

  /** The xref from the objects themselves: every `n g obj`, the last one of a number winning, and the last trailer. */
  rebuildXref() {
    this.repaired = true;
    this.xref = new Map();
    this.cache = new Map();
    this.objStms = new Map();
    const s = latin1(this.bytes);
    const re = /(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
    let m;
    const xrefStreams = [];
    while ((m = re.exec(s))) {
      const at = m.index;
      this.xref.set(Number(m[1]), { type: 1, offset: at, gen: Number(m[2]) });
      if (/\/Type\s*\/XRef\b/.test(s.slice(at, at + 400))) xrefStreams.push(at);
    }
    let trailer = null;
    for (let at = s.lastIndexOf("trailer"); at >= 0 && !trailer; at = s.lastIndexOf("trailer", at - 1)) {
      try {
        const t = new Lexer(this.bytes, at + 7).next();
        if (t instanceof Dict && t.has("Root")) trailer = t;
      } catch { /* keep looking */ }
    }
    for (const at of xrefStreams.reverse()) {
      if (trailer) break;
      try {
        const o = this.parseObjectAt(at);
        if (o instanceof Stream && o.dict.has("Root")) trailer = o.dict;
      } catch { /* next */ }
    }
    // Objects packed in object streams.
    for (const [num, e] of [...this.xref]) {
      if (e.type !== 1) continue;
      let o;
      try { o = this.parseObjectAt(e.offset); } catch { continue; }
      if (o instanceof Stream && isName(o.dict.raw("Type"), "ObjStm")) {
        try {
          const { nums } = this.objStm(num, o);
          nums.forEach((n, index) => { if (!this.xref.has(n)) this.xref.set(n, { type: 2, stm: num, index }); });
        } catch { /* skip */ }
      }
    }
    if (!trailer) {
      // No trailer: find a catalog.
      for (const [num] of this.xref) {
        const o = this.get(new Ref(num, 0));
        if (o instanceof Dict && isName(o.raw("Type"), "Catalog")) { trailer = new Dict(new Map([["Root", new Ref(num, 0)]])); break; }
      }
    }
    if (!trailer) throw new PdfError("damaged", "no trailer or catalog found");
    this.trailer = trailer;
    this.revisions = Math.max(1, (s.match(/%%EOF/g) ?? []).length);
  }

  parseObjectAt(offset) {
    const lx = new Lexer(this.bytes, offset);
    const num = lx.next();
    const gen = lx.next();
    const kw = lx.next();
    if (typeof num !== "number" || typeof gen !== "number" || !(kw instanceof Op) || kw.op !== "obj") throw new Error(`no object at ${offset}`);
    const value = lx.next();
    if (!(value instanceof Dict)) return value instanceof Op ? null : value;
    const save = lx.pos;
    const kw2 = lx.next();
    if (!(kw2 instanceof Op) || kw2.op !== "stream") { lx.pos = save; return value; }
    let start = lx.pos;
    if (this.bytes[start] === 13) start++;
    if (this.bytes[start] === 10) start++;
    let len = value.raw("Length");
    if (len instanceof Ref) {
      try { len = this.get(len); } catch { len = null; }
    }
    let end = typeof len === "number" ? start + len : -1;
    const tail = end >= 0 ? latin1(this.bytes, end, Math.min(end + 32, this.bytes.length)) : "";
    if (end < 0 || end > this.bytes.length || !/^\s*endstream/.test(tail)) {
      const e = indexOf(this.bytes, "endstream", start);
      end = e < 0 ? this.bytes.length : e;
      while (end > start && (this.bytes[end - 1] === 10 || this.bytes[end - 1] === 13)) end--;
    }
    return new Stream(value, this.bytes, start, end);
  }

  /** The object a value stands for: a Ref is looked up, anything else comes back as it is. */
  get(v) {
    if (!(v instanceof Ref)) return v;
    if (this.cache.has(v.num)) return this.cache.get(v.num);
    this.cache.set(v.num, null); // a reference cycle reads as null
    let out = null;
    const e = this.xref.get(v.num);
    try {
      if (e?.type === 1) out = this.parseObjectAt(e.offset);
      else if (e?.type === 2) {
        const { values } = this.objStm(e.stm);
        out = values[e.index] ?? null;
      }
    } catch {
      out = null;
    }
    this.cache.set(v.num, out);
    return out;
  }

  /** A dictionary value, resolved. */
  val(dict, key) {
    if (dict instanceof Stream) dict = dict.dict;
    if (!(dict instanceof Dict)) return undefined;
    return this.get(dict.raw(key));
  }

  objStm(num, stream) {
    if (this.objStms.has(num)) return this.objStms.get(num);
    stream ??= this.get(new Ref(num, 0));
    const res = { nums: [], values: [] };
    this.objStms.set(num, res);
    if (!(stream instanceof Stream)) return res;
    const data = this.decode(stream);
    const n = this.val(stream, "N") ?? 0;
    const first = this.val(stream, "First") ?? 0;
    const lx = new Lexer(data, 0);
    const offsets = [];
    for (let i = 0; i < n; i++) {
      const objNum = lx.next();
      const off = lx.next();
      if (typeof objNum !== "number" || typeof off !== "number") break;
      res.nums.push(objNum);
      offsets.push(off);
    }
    for (const off of offsets) {
      const olx = new Lexer(data, first + off);
      const v = olx.next();
      res.values.push(v instanceof Op ? null : v);
    }
    return res;
  }

  /** The catalog. */
  get catalog() { return this.get(this.trailer.raw("Root")); }

  /** A stream's data with its filters undone; null for a filter this reader does not decode (pictures). */
  decode(stream) {
    let data = stream.raw;
    let filters = this.get(stream.dict.raw("Filter"));
    let parms = this.get(stream.dict.raw("DecodeParms") ?? stream.dict.raw("DP"));
    if (!filters) return data;
    if (!Array.isArray(filters)) { filters = [filters]; parms = [parms]; }
    if (!Array.isArray(parms)) parms = [parms];
    for (let i = 0; i < filters.length; i++) {
      const f = nameOf(this.get(filters[i]));
      const p = this.get(parms[i]);
      if (f === "FlateDecode" || f === "Fl") data = predict(this.inflate(data), p, this);
      else if (f === "ASCIIHexDecode" || f === "AHx") data = asciiHex(data);
      else if (f === "ASCII85Decode" || f === "A85") data = ascii85(data);
      else if (f === "RunLengthDecode" || f === "RL") data = runLength(data);
      else return null;
      if (data.length > MAX_DECODED) return null;
    }
    return data;
  }

  /** Every page in order: its dict, ref and inherited attributes. */
  pages() {
    const out = [];
    const seen = new Set();
    const walk = (ref, inherited, depth) => {
      const node = this.get(ref);
      if (!(node instanceof Dict) || depth > 64) return;
      if (ref instanceof Ref) {
        if (seen.has(ref.num)) return;
        seen.add(ref.num);
      }
      const inh = { ...inherited };
      for (const k of ["Resources", "MediaBox", "CropBox", "Rotate"]) if (node.has(k)) inh[k] = this.get(node.raw(k));
      const kids = this.get(node.raw("Kids"));
      if (Array.isArray(kids) && !isName(this.get(node.raw("Type")), "Page")) {
        for (const kid of kids) walk(kid, inh, depth + 1);
      } else {
        out.push({ ref, dict: node, ...inh });
      }
    };
    walk(this.catalog?.raw("Pages"), {}, 0);
    return out;
  }
}

function asciiHex(data) {
  const out = [];
  let hi = -1;
  for (const c of data) {
    if (c === 62) break;
    const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (v < 0) continue;
    if (hi < 0) hi = v;
    else { out.push((hi << 4) | v); hi = -1; }
  }
  if (hi >= 0) out.push(hi << 4);
  return Uint8Array.from(out);
}

function ascii85(data) {
  const out = [];
  let group = [];
  let i = 0;
  if (data[0] === 60 && data[1] === 126) i = 2;
  for (; i < data.length; i++) {
    const c = data[i];
    if (c === 126) break;
    if (WS[c]) continue;
    if (c === 122 && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    if (c < 33 || c > 117) continue;
    group.push(c - 33);
    if (group.length === 5) {
      let v = 0;
      for (const d of group) v = v * 85 + d;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length > 1) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const d of group) v = v * 85 + d;
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n - 1));
  }
  return Uint8Array.from(out);
}

function runLength(data) {
  const out = [];
  for (let i = 0; i < data.length;) {
    const n = data[i++];
    if (n === 128) break;
    if (n < 128) { for (let k = 0; k <= n && i < data.length; k++) out.push(data[i++]); }
    else { const v = data[i++]; for (let k = 0; k < 257 - n; k++) out.push(v); }
  }
  return Uint8Array.from(out);
}

/** PNG and TIFF predictors after Flate. */
function predict(data, parms, pdf) {
  if (!(parms instanceof Dict)) return data;
  const predictor = pdf.get(parms.raw("Predictor")) ?? 1;
  if (predictor < 2) return data;
  const colors = pdf.get(parms.raw("Colors")) ?? 1;
  const bpc = pdf.get(parms.raw("BitsPerComponent")) ?? 8;
  const columns = pdf.get(parms.raw("Columns")) ?? 1;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  if (predictor === 2) {
    if (bpc !== 8) return data;
    const out = data.slice();
    for (let r = 0; r + rowLen <= out.length; r += rowLen) for (let i = bpp; i < rowLen; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 255;
    return out;
  }
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLen + 1)];
    const src = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const row = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (type === 1) v += a;
      else if (type === 2) v += b;
      else if (type === 3) v += (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[i] = v & 255;
    }
    prev = row;
  }
  return out;
}

export { latin1 };
