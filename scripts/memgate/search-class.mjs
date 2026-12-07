// q1024-memgate: how the rig reads a mounted memory_search answer (copied beside the rig as memgate-search-class.mjs). Pure functions, witnessed by search-class-selfcheck.mjs.
// A SUCCESSFUL answer must be a JSON object with a hits array; anything else is INVALID_RESPONSE and proves nothing (Astra 9c0d3f2e2f: a malformed reply became zero hits).
import { createHash } from "node:crypto";
export const asJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
/** body, hits and `invalid` (a non-error answer without a hits array) of one memory_search reply */
export function searchView(text, isError) {
  const body = asJson(text);
  const hits = Array.isArray(body?.hits) ? body.hits : [];
  return { body, hits, invalid: !isError && !Array.isArray(body?.hits) };
}
/** the error code of a recall row: the refusal class, INVALID_RESPONSE for a malformed success, else null */
export function recallError(r, classify) {
  const v = searchView(r.text, r.isError);
  return r.isError ? classify(r) : (v.invalid ? "INVALID_RESPONSE" : null);
}
/** retained evidence carries a refusal CODE only (the allowlisted MEMORY_NOT_ACTIVE, else UNCODED_REFUSAL), never raw reply text (Astra d122ebfebe: raw paused-search errors escaped into evidence) */
export const refusalCode = (text) => (asJson(text)?.error === "MEMORY_NOT_ACTIVE" ? "MEMORY_NOT_ACTIVE" : "UNCODED_REFUSAL");  // an allowlist of the product's own paused code: any other reply-derived string, even upper-case, is dropped
/** one search while memory is paused: the product's exact refusal code MEMORY_NOT_ACTIVE, or a VALID empty answer. Any record in the answer is a leak. */
export function pausedRow(r, token, classify) {
  const v = searchView(r.text, r.isError);
  const error = r.isError ? (asJson(r.text)?.error === "MEMORY_NOT_ACTIVE" ? "PAUSED_REFUSAL" : classify(r)) : (v.invalid ? "INVALID_RESPONSE" : null);
  return { hit: v.hits.length > 0 || JSON.stringify(v.hits).includes(token), error, head: r.isError ? refusalCode(r.text) : null };
}

/** a refusal in retained evidence is an 8-char hash and a length only (never reply text); one function for every refusal the rig keeps (Opus 8eab1e3dd8: rig.ts:341 kept 120 chars of raw text) */
export const refusalId = (text) => `${createHash("sha256").update(String(text).replace(/\s+/g, " ")).digest("hex").slice(0, 8)}/${String(text).length}`;
/** the fixture-save refusal field the rig merges into result.json.mutate: {<name>Refusal: id} for a refusal, {} for a save that went through */
export const mutRefusal = (name, r) => (r.isError ? { [`${name}Refusal`]: refusalId(r.text) } : {});
/** MAIN-RULING memroot (1): a paged answer = a cursor or ANY degraded reason naming paging (the rig no longer keys on one removed label) */
export const isPaged = (body) => typeof body?.nextCursor === "string" || (typeof body?.degradedReason === "string" && /paged/i.test(body.degradedReason));
/** MAIN-RULING memroot (1): the live app's -walok sidecar is a fixed 256-byte record: 248 bytes of space-padded JSON, then a CRC and a magic (index-wal.ts:266-270). null = not that record */
export function readWalokRecord(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 256) return null;
  try { const v = JSON.parse(buf.subarray(0, 248).toString("utf8").trimEnd()); return typeof v?.fileId === "string" && Number.isInteger(v.seq) ? { fileId: v.fileId, seq: v.seq } : null; } catch { return null; }
}
