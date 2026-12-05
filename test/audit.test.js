import { test } from "node:test";
import assert from "node:assert/strict";
import { auditPdf, evaluate, parsePageSize, sizeName, STRICT_POLICY, DEFAULT_POLICY } from "../src/index.js";
import * as F from "./make-fixtures.js";

const check = (report, id, policy = DEFAULT_POLICY) => evaluate(report, policy).checks.find((c) => c.id === id);

test("a clean file: embedded subset font, CMYK, A4, PDF/A-2b claimed", async () => {
  const r = await auditPdf(F.cleanPdf());
  assert.equal(r.pages, 2);
  assert.deepEqual(r.fonts.map((f) => [f.name, f.type, f.embedded, f.subset, f.file]), [["ABCDEF+Inter", "TrueType", true, true, "TrueType"]]);
  assert.deepEqual(r.fonts[0].pages, [1, 2]);
  assert.equal(r.colour.model, "cmyk");
  assert.equal(r.pageSizes.length, 1);
  assert.equal(r.pageSizes[0].name, "a4");
  assert.equal(r.standards.pdfa.claim, "PDF/A-2b");
  assert.deepEqual(r.standards.contradictions, []);
  assert.equal(r.encrypted, null);
  assert.equal(evaluate(r, STRICT_POLICY).pass, true);
});

test("a font not embedded: a warning by default, a failure with --require-embedded", async () => {
  const r = await auditPdf(F.unembeddedPdf());
  const helv = r.fonts.find((f) => f.name === "Helvetica");
  assert.equal(helv.embedded, false);
  assert.equal(helv.standard14, true);
  assert.equal(check(r, "fonts-embedded").status, "warn");
  assert.equal(evaluate(r).pass, true);
  assert.equal(check(r, "fonts-embedded", { ...DEFAULT_POLICY, requireEmbedded: true }).status, "fail");
  assert.equal(r.pageSizes[0].name, "letter");
  assert.equal(r.colour.model, "rgb");
  assert.deepEqual(r.colour.rgbPages, [1]);
});

test("Type 3 fonts, bitmap glyphs told apart from drawn ones", async () => {
  const r = await auditPdf(F.type3Pdf());
  const byName = Object.fromEntries(r.fonts.map((f) => [f.name, f]));
  assert.equal(byName.T3Bitmap.type, "Type3");
  assert.equal(byName.T3Bitmap.bitmap, true);
  assert.equal(byName.T3Drawn.bitmap, false);
  assert.equal(check(r, "type3").status, "warn");
  assert.equal(check(r, "type3", { ...DEFAULT_POLICY, noType3: true }).status, "fail");
});

test("pictures are sorted by colour space, ICC profiles by their component count", async () => {
  const r = await auditPdf(F.imagesPdf());
  assert.equal(r.colour.images.rgb, 1);
  assert.equal(r.colour.images.cmyk, 1);
  assert.equal(r.colour.images.gray, 1);
  assert.equal(r.colour.model, "mixed");
  assert.equal(check(r, "colour", { ...DEFAULT_POLICY, noRgb: true }).status, "fail");
});

test("page sizes: mixed sizes warn; --page-size fails pages of another size; landscape counts", async () => {
  const r = await auditPdf(F.mixedSizesPdf());
  assert.deepEqual(r.pageSizes.map((s) => [s.name, s.pages]), [["letter", [1]], ["a4", [2, 3]]]);
  assert.equal(check(r, "page-size").status, "warn");
  assert.equal(check(r, "page-size", { ...DEFAULT_POLICY, sameSize: true }).status, "fail");
  const a4 = check(r, "page-size", { ...DEFAULT_POLICY, pageSize: parsePageSize("a4") });
  assert.equal(a4.status, "fail");
  assert.match(a4.message, /US Letter \(page 1\)/);
  const clean = await auditPdf(F.cleanPdf());
  assert.equal(check(clean, "page-size", { ...DEFAULT_POLICY, pageSize: parsePageSize("210x297mm") }).status, "pass");
});

test("encryption: the handler and what it forbids", async () => {
  const r = await auditPdf(F.encryptedPdf());
  assert.equal(r.encrypted.filter, "Standard");
  assert.equal(r.encrypted.keyBits, 128);
  assert.equal(r.encrypted.permissions.print, false);
  assert.equal(r.encrypted.permissions.copy, false);
  assert.equal(r.colour.contentChecked, false);
  assert.equal(check(r, "encryption").status, "warn");
  assert.equal(check(r, "encryption", STRICT_POLICY).status, "fail");
});

test("a PDF/A claim is reported as a claim, and what contradicts it is named", async () => {
  const r = await auditPdf(F.falsePdfaPdf());
  assert.equal(r.standards.pdfa.claim, "PDF/A-1b");
  assert.deepEqual(r.standards.contradictions, ["font-not-embedded", "device-colour-without-output-intent"]);
  const c = check(r, "pdfa");
  assert.equal(c.status, "warn");
  assert.match(c.message, /a claim, not a validation/);
  const none = await auditPdf(F.unembeddedPdf());
  assert.equal(check(none, "pdfa", { ...DEFAULT_POLICY, requirePdfa: true }).status, "fail");
});

test("CID fonts are read through their descendant font", async () => {
  const r = await auditPdf(F.cidPdf());
  const cid = r.fonts.find((f) => f.name === "QWERTY+NotoSansJP");
  assert.equal(cid.type, "Type0/CIDFontType2");
  assert.equal(cid.embedded, true);
  assert.equal(cid.subset, true);
  const arial = r.fonts.find((f) => f.name === "Arial,Bold");
  assert.equal(arial.embedded, false);
  assert.equal(arial.standard14, false);
});

test("object streams, xref streams with predictors and incremental updates: the newest page wins", async () => {
  const r = await auditPdf(F.objectStreamPdf());
  assert.equal(r.version, "1.5");
  assert.equal(r.revisions, 2);
  assert.equal(r.repaired, false);
  assert.equal(r.pageSizes[0].name, "letter");
  assert.deepEqual(r.fonts.map((f) => [f.name, f.embedded]), [["Times-Roman", false]]);
});

test("a broken xref is rebuilt from the objects", async () => {
  const r = await auditPdf(F.brokenXrefPdf());
  assert.equal(r.repaired, true);
  assert.equal(r.pages, 2);
  assert.equal(r.fonts.length, 1);
});

test("not a PDF", async () => {
  await assert.rejects(auditPdf(Buffer.from("hello")), /not a PDF/);
});

test("size names and parsing", () => {
  assert.equal(sizeName(595, 842), "a4");
  assert.equal(sizeName(792, 612), "letter");
  assert.equal(sizeName(500, 500), null);
  assert.deepEqual(parsePageSize("8.5x11in"), { name: "8.5x11in", width: 612, height: 792 });
  assert.equal(parsePageSize("nope"), null);
});
