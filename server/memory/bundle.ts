import { ownerPinIndexPresent, OWNER_PIN_INDEX } from './schema.ts';
import { optionalIndexReady } from './optional-index.ts';
import { frameViewPage, RecallWorkBudget } from './recall-view-index.ts';
import { TURN_LINEAGE_NODES } from "./lineage-allowance.ts";
import { recallViewHasScope } from './recall-view.ts';
import { MemoryPinProjectionPending, MemoryPinSetTooLarge } from './recall-recovery.ts';
import { authorityStamp, pinStamp } from "./authority-epoch.ts";
import { readMemoryEvolutionPolicy, type MemoryEvolutionPolicy } from "./evolution-policy.ts";
import { createHash, randomUUID } from "node:crypto";
import { database } from "../database.ts";
import type { MemoryBundle, MemoryEvidenceHandle } from "../../shared/memory.ts";
import { MEMORY_HANDLE_LIMIT, MEMORY_PINNED_MORE, MEMORY_PINNED_READ, MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE, memoryHandle, memoryHandlePosition, memoryRequestPrefix } from "../../shared/memory.ts";
import { ownerDirectChat } from "./disclosures.ts";
import { accessIncludesRoom, assertMemoryAccess, inMemoryAccessPass, memoryAccessIsOwnerAudience, memoryAccessOwnThreadOnly, revalidateMemoryAccess, memoryAccessHasScope, ownerReaderScopeSets, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { readableMemoryRecord, recordRestsOnThreadAlone, withReaderRule, type CheckpointLines, type MemoryReadOptions } from "./readable.ts";
import { OWNER_TURN_READER, type LineageReader } from "./lineage-types.ts";
import { noteRecallDegraded, recallHydrationLimitMs, searchMemory, type MemorySearchBridge } from "./search.ts";
import { noteTurnRecallHealth } from "./model-adoption.ts";
import { causeOf } from "./worker-log.ts";
import { episodeHits } from "./pip-episodes.ts";
import { recentWorkRefs } from "./recent-brief.ts";
import { generationOf, readCounter } from "./pip-lived.ts";
import { checkpointFamily, supersededThreadCheckpoint, threadCheckpointId } from "./checkpoints.ts";
import { checkpointLinesOnWithheldMessage, isLineageLimit, LineageAllowance, recordRestsOnWithheldMessage } from "./replay-lineage.ts";
import { memoryCaptureRoster, threadCaptureScope } from "./capture-scope.ts";
import { PIP_ALL_KINDS_SQL, isPipOwnerKind, pipRenderId, pipTierOf, type PipTier } from "./pip-kinds.ts";
import { observedReservation, pipAttribution, pipKindLabel, reinforcedAtOf, selfSlotOrder, sentenceEnds } from "./pip-render.ts";
import { turnTrace } from "../turn-trace.ts";
import { rateLimited } from "../observe.ts";
import { scopeRow } from "./scope-id.ts";
import { maskFinancialIdentifiers } from "../../shared/financial-ids.ts";
import { maskStoredAttachmentTags } from "./stored-attachment-mask.ts";
import { fenceEmailDerivedLine, recordEmailDerived } from "./email-derived.ts";
import { BUNDLE_MEMORY_SITE, BUNDLE_OWN_THREAD_SITE, markTurnEmailDerived, markTurnOutside } from "../email/external-marks.ts";
import { memoryRecordsVerdict } from "./outside-derived.ts";

// Moved to checkpoints.ts (replay-lineage.ts reads it without importing this module).
export { supersededThreadCheckpoint };

export interface BundleRecord {
  id: string; version: number; scopeId: string; text: string; assertion: string;
  pinned: boolean; kind: string; identityBasis?: string; sourceOutcome?: "failed"; evidence: MemoryEvidenceHandle[];
  /** The `pip:<tier>` tag of a PIP row (design §2.4): attribution is chosen from it. Absent on every other row. */
  pipTier?: PipTier; pipImported?: true;
  /** Set only when the bundle cut a too-long brief at a sentence boundary: `text` is then the first `cutBytes` bytes of the stored text. */
  cutBytes?: number;
  /** Bot email (5.4): the record carries the external-mail origin; its frame line is fenced kind email-derived. */
  emailDerived?: true;
  /** PEERS 6: when this fact stops being current (an active version's valid_to); the line says "until 3 Dec". */
  until?: number;
}
export interface BoundedMemoryBundle extends MemoryBundle {
  evolutionPolicyRevision:string;
  pinned: BundleRecord[]; identity: BundleRecord[]; checkpoint: BundleRecord[]; evidence: BundleRecord[];
  /** Owner pins left out because they rest on a reply bots no longer see
   * (pinRestsOnWithheldReply); the caller tells the owner. */
  withheldPins?: ReadonlyArray<{id: string; version: number}>;
  /** Owner pins left out because together they do not fit this model's share (more than the handles, or more bytes than the budget),
   * trailing ones first (1.0.4). The turn runs without them; the caller tells the owner once per thread. */
  droppedPins?: ReadonlyArray<{id: string; version: number}>;
  /** Owner-only: how many owner-authored continuity rows this bundle carried of
   * those the bot has (PIP A7). Never part of `text`. Present only when the
   * bot's Continuity switch was on for this build. */
  continuity?: {brought: number; total: number};
  /** Recall kept the hits it could prove and left out ones it could not prove within its own budget or that read "checking" (a revoke still
   * being marked): partial, never empty for that reason. Never part of `text`. */
  recallPartial?: true;
}
/** Recall's own lineage budget for its search (DESIGN-WRITETIME, S4): a recall candidate is proven from this, never from the turn's
 * transcript allowance, so a turn whose transcript spent its allowance still recalls what can be proven, marked partial. 1.0.7 D3: its time
 * is the search's own hydration limit (a turn's: 1,000 ms), so the search ends on its own limit, partial with what it proved. */
export function recallBudget(): LineageAllowance { return LineageAllowance.search(recallHydrationLimitMs("turn")); }
/** 1.0.7 D3: the bundle re-proves the recall hits it selected on a fresh allowance of its own (a tool read's bounds), so a search that spent
 * its allowance does not make the bundle drop every hit the search proved. */
export function recallProofBudget(): LineageAllowance { return LineageAllowance.tool(); }
/** The owner's continuity brief's own lineage budget (U29): one owner-written row, read and re-proven apart from the turn's pins and recall. */
export function briefBudget(): LineageAllowance { return LineageAllowance.tool(); }
const BRIEF_LOG_MS = 60_000;
/** A continuity brief left out of a bundle is logged (rate-limited per bot and stage), with why: never a silent drop. */
function noteBriefLeftOut(botId: string, stage: string, error: unknown): void {
  const cause = isLineageLimit(error) ? "limit" : error instanceof Error && /^MEMORY_[A-Z_]+$/.test(error.message) ? error.message : "error";
  rateLimited(`continuity-brief\u0000${botId}\u0000${stage}`, BRIEF_LOG_MS, folded => `[memory] continuity brief left out bot=${botId} stage=${stage} cause=${cause}${folded ? ` more=${folded}` : ""}`);
}
/** A trusted bundle: what it was built for and from. `recall` holds the recall hits (re-proven at dispatch on recall's own proof budget, as at
 * build); a continuity brief is known by its kind. */
const bundles = new WeakMap<MemoryBundle, {access: MemoryAccess; records: BundleRecord[]; fenceOmissions?: number; pinAt?: string; pinRows: PinReference[]; recall: ReadonlySet<BundleRecord>; ownerTurn?: boolean; withheldMessage?: (threadId: string, messageId: string, allowance: LineageAllowance, verdict?: { checking?: boolean }) => boolean}>();
/** Counts omissions observed by this build's real recall/source gates. No ids or text escape. */
export function bundleFenceOmissionCount(bundle: MemoryBundle | undefined): number { return bundle ? bundles.get(bundle)?.fenceOmissions ?? 0 : 0; }


/** Hydrate authoritative bytes only; an approved projection does not expose its private parents. Every check is
 * readableMemoryRecord's (readable.ts), the one function memory_get, bundle hydration and search share. */
export function hydrateMemoryRecord(id: string, version: number, access: MemoryAccess, options: HydrateOptions): BundleRecord {
  return hydrate(id,version,access,false,options);
}

/** Hydrate a version that was disclosed to a turn: identical to hydrateMemoryRecord
 * except that the thread's own superseded checkpoint is accepted as stale. */
export function hydrateDisclosedMemoryRecord(id: string, version: number, access: MemoryAccess, options: HydrateOptions): BundleRecord {
  try { return hydrate(id,version,access,false,options); }
  catch (error) {
    if (!supersededThreadCheckpoint(id,version,access)) throw error;
    return hydrate(id,version,access,true,options);
  }
}
/** memory_get's extra reader rules: a bot's own tool call (no owner-authored continuity) and its transcript rule. */
export type HydrateOptions = Pick<MemoryReadOptions, "allowance" | "agent" | "withheldMessage" | "workBudget" | "checkpointLines" | "ownerTurn">;

function hydrate(id: string, version: number, access: MemoryAccess, allowSuperseded: boolean, options: HydrateOptions): BundleRecord {
  const reading = withReaderRule(access, options);
  return inMemoryAccessPass(() => hydrateInPass(id, version, access, allowSuperseded, reading));
}
function hydrateInPass(id: string, version: number, access: MemoryAccess, allowSuperseded: boolean, options: HydrateOptions): BundleRecord {
  const read = readableMemoryRecord(id, version, access, { ...options, mode: allowSuperseded ? "disclosed" : "current" });
  if (typeof read === "string") throw new Error(read);
  const {row, details, evidence, sourceOutcome} = read;
  return bundleRecordOf(id, version, row, details, evidence, sourceOutcome);
}
/** The BundleRecord a stored row becomes: the one constructor hydration and the Pin-time measure (assertOwnerPinsFit) share, so both
 * render the same line (attribution, kind label, pin mark). */
function bundleRecordOf(id: string, version: number, row: Record<string, unknown>, details: {partition?: unknown; confidence_basis?: unknown} | undefined, evidence: MemoryEvidenceHandle[], sourceOutcome: "failed" | undefined): BundleRecord {
  const pipTier=details?.partition==="identity"?pipTierOf(details.confidence_basis):undefined;
  // Masked at read too, so a row the scrub has not reached yet never hands an engine its digits (scrub-pass.ts).
  return {id,version,scopeId:String(row.scope_id),text:maskStoredAttachmentTags(maskFinancialIdentifiers(String(row.text))),assertion:String(row.assertion),pinned:row.owner_pinned===1,kind:String(row.kind),...(details?.partition==="identity"?{identityBasis:String(details.confidence_basis??"Unverified identity context")}:{ }),...(pipTier?{pipTier}:{}),...(pipTier&&String(details!.confidence_basis).includes("imported from ")?{pipImported:true as const}:{}),...(sourceOutcome?{sourceOutcome}:{}),...(recordEmailDerived(database(),id,version)?{emailDerived:true as const}:{}),...(row.state==="active"&&row.valid_to!==null&&row.valid_to!==undefined?{until:Number(row.valid_to)}:{}),evidence};
}

/** Engine-facing rendering: attributed remembered words only. Record ids, scopes
 * and evidence handles stay in BundleRecord, the receipts and the MCP tools.
 * Each line opens with its turn-local handle (m1, m2, …): the 1-based position
 * of the record in the bundle, which is also its position in recordVersions and
 * in the disclosure receipt (MEMJSON2). */
const ASSERTION_LABELS: Record<string, string> = {
  "owner-statement": "the owner said",
  "tool-observation": "a tool showed",
  "assistant-inference": "earlier assistant inference",
  "unverified-import": "imported, unverified",
};
/** Owner-written continuity names its own slot in the line (PIP A10); every
 * other kind renders exactly as before. */
const PIP_LABELS: Record<string, string> = {
  "relation": "How we work together",
  "commitment": "Commitments (you said)",
  "self-trait": "About me (you said)",
};
export function referenceLine(record: BundleRecord, position: number): string {
  const attribution = record.kind==="checkpoint" ? "working notes" : record.pipTier ? pipAttribution(record.pipTier,record.pipImported===true) : record.kind==="character-canon" ? "fictional character canon; not model autobiography or world truth" : record.identityBasis?.includes("fictional") ? "owner-authored fictional continuity; not world truth" : record.sourceOutcome==="failed" ? "a tool reported a failed action" : ASSERTION_LABELS[record.assertion] ?? "unattributed";
  const kind = (record.pipTier ? pipKindLabel(record.kind,record.pipTier) : undefined) ?? PIP_LABELS[record.kind] ?? (/^[a-z][a-z-]{0,31}$/.test(record.kind) ? record.kind : "note");
  // One JSON string literal per line: stored text cannot introduce a newline,
  // the closing tag or the current-request boundary. Angle brackets are
  // escaped so the frame's tags never appear inside remembered text.
  const quoted = quoteMemoryText(record.text);
  const line = `- ${memoryHandle(position)} (${attribution}; ${kind}${record.pinned ? "; pinned by the owner" : ""}${record.until !== undefined ? `; until ${untilLabel(record.until)}` : ""}) ${quoted}`;
  return record.emailDerived ? fenceEmailDerivedLine(line, record.id, record.version) : line;
}
/** The last day a fact is current, as "3 Dec" (with the year when it is not this year): valid_to is the start of the day after. */
function untilLabel(at: number): string {
  const last = new Date(at - 1);
  return last.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(last.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
}
/** The lookup line for pins left out of the frame, or "" when none were. It names as many as fit `maxTokens` and says how many more
 * there are (memory_search finds those); "" when not even that fits. */
export function droppedPinAddresses(dropped: ReadonlyArray<{id: string; version: number}>, maxTokens: number): string {
  if (!dropped.length) return "";
  const line = (count: number) => `\nOwner-pinned memories left out of this frame for space (still in force; ${MEMORY_PINNED_READ}, each entry as {id, version}): ${dropped.slice(0, count).map(pin => JSON.stringify({id: pin.id, version: pin.version})).join(", ")}${count < dropped.length ? `${count ? ", and " : ""}${dropped.length - count} ${MEMORY_PINNED_MORE}` : ""}`;
  for (let count = dropped.length; count >= 0; count--) if (tokens(line(count)) <= maxTokens) return line(count);
  return "";
}
function quoteMemoryText(text: string): string {
  return JSON.stringify(text).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

/** A remote hit has no local disclosure receipt and must never borrow a local m-number. */
/** `own`: the frame the turn already carries. The hits follow its lines, so there is one frame and the handles of its lines stay as they are. */
export function fluxMemoryFrame(hits: readonly string[], budget: number, own = ""): { text: string; kept: ReadonlySet<string> } {
  const kept = new Set<string>(), none = { text: "", kept };
  const close = "\n" + MEMORY_REFERENCE_CLOSE;
  if (own && !own.endsWith(close)) return none;
  const lines = own ? [own.slice(0, -close.length)] : [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN], before = lines.length;
  const frame = () => [...lines, MEMORY_REFERENCE_CLOSE].join("\n");
  for (const text of new Set(hits)) {
    if (!text.trim()) continue;
    lines.push(fenceEmailDerivedLine("- (Flux memory, reference only) " + quoteMemoryText(text), "flux", lines.length));
    if (tokens(frame()) > budget) lines.pop(); else kept.add(text);
  }
  return lines.length > before ? { text: frame(), kept } : none;
}

function render(records: BundleRecord[]) {
  if (!records.length) return "";
  return [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, ...records.map((record, index) => referenceLine(record, index + 1)), MEMORY_REFERENCE_CLOSE].join("\n");
}

/** The record a turn-local handle names in this bundle, or undefined when the
 * handle is malformed or past the last remembered line. Position N of the
 * frame is recordVersions[N-1]: the same order the receipt persists. */
export function memoryHandleRecord(bundle: MemoryBundle, handle: unknown): {id: string; version: number} | undefined {
  const position = memoryHandlePosition(handle);
  if (position === undefined) return undefined;
  const row = bundle.recordVersions[position - 1];
  return row ? {id: row.id, version: row.version} : undefined;
}
/** The record as hydrated now against the record in the bundle. A brief the bundle cut at a sentence compares on the bytes it kept. */
/** The re-proof of a record a bundle holds. 1.0.23 fencebundle: a checkpoint the build read by lines (readable.ts CheckpointLines) is read
 * by lines again only once the whole read refuses it, and passes only as the very record the bundle holds; otherwise the whole read's
 * refusal stands, so a bundle that carried every line is judged exactly as before. */
function reproveDisclosed(record: BundleRecord, access: MemoryAccess, proof: HydrateOptions, rule: MemoryReadOptions["withheldMessage"]): BundleRecord {
  let whole: BundleRecord;
  try { whole = hydrateDisclosedMemoryRecord(record.id,record.version,access,proof); }
  catch (error) {
    if (record.kind !== "checkpoint") throw error;
    let partial: BundleRecord;
    try { partial = hydrateDisclosedMemoryRecord(record.id,record.version,access,{...proof,checkpointLines:{},withheldMessage:rule ?? null}); } catch { throw error; }
    if (!sameRecord(partial,record)) throw error;
    return partial;
  }
  // a line only the reader's rule left out (no mark): the whole read passes but shows more than the bundle holds; read by lines with the rule
  if (record.kind !== "checkpoint" || !rule || sameRecord(whole,record)) return whole;
  try { const partial = hydrateDisclosedMemoryRecord(record.id,record.version,access,{...proof,checkpointLines:{},withheldMessage:rule}); return sameRecord(partial,record) ? partial : whole; }
  catch { return whole; }
}
/** The reader's transcript rule for a record the bundle holds. 1.0.23 fencebundle: a checkpoint is judged by the lines it shows (its
 * evidence is exactly those lines, readable.ts CheckpointLines), never by the whole record, whose own mark a hidden line put there and
 * the read already judged; any other record by recordRestsOnWithheldMessage, as before. OFFROUND-B: the record's own mark is read by
 * `markReader`, the owner's own turn's reader when it is one (as readable.ts and the pin filter read it): a Forget's pending window on the
 * owner's scope is no verdict there, so one forgotten pin never makes another pin of the owner's own chat unavailable. */
function restsOnWithheld(allowance: LineageAllowance, record: BundleRecord, rule: NonNullable<MemoryReadOptions["withheldMessage"]>, markReader?: LineageReader): boolean {
  if (record.kind === "checkpoint") return checkpointLinesOnWithheldMessage(allowance,record.evidence,rule,undefined,markReader).size > 0;
  return recordRestsOnWithheldMessage(allowance,record.id,record.version,rule,false,markReader);
}
function sameRecord(current: BundleRecord, record: BundleRecord): boolean {
  if (record.cutBytes === undefined) return JSON.stringify(current)===JSON.stringify(record);
  const {cutBytes, ...kept} = record;
  return JSON.stringify({...current,text:Buffer.from(current.text).subarray(0,cutBytes).toString("utf8")})===JSON.stringify(kept);
}
function tokens(text: string) { return Buffer.byteLength(memoryRequestPrefix(text),"utf8"); }
/** The fixed frame (preamble, tags, request boundary) every non-empty bundle
 * pays once. It is not memory: the share records may use sits above it. */
export const MEMORY_FRAME_TOKENS = tokens([MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_CLOSE].join("\n"));

/** The share of the context remembered words may use above the frame on every default engine (a context of 20,480 or more). */
export const PIN_SHARE_DEFAULT = 2048;
/** The bundle's budget for a context: the frame plus a tenth of the context, at most PIN_SHARE_DEFAULT. */
export function pinBudget(available = 20480): number { return MEMORY_FRAME_TOKENS + Math.min(PIN_SHARE_DEFAULT, Math.floor(available / 10)); }

/** A pinned row as the bundle would render it, read straight from the store (the owner's view: no reader rules, evidence is not rendered). */
function measuredPinRecord(db: ReturnType<typeof database>, id: string, version: number): BundleRecord {
  const row = db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(id, version) as Record<string, unknown>;
  const details = db.prepare("SELECT partition,confidence_basis FROM memory_record_details WHERE record_id=? AND record_version=?").get(id, version) as {partition?: unknown; confidence_basis?: unknown} | undefined;
  let sourceOutcome: "failed" | undefined;
  if (row.kind === "source" && db.prepare("SELECT 1 FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id WHERE e.record_id=? AND e.record_version=? AND s.speaker='tool' AND s.outcome='failed' LIMIT 1").get(id, version)) sourceOutcome = "failed";
  return bundleRecordOf(id, version, row, details, [], sourceOutcome);
}
/** What the owner pins of a scope take, per reader: `used` is the largest reader's bytes above the frame, `readers` each reader's own
 * total by its key (its scope set and whether it is a room turn), and `allowed` the share every default engine gives them. */
export type OwnerPinUse = {used: number; allowed: number; readers: ReadonlyMap<string, number>};
/** How many bytes the active owner pins of a scope take above the frame, rendered exactly as the bundle renders them, for each reader
 * that combines them. */
export function ownerPinUse(db: ReturnType<typeof database>, scopeId: string, roster: MemoryRoster = memoryCaptureRoster()): OwnerPinUse {
  // A turn reads the pins of every scope it reaches (a direct chat: the bot's, its team's, the owner's own, its rooms'), so a pin is
  // measured with the pins each reader of its scope combines it with; the scope alone when no reader is known.
  const readers = ownerReaderScopeSets(roster).filter(reader => reader.scopeIds.includes(scopeId));
  if (!readers.length) readers.push({scopeIds: [scopeId], room: false});
  const totals = new Map<string, number>();
  let used = 0;
  for (const reader of readers) {
    const scopes = [...new Set(reader.scopeIds)].sort();
    const rows = db.prepare(`SELECT id,version FROM memory_records r WHERE state='active' AND owner_pinned=1 AND kind NOT IN ${PIP_ALL_KINDS_SQL} AND scope_id IN (SELECT value FROM json_each(?))
      ${reader.room ? "AND NOT EXISTS (SELECT 1 FROM memory_record_details d WHERE d.record_id=r.id AND d.record_version=r.version AND d.partition='identity')" : ""} ORDER BY id,version`).all(JSON.stringify(scopes));
    const records = rows.map(row => measuredPinRecord(db, String(row.id), Number(row.version)));
    const total = records.length ? tokens(render(records)) - MEMORY_FRAME_TOKENS : 0;
    const key = JSON.stringify([reader.room, scopes]);
    totals.set(key, Math.max(totals.get(key) ?? 0, total));
    used = Math.max(used, total);
  }
  return {used, allowed: PIN_SHARE_DEFAULT, readers: totals};
}
/** Pin time (1.0.4): run INSIDE the writer's transaction after the write, so a refusal rolls it back. The owner pins every reader of
 * the scope combines must fit the default-engine share; a smaller local model leaves the trailing ones out at dispatch instead
 * (droppedPins). `before` is the use measured before an edit of words that keep their pin: the edit is refused when any reader's
 * total is over the share and grew past that same reader's own total before it (pin budget r3: a room turn that never reads the
 * identity partition must not hide a direct chat crossing the share), so an install already over the share can still shorten a pin. */
export function assertOwnerPinsFit(db: ReturnType<typeof database>, scopeId: string, before?: OwnerPinUse, roster?: MemoryRoster): void {
  const {readers, allowed} = ownerPinUse(db, scopeId, roster);
  for (const [key, used] of readers) {
    // a reader not measured before (none, in one transaction) has no total of its own to keep: it must fit
    if (used > allowed && (before === undefined || used > (before.readers.get(key) ?? 0))) throw Object.assign(new Error(`MEMORY_PIN_BUDGET: ${used}/${allowed}`), {status: 409, used, allowed});
  }
}

/** No tokenizer dependency: UTF-8 bytes conservatively bound tokens, including metadata. Recall rests on replies' verdicts: its lineage work is
 * paid from `options.allowance` (replay-lineage.ts LineageAllowance), a REQUIRED option. */
export async function buildMemoryBundle(query: string, access: MemoryAccess, bridge: MemorySearchBridge, options: {allowance: LineageAllowance; availableContextTokens?: number; signal?: AbortSignal; excludeMessageIds?: readonly string[]; excludeSourceIds?: readonly string[]; evolutionPolicy?:MemoryEvolutionPolicy;
  /** The reader's own transcript rule: a message it may not be shown is not
   * recalled either (a room turn whose audience is not the owner). */
  withheldMessage?: (threadId: string, messageId: string, allowance: LineageAllowance, verdict?: { checking?: boolean }) => boolean;
  /** The bot's Continuity switch is on for this direct owner turn (PIP P1). Off or absent: today's identity rows only. */
  continuity?: boolean;
  /** The bundle is built for the owner's OWN direct turn (index.ts ownerMayKeepPending): its record reads use the last settled view
   * (readable.ts MemoryReadOptions.ownerTurn). The same value re-proves the bundle (assertMemoryBundle). */
  ownerTurn?: boolean;
  /** The bot's `continuityOptions` as stored; part of the render-cache key (design §2.1). */
  continuityOptions?: object;
  /** Recall's own budget for its search; a fresh recallBudget() when absent. */
  recallAllowance?: LineageAllowance;
  /** What the bundle re-proves the recall hits from; a fresh recallProofBudget() when absent. */
  recallProofAllowance?: LineageAllowance;
  /** The owner's continuity brief's own budget (U29); a fresh briefBudget() when absent. */
  briefAllowance?: LineageAllowance;
  /** 1.0.24 recent-work brief: this is the first turn of a new thread (index.ts, no earlier message in it). On the owner's own direct
   * turn the bundle then also carries the owner's newest statements and the last two days' episodes (recent-brief.ts). */
  firstThreadTurn?: boolean}): Promise<BoundedMemoryBundle> {
  // the reader's transcript rule, defaulted for a reader whose audience is not the owner (readable.ts withReaderRule): pins, recall and
  // dispatch revalidation all judge with it
  options = withReaderRule(access, options);
  const evolutionPolicy=options.evolutionPolicy??readMemoryEvolutionPolicy();
  // the owner's own direct turn (options.ownerTurn AND the owner's direct chat): a pinned record's own mark is read as its other reads are
  const ownerReader=options.ownerTurn===true&&ownerDirectChat(access.threadId,access)?OWNER_TURN_READER:undefined;
  // every record read here is judged with options.withheldMessage by this function itself (below), so the reads take null, not the default
  const frameWork=new RecallWorkBudget(8192);frameWork.candidates(2);
  const allowance=options.allowance, reading={allowance,withheldMessage:null,workBudget:frameWork,ownerTurn:options.ownerTurn};
  // the search spends `recall`; every hit the bundle hydrates and re-proves is paid from `recallProof` (D3: never the search's)
  const recall=options.recallAllowance??recallBudget(), recallProof=options.recallProofAllowance??recallProofBudget(), recallReading={allowance:recallProof,withheldMessage:null,workBudget:frameWork,ownerTurn:options.ownerTurn};
  // memfinal (MAIN-RULING 2026-11-29T00:45:02Z (1), ASTRA pre-check pass 1): in the owner's own turn each record recall brings is read and
  // re-proven on an allowance and a byte budget of its own, as the search read it (search.ts ownerRead), so none is left out of the frame
  // for what the records before it spent. Every other reader keeps the one shared proof allowance and the frame's byte budget.
  const ownerRecall=options.ownerTurn===true&&memoryAccessIsOwnerAudience(access);
  const recallReadingOf=()=>ownerRecall?{...recallReading,allowance:LineageAllowance.tool(TURN_LINEAGE_NODES),workBudget:new RecallWorkBudget()}:recallReading;
  // the owner's continuity brief is read and re-proven on its own budget (U29): pins or recall that spent the turn's do not leave it out,
  // and a brief that is left out says so in the log
  const briefAllowance=options.briefAllowance??briefBudget(), briefReading={allowance:briefAllowance,withheldMessage:null,workBudget:frameWork,ownerTurn:options.ownerTurn};
  const briefRecords=new Set<BundleRecord>();
  // W-B28-ALLOWANCE: the reveal state is delivered with the brief it continues, so both are proven on the brief's own budget;
  // a transcript that spent the turn's allowance must not keep the brief and silently drop its reveal state.
  const briefKind=(kind:string)=>kind==="continuity-brief"||kind==="reveal-state";
  const readingFor=(kind:string)=>briefKind(kind)?briefReading:reading;
  const briefLeftOut=(error:unknown,stage:string)=>noteBriefLeftOut(access.botId,stage,error);
  let recallPartial=false;
  const omittedMemoryLines = new Set<string>();
  const omittedRecords = new Set<string>();
  const noteRecordOmitted = (id: unknown, version: unknown) => { omittedRecords.add(String(id) + "\0" + String(version)); };
  const inputWithheld = options.withheldMessage;
  if (inputWithheld) options = { ...options, withheldMessage: (thread, id, reading, verdict) => {
    const held = inputWithheld(thread, id, reading, verdict);
    if (held) omittedMemoryLines.add(thread + "\0" + id);
    return held;
  } };
  assertMemoryAccess(access);
  options.signal?.throwIfAborted();

  const available = options.availableContextTokens ?? 20480;
  if (!Number.isSafeInteger(available) || available < 0) throw new Error("INVALID_MEMORY_CONTEXT_BUDGET");
  // Remembered words may take a tenth of the context, at most 2048, above the
  // fixed frame. The frame grew past 1.3 KB (MEMJSON2, 90891899); counted in
  // the share it left ~600 bytes at best and none below a ~14k context, where
  // any owner pin refused every turn with MEMORY_PIN_OVERFLOW.
  const fullBudget = pinBudget(available);
  const db = database();
  // Do not prefilter stale pins: losing their evidence is a mandatory dispatch failure.
  // A room member reaches its own bot scope, but never its owner-private
  // identity partition, pinned or not: that is withheld, not a failed pin.
  const room = accessIncludesRoom(access);
  // Producer owner: c3-memory-side; consumer owner: recall-s1s2.
  // Enumerate references through authority's active-pin index, then check admitted membership before reading text.
  const pinAt = pinStamp();
  const pinRows = authoritativePins(access, room, pinAt);
  // A pin resting on a reply bots no longer see is left out, not a refused
  // turn: the owner is told, and the room goes on without it. Left-out pins
  // take no handle.
  const withheldPins: Array<{id: string; version: number}> = [];
  const ownThreadOnly = memoryAccessOwnThreadOnly(access);
  const deliverable = pinRows.filter(row => {
    const id = String(row.id), version = Number(row.version);
    // A sender not proven to be the owner reads only what rests on this thread (readable.ts GUESTRECALL). Any other pin is not theirs to
    // read, which is no fault of the pin: the turn goes on without it, and nothing is said, as for every other memory left out here.
    // Asked from the turn's allowance; a check it cannot pay for is not finished, as for the check below.
    if (ownThreadOnly) {
      let own: boolean;
      try { own = recordRestsOnThreadAlone(allowance,id,version,access.threadId); } catch { throw new MemoryPinProjectionPending(); }
      if (!own) return false;
    }
    if (!pinRestsOnWithheldReply(allowance,id,version,options.withheldMessage,ownerReader)) return true;
    // B2 (spec r3 2.3): withheld because the owner forgot it (its own tombstone): left out with no notice. Probed only on this path.
    if (!pinForgotten(db,id,version)) withheldPins.push({id,version});
    return false;
  });
  // 1.0.4: pins past the handle limit or the budget are left out, trailing ones first, and the owner is told (droppedPins); the turn
  // still runs. An install already over the share after the upgrade, or a small local model, keeps answering.
  const droppedPins: Array<{id: string; version: number}> = [];
  for (const row of deliverable.splice(MEMORY_HANDLE_LIMIT)) droppedPins.push({id:String(row.id),version:Number(row.version)});
  const pinned: BundleRecord[] = [];
  inMemoryAccessPass(() => {
    for (const row of deliverable) {
      try { pinned.push(hydrateMemoryRecord(String(row.id),Number(row.version),access,reading)); }
      catch (error) {
        assertMemoryAccess(access);
        // A pin whose check ran out of allowance is not a broken pin: it is withheld for now (checking), as the filter above withholds
        // one, and the warmer finishes its lineage; the turn goes on. Only a pin that is really unreadable stops the turn.
        // 1.0.2: a pin the write-time lookup reads "checking" (a revoke still in its window) is the same: withheld for now
        // Memory screen B2 (spec r3 2.3): a pin the owner forgot is left out and the turn goes on, with no notice (he chose it).
        if (ownerForgotPin(db,error,String(row.id),Number(row.version))) continue;
        if (isLineageLimit(error) || allowance.hit || error instanceof MemoryPinProjectionPending) throw new MemoryPinProjectionPending();
        throw new Error("MEMORY_PIN_UNAVAILABLE: repair or unpin the owner constraint before dispatch");
      }
    }
  });
  const overBudget: Array<{id: string; version: number}> = [];
  // q1024-memtruth row 3: the lookup line for the pins left out is charged to the same share, so the frame never grows past it
  const addressCost = (dropped: ReadonlyArray<{id: string; version: number}>) => { const line = droppedPinAddresses(dropped, fullBudget); return line ? tokens(line) : 0; };
  while (pinned.length && tokens(render(pinned)) + addressCost([...overBudget, ...droppedPins]) > fullBudget) { const record = pinned.pop()!; overBudget.unshift({id:record.id,version:record.version}); }
  droppedPins.unshift(...overBudget);
  const pinAddresses = droppedPinAddresses(droppedPins, Math.max(0, fullBudget - (pinned.length ? tokens(render(pinned)) : 0)));
  // everything after the pins fits what the share has left once the lookup line is counted
  const budget = fullBudget - (pinAddresses ? tokens(pinAddresses) : 0);
  const selected = [...pinned], identity: BundleRecord[] = [], checkpoint: BundleRecord[] = [], evidence: BundleRecord[] = [];
  let degradedReason: string | undefined;
  // The reply's left-out note counts a degraded recall only when something readable may really have been left out.
  let degradedLeftOut = false;
  // The owner's own direct chat (disclosures.ts ownerDirectChat): an owner-audience turn on the owner's own thread that is not a room.
  const ownerOwnChat = ownerDirectChat(access.threadId, access);
  const add = (record: BundleRecord, target: BundleRecord[], ceiling = budget) => {
    if (selected.length>=MEMORY_HANDLE_LIMIT || selected.some(r => r.id===record.id && r.version===record.version)) return;
    if (tokens(render([...selected,record])) <= ceiling) { selected.push(record); target.push(record); }
  };
  // Compact private continuity is engine-independent and precedes optional
  // general recall. Long canon remains searchable instead of filling every turn.
  // MAIN-RULING 2026-11-26T22:06Z (a): the identity walk charges every raw row it reads. Only rows of the bot's OWN scope are used (the
  // statement below keeps s.kind='bot' AND s.owner_key), so the walk is narrowed to that scope and another scope's history costs it nothing.
  // It reads under a reserve so that half of what is left stays for recall; a walk the budget ends (cut) has read the scope's NEWEST rows,
  // and the partial identity frame is reported by the bundle.
  const identityCut:{next?:string}={},ownScopes=db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").all(access.botId).map(row=>String(row.id));
  const identityRefs=frameViewPage(db,access.view,['continuity-brief','reveal-state','relation','commitment','self-trait'],1024,frameWork.reserveCandidates(Math.ceil(frameWork.remaining/2)),identityCut,'',ownScopes);
  if(identityCut.next!==undefined)recallPartial=true;
  const identityKeys=JSON.stringify(identityRefs.map(ref=>[ref.id,ref.version]));
  // An edit can advance a known identity's version before its view projection catches up.
  const identityRows=db.prepare(`SELECT DISTINCT r.id,r.version,r.kind,r.scope_id,r.created_at,d.entities,d.claim_status FROM json_each(?1) j JOIN memory_records r ON r.id=json_extract(j.value,'$[0]') AND r.version=(SELECT version FROM memory_records WHERE id=json_extract(j.value,'$[0]') ORDER BY version DESC LIMIT 1)
    JOIN memory_record_details d ON d.record_id=r.id AND d.record_version=r.version
    JOIN memory_scopes s ON s.id=r.scope_id
    WHERE r.state='active' AND (r.owner_pinned=0 OR r.kind='continuity-brief') AND d.partition='identity'
    AND s.kind='bot' AND s.owner_key=?2
    AND r.kind IN (${options.continuity ? "'continuity-brief','reveal-state','relation','commitment','self-trait'" : "'continuity-brief','reveal-state'"})
    ORDER BY CASE r.kind WHEN 'continuity-brief' THEN 0 WHEN 'reveal-state' THEN 1 WHEN 'relation' THEN 2 WHEN 'commitment' THEN 3 WHEN 'self-trait' THEN 4 ELSE 5 END,r.created_at DESC,r.id`).all(identityKeys,access.botId);
  // Continuity rows (PIP A11) fill in two passes, in priority order, whole rows
  // only, each pass stopping at the first row that does not fit so a later row
  // never takes an earlier one's place. Pass one: up to half of what is left of
  // the ceiling after pins, brief and reveal state, so recall and the
  // checkpoint keep room on a small window. Pass two (after recall and the
  // checkpoint): whatever is still free, for the rows not yet placed. Rows
  // render in the identity slot in priority order whichever pass placed them.
  let continuityTotal = 0;
  const continuityRows: BundleRecord[] = [];
  let continuityCeiling: number | undefined;
  let continuityOpen = true;
  const placed = new Set<BundleRecord>();
  /** Tier and recency of each owner row, so the second pass can keep the §2.2 order. */
  const ownerMeta = new Map<BundleRecord, {id: string; tier: PipTier; reinforcedAt: number; contested: boolean; disputed: boolean}>();
  /** The owner rows the first pass placed: the advertised prefix. The second pass never moves them (stable-prefix rule). */
  const firstPassOwner = new Set<BundleRecord>();
  // PIP P2 (design §2.1): with Continuity on, the identity slots are placed by
  // placePipSlots (brief, then the self slot, then reveal state). Off bots
  // keep exactly the loop below.
  const pipOn = Boolean(options.continuity) && !room;
  if (pipOn) placePipSlots();
  inMemoryAccessPass(() => {
    for(const row of room || pipOn ? [] : identityRows){
      try {
        const record = hydrateMemoryRecord(String(row.id),Number(row.version),access,readingFor(String(row.kind)));
        if (record.kind === "continuity-brief") briefRecords.add(record);
        if (!isPipOwnerKind(record.kind)) { add(record,identity); continue; }
        continuityTotal++;
        continuityRows.push(record);
        if (!continuityOpen) continue;
        if (continuityCeiling === undefined) {
          const base = selected.length ? tokens(render(selected)) : MEMORY_FRAME_TOKENS;
          continuityCeiling = base + Math.floor(Math.max(0, budget - base) / 2);
        }
        const before = selected.length;
        add(record,identity,continuityCeiling);
        if (selected.length === before) continuityOpen = false; else placed.add(record);
      }
      catch (error) { assertMemoryAccess(access); noteRecordOmitted(row.id,row.version); degradedReason="MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE"; if (isPipOwnerKind(String(row.kind))) continuityTotal++; if (row.kind === "continuity-brief") briefLeftOut(error,"read"); }
    }
  });
  /** Standing of an owner row for §2.2: disputed by the stored claim status, contested when counter occasions are open and not yet kept. */
  function standingOf(id: string, row: Record<string, unknown>): {contested: boolean; disputed: boolean} {
    const disputed = row.claim_status === "disputed";
    let entities: string[] = [];
    try { const parsed = JSON.parse(String(row.entities)); if (Array.isArray(parsed)) entities = parsed.map(String); } catch { /* a malformed list has no generation, so no counter */ }
    const generation = generationOf(entities);
    if (!generation) return {contested: false, disputed};
    const counter = readCounter(db, access.botId, id, generation);
    return {contested: !disputed && Boolean(counter && counter.occasions.some(o => !counter.kept.includes(o))), disputed};
  }
  /** §2.1 steps 2 and 3 and the reveal-state part of step 6, whole rows only. Concern slot, compact line,
   * time sense and state line land with the batches that write those rows (they add nothing today). */
  function placePipSlots() {
    type Placed = {record: BundleRecord; section: "brief" | "self" | "reveal"; tier: PipTier; reinforcedAt: number; id: string; contested: boolean; disputed: boolean};
    const sz = (list: BundleRecord[]) => list.length ? tokens(render(list)) : MEMORY_FRAME_TOKENS;
    const brief: BundleRecord[] = [], reveal: BundleRecord[] = [], owner: Array<Placed> = [];
    for (const row of identityRows) {
      try {
        const record = hydrateMemoryRecord(String(row.id),Number(row.version),access,readingFor(String(row.kind)));
        if (record.kind === "continuity-brief") { brief.push(record); briefRecords.add(record); }
        else if (isPipOwnerKind(record.kind)) { continuityTotal++; const meta = {id:record.id,tier:record.pipTier ?? "attested",reinforcedAt:reinforcedAtOf(row.entities,Number(row.created_at)),...standingOf(record.id,row)}; ownerMeta.set(record,meta); owner.push({record,section:"self",...meta}); }
        else reveal.push(record);
      } catch (error) { assertMemoryAccess(access); noteRecordOmitted(row.id,row.version); degradedReason="MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE"; if (isPipOwnerKind(String(row.kind))) continuityTotal++; if (row.kind === "continuity-brief") briefLeftOut(error,"read"); }
    }
    const base = sz(selected), R = Math.max(0, budget - base), half = base + Math.floor(R / 2);
    // Render cache (§2.1): the same inputs replay the same selection. The key adds the budget and the pin base
    // to the design's list, because a different window would otherwise replay a selection that no longer fits.
    const botScope = identityRows.length ? String(identityRows[0].scope_id) : undefined;
    const rows = [...brief,...reveal,...owner.map(o => o.record)];
    const standings = owner.filter(o => o.contested || o.disputed).map(o => `${o.id}:${o.disputed ? "d" : "c"}`).sort();
    const key = createHash("sha256").update(JSON.stringify([rows.map(r => `${r.id}@${r.version}`).sort(),options.continuityOptions ?? null,0,0,false,budget,base,...standings.length ? [standings] : []])).digest("hex");
    let selection: Array<{id: string; version: number; section: Placed["section"]; cutBytes?: number}> | undefined;
    if (botScope) {
      try {
        const cached = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=? AND subject_type='system' AND subject_id='pip-render'").get(pipRenderId(access.botId));
        const parsed = cached ? JSON.parse(String(cached.intent)) : undefined;
        if (parsed?.key === key && Array.isArray(parsed.selection)) selection = parsed.selection;
      } catch { /* a cache that cannot be read is recomputed */ }
    }
    const chosen: Array<{record: BundleRecord; section: Placed["section"]}> = [];
    const fromCache = selection?.map(entry => {
      const record = rows.find(r => r.id === entry.id && r.version === entry.version);
      if (!record) return undefined;
      return {record: entry.cutBytes === undefined ? record : {...record,text:Buffer.from(record.text).subarray(0,entry.cutBytes).toString("utf8"),cutBytes:entry.cutBytes},section:entry.section};
    });
    if (fromCache && fromCache.every(Boolean)) chosen.push(...fromCache as typeof chosen);
    else {
      // Step 2: the brief takes what remains of the half-ceiling after 200 bytes held for the compact concern line.
      if (brief[0]) {
        const ceiling = Math.max(base, half - 200);
        const record = brief[0];
        const fits = (candidate: BundleRecord) => tokens(render([...selected,candidate])) <= ceiling;
        if (fits(record)) chosen.push({record,section:"brief"});
        else {
          const ends = sentenceEnds(record.text);
          for (let i = ends.length - 1; i >= 0; i--) {
            const text = record.text.slice(0,ends[i]).trimEnd();
            const candidate = {...record,text,cutBytes:Buffer.byteLength(text)};
            if (text && fits(candidate)) { chosen.push({record:candidate,section:"brief"}); break; }
          }
        }
      }
      // Step 3: the self slot, at most 30% of what remains after pins, with a third held for observed rows.
      const lead = [...selected,...chosen.map(c => c.record)];
      const selfBase = sz(lead), selfCap = Math.floor(R * 0.3);
      const ordered = selfSlotOrder(owner);
      const observed = ordered.filter(o => o.tier === "observed"), attested = ordered.filter(o => o.tier !== "observed");
      const reserve = observedReservation(selfCap,observed.length > 0);
      let picked: Placed[] = [];
      const place = (list: Placed[], ceiling: number) => {
        for (const row of list) {
          if (picked.includes(row)) continue;
          const trial = selfSlotOrder([...picked,row]);
          if (lead.length + trial.length > MEMORY_HANDLE_LIMIT || tokens(render([...lead,...trial.map(t => t.record)])) > ceiling) return;
          picked = trial;
        }
      };
      place(attested,Math.min(half,selfBase + selfCap - reserve));
      place(observed,Math.min(half,selfBase + selfCap));
      place(attested,Math.min(half,selfBase + selfCap));
      for (const row of picked) chosen.push({record:row.record,section:"self"});
      // Reveal state shares the same half-ceiling, at most 1,024 bytes of lines together.
      let revealBytes = 0;
      for (const record of reveal) {
        const all = [...selected,...chosen.map(c => c.record)];
        const line = Buffer.byteLength(referenceLine(record,all.length + 1));
        if (all.length >= MEMORY_HANDLE_LIMIT || revealBytes + line > 1024 || tokens(render([...all,record])) > half) continue;
        revealBytes += line; chosen.push({record,section:"reveal"});
      }
      if (botScope) {
        try {
          db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','pip-render',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent")
            .run(pipRenderId(access.botId),botScope,JSON.stringify({key,selection:chosen.map(c => ({id:c.record.id,version:c.record.version,section:c.section,...c.record.cutBytes === undefined ? {} : {cutBytes:c.record.cutBytes}}))}));
        } catch { /* the cache is advisory */ }
      }
    }
    for (const {record} of chosen) { selected.push(record); identity.push(record); placed.add(record); if (ownerMeta.has(record)) firstPassOwner.add(record); }
    // Rows that did not fit wait for the second pass, in the same order.
    for (const row of selfSlotOrder(owner)) if (!chosen.some(c => c.record.id === row.record.id && c.record.version === row.record.version)) continuityRows.push(row.record);
  }
  const fillContinuity = () => {
    for (const record of continuityRows) {
      if (placed.has(record)) continue;
      if (selected.length>=MEMORY_HANDLE_LIMIT || selected.some(r => r.id===record.id && r.version===record.version)) return;
      const at = pinned.length + identity.length;
      if (tokens(render([...selected.slice(0,at),record,...selected.slice(at)])) > budget) return;
      selected.splice(at,0,record); identity.push(record); placed.add(record);
    }
  };
  /** Rows placed by the second pass land after the first pass's rows. Only those supplemental rows are put in §2.2 order
   * among themselves: a first-pass row keeps its position, so the advertised prefix and its handles never move. */
  const reorderOwnerRows = () => {
    const slots = selected.flatMap((record,index) => ownerMeta.has(record) && !firstPassOwner.has(record) ? [index] : []);
    const ordered = selfSlotOrder(slots.map(index => ({record:selected[index],...ownerMeta.get(selected[index])!}))).map(row => row.record);
    const inIdentity = identity.flatMap((record,index) => ownerMeta.has(record) && !firstPassOwner.has(record) ? [index] : []);
    slots.forEach((index,n) => { selected[index] = ordered[n]; });
    inIdentity.forEach((index,n) => { identity[index] = ordered[n]; });
  };
  // Reserve recall space while letting checkpoints use the unused pin share.
  // Measure the same framed representation as final delivery, including evidence
  // metadata. A second pass may use recall space left empty after retrieval.
  // The fixed frame (preamble, tags, request boundary) is paid once by every
  // non-empty bundle and is not a record's share: the ceiling sits above it,
  // or a preamble longer than the share would defer every checkpoint behind
  // recall (p09.test.ts, group-member-checkpoint-roll-api.test.ts).
  const frame = MEMORY_FRAME_TOKENS;
  const checkpointCeiling = Math.min(budget,Math.max(frame+896,tokens(render(pinned))+384));
  const deferredCheckpoints: BundleRecord[] = [];
  // Only the dispatched thread's own checkpoint: a direct turn reaches every
  // thread its bot owns for recall, but a sibling's checkpoint is that
  // thread's working state. A busy sibling rolls it on every capture, which
  // revoked this turn at acceptance (a routine waiting for a thread slot:
  // "Context changed"), and ten of them could crowd out the turn's own.
  // A room or project desk thread captures into its room's scope
  // (capture-scope.ts); a checkpoint made before 0.1.61 sits in the thread's
  // conversation scope. Either is the thread's own; the newer one rides.
  const captureScope = threadCaptureScope(access.threadId);
  const ownCheckpoints = [...new Set([captureScope, {kind:"conversation",owner:access.threadId}].map(scope => {
    const row = scopeRow(db, scope.kind,scope.owner);
    if(!row)return '';
    const family=threadCheckpointId(String(row.id),access.threadId);
    return String(db.prepare("SELECT record_id FROM memory_checkpoint_heads WHERE family_id=? AND state='active'").get(family)?.record_id??'');
  }).filter(Boolean))];
  // Driven from the thread's own checkpoint ids by primary key; the scope condition only filters (an index on the scope would walk every chunk it holds).
  const checkpoints = db.prepare("SELECT r.id,r.version FROM json_each(?) j JOIN memory_records r ON r.id=j.value WHERE r.state='active' AND r.owner_pinned=0 AND r.kind='checkpoint'  ORDER BY r.created_at DESC LIMIT 1").all(JSON.stringify(ownCheckpoints)).filter(row=>{ const scope=db.prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=?").get(row.id,row.version); return scope && recallViewHasScope(db,access.view,String(scope.scope_id)); });
  inMemoryAccessPass(() => {
    for (const row of checkpoints) {
      // 1.0.23 fencebundle: read by lines, so a line the owner hid leaves only itself out, never the whole checkpoint (readable.ts
      // CheckpointLines). A line left out only because it is still being checked is withheld for now and told as left out.
      const lines: CheckpointLines = {};
      try {
        // The reader's rule is judged per line inside the read (a line it leaves out is omitted), not against the whole record's mark.
        const record = hydrateMemoryRecord(String(row.id),Number(row.version),access,{...reading,checkpointLines:lines,withheldMessage:options.withheldMessage ?? null});
        if (lines.checking) { noteRecordOmitted(row.id,row.version); degradedReason = "MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE"; }
        if (tokens(render([...selected,record])) <= checkpointCeiling) add(record,checkpoint);
        else deferredCheckpoints.push(record);
      } catch (error) {
        assertMemoryAccess(access);
        // r3 (the owner's real store: a thread whose every checkpoint line the owner denied): a checkpoint with nothing left to show and nothing
        // pending is left out as its settled lines are, untold; any other refusal is told as left out. A read whose allowance ran out answers
        // "not known now" (readable.ts readableMemoryRecord: the limit error) whatever it saw, so it is never taken as settled.
        if (lines.settledEmpty && !isLineageLimit(error) && !reading.allowance.hit) continue;
        noteRecordOmitted(row.id,row.version); degradedReason = "MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE";
      }
    }
  });
  // 1.0.24 recent-work brief (MAIN-RULING membrief, Option A): records only, hydrated and re-proven like a recall hit, in `evidence`.
  // ownerOwnChat already excludes a room (disclosures.ts ownerDirectChat). Episodes are a Continuity kind (pip-kinds.ts): they ride only when pipOn, as the recall route at the PIP episode block does.
  // Owner's own direct thread, first turn only; it is placed after the pins, identity and the thread's checkpoint and before recall, whole rows only, and recall keeps what is left.
  if (options.firstThreadTurn === true && ownerOwnChat && options.ownerTurn === true) {
    const ownSources = new Set([...ownMessageSources(db,access.threadId,options.excludeMessageIds),...(options.excludeSourceIds ?? [])]);
    inMemoryAccessPass(() => {
      for (const ref of recentWorkRefs(db,access.scopeIds,pipOn ? ownScopes : [],Date.now())) {
        try {
          const proof = recallReadingOf();
          const record = hydrateMemoryRecord(ref.id,ref.version,access,proof);
          if (options.withheldMessage && recordRestsOnWithheldMessage(proof.allowance,record.id,record.version,options.withheldMessage,false,ownerReader)) { noteRecordOmitted(record.id,record.version); continue; }
          if (!citesOnly(record,ownSources)) add(record,evidence);
        } catch (error) { assertMemoryAccess(access); noteRecordOmitted(ref.id,ref.version); if (!ownerRecall && (isLineageLimit(error) || recallProof.hit)) recallPartial = true; }
      }
    });
  }
  if (query.trim()) {
    // The dispatching message is captured before its own bundle is built, so
    // recall would otherwise hand the engine its current request back as a
    // remembered "source" chunk (MEMJSON2). Any record whose evidence rests
    // solely on this turn's own messages is left out of recall; pins and the
    // thread checkpoint are untouched (a pin is an owner constraint, and the
    // checkpoint is one record summarising the whole thread).
    // Likewise a notebook the prompt already carries whole (the bot's
    // MEMORY.md, its team brief) is not recalled again as imported chunks.
    const ownSources = new Set([...ownMessageSources(db,access.threadId,options.excludeMessageIds),...(options.excludeSourceIds ?? [])]);
    try {
      const result = await searchMemory(query,access,bridge,{limit:20,signal:options.signal,evolutionPolicy,withheldMessage:options.withheldMessage,allowance:recall,workBudget:frameWork,ownerTurn:options.ownerTurn});
      degradedReason = result.degradedReason ?? degradedReason;
      const recallCut = result as {missed?: boolean; nextCursor?: unknown};
      // q1023-leftout (MAIN-RULING 2026-11-26T23:34:31Z, REMOVAL 2026-11-27T02:36:43Z): on the owner's own direct turn a recall that
      // ended at its own time or scan budget, or read the reader's rows before the word index was there, is memory's own pace, not
      // something left out of this reply. memremove-b R5 (MAIN-RULING simplify, SIMPLIFY R5): a PAGED answer is different: a readable
      // record lies past the cursor, so it is counted for the owner too and the bot is told to search again. A record whose own check
      // could not finish is left out and marks nothing (MAIN-RULING 2026-11-28T17:46:44Z (2)). Every other reader keeps the count.
      if (result.degradedReason && recallCut.missed && (!ownerOwnChat || recallCut.nextCursor !== undefined)) degradedLeftOut = true;
      if ((result as {partial?: boolean}).partial) recallPartial = true;
      inMemoryAccessPass(() => {
        for (const hit of result.hits) {
          try {
            const proof = recallReadingOf();
            const record = hydrateMemoryRecord(hit.id,hit.version,access,proof);
            // A sibling thread's checkpoint stays out of recall as well: it is
            // that thread's working state, and it rolls under this turn.
            if (record.kind==="checkpoint" && !ownCheckpoints.includes(record.id)) continue;
            if (options.withheldMessage && recordRestsOnWithheldMessage(proof.allowance,record.id,record.version,options.withheldMessage,false,ownerReader)) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
            if (!citesOnly(record,ownSources)) add(record,evidence);
          }
          catch (error) { assertMemoryAccess(access); noteRecordOmitted(hit.id,hit.version); degradedReason = "MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE"; if (!ownerRecall && (isLineageLimit(error) || recallProof.hit)) recallPartial = true; }
        }
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      assertMemoryAccess(access);
      degradedReason = "MEMORY_RECALL_UNAVAILABLE"; degradedLeftOut = true;
      noteRecallDegraded("turn", causeOf(error), { hits: 0, ms: 0, index: "unknown", outcome: "empty" });
      // q1024-memhonest (GAPCHECK 13): a recall that threw is the newest recall too, so the Memory page says it found nothing
      noteTurnRecallHealth({ at: Date.now(), smart: false, hits: 0, cut: "unavailable" });
    }
    // PIP episodes (design 1.2): recall only, merged after the shared search, direct owner turns with Continuity on.
    if (pipOn && access.botId) {
      for (const hit of episodeHits(db,access.botId,query)) {
        try {
          const proof = recallReadingOf();
          const record = hydrateMemoryRecord(hit.id,hit.version,access,proof);
          if (options.withheldMessage && recordRestsOnWithheldMessage(proof.allowance,record.id,record.version,options.withheldMessage,false,ownerReader)) { noteRecordOmitted(record.id,record.version); continue; }
          if (!citesOnly(record,ownSources)) add(record,evidence);
        } catch (error) { assertMemoryAccess(access); noteRecordOmitted(hit.id,hit.version); if (!ownerRecall && (isLineageLimit(error) || recallProof.hit)) recallPartial = true; }
      }
    }
  }
  for (const record of deferredCheckpoints) add(record,checkpoint);
  fillContinuity();
  if (pipOn) reorderOwnerRows();
  options.signal?.throwIfAborted();
  assertMemoryAccess(access);
  // The optional await may have invalidated source revisions without changing policy.
  // The thread's own checkpoint may also have rolled meanwhile (recall waits on
  // the worker that captures this turn's prompt): that version is stale, not
  // revoked, exactly as at delivery, and stays in the bundle unless its
  // current version can take its place. The current one is preferred (0.1.61
  // final check 2, N1: a room member should read the room's notes as they are
  // now), under the same checks as any record here: hydrated now, the
  // reader's withheld rule, the budget.
  const successor = (record: BundleRecord): BundleRecord | undefined => {
    if (record.pinned || record.kind !== 'checkpoint') return undefined;
    const family=checkpointFamily(db,record.id,record.version);
    const row=family?.thread_id===access.threadId && family.state==='active' && family.record_id
      ? {id:String(family.record_id),version:Number(family.record_version)}
      : supersededThreadCheckpoint(record.id,record.version,access)
        ? db.prepare("SELECT id,version FROM memory_records WHERE id=? AND state='active' AND owner_pinned=0 ORDER BY version DESC LIMIT 1").get(record.id) : undefined;
    if (!row || selected.some(r => r.id===row.id && r.version===Number(row.version))) return undefined;
    try {
      // This is a newly hydrated selection before disclosure, never a receipt retarget.
      const next = hydrateMemoryRecord(String(row.id),Number(row.version),access,{...reading,checkpointLines:{}});
      if (options.withheldMessage && restsOnWithheld(allowance,next,options.withheldMessage,ownerReader)) return undefined;
      const index = selected.indexOf(record);
      return tokens(render([...selected.slice(0,index),next,...selected.slice(index+1)])) <= budget ? next : undefined;
    } catch { assertMemoryAccess(access); return undefined; }
  };
  inMemoryAccessPass(() => {
    for (const record of [...selected]) {
      const next = successor(record);
      if (next) {
        selected[selected.indexOf(record)] = next;
        for (const list of [identity,checkpoint,evidence]) { const index=list.indexOf(record); if (index>=0) list[index] = next; }
        continue;
      }
      try {
        // a recall hit is re-proven from recall's own proof budget, the rest from the turn's
        const proof = evidence.includes(record) ? recallReadingOf() : briefRecords.has(record) || briefKind(record.kind) ? briefReading : reading;
        const current = reproveDisclosed(record,access,proof,options.withheldMessage);
        if (!sameRecord(current,record)) throw new Error("MEMORY_RECORD_CHANGED");
        // The reader's own rule too: what it may see can change while recall
        // waits (a receipt revoked with no policy change; Astra P1 #1).
        if (options.withheldMessage && restsOnWithheld(proof.allowance,record,options.withheldMessage,ownerReader)) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
      } catch (error) {
        assertMemoryAccess(access);
        if (evidence.includes(record) && !ownerRecall && (isLineageLimit(error) || recallProof.hit)) recallPartial = true;
        if (briefRecords.has(record)) briefLeftOut(error,"proof");
        if (record.pinned && (isLineageLimit(error) || allowance.hit)) throw new MemoryPinProjectionPending();
        const withheldPin = record.pinned && pinRestsOnWithheldReply(allowance,record.id,record.version,options.withheldMessage,ownerReader);
        // B2 (spec r3 2.3): a pin forgotten while this turn was built is dropped like a withheld one, but not told as withheld
        const forgottenPin = record.pinned && (withheldPin ? pinForgotten(db,record.id,record.version) : ownerForgotPin(db,error,record.id,record.version));
        if (record.pinned && !withheldPin && !forgottenPin) throw new Error("MEMORY_PIN_UNAVAILABLE: repair or unpin the owner constraint before dispatch");
        if (forgottenPin && pinned.includes(record)) pinned.splice(pinned.indexOf(record),1);
        if (withheldPin && !forgottenPin) {
          withheldPins.push({id:record.id,version:record.version});
          pinned.splice(pinned.indexOf(record),1);
        }
        noteRecordOmitted(record.id,record.version);
        selected.splice(selected.indexOf(record),1);
        for (const list of [identity,checkpoint,evidence]) { const index=list.indexOf(record); if (index>=0) list.splice(index,1); }
        if (!withheldPin && !forgottenPin) { degradedReason="MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE"; degradedLeftOut = true; }
      }
    }
  });
  // q1024-memtruth (ASTRA-MEMCLAIMS row 3): owner pins the frame had no room for stay addressable: the bot is given each one's id and
  // version for memory_get, which reads it through the same scoped checks (the prompt limits are kept; only the addresses are added).
  const text = render(selected) + pinAddresses;
  // bot email (5.4): marks are transitive, so a turn whose frame carries an email-derived memory marks its own replies
  if (selected.some(record => record.emailDerived)) markTurnEmailDerived(access.threadId);
  // NOLIMITS v1 V1: any selected record not proven clean by test T marks the turn memory (one query; a failed lookup marks)
  const memoryVerdict = selected.length ? memoryRecordsVerdict(database(), selected, access.threadId, access.botId) : "clean";
  if (memoryVerdict !== "clean") markTurnOutside(access.threadId, "memory", undefined, undefined, memoryVerdict === "own-thread" ? BUNDLE_OWN_THREAD_SITE : BUNDLE_MEMORY_SITE);
  // Not part of the model text: the owner is told how much of it was brought.
  const continuity = options.continuity && !room ? {brought: identity.filter(record => isPipOwnerKind(record.kind)).length, total: continuityTotal} : undefined;
  const sourceVersions = [...new Map(selected.flatMap(r=>r.evidence).map(e=>[JSON.stringify([e.sourceId,e.revision]),{id:e.sourceId,revision:e.revision}])).values()];
  const bundle: BoundedMemoryBundle = {evolutionPolicyRevision:evolutionPolicy.revision,bundleId:randomUUID(),text,policyRevision:access.policyRevision,deletionEpoch:access.deletionEpoch,tokenCount:tokens(text),recordVersions:selected.map(r=>({id:r.id,version:r.version})),sourceVersions,pinned,identity,checkpoint,evidence,...continuity?{continuity}:{},...degradedReason?{degradedReason}:{},...withheldPins.length?{withheldPins:Object.freeze(withheldPins.map(pin=>Object.freeze({...pin})))}:{},...droppedPins.length?{droppedPins:Object.freeze(droppedPins.map(pin=>Object.freeze({...pin})))}:{},...recallPartial?{recallPartial:true as const}:{}};
  // Keep an immutable original across async transport and prevent caller-forged bundles.
  for (const record of selected) { for (const handle of record.evidence) Object.freeze(handle); Object.freeze(record.evidence); Object.freeze(record); }
  for (const row of bundle.recordVersions) Object.freeze(row);
  for (const row of bundle.sourceVersions) Object.freeze(row);
  Object.freeze(bundle.recordVersions); Object.freeze(bundle.sourceVersions);
  Object.freeze(pinned); Object.freeze(identity); Object.freeze(checkpoint); Object.freeze(evidence); Object.freeze(bundle);
  bundles.set(bundle,{access,records:selected,ownerTurn:options.ownerTurn,pinAt,pinRows,fenceOmissions:omittedMemoryLines.size + new Set([...omittedRecords,...withheldPins.map(pin=>pin.id + "\0" + pin.version)]).size + (degradedLeftOut && !omittedRecords.size ? 1 : 0),recall:new Set(evidence),...options.withheldMessage?{withheldMessage:options.withheldMessage}:{}});
  // MURAGE_TURN_TRACE: one line per build, so a dispatch that builds twice shows it.
  turnTrace(access.threadId).mark("memory.bundle.built");
  return bundle;
}

/** An owner pin whose words rest on a reply bots no longer see: one the owner
 * forgot, or one made with something forgotten, deleted or changed, anywhere
 * down its evidence (replay-lineage.ts), or one the reader's own transcript
 * leaves out. A check that cannot finish counts as resting on one. */
function pinRestsOnWithheldReply(allowance: LineageAllowance, id: string, version: number, withheldMessage?: (threadId: string, messageId: string, allowance: LineageAllowance, verdict?: { checking?: boolean }) => boolean, markReader?: LineageReader): boolean {
  try {
    const withheld=recordRestsOnWithheldMessage(allowance,id,version,withheldMessage,true,markReader);
    if (allowance.hit) throw new MemoryPinProjectionPending();
    return withheld;
  } catch {
    // An exception is not a finished withheld verdict. Structural exclusions return true above.
    throw new MemoryPinProjectionPending();
  }
}

/** Source ids captured from the given messages of the dispatching thread. */
function ownMessageSources(db: ReturnType<typeof database>, threadId: string, messageIds: readonly string[] | undefined): Set<string> {
  const ids = [...new Set((messageIds ?? []).filter(id => typeof id === "string" && id))];
  if (!ids.length) return new Set();
  const rows = db.prepare("SELECT id FROM memory_sources WHERE thread_id=? AND message_id IN (SELECT value FROM json_each(?))").all(threadId,JSON.stringify(ids));
  return new Set(rows.map(row => String(row.id)));
}
/** True when every evidence handle of a record points at one of the sources. */
function citesOnly(record: BundleRecord, sources: Set<string>): boolean {
  return sources.size > 0 && record.evidence.length > 0 && record.evidence.every(handle => sources.has(handle.sourceId));
}

type PinReference = { id: string; version: number };
/** The admitted view is immutable. Equal stamps skip enumeration and membership probes. */
const pinCache = new Map<string, { stamp: string; rows: PinReference[] }>();
function authoritativePins(access: MemoryAccess, room: boolean, stamp: string | undefined): PinReference[] {
  const db = database(), key = JSON.stringify([access.view, room, access.scopeDigest]);
  if (!ownerPinIndexPresent(db) || !optionalIndexReady(db, OWNER_PIN_INDEX)) throw new MemoryPinProjectionPending();
  const cached = stamp === undefined ? undefined : pinCache.get(key);
  if (cached && cached.stamp === stamp) return cached.rows;
  let refs: Array<{ id: unknown; version: unknown; scope_id: unknown }>;
  try { refs = db.prepare("SELECT id,version,scope_id FROM memory_records INDEXED BY memory_records_pinned WHERE owner_pinned=1 AND state='active' LIMIT 2049").all() as typeof refs; }
  catch { throw new MemoryPinProjectionPending(); }
  if (refs.length > 2048) throw new MemoryPinSetTooLarge();
  const members = refs.filter(ref => recallViewHasScope(db, access.view, String(ref.scope_id)) && (!access.scopeDigest || memoryAccessHasScope(access, String(ref.scope_id))));
  const rows = db.prepare(`SELECT r.id,r.version FROM json_each(?) j JOIN memory_records r ON r.id=json_extract(j.value,'$[0]') AND r.version=json_extract(j.value,'$[1]') WHERE state='active' AND owner_pinned=1 AND r.kind NOT IN ${PIP_ALL_KINDS_SQL}
    ${room ? "AND NOT EXISTS (SELECT 1 FROM memory_record_details d WHERE d.record_id=r.id AND d.record_version=r.version AND d.partition='identity')" : ""} ORDER BY r.id,r.version`).all(JSON.stringify(members.map(ref => [ref.id, ref.version])))
    .map(row => ({ id: String(row.id), version: Number(row.version) }));
  if (stamp !== undefined && pinStamp() === stamp) {
    if (pinCache.size >= 64) pinCache.delete(pinCache.keys().next().value!);
    pinCache.set(key, { stamp, rows });
  }
  return rows;
}
/** Before the first engine write only. A changed stamp asks the database; it never refuses by itself. */
export function assertMemoryPinsAtSubmission(bundle: MemoryBundle): void {
  const trusted = bundles.get(bundle);
  if (!trusted) throw new MemoryPinProjectionPending();
  const stamp = pinStamp();
  if (stamp !== undefined && stamp === trusted.pinAt) return;
  try {
    const rows = authoritativePins(trusted.access, accessIncludesRoom(trusted.access), stamp);
    if (JSON.stringify(rows) === JSON.stringify(trusted.pinRows)) return;
  } catch { /* Unknown and overflow both refuse this changed write boundary. */ }
  throw new MemoryPinProjectionPending();
}
/** A pin whose read was refused because the owner forgot it (an owner tombstone on the record or this version). Runs only on that refusal,
 * one probe of UNIQUE(target_type,target_id,revision): the normal turn reads nothing more. */
function ownerForgotPin(db: ReturnType<typeof database>, error: unknown, id: string, version: number): boolean {
  if (!(error instanceof Error) || error.message !== "MEMORY_RECORD_UNAVAILABLE") return false;
  return pinForgotten(db, id, version);
}
function pinForgotten(db: ReturnType<typeof database>, id: string, version: number): boolean {
  return Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1").get(id, version));
}
/** The authority stamp at which a bundle last passed the record loop below, per bundle. */
const bundleCheckedAt = new WeakMap<object, string>();
/** Must run immediately before the adapter call, after all other asynchronous setup.
 * The access check runs every time; the per-record rehydration and withheld-source walk are
 * memoised per (bundle, authority epoch): they read only what the epoch tracks (authority-epoch.ts). */
/** Producer owner: recall-scope (branded frame); consumer owner: recall-s1s2g (live receipt).
 * A new certificate must re-prove the same words before replacing the frame's private reader binding. */
export function revalidateMemoryBundle(bundle: MemoryBundle, access: MemoryAccess): MemoryAccess {
  const trusted = bundles.get(bundle);
  if (!trusted || trusted.access !== access) throw new Error('MEMORY_BUNDLE_UNTRUSTED');
  const renewed = revalidateMemoryAccess(access);
  if (renewed === access) return access;
  bundles.set(bundle, { ...trusted, access: renewed });
  bundleCheckedAt.delete(bundle);
  try { assertMemoryBundle(bundle, renewed); return renewed; }
  catch (error) { bundles.set(bundle, trusted); bundleCheckedAt.delete(bundle); throw error; }
}

export function assertMemoryBundle(bundle: MemoryBundle, access: MemoryAccess) {
  const trusted = bundles.get(bundle);
  if (!trusted || trusted.access !== access) throw new Error("MEMORY_BUNDLE_UNTRUSTED");
  if (bundle.tokenCount !== tokens(bundle.text)) throw new Error("MEMORY_BUNDLE_BUDGET_MISMATCH");
  assertMemoryAccess(access);
  const stamp = authorityStamp();
  if (stamp !== undefined && bundleCheckedAt.get(bundle) === stamp) return;
  // the check re-proves what the build just proved (kept verdicts answer it), on allowances of its own, so a turn whose allowance is spent does
  // not fail here. 1.0.7 routine-replay-limit: each group on the budget it was proven from at build (recall hits on recallProofBudget, the
  // continuity brief on briefBudget, the rest on a tool read's), never the whole frame on ONE tool read's 100 ms: on a slow or cold machine
  // that one allowance ran out on a frame the build had proven, and every rebuild ended the same way, down to a turn sent with no memory.
  // Bounded: at most three tool allowances, 300 ms of timed reads, whatever the frame holds.
  // judged with trusted.withheldMessage below, the rule the bundle was built with
  const reading = { allowance: LineageAllowance.tool(), withheldMessage: null, ownerTurn: trusted.ownerTurn };
  const ownerReader = trusted.ownerTurn === true && ownerDirectChat(access.threadId, access) ? OWNER_TURN_READER : undefined;
  const recallReading = { allowance: recallProofBudget(), withheldMessage: null, ownerTurn: trusted.ownerTurn }, briefReading = { allowance: briefBudget(), withheldMessage: null, ownerTurn: trusted.ownerTurn };
  inMemoryAccessPass(() => {
    for (const record of trusted.records) {
      // (memfinal: in the owner's own turn each recall record on an allowance of its own, as it was proven at build)
      const proof = trusted.recall.has(record) ? (trusted.ownerTurn === true && memoryAccessIsOwnerAudience(access) ? { ...recallReading, allowance: LineageAllowance.tool(TURN_LINEAGE_NODES) } : recallReading) : record.kind === "continuity-brief" || record.kind === "reveal-state" ? briefReading : reading;
      const current = reproveDisclosed(record,access,proof,trusted.withheldMessage);
      if (!sameRecord(current,record)) throw new Error("MEMORY_CONTEXT_REVOKED");
      // What this reader may see is checked afresh at dispatch (Astra P1 #1).
      if (trusted.withheldMessage && restsOnWithheld(proof.allowance,record,trusted.withheldMessage,ownerReader)) throw new Error("MEMORY_CONTEXT_REVOKED");
    }
  });
  // Re-read after the loop: a stamp taken before it that has since moved is not a pass at that stamp.
  if (stamp !== undefined && authorityStamp() === stamp) bundleCheckedAt.set(bundle, stamp);
}
