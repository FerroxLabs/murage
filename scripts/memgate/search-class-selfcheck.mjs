// q1024-memgate: witness of search-class.mjs, the rig's reading of a mounted memory_search answer. node search-class-selfcheck.mjs [module path]  (exits 1 with the failing line)
import assert from "node:assert";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const { searchView, recallError, pausedRow, mutRefusal, refusalId, isPaged, readWalokRecord } = await import(pathToFileURL(resolve(process.argv[2] ?? new URL("./search-class.mjs", import.meta.url).pathname)).href);
const fail = (msg) => { const at = new Error().stack.split("\n")[2].match(/search-class-selfcheck\.mjs:(\d+)/); throw new assert.AssertionError({ message: `${msg} (search-class-selfcheck.mjs:${at ? at[1] : "?"})` }); };
const ONLY = process.env.SC_ONLY ?? "all"; // base receipts run one section alone: "recall" or "paused"
const classify = (r) => (r.isError ? "OTHER_REFUSAL" : "ok");
const ok = (obj) => ({ isError: false, text: typeof obj === "string" ? obj : JSON.stringify(obj) });
const err = (text) => ({ isError: true, text });
if (ONLY !== "paused" && ONLY !== "mut") {
// recall rows: only an answer with a hits array can prove a fact present or absent
if (recallError(ok({ hits: [] }), classify) !== null) fail("a valid empty answer was not accepted");
if (recallError(ok({ hits: [{ t: "x" }] }), classify) !== null) fail("a valid answer with a hit was not accepted");
if (recallError(ok({}), classify) !== "INVALID_RESPONSE") fail("a successful answer without a hits array was not INVALID_RESPONSE");
if (recallError(ok("not json"), classify) !== "INVALID_RESPONSE") fail("a successful non-JSON answer was not INVALID_RESPONSE");
if (recallError(ok({ hits: "none" }), classify) !== "INVALID_RESPONSE") fail("a successful answer with a non-array hits was not INVALID_RESPONSE");
if (recallError(err("boom"), classify) !== "OTHER_REFUSAL") fail("a refusal lost its class");
if (searchView(ok({}).text, false).hits.length !== 0) fail("a malformed answer produced hits");
}
if (ONLY !== "recall" && ONLY !== "mut") {
// paused rows: the exact refusal code or a valid EMPTY answer; a malformed answer, another refusal or any record is no proof of pausing
const T = "tok-abc";
const p = (r) => pausedRow(r, T, classify);
if (p(err(JSON.stringify({ error: "MEMORY_NOT_ACTIVE" }))).error !== "PAUSED_REFUSAL") fail("the exact paused refusal was not PAUSED_REFUSAL");
if (p(err("MEMORY_NOT_ACTIVE")).error !== "OTHER_REFUSAL") fail("a refusal that is not the exact JSON code counted as paused");
if (p(err(JSON.stringify({ error: "OTHER" }))).error !== "OTHER_REFUSAL") fail("another refusal counted as paused");
if (p(ok({ hits: [] })).error !== null) fail("a valid empty answer while paused was not accepted");
if (p(ok({})).error !== "INVALID_RESPONSE") fail("a paused answer without a hits array was not INVALID_RESPONSE");
if (p(ok("garbage")).error !== "INVALID_RESPONSE") fail("a paused non-JSON answer was not INVALID_RESPONSE");
if (p(ok({ hits: [{ t: `has ${T}` }] })).hit !== true) fail("a paused answer holding the fixture token was not a leak");
if (p(ok({ hits: [{ t: "another saved record" }] })).hit !== true) fail("a paused answer holding any other record was not a leak");
if (p(ok({ hits: [] })).hit !== false) fail("an empty paused answer was a leak");
if (p(err(JSON.stringify({ error: "MEMORY_NOT_ACTIVE" }))).head !== "MEMORY_NOT_ACTIVE") fail("a coded refusal lost its code in the retained head");
// retained evidence never holds raw reply text (Astra d122ebfebe search-class.mjs:19)
const RAW = "raw-private-text-zq9";
for (const t of [RAW + " memory body", JSON.stringify({ error: "OTHER", detail: RAW }), JSON.stringify({ error: RAW }), JSON.stringify({ error: "PRIVATE_SENTINEL_ZQ9" })]) if (JSON.stringify(p(err(t))).includes(RAW) || JSON.stringify(p(err(t))).includes("PRIVATE_SENTINEL")) fail("raw refusal text escaped into the retained paused row");
if (p(err(RAW)).head !== "UNCODED_REFUSAL") fail("an uncoded refusal was not retained as UNCODED_REFUSAL");
}
if (ONLY === "all" || ONLY === "mut") {
// fixture-save refusals (Opus 8eab1e3dd8 rig.ts:341): retained as hash/length only, never reply text
const REF = "raw-refusal-text-zq9 echo of the synthetic sentence";
const m = mutRefusal("corr", err(REF));
if (JSON.stringify(m).includes("raw-refusal") || JSON.stringify(m).includes("synthetic")) fail("raw refusal text escaped into the mutate row");
if (!/^[0-9a-f]{8}\/\d+$/.test(m.corrRefusal ?? "")) fail("a refused fixture save lost its refusal id");
if (Object.keys(mutRefusal("gone", ok({ candidateId: "x" }))).length !== 0) fail("a successful fixture save carried a refusal field");
if (refusalId("a  b") !== refusalId("a b").replace(/\/\d+$/, "/4")) fail("refusal id is not whitespace-normalised on the hash");
}
if (ONLY === "all" || ONLY === "memroot") {
// MAIN-RULING memroot (1): paging is read from the answer itself, never from one degraded label
if (isPaged({ nextCursor: "c1" }) !== true) fail("a cursor answer was not paged");
if (isPaged({ degradedReason: "semantic-capacity-paged" }) !== true) fail("the old paged label was not paged");
if (isPaged({ degradedReason: "index-paged" }) !== true) fail("another paged reason was not paged");
if (isPaged({ degradedReason: "MEMORY_RECALL_PARTIAL" }) !== false) fail("a non-paged degraded reason was paged");
if (isPaged({}) !== false || isPaged(null) !== false) fail("an answer without paging fields was paged");
// the live -walok record: 248 bytes of padded JSON + CRC + magic (a plain JSON.parse of the whole file throws on the trailer)
const rec = Buffer.alloc(256, 0x20); rec.write(JSON.stringify({ fileId: "663114657221417680", seq: 612 }), 0); rec.writeUInt32LE(0xdeadbeef, 248); rec.writeUInt32LE(0x4d57534b, 252);
if (JSON.stringify(readWalokRecord(rec)) !== JSON.stringify({ fileId: "663114657221417680", seq: 612 })) fail("the live -walok record was not read");
if (readWalokRecord(rec.subarray(0, 200)) !== null) fail("a short -walok file was read");
if (readWalokRecord(Buffer.alloc(256, 0x20)) !== null) fail("an empty -walok record was read");
}
console.log("SEARCH-CLASS-CHECK PASS");
