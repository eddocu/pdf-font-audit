// Node entry point: read a PDF from a path or bytes and audit it with Node's zlib.
import { readFile } from "node:fs/promises";
import { constants, inflateRawSync, inflateSync } from "node:zlib";
import { auditPdf as audit, evaluate, parsePageSize, sizeName, DEFAULT_POLICY, STRICT_POLICY, PAGE_SIZES } from "./audit.js";

export { evaluate, parsePageSize, sizeName, DEFAULT_POLICY, STRICT_POLICY, PAGE_SIZES };

const OPTS = { finishFlush: constants.Z_SYNC_FLUSH };

/** zlib bytes in, bytes out; a truncated or headerless stream gives what it can. */
export function nodeInflate(bytes) {
  try {
    return inflateSync(bytes, OPTS);
  } catch {
    try {
      return inflateRawSync(bytes, OPTS);
    } catch {
      return new Uint8Array(0);
    }
  }
}

/**
 * Audit one PDF.
 * @param {string | Uint8Array | ArrayBuffer} input  a file path or the file's bytes
 * @param {{maxPages?: number}} [options]
 */
export async function auditPdf(input, options = {}) {
  const bytes = typeof input === "string" ? new Uint8Array(await readFile(input)) : new Uint8Array(input);
  return audit(bytes, { ...options, inflate: nodeInflate });
}
