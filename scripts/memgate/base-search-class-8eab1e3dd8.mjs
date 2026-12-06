// q1024-memgate: how the rig reads a mounted memory_search answer (copied beside the rig as memgate-search-class.mjs). Pure functions, witnessed by search-class-selfcheck.mjs.
// A SUCCESSFUL answer must be a JSON object with a hits array; anything else is INVALID_RESPONSE and proves nothing (Astra 9c0d3f2e2f: a malformed reply became zero hits).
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
// base shim: the rig's pre-fix inline logic (rig.ts:341 at 8eab1e3dd8), exposed under the new names so the witness reaches its assertion
export const refusalId = (text) => `${String(text).length}`;
export const mutRefusal = (name, r) => (r.isError ? { [`${name}Refusal`]: r.text.replace(/\s+/g, " ").slice(0, 120) } : {});
