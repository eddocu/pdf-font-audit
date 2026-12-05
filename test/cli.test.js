import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanPdf, unembeddedPdf, mixedSizesPdf } from "./make-fixtures.js";

const BIN = fileURLToPath(new URL("../bin/pdf-font-audit.js", import.meta.url));
const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input });

const dir = mkdtempSync(path.join(tmpdir(), "pdf-font-audit-"));
const clean = path.join(dir, "clean.pdf");
const unembedded = path.join(dir, "unembedded.pdf");
const broken = path.join(dir, "broken.pdf");
writeFileSync(clean, cleanPdf());
writeFileSync(unembedded, unembeddedPdf());
writeFileSync(broken, "this is not a pdf");
mkdirSync(path.join(dir, "nested", "deeper"), { recursive: true });
writeFileSync(path.join(dir, "nested", "deeper", "x.PDF"), mixedSizesPdf());

test("no requirements: every check reported, exit 0", () => {
  const r = run([unembedded]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PASS/);
  assert.match(r.stdout, /WARN {2}1 font not embedded: Helvetica/);
});

test("--require-embedded fails a file with a font not embedded", () => {
  const r = run(["--require-embedded", unembedded, clean]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /unembedded\.pdf: FAIL/);
  assert.match(r.stdout, /clean\.pdf: PASS/);
});

test("--page-size and --strict", () => {
  assert.equal(run(["--page-size", "a4", clean]).status, 0);
  assert.equal(run(["--page-size", "letter", clean]).status, 1);
  assert.equal(run(["--strict", clean]).status, 0);
  assert.equal(run(["--strict", path.join(dir, "nested")]).status, 1);
});

test("exit 2 when a file cannot be read and none fails", () => {
  assert.equal(run([broken]).status, 2);
  const missing = run([path.join(dir, "missing.pdf")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /missing\.pdf: error: no such file or directory/);
  assert.equal(run(["--require-embedded", unembedded, broken]).status, 1);
});

test("bad usage exits 2", () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(["--page-size", "huge", clean]).status, 2);
  assert.equal(run(["--nope", clean]).status, 2);
});

test("--json gives one machine-readable report; stdin works", () => {
  const r = run(["--json", "--require-embedded", unembedded, clean, broken]);
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.tool, "pdf-font-audit");
  assert.deepEqual(report.summary, { files: 3, passed: 1, failed: 1, errors: 1 });
  assert.equal(report.policy.requireEmbedded, true);
  assert.equal(report.files[0].checks.find((c) => c.id === "fonts-embedded").status, "fail");
  assert.equal(report.files[1].audit.standards.pdfa.claim, "PDF/A-2b");
  const s = run(["--require-embedded", "-"], unembeddedPdf());
  assert.equal(s.status, 1);
});

test("-q prints only failures", () => {
  const r = run(["-q", "--require-embedded", unembedded, clean]);
  assert.doesNotMatch(r.stdout, /clean\.pdf/);
  assert.match(r.stdout, /unembedded\.pdf: FAIL/);
});
