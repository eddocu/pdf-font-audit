#!/usr/bin/env node
// pdf-font-audit: check PDFs for submission readiness: fonts, colour, page size, PDF/A claims, encryption.
import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { auditPdf, evaluate, parsePageSize, DEFAULT_POLICY, STRICT_POLICY } from "../src/index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const HELP = `pdf-font-audit ${version}
Check PDFs before you submit them: fonts not embedded, Type 3 fonts, subsets,
RGB vs CMYK colour, page sizes, PDF/A claims and encryption.

Usage: pdf-font-audit [options] <file.pdf | directory | ->...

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
  -h, --help              Show this help
  -v, --version           Print the version

Without requirements every check is reported and the run passes.
Directories are searched recursively for .pdf files; "-" reads one PDF from stdin.

Exit codes:
  0  every file meets the requirements
  1  at least one file breaks a requirement
  2  no file breaks one, but a file could not be read (or bad usage)
`;

function parseArgs(argv) {
  const o = { files: [], json: false, quiet: false, maxPages: Infinity, policy: { ...DEFAULT_POLICY } };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case "--json": o.json = true; break;
      case "--require-embedded": o.policy.requireEmbedded = true; break;
      case "--no-type3": o.policy.noType3 = true; break;
      case "--no-rgb": o.policy.noRgb = true; break;
      case "--same-size": o.policy.sameSize = true; break;
      case "--require-pdfa": o.policy.requirePdfa = true; break;
      case "--no-encryption": o.policy.noEncryption = true; break;
      case "--strict": Object.assign(o.policy, STRICT_POLICY, { pageSize: o.policy.pageSize, noRgb: o.policy.noRgb, requirePdfa: o.policy.requirePdfa }); break;
      case "--page-size": {
        const v = next();
        const size = parsePageSize(v);
        if (!size) throw new Error(`--page-size: unknown size "${v}"`);
        o.policy.pageSize = size;
        break;
      }
      case "--max-pages": {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1) throw new Error("--max-pages needs a positive whole number");
        o.maxPages = n;
        break;
      }
      case "-q": case "--quiet": o.quiet = true; break;
      case "-h": case "--help": o.help = true; break;
      case "-v": case "--version": o.version = true; break;
      case "--": o.files.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a.startsWith("-") && a !== "-") throw new Error(`unknown option ${a}`);
        o.files.push(a);
    }
  }
  return o;
}

async function expand(target) {
  if (target === "-") return ["-"];
  const s = await stat(target);
  if (!s.isDirectory()) return [target];
  const out = [];
  for (const e of await readdir(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (e.isDirectory()) out.push(...(await expand(p)));
    else if (/\.pdf$/i.test(e.name)) out.push(p);
  }
  return out.sort();
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks);
}

const MARK = { pass: "ok  ", info: "    ", warn: "WARN", fail: "FAIL" };

function printHuman(r, opts) {
  const name = r.file === "-" ? "<stdin>" : r.file;
  if (!r.ok) { process.stdout.write(`${name}: error: ${r.error}\n`); return; }
  if (opts.quiet && r.pass) return;
  const a = r.audit;
  process.stdout.write(`${name}: ${r.pass ? "PASS" : "FAIL"} (PDF ${a.version}, ${a.pages} page${a.pages === 1 ? "" : "s"}${a.repaired ? ", damaged xref repaired" : ""})\n`);
  for (const c of r.checks) process.stdout.write(`  ${MARK[c.status]}  ${c.message}\n`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`pdf-font-audit: ${e.message}\nTry --help.\n`);
    return 2;
  }
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.version) { process.stdout.write(`${version}\n`); return 0; }
  if (!opts.files.length) { process.stderr.write(HELP); return 2; }

  const reports = [];
  for (const target of opts.files) {
    let files;
    try {
      files = await expand(target);
    } catch (e) {
      reports.push({ file: target, ok: false, error: e.code === "ENOENT" ? "no such file or directory" : e.message });
      if (!opts.json) printHuman(reports.at(-1), opts);
      continue;
    }
    for (const file of files) {
      try {
        const input = file === "-" ? await readStdin() : file;
        const audit = await auditPdf(input, { maxPages: opts.maxPages });
        const { checks, pass } = evaluate(audit, opts.policy);
        reports.push({ file, ok: true, pass, checks, audit, error: null });
      } catch (e) {
        reports.push({ file, ok: false, error: e?.code === "not-pdf" ? "not a PDF file" : e?.message ?? String(e) });
      }
      if (!opts.json) printHuman(reports.at(-1), opts);
    }
  }

  const summary = {
    files: reports.length,
    passed: reports.filter((r) => r.ok && r.pass).length,
    failed: reports.filter((r) => r.ok && !r.pass).length,
    errors: reports.filter((r) => !r.ok).length,
  };
  if (opts.json) {
    const policy = { ...opts.policy, pageSize: opts.policy.pageSize?.name ?? null };
    process.stdout.write(JSON.stringify({ tool: "pdf-font-audit", version, policy, files: reports, summary }, null, 2) + "\n");
  } else if (reports.length > 1) {
    process.stdout.write(`\n${summary.files} files: ${summary.passed} passed, ${summary.failed} failed, ${summary.errors} could not be read\n`);
  }
  return summary.failed ? 1 : summary.errors ? 2 : 0;
}

process.stdout.on("error", (e) => { if (e.code === "EPIPE") process.exit(process.exitCode ?? 0); else throw e; });
process.exitCode = await main();
