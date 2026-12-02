// q1024-memgate BASE: the rig's reading of a search answer exactly as memgate-1024.rig.ts at 9c0d3f2e2f computed it inline (lines 177-178 hits, 178 recall error, 390 paused row),
// exposed through the same exports so search-class-selfcheck.mjs runs against the pre-fix behaviour. Used only by base-red receipts.
export const asJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
export function searchView(text, isError) { const body = asJson(text); return { body, hits: Array.isArray(body?.hits) ? body.hits : [], invalid: false }; }
export function recallError(r, classify) { return r.isError ? classify(r) : null; }
export function pausedRow(r, token, classify) {
  const b = asJson(r.text);
  return { hit: JSON.stringify(Array.isArray(b?.hits) ? b.hits : []).includes(token), error: r.isError ? (asJson(r.text)?.error === "MEMORY_NOT_ACTIVE" ? "PAUSED_REFUSAL" : classify(r)) : (Array.isArray(b?.hits) ? null : "INVALID_RESPONSE"), head: r.isError ? r.text.replace(/\s+/g, " ").slice(0, 100) : null };
}
