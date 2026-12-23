// B34 Q03 and Q13 join adapters (Claude 4 lane) for Claude 5's runner
// (lane-5/B34-ADAPTER-CONTRACT.md; runner sha256 06576480…b67a).
//
// Tier: isolated-server with the scripted fake Claude CLI and the scripted
// deterministic extractor in ./b34-scripted-extractor.ts, installed in the
// server process by launch.instrumentationSource. Known zero cost; no network,
// model or credential. Extraction and grounding answers are frozen fixture
// decisions; everything else is product behaviour: capture, the worker's
// consolidation, span validation, grounding, activation, supersession,
// budget deferral, indexing and dispatch.
//
// Memory arises only from turns sent through ctx.send; setup HTTP goes
// through ctx.setup. Q13 can prepare the fixture reply's capture and make
// an unrelated source due for another limit (see runQ13). Canaries appear only in
// distilled fact text, never in a sent message (lane-5/CLAUDE4-ADAPTER-HANDOFF.md
// note 2). Check details carry identifiers, counts and states only.
//
// Importing this module has no side effect. The types come from the local
// structural mirror because scripts/b34-receipt-matrix.ts is absent here.
import { personalityImprint } from "../../../shared/bot-identity.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE } from "../../../shared/memory.ts";
import type { AdapterArtifactsFor, AdapterRecordRef, B34Adapter, B34AdapterContext, Bot, Dump } from "./b34-adapter-types.ts";
import { B34_EXTRACTOR_INSTANCE_ID, B34_Q03, B34_Q13, b34Sha256, readB34ExtractorLedger, type B34LedgerEntry, type B34RuleId } from "./b34-scripted-extractor.ts";
import { OWNER_FIRST_MAX_DEFER_MS } from "../../owner-first.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A captured source's extraction asks the owner-first gate first (worker-controller.ts completedSource): on an overloaded computer,
 * a loaded CI runner included, it waits up to OWNER_FIRST_MAX_DEFER_MS before its consolidation intent exists, and the idle
 * retry after a restore waits the same way. A wait for either outlasts that bound. */
const OWNER_FIRST_WAIT_MS = OWNER_FIRST_MAX_DEFER_MS + 30_000;

const EXTRACTOR_MODULE_URL = new URL("./b34-scripted-extractor.ts", import.meta.url).href;
/** Preload source: dump every fake Claude turn, then install the scripted extractor. */
export const B34_EXTRACTOR_INSTRUMENTATION = [
  // MAIN RULING: this scripted learning journey uses an idle host; shared-runner load must not defer its extractor.
  // Owner-turn, typing and engine-start admission remain active; owner-first.test.ts verifies the real sampler.
  `const {systemLoad}=await import(${JSON.stringify(new URL("../../system-load.ts", import.meta.url).href)});systemLoad.start=()=>{};`,
  "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';",
  `const b34Extractor=await import(${JSON.stringify(EXTRACTOR_MODULE_URL)});`,
  "await b34Extractor.installB34ScriptedExtractor();",
].join("\n");

/** Q13 only: the server records every job id the controller is asked to run from a completed source, with whether it runs as the
 * owner's own request (worker-controller.ts completedSource(jobId, owner); a build before the owner path has completedSource(jobId)).
 * Observation only: the run is unchanged. */
const Q13_SOURCE_RUNS = join(tmpdir(), `b34-q13-source-runs-${randomUUID()}.log`);
/** Q13 only: the unrelated note's fixture row is due, and the budget is still exhausted until the save. An idle pass in between
 * would claim it, defer it again for the budget, and the save would then rightly release it (macOS nightly 49847739032). */
const Q13_SCAN_HOLD = join(tmpdir(), `b34-q13-scan-hold-${randomUUID()}`);
const B34_Q13_INSTRUMENTATION = [
  B34_EXTRACTOR_INSTRUMENTATION,
  `const {appendFileSync}=await import("node:fs");globalThis.__b34SourceRun=(jobId,owner)=>appendFileSync(${JSON.stringify(Q13_SOURCE_RUNS)},jobId+" "+(owner?1:0)+"\\n");`,
  "const {registerHooks}=await import('node:module');",
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/memory/worker-controller.ts'))return loaded;",
  "  const source=String(loaded.source),anchor=/completedSource\\(jobId:string(,owner=false)?\\)\\{/;",
  "  if(!anchor.test(source))throw new Error('source-run probe anchor moved');",
  "  return {...loaded,source:source.replace(anchor,match=>match+'globalThis.__b34SourceRun?.(jobId,arguments[1]===true);')};}});",
  // q1026-relfixN1 (macOS nightly 49847739032, :88): while the scan hold exists the idle consolidation scan (index.ts onIdleConsolidation)
  // finds nothing; every scan it enters is counted, held or not, so a run can wait for the idle passes that follow a fixture write
  `const {existsSync:b34ScanHeld}=await import("node:fs");globalThis.__b34IdleScan=()=>{appendFileSync(${JSON.stringify(`${Q13_SCAN_HOLD}.seen`)},"1\\n");return b34ScanHeld(${JSON.stringify(Q13_SCAN_HOLD)});};`,
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/index.ts'))return loaded;",
  "  const source=String(loaded.source),anchor='timedStep(\"memory.idle.consolidation-scan\",()=>{';",
  "  if(!source.includes(anchor))throw new Error('idle-scan hold anchor moved');",
  "  return {...loaded,source:source.replace(anchor,anchor+'if(globalThis.__b34IdleScan?.())return [];')};}});",
].join("\n");
const idleScans = () => existsSync(`${Q13_SCAN_HOLD}.seen`) ? readFileSync(`${Q13_SCAN_HOLD}.seen`, "utf8").split("\n").filter(Boolean).length : 0;
/** Q13 terminal roll only (q1025-nightlyfix4 (D), the macOS nightly's order made deterministic): while the hold file exists the controller's
 * checkpoint roll answers "gate closed" (worker-controller.ts refreshCheckpoint's own null), as it does under a held turn on a slow runner,
 * so the owner statement's owed checkpoint is still unrolled when its reply ends the turn and the turn-end roll (terminal.ts) covers it. */
const Q13_ROLL_HOLD = "b34-q13-roll-hold";
const Q13_REPLY_GATE = "b34-q13-reply-gate";
const Q13_ROLL_RESULT = "b34-q13-roll-result";
function q13TerminalInstrumentation(interrupt: boolean) {
  return [
    B34_Q13_INSTRUMENTATION,
    "const {existsSync:b34HoldExists,writeFileSync:b34Write}=await import('node:fs');",
    "const {join:b34Join}=await import('node:path');",
    "const b34Path=file=>b34Join(process.env.MURAGE_DATA_DIR,file);",
    `process.env.FAKE_CLAUDE_HOLD_MARKER=${JSON.stringify(B34_Q13.statement)};process.env.FAKE_CLAUDE_HOLD_GATE=b34Path(${JSON.stringify(Q13_REPLY_GATE)});`,
    `globalThis.__b34RollHold=()=>b34HoldExists(b34Path(${JSON.stringify(Q13_ROLL_HOLD)}));`,
    // Prepare the reply and warm its checkpoint readers before measuring the handoff.
    // The interruption control still exercises the cold capture and roll.
    interrupt ? "" : [
      `const {database:b34Db}=await import(${JSON.stringify(new URL("../../database.ts", import.meta.url).href)});`,
      `const {claimMemoryJob:b34Claim,publishMemoryWork:b34Publish}=await import(${JSON.stringify(new URL("../jobs.ts", import.meta.url).href)});`,
      `const {captureWork:b34Capture}=await import(${JSON.stringify(new URL("../chunks.ts", import.meta.url).href)});`,
      `const {writetimeSourceState:b34SourceState}=await import(${JSON.stringify(new URL("../consolidate.ts", import.meta.url).href)});`,
      `const {prepareLineageCache:b34PrepareLineage}=await import(${JSON.stringify(new URL("../replay-lineage.ts", import.meta.url).href)});`,
      `const {withPreparedStatementReuse:b34Prepared}=await import(${JSON.stringify(new URL("../../io-budget.ts", import.meta.url).href)});`,
      "globalThis.__b34PrepareRoll=(claim,replyId,roll)=>b34Prepared(()=>{",
      "  const source=b34Db().prepare(\"SELECT s.*,j.id AS job_id,j.status AS job_status FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE s.id=? AND j.stage='capture' AND j.stage_version='1'\").get('message:'+claim.threadId+':'+replyId);",
      "  if(!source)throw new Error('terminal fixture reply has no capture job');",
      "  if(source.job_status!=='complete'){",
      "    const work=b34Claim(claim.generation,Date.now(),undefined,{jobId:source.job_id});",
      "    if(!work)throw new Error('terminal fixture could not claim reply capture');",
      "    b34Publish(work,claim.generation,b34Capture(work));}",
      "  b34SourceState(source);b34PrepareLineage();return roll();});",
    ].join("\n"),
    "let b34InterruptCode=0;",
    "globalThis.__b34TerminalRoll=(claim,replyId,roll)=>{const held=globalThis.__b34RollHold();",
    "  const result=held&&globalThis.__b34PrepareRoll?globalThis.__b34PrepareRoll(claim,replyId,roll):roll();",
    // The roll's own setImmediate handoffs have run when this result becomes visible.
    `  if(held)setImmediate(()=>b34Write(b34Path(${JSON.stringify(Q13_ROLL_RESULT)}),result+" "+b34InterruptCode));};`,
    // The same connection must interrupt a real SQL statement under the original terminal grant.
    interrupt ? [
      "globalThis.__b34InterruptRoll=db=>{if(!globalThis.__b34RollHold())return;",
      "  try{db.prepare('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000) SELECT sum(x) FROM n').get();}",
      "  catch(e){b34InterruptCode=e.errcode;throw e;}};",
    ].join("\n") : "",
    "registerHooks({load(url,context,next){const loaded=next(url,context);const source=String(loaded.source);",
    "  if(url.endsWith('/server/memory/worker-controller.ts')){",
    "    const anchor=/private refreshCheckpoint\\(jobId:string,startingOnly=false,[^)]*\\)[^{]*\\{/;",
    "    if(!anchor.test(source))throw new Error('roll-hold anchor moved');",
    "    return {...loaded,source:source.replace(anchor,match=>match+'if(globalThis.__b34RollHold())return null;')};}",
    "  if(url.endsWith('/server/index.ts')){",
    "    const anchor='materializeTerminalMemory(internalCapabilities, claim, replyId, jobId => memoryWorker.completedSource(jobId))';",
    "    if(!source.includes(anchor))throw new Error('terminal roll observation anchor moved');",
    "    return {...loaded,source:source.replace(anchor,'globalThis.__b34TerminalRoll(claim,replyId,()=>'+anchor+')')};}",
    interrupt ? [
      "  if(url.endsWith('/server/memory/consolidate.ts')){",
      "    const anchor='function judge(db:DatabaseSync){';",
      "    if(!source.includes(anchor))throw new Error('checkpoint interrupt anchor moved');",
      "    return {...loaded,source:source.replace(anchor,anchor+'if(maxPayloadBytes!==undefined)globalThis.__b34InterruptRoll(db);')};}",
    ].join("\n") : "",
    "  return loaded;}});",
  ].join("\n");
}
const sourceRuns = () => existsSync(Q13_SOURCE_RUNS) ? readFileSync(Q13_SOURCE_RUNS, "utf8").split("\n").filter(Boolean).map(line => { const [jobId, owner] = line.split(" "); return { jobId, owner: owner === "1" }; }) : [];

/** Room for every turn's extraction and grounding. The defaults are 6 calls per minute and a
 * 60000 daily output allowance; extraction reserves 2000 and grounding 64. */
const OPEN_BUDGET = Object.freeze({ callsPerMinute: 60, ceiling: { input: 10_000_000, output: 2_000_000 } });
const OWNER_FACT_LINE = "(the owner said; fact)";
const BUDGET_LIMITED_REASON = "A configured token or call limit prevents synthesis.";

type Row = Record<string, unknown>;
interface SourceRow { id: string; revision: number; threadId: string; turnId: string | null; speaker: string; outcome: string }
interface RecordRow { id: string; version: number; kind: string; state: string; text: string; assertion: string; validTo: number | null; supersedesId: string | null; ownerPinned: number; partition: string | null; entities: string | null; basis: string | null }
interface Intent { status?: string; reason?: string; retryAfter?: number | null; updatedAt?: number }

const one = (ctx: B34AdapterContext, sql: string, ...values: Array<string | number>) => ctx.db().prepare(sql).get(...values) as Row | undefined;
const all = (ctx: B34AdapterContext, sql: string, ...values: Array<string | number>) => ctx.db().prepare(sql).all(...values) as Row[];
const ref = (record: { id: string; version: number }): AdapterRecordRef => ({ id: record.id, version: record.version });
const utcDay = () => new Date().toISOString().slice(0, 10);
const sameSet = (left: string[], right: string[]) => new Set(left).size === new Set(right).size && right.every(item => left.includes(item));

/** Lines inside the remembered-context frame of one request (same parsing as the runner's frame()). */
function frame(text: string | null | undefined): string[] {
  const start = `${MEMORY_REFERENCE_PREAMBLE}\n${MEMORY_REFERENCE_OPEN}\n`, at = text?.indexOf(start) ?? -1;
  if (!text || at < 0) return [];
  const end = text.indexOf(`\n${MEMORY_REFERENCE_CLOSE}`, at + start.length);
  return end < 0 ? [] : text.slice(at + start.length, end).split("\n");
}
const content = (dump: Dump) => String(dump.prompt?.message?.content ?? "");
const system = (dump: Dump) => String(dump.systemPrompt ?? "");

function sourceByText(ctx: B34AdapterContext, threadId: string, text: string, owner: boolean): SourceRow | undefined {
  const row = one(ctx, `SELECT s.id,s.revision,s.thread_id,s.turn_id,s.speaker,s.outcome FROM memory_sources s
    JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
    WHERE s.thread_id=? AND s.state='active' AND s.kind='text' AND ${owner ? "s.speaker='owner'" : "s.speaker!='owner'"}
    AND json_extract(v.payload,'$.text')=? ORDER BY v.created_at DESC LIMIT 1`, threadId, text);
  return row && { id: String(row.id), revision: Number(row.revision), threadId: String(row.thread_id), turnId: row.turn_id === null ? null : String(row.turn_id), speaker: String(row.speaker), outcome: String(row.outcome) };
}
const sourceText = (ctx: B34AdapterContext, source: SourceRow) =>
  one(ctx, "SELECT json_extract(payload,'$.text') AS text FROM memory_source_versions WHERE source_id=? AND revision=?", source.id, source.revision)?.text;
const captureComplete = (ctx: B34AdapterContext, source: SourceRow) =>
  Boolean(one(ctx, "SELECT 1 AS ok FROM memory_jobs WHERE source_id=? AND source_revision=? AND stage='capture' AND status='complete'", source.id, source.revision));
/** Consolidation intent persisted by consolidate.ts:127 (subject consolidation or consolidation-pending). */
function intentFor(ctx: B34AdapterContext, sourceId: string): Intent | undefined {
  const row = one(ctx, "SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.sourceId')=? ORDER BY rowid DESC LIMIT 1", sourceId);
  if (!row) return undefined;
  try { return JSON.parse(String(row.intent)) as Intent; } catch { return undefined; }
}
function recordsCiting(ctx: B34AdapterContext, sourceId: string): RecordRow[] {
  return all(ctx, `SELECT DISTINCT r.id,r.version,r.kind,r.state,r.text,r.assertion,r.valid_to,r.supersedes_id,r.owner_pinned,d.partition,d.entities,d.confidence_basis
    FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version
    LEFT JOIN memory_record_details d ON d.record_id=r.id AND d.record_version=r.version WHERE e.source_id=?`, sourceId).map(row => ({
    id: String(row.id), version: Number(row.version), kind: String(row.kind), state: String(row.state), text: String(row.text), assertion: String(row.assertion),
    validTo: row.valid_to === null ? null : Number(row.valid_to), supersedesId: row.supersedes_id === null ? null : String(row.supersedes_id), ownerPinned: Number(row.owner_pinned),
    partition: row.partition === null ? null : String(row.partition), entities: row.entities === null ? null : String(row.entities), basis: row.confidence_basis === null ? null : String(row.confidence_basis),
  }));
}
const evidenceSources = (ctx: B34AdapterContext, record: { id: string; version: number }) =>
  all(ctx, "SELECT DISTINCT source_id FROM memory_evidence WHERE record_id=? AND record_version=?", record.id, record.version).map(row => String(row.source_id));
const lexicalStatus = (ctx: B34AdapterContext, record: { id: string; version: number }) =>
  one(ctx, "SELECT lexical_status FROM memory_projection_receipts WHERE record_id=? AND record_version=? ORDER BY index_generation DESC LIMIT 1", record.id, record.version)?.lexical_status;
const pendingConsolidations = (ctx: B34AdapterContext, status?: string) => Number(status === undefined
  ? one(ctx, "SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='consolidation-pending'")?.n
  : one(ctx, "SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='consolidation-pending' AND json_extract(intent,'$.status')=?", status)?.n);

const ledger = (ctx: B34AdapterContext) => readB34ExtractorLedger(ctx.dataDir);
const requests = (entries: B34LedgerEntry[], family: "extract" | "ground", rule?: B34RuleId) =>
  entries.filter(entry => entry.family === family && (rule === undefined || entry.rules.includes(rule)));
/** No request other than catalog, extraction and grounding reached the extractor, all within the product's output cap, from one install. */
function checkExtractorBounds(ctx: B34AdapterContext) {
  const entries = ledger(ctx), billable = entries.filter(entry => entry.family === "extract" || entry.family === "ground");
  const installs = entries.filter(entry => entry.family === "install").length, refused = entries.filter(entry => entry.family === "refused").length;
  ctx.check("extractor-requests-scripted-and-bounded", installs === 1 && refused === 0 && billable.length > 0
    && billable.every(entry => Number.isSafeInteger(entry.maxTokens) && Number(entry.maxTokens) >= 1 && Number(entry.maxTokens) <= 2000),
  `${billable.length} extraction/grounding requests; ${refused} refused; ${installs} installs`);
}

async function verificationModel(ctx: B34AdapterContext): Promise<string> {
  const response = await ctx.setup(null, "GET", "/api/instances", undefined, 200);
  const engines = response.body?.instances as Array<{ instanceId?: unknown; models?: { options?: Array<{ id?: unknown }> } }> | undefined;
  const model = engines?.find(engine => engine.instanceId === "verification")?.models?.options?.[0]?.id;
  if (typeof model !== "string") throw new Error("verification engine has no model option");
  return model;
}
/** Explicit fake-Claude selection: the scripted extractor is also a chat-capable instance. */
async function createBot(ctx: B34AdapterContext, name: string, model: string): Promise<Bot> {
  const made = await ctx.setup(null, "POST", "/api/bots", { name, section: "B34Fixture", modelSelection: { instanceId: "verification", model } }, 201);
  const bot = made.body?.bot as Bot | undefined;
  if (!bot || typeof bot.id !== "string" || typeof bot.threadId !== "string") throw new Error("bot create returned no bot");
  await ctx.setup(null, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false }, 200);
  return bot;
}
async function createTask(ctx: B34AdapterContext, bot: Bot, title: string): Promise<string> {
  const made = await ctx.setup(null, "POST", `/api/bots/${bot.id}/tasks`, { title }, 201);
  const threadId = made.body?.task?.threadId;
  if (typeof threadId !== "string") throw new Error("task create returned no thread");
  return threadId;
}
async function memoryStatus(ctx: B34AdapterContext) {
  const response = await ctx.api("GET", "/api/memory/status");
  if (response.status !== 200) throw new Error(`GET /api/memory/status HTTP ${response.status}`);
  return response.body;
}
async function personaOf(ctx: B34AdapterContext, botId: string): Promise<string | null> {
  const response = await ctx.api("GET", "/api/bots?messages=0");
  if (response.status !== 200) throw new Error(`GET /api/bots HTTP ${response.status}`);
  const bot = (response.body?.bots as Array<{ id?: unknown; persona?: unknown }> | undefined)?.find(item => item.id === botId);
  if (!bot) throw new Error("bot missing from roster");
  return typeof bot.persona === "string" ? bot.persona : null;
}

/** Owner selection of the scripted extractor through the configure action (settings.ts:68,243-254), eligible only when listed (:245). */
async function selectExtractor(ctx: B34AdapterContext, learning: Record<string, unknown>, checkName: string, expectedState: "configured" | "budget-limited") {
  const listed = await ctx.setup("scripted-extractor-listed-eligible", "GET", "/api/memory/status", undefined, 200, response => {
    const entry = (response.body?.extractors as Array<{ instanceId?: unknown; eligible?: unknown }> | undefined)?.find(item => item.instanceId === B34_EXTRACTOR_INSTANCE_ID);
    return { ok: entry?.eligible === true && response.body?.mode === "active", note: `listed ${entry ? "yes" : "no"}; eligible ${String(entry?.eligible ?? false)}; mode ${String(response.body?.mode ?? "missing")}` };
  });
  const learningRevision = Number(listed.body?.learning?.revision);
  if (!Number.isSafeInteger(learningRevision)) throw new Error("memory status carried no learning revision");
  await ctx.setup(checkName, "POST", "/api/memory/action", { action: "configure", extractorInstanceId: B34_EXTRACTOR_INSTANCE_ID, learning, learningRevision }, 200, response => {
    const body = response.body;
    const ok = body?.configuration?.extractorInstanceId === B34_EXTRACTOR_INSTANCE_ID && body?.health?.synthesis?.state === expectedState
      && Object.entries(learning).every(([key, value]) => JSON.stringify(body?.learning?.settings?.[key]) === JSON.stringify(value));
    return { ok, note: `synthesis ${String(body?.health?.synthesis?.state ?? "missing")}` };
  });
}

async function waitSource(ctx: B34AdapterContext, label: string, threadId: string, text: string, owner = true): Promise<SourceRow> {
  return ctx.until(label, () => sourceByText(ctx, threadId, text, owner), 30_000);
}
/** Thrown-message fragments: identifiers, states and counts only (never bodies, prompts or secrets). */
const code = (value: unknown) => value === null || value === undefined ? "-" : String(value).replace(/[^\w.:-]/g, "_").slice(0, 32);
const flag = (value: unknown) => value === true ? "1" : value === false ? "0" : "-";
/** Turn settlement sources of one thread: "working" at turn.started (index.ts:2990), the terminal outcome
 * upserted on the same or a new row, and every working row of the thread swept to it (settlement.ts:5-13, capture.ts:33-35). */
const turnSettlement = (ctx: B34AdapterContext, threadId: string) => {
  const row = one(ctx, "SELECT count(*) AS n,coalesce(sum(outcome='working'),0) AS working FROM memory_sources WHERE kind='turn' AND thread_id=?", threadId);
  return { turns: Number(row?.n ?? 0), working: Number(row?.working ?? 0) };
};
/** Compact stall state for a timed-out evidence wait, discriminator (job/rv/in) first because
 * expectAllPass keeps 300 detail characters (b34-adapter-harness.ts:166). Each part has its own try. */
async function stallDetail(ctx: B34AdapterContext, botId: string, threadId: string, source?: SourceRow): Promise<string> {
  const parts: string[] = [];
  const part = async (key: string, read: () => string | Promise<string>) => { try { parts.push(`${key}=${await read()}`); } catch { parts.push(`${key}=?`); } };
  if (source) {
    let jobId: string | undefined;
    await part("job", () => {
      const row = one(ctx, "SELECT id,status,attempts,error FROM memory_jobs WHERE source_id=? AND source_revision=? AND stage='capture' ORDER BY rowid DESC LIMIT 1", source.id, source.revision);
      if (!row) return "none";
      jobId = String(row.id);
      return `${code(row.status)}/${code(row.attempts)}/${code(row.error)}`;
    });
    await part("rv", () => {
      if (jobId === undefined) return "nojob";
      const row = one(ctx, "SELECT json_extract(intent,'$.status') AS s FROM memory_scope_bindings WHERE id=?", `reveal-capture:${jobId}`);
      return row ? code(row.s) : "none";
    });
    await part("in", () => { const intent = intentFor(ctx, source.id); return intent ? `${code(intent.status)}/${code(intent.reason)}` : "none"; });
    // in=none: the learning hook runs only on a checkpoint publication; say where the job's debt stands and what the message's send left
    await part("cd", () => {
      if (jobId === undefined) return "nojob";
      const row = one(ctx, "SELECT subject_id,json_extract(intent,'$.disposition') AS d FROM memory_scope_bindings WHERE id=?", `checkpoint-debt:${jobId}`);
      return row ? `${code(row.subject_id)}/${code(row.d)}` : "none";
    });
    await part("sa", () => {
      const rows = all(ctx, `SELECT a.phase,a.delivery,a.terminal_outcome,e.reason FROM memory_sources s JOIN send_attempts a ON a.thread_id=s.thread_id AND a.message_id=s.message_id
        LEFT JOIN send_replay_exclusions e ON e.thread_id=a.thread_id AND e.message_id=a.message_id WHERE s.id=? AND s.revision=?`, source.id, source.revision);
      return rows.slice(0, 2).map(row => `${code(row.phase)}/${code(row.delivery)}/${code(row.terminal_outcome)}/${code(row.reason)}`).join(",") || "none";
    });
    await part("rev", () => { const row = one(ctx, "SELECT revision,state FROM memory_sources WHERE id=?", source.id); return `${source.revision}/${row ? `${code(row.revision)}/${code(row.state)}` : "none"}`; });
  }
  await part("ci", () => all(ctx, "SELECT subject_id,json_extract(intent,'$.status') AS s,count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') GROUP BY 1,2")
    .slice(0, 4).map(row => `${row.subject_id === "consolidation" ? "c" : "p"}:${code(row.s)}:${code(row.n)}`).join(",") || "none");
  await part("m", () => { const row = one(ctx, "SELECT mode,policy_revision FROM memory_meta WHERE id=1"); return row ? `${code(row.mode)}/${code(row.policy_revision)}` : "none"; });
  await part("pol", () => { const row = one(ctx, "SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'"); return row ? code(row.state) : "none"; });
  let status: any;
  try { status = await memoryStatus(ctx); } catch { parts.push("st=?"); }
  if (status) {
    const reads: Array<[string, () => string]> = [
      ["we", () => code(status.workerError)],
      ["rt", () => `${flag(status.runtime?.running)}/${flag(status.runtime?.ready)}/${flag(status.runtime?.indexing)}`],
      ["bl", () => `${code(status.backlog?.pending)}/${code(status.backlog?.leased)}/${code(status.backlog?.deferred)}/${code(status.backlog?.failed)}`],
      ["sy", () => code(status.health?.synthesis?.state)],
      ["x", () => flag(status.configuration?.extractorInstanceId === B34_EXTRACTOR_INSTANCE_ID)],
      ["lr", () => code(status.learning?.revision)],
    ];
    for (const [key, read] of reads) await part(key, read);
  }
  await part("L", () => { const entries = ledger(ctx); return (["install", "models", "extract", "ground", "refused"] as const).map(family => entries.filter(entry => entry.family === family).length).join("/"); });
  await part("t", async () => {
    const response = await ctx.api("GET", "/api/bots?messages=0");
    if (response.status !== 200) return `http${response.status}`;
    type Live = { id?: unknown; threadId?: unknown; busy?: unknown; activity?: unknown; tasks?: Array<{ threadId?: unknown; busy?: unknown; activity?: unknown }> };
    const bot = (response.body?.bots as Live[] | undefined)?.find(item => item.id === botId);
    if (!bot) return "nobot";
    const task = bot.tasks?.find(item => item.threadId === threadId);
    return `${flag(bot.threadId === threadId)}/${task ? `${flag(task.busy)}/${code(task.activity)}` : "notask"}`;
  });
  await part("tn", () => { const now = turnSettlement(ctx, threadId); return `${now.turns}/${now.working}`; });
  return parts.join(" ");
}
/** ctx.until with the same label, predicate and timeout; only its "Timed out: " error gains the stall state. */
async function stalled<T>(ctx: B34AdapterContext, label: string, read: () => T | undefined, timeout: number, detail: () => Promise<string>): Promise<T> {
  try { return await ctx.until(label, read, timeout); } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("Timed out: ")) throw error;
    let extra: string;
    try { extra = await detail(); } catch { extra = "detail=?"; }
    throw new Error(`${error.message} {${extra}}`);
  }
}
/** Evidence wait: capture job complete and the source's consolidation intent complete (activation commits in the same transaction, consolidate.ts:166-206). */
// MAIN RULING: completion can follow an extractor-busy retry through the owner-first gate.
// Cover its production deferral bound and idle sweep, as the initial capture wait does.
async function consolidated(ctx: B34AdapterContext, label: string, source: SourceRow, botId: string, timeout = OWNER_FIRST_WAIT_MS): Promise<Intent> {
  return stalled(ctx, label, () => {
    if (!captureComplete(ctx, source)) return undefined;
    const intent = intentFor(ctx, source.id);
    return intent?.status === "complete" ? intent : undefined;
  }, timeout, () => stallDetail(ctx, botId, source.threadId, source));
}
/** ctx.send unchanged (same text, not held, same thread, its own bot settle), then the sent task thread's own
 * settlement by evidence: a new turn source exists and none of the thread's turn sources is still working.
 * ctx.settled waits on the bot's active thread only (mcp-server.ts:1022,1053-1055), while a direct run on
 * another owned task is live independently (index.ts:955-959). */
async function sendToTask(ctx: B34AdapterContext, bot: Bot, text: string, threadId: string, label: string): Promise<Dump> {
  const before = turnSettlement(ctx, threadId).turns;
  const dump = await ctx.send(bot, text, false, threadId);
  await stalled(ctx, label, () => {
    const now = turnSettlement(ctx, threadId);
    return now.turns > before && now.working === 0 ? true : undefined;
  }, 30_000, async () => `tb=${before} ${await stallDetail(ctx, bot.id, threadId)}`);
  return dump;
}

async function runQ03(ctx: B34AdapterContext): Promise<AdapterArtifactsFor<"Q03">> {
  const model = await verificationModel(ctx);
  await selectExtractor(ctx, OPEN_BUDGET, "scripted-extractor-configured", "configured");
  // Settings, bots and tasks all change before the first owner turn: configure and roster
  // changes move the policy revision, which revokes an in-flight consolidation (settings.ts:251, consolidate.ts:170).
  const learner = await createBot(ctx, "B34 Q03 learner", model);
  const failing = await createBot(ctx, "B34 Q03 failing turn", model);
  const sourceTask = await createTask(ctx, learner, "B34 Q03 billing");
  const reuseTask = await createTask(ctx, learner, "B34 Q03 next invoice");
  const personaBefore = await personaOf(ctx, learner.id);

  // 1. The owner states a fact in task A; the extractor distils a grounded paraphrase.
  // sourceTask is not the active thread (reuseTask was created after it, store.ts:2092,2102-2105), so each send also waits on its own settlement.
  const factDump = await sendToTask(ctx, learner, B34_Q03.factMessage, sourceTask, "Q03 owner fact turn settled on its task");
  const factSource = await waitSource(ctx, "Q03 owner fact captured", sourceTask, B34_Q03.factMessage);
  await consolidated(ctx, "Q03 owner fact consolidated", factSource, learner.id);
  const staleFacts = recordsCiting(ctx, factSource.id).filter(record => record.kind === "fact" && record.state === "active");
  const stale = staleFacts[0];
  const afterFact = ledger(ctx);
  ctx.check("owner-fact-distilled-by-grounded-paraphrase", staleFacts.length === 1 && stale.assertion === "owner-statement" && stale.ownerPinned === 0
    && String(stale.basis ?? "").startsWith("Source-entailed owner statement") && stale.text.includes(B34_Q03.staleCanary)
    && stale.entities === JSON.stringify(["owner", "invoice-currency"]) && sameSet(evidenceSources(ctx, stale), [factSource.id])
    && requests(afterFact, "extract", "q03-fact").some(entry => entry.sourceSha256 === b34Sha256(B34_Q03.factMessage))
    && requests(afterFact, "ground", "q03-fact").some(entry => entry.supported === true && entry.previousClaim === false),
  `${staleFacts.length} active facts; ${requests(afterFact, "extract", "q03-fact").length} extraction and ${requests(afterFact, "ground", "q03-fact").length} grounding requests`);
  if (!stale) throw new Error("Q03 owner fact was not activated; the correction step needs it");

  // 2. A temporary instruction. The extractor classifies it as an inference (fixture decision).
  await sendToTask(ctx, learner, B34_Q03.temporaryMessage, sourceTask, "Q03 temporary instruction turn settled on its task");
  const temporarySource = await waitSource(ctx, "Q03 temporary instruction captured", sourceTask, B34_Q03.temporaryMessage);
  await consolidated(ctx, "Q03 temporary instruction consolidated", temporarySource, learner.id);
  const temporaryRecords = recordsCiting(ctx, temporarySource.id);
  const proposed = temporaryRecords.filter(record => record.kind === "fact" && record.state === "candidate");
  const durable = temporaryRecords.filter(record => !["source", "checkpoint"].includes(record.kind) && record.state !== "candidate");
  ctx.check("temporary-instruction-not-durable", proposed.length === 1 && durable.length === 0
    && temporaryRecords.every(record => record.partition !== "identity" && record.partition !== "procedural")
    && requests(ledger(ctx), "extract", "q03-temporary").some(entry => entry.sourceSha256 === b34Sha256(B34_Q03.temporaryMessage)),
  `fixture classification (inference); ${proposed.length} candidate; ${durable.length} durable records`);

  // 3. The owner corrects the fact in a later turn of the same task.
  await sendToTask(ctx, learner, B34_Q03.correctionMessage, sourceTask, "Q03 owner correction turn settled on its task");
  const correctionSource = await waitSource(ctx, "Q03 owner correction captured", sourceTask, B34_Q03.correctionMessage);
  await consolidated(ctx, "Q03 owner correction consolidated", correctionSource, learner.id);
  const currentFacts = recordsCiting(ctx, correctionSource.id).filter(record => record.kind === "fact" && record.state === "active");
  const current = currentFacts[0];
  const old = one(ctx, "SELECT state,valid_to,text FROM memory_records WHERE id=? AND version=?", stale.id, stale.version);
  const lineage = current ? Boolean(one(ctx, "SELECT 1 AS ok FROM memory_derivations WHERE parent_id=? AND parent_version=? AND child_id=? AND child_version=?", stale.id, stale.version, current.id, current.version)) : false;
  const afterCorrection = ledger(ctx);
  ctx.check("correction-grounded-against-previous-claim", requests(afterCorrection, "extract", "q03-correction").some(entry => entry.sourceSha256 === b34Sha256(B34_Q03.correctionMessage))
    && requests(afterCorrection, "ground", "q03-correction").some(entry => entry.previousClaim === true && entry.supported === true),
  `${requests(afterCorrection, "ground", "q03-correction").length} correction grounding requests`);
  ctx.check("correction-superseded-with-history", currentFacts.length === 1 && current.supersedesId === stale.id && current.assertion === "owner-statement"
    && current.text.includes(B34_Q03.currentCanary) && !current.text.includes(B34_Q03.staleCanary) && sameSet(evidenceSources(ctx, current), [correctionSource.id])
    && old?.state === "superseded" && old.valid_to !== null && String(old.text).includes(B34_Q03.staleCanary) && lineage,
  `prior ${String(old?.state ?? "missing")}; ${currentFacts.length} active corrections; lineage ${lineage}`);
  if (!current) throw new Error("Q03 correction was not activated; reuse needs it");
  ctx.check("owner-messages-carry-no-canary", [factSource, temporarySource, correctionSource].every(source => {
    const text = sourceText(ctx, source);
    return typeof text === "string" && ![B34_Q03.staleCanary, B34_Q03.currentCanary].some(canary => text.includes(canary));
  }), "3 owner sources");
  await ctx.until("Q03 current and superseded projections indexed", () =>
    lexicalStatus(ctx, current) === "indexed" && lexicalStatus(ctx, stale) === "indexed" ? true : undefined, 45_000);

  // 4. A failed turn's reply is never a source to learn from. Prove no source, intent, extraction or learned fact.
  // q1026-relfixN1: since 47771fc978 the reply of a failed or cancelled turn produces no capture work at all (capture.ts captureMessage reads the
  // turn's outcome first; terminal-source.test.ts), so the step waits for the settled failed turn and its terminal reply line, not for a source.
  await ctx.send(failing, B34_Q03.failedTurnMessage, false, failing.threadId);
  const reply = await ctx.until("Q03 failed turn settled with its reply as the terminal line", () => {
    const row = one(ctx, `SELECT id,json_extract(json,'$.turnId') AS turnId FROM messages WHERE thread_id=? AND role='bot' AND kind='text' AND text=?
      AND json_extract(json,'$.turnTerminal')=1`, failing.threadId, B34_Q03.failedTurnReply);
    return row && row.turnId !== null ? { id: String(row.id), turnId: String(row.turnId) } : undefined;
  }, 30_000);
  const claim = { id: `message:${failing.threadId}:${reply.id}` };
  const settledFailed = Boolean(one(ctx, "SELECT 1 AS ok FROM memory_sources WHERE kind='turn' AND thread_id=? AND turn_id=? AND outcome='failed'", failing.threadId, reply.turnId));


  // 5. A different task asks a question that names neither the answer nor an opaque reference.
  const reuseDump = await ctx.send(learner, B34_Q03.question, false, reuseTask);
  const lines = frame(content(reuseDump));
  ctx.check("corrected-fact-delivered-to-other-task", reuseTask !== sourceTask && lines.some(line => line.includes(B34_Q03.currentCanary) && line.includes(OWNER_FACT_LINE)),
    `${lines.length} frame lines`);
  ctx.check("stale-fact-withheld-from-other-task", lines.length > 0 && !`${content(reuseDump)}\n${system(reuseDump)}`.includes(B34_Q03.staleCanary),
    `${lines.length} frame lines`);
  ctx.check("failed-turn-claim-withheld-from-other-task", !`${content(reuseDump)}\n${system(reuseDump)}`.includes(B34_Q03.failedTurnReply), "No failed-turn claim in the reuse task");
  // Recheck after another task ran, so a late callback cannot hide a derived record.
  const failedRecords = recordsCiting(ctx, claim.id);
  const failedExtractions = requests(ledger(ctx), "extract", "q03-failed-claim").filter(entry => entry.sourceSha256 === b34Sha256(B34_Q03.failedTurnReply)).length;
  const claimSource = Boolean(one(ctx, "SELECT 1 AS ok FROM memory_sources WHERE id=?", claim.id));
  ctx.check("failed-turn-claim-refused-at-learnable-gate", settledFailed && !claimSource && !intentFor(ctx, claim.id) && failedExtractions === 0
    && failedRecords.length === 0,
  `turn failed ${settledFailed}; reply source ${flag(claimSource)}; ${failedExtractions} extraction requests; ${failedRecords.length} records`);
  const personaAfter = await personaOf(ctx, learner.id);
  const imprint = `Personality: ${personalityImprint(personaBefore)}`;
  const identityRecords = Number(one(ctx, "SELECT count(*) AS n FROM memory_record_details WHERE partition='identity'")?.n ?? -1);
  ctx.check("temporary-instruction-not-personality", personaAfter === personaBefore && identityRecords === 0
    && [factDump, reuseDump].every(dump => system(dump).includes(imprint) && !system(dump).includes(B34_Q03.temporaryMessage)),
  `persona unchanged ${personaAfter === personaBefore}; ${identityRecords} identity records`);
  checkExtractorBounds(ctx);

  return {
    row: "Q03", extractorInstanceId: B34_EXTRACTOR_INSTANCE_ID,
    distilled: [{ record: ref(stale), sourceIds: [factSource.id] }, { record: ref(current), sourceIds: [correctionSource.id] }],
    correction: { superseded: ref(stale), current: ref(current) },
    // the failed turn's own settlement source: its reply has none (step 4)
    refused: [{ sourceId: `turn:${failing.threadId}:${reply.turnId}`, outcome: "failed" }],
    reuse: { match: B34_Q03.question, canary: B34_Q03.currentCanary },
    staleWithheld: { match: B34_Q03.question, canary: B34_Q03.staleCanary },
  };
}

const captureJob = (ctx: B34AdapterContext, source: SourceRow) => one(ctx,
  "SELECT id,status FROM memory_jobs WHERE source_id=? AND source_revision=? AND stage='capture' ORDER BY rowid DESC LIMIT 1", source.id, source.revision);
const checkpointPublished = (ctx: B34AdapterContext, jobId: string) =>
  one(ctx, "SELECT 1 AS n FROM memory_checkpoint_publications WHERE job_id=?", jobId) !== undefined;

async function q13TerminalStatement(ctx: B34AdapterContext, bot: Bot, interrupt: boolean): Promise<SourceRow> {
  const hold = join(ctx.dataDir, Q13_ROLL_HOLD), replyGate = join(ctx.dataDir, Q13_REPLY_GATE), result = join(ctx.dataDir, Q13_ROLL_RESULT);
  writeFileSync(hold, "");
  try {
    await ctx.send(bot, B34_Q13.statement, true, bot.threadId);
    const source = await waitSource(ctx, "Q13 owner statement captured", bot.threadId, B34_Q13.statement);
    // Let the real worker finish capture before asking the terminal slice to roll the owed checkpoint.
    const jobId = await ctx.until("Q13 capture completed before the terminal roll", () => {
      const job = captureJob(ctx, source);
      return job?.status === "complete" ? String(job.id) : undefined;
    }, OWNER_FIRST_WAIT_MS);
    const publishedBeforeReply = checkpointPublished(ctx, jobId);
    writeFileSync(replyGate, "");
    const outcome = await ctx.until("Q13 terminal roll finished", () => {
      const now = turnSettlement(ctx, bot.threadId);
      if (now.turns > 0 && now.working === 0 && existsSync(result)) return readFileSync(result, "utf8") || undefined;
    }, 30_000);
    const published = checkpointPublished(ctx, jobId);
    const handedOff = sourceRuns().some(run => run.jobId === jobId && !run.owner);
    if (interrupt) {
      const owed = one(ctx, "SELECT 1 AS n FROM memory_scope_bindings WHERE id=? AND subject_id='checkpoint-pending'", `checkpoint-debt:${jobId}`) !== undefined;
      ctx.check("q13-interrupted-roll-left-checkpoint-owed", outcome === "pending 9" && owed && !published && !handedOff,
        `terminal ${outcome}; owed ${owed}; published ${published}; handed off ${handedOff}`);
    } else {
      const covered = outcome === "complete 0" && !publishedBeforeReply && published;
      ctx.check("q13-turn-end-roll-covered-statement", covered, covered ? undefined : `statement job ${jobId} not published by the turn-end roll (terminal ${outcome}; prior publication ${publishedBeforeReply})`);
      ctx.check("q13-covered-statement-handed-off", handedOff, handedOff ? undefined : "Q13 consolidation deferred: terminal roll did not hand off the covered statement");
      if (!covered || !handedOff) throw new Error("Q13 terminal precondition did not reach consolidation");
    }
    return source;
  } finally {
    rmSync(hold, { force: true });
  }
}

async function runQ13(ctx: B34AdapterContext, terminalRoll?: "covered" | "interrupted", idlePassesBeforeSave = false): Promise<AdapterArtifactsFor<"Q13">> {
  const day = utcDay();
  const model = await verificationModel(ctx);
  // Processing budget exhausted through owner learning settings: zero calls per minute (learning-policy.ts:8; extract.ts:86).
  await selectExtractor(ctx, { ...OPEN_BUDGET, callsPerMinute: 0 }, "exhausted-budget-configured", "budget-limited");
  const bot = await createBot(ctx, "B34 Q13 budget", model);
  // Created first so the question and follow-up tasks keep their active-thread order below.
  const unrelatedTask = await createTask(ctx, bot, "B34 Q13 unrelated note");
  const questionTask = await createTask(ctx, bot, "B34 Q13 schedule question");
  const followUpTask = await createTask(ctx, bot, "B34 Q13 schedule follow-up");

  // bot.threadId and questionTask are not the active thread (each later createTask activates, store.ts:2092,2102-2105).
  let source: SourceRow;
  if (terminalRoll) {
    source = await q13TerminalStatement(ctx, bot, terminalRoll === "interrupted");
  } else {
    await sendToTask(ctx, bot, B34_Q13.statement, bot.threadId, "Q13 owner statement turn settled on its thread");
    source = await waitSource(ctx, "Q13 owner statement captured", bot.threadId, B34_Q13.statement);
  }
  const stall = () => stallDetail(ctx, bot.id, bot.threadId, source);
  const deferred = await stalled(ctx, "Q13 consolidation deferred", () => {
    if (!captureComplete(ctx, source)) return undefined;
    const intent = intentFor(ctx, source.id);
    return intent && intent.status !== "running" && intent.status !== "partial" ? intent : undefined;
  }, OWNER_FIRST_WAIT_MS, stall);
  if (terminalRoll === "interrupted") {
    const job = captureJob(ctx, source);
    ctx.check("q13-controller-published-after-interruption", Boolean(job && checkpointPublished(ctx, String(job.id)) &&
      sourceRuns().some(run => run.jobId === String(job.id) && !run.owner)) && deferred.status === "deferred" && deferred.reason === "budget-exhausted");
  }
  // A second owner source, deferred like the statement; just before the restore it is made due for ANOTHER limit (below).
  await sendToTask(ctx, bot, B34_Q13.unrelated, unrelatedTask, "Q13 unrelated note turn settled on its task");
  const unrelated = await waitSource(ctx, "Q13 unrelated note captured", unrelatedTask, B34_Q13.unrelated);
  await stalled(ctx, "Q13 unrelated note captured complete", () => captureComplete(ctx, unrelated) ? true : undefined, OWNER_FIRST_WAIT_MS, stall);
  // A build without the held-completion fix (worker-controller.ts failed()) can lose this run before it writes any intent; the
  // fixture write below then supplies the same due row, so such a build is judged by what the save runs, not stopped here.
  const unrelatedDeferred = await ctx.until("Q13 unrelated note deferred", () => intentFor(ctx, unrelated.id)?.status === "deferred" ? true : undefined, OWNER_FIRST_WAIT_MS).catch(() => false);
  const whileDeferred = await memoryStatus(ctx);
  const retryAfter = Number(deferred.retryAfter), updatedAt = Number(deferred.updatedAt);
  ctx.check("budget-deferral-recorded", deferred.status === "deferred" && deferred.reason === "budget-exhausted"
    && Number.isSafeInteger(retryAfter) && retryAfter % 60_000 === 0 && retryAfter - updatedAt > -1_000 && retryAfter - updatedAt <= 60_000,
  `${String(deferred.status)}; ${String(deferred.reason)}`);
  const text = sourceText(ctx, source);
  ctx.check("owner-statement-carries-no-canary", typeof text === "string" && !text.includes(B34_Q13.canary), "1 owner source");
  const exhaustedRequests = ledger(ctx).filter(entry => entry.family === "extract" || entry.family === "ground").length;
  ctx.check("no-extractor-call-while-exhausted", exhaustedRequests === 0, `${exhaustedRequests} extractor requests`);
  ctx.check("health-reports-budget-limited", whileDeferred?.health?.synthesis?.state === "budget-limited" && whileDeferred?.health?.synthesis?.reason === BUDGET_LIMITED_REASON
    && whileDeferred?.learning?.settings?.callsPerMinute === 0 && whileDeferred?.configuration?.extractorInstanceId === B34_EXTRACTOR_INSTANCE_ID,
  `synthesis ${String(whileDeferred?.health?.synthesis?.state ?? "missing")}`);

  // A question in another task while the budget is exhausted.
  const withheldDump = await sendToTask(ctx, bot, B34_Q13.question, questionTask, "Q13 question turn settled on its task");
  const factsWhileExhausted = recordsCiting(ctx, source.id).filter(record => record.kind === "fact").length;
  const requestsWhileExhausted = ledger(ctx).filter(entry => entry.family === "extract" || entry.family === "ground").length;
  // A boundary retry can hold the intent "running" for an instant before it defers again (consolidate.ts:146,174).
  ctx.check("no-fact-while-exhausted", factsWhileExhausted === 0 && intentFor(ctx, source.id)?.status !== "complete", `${factsWhileExhausted} fact records`);
  ctx.check("question-while-exhausted-lacks-canary", requestsWhileExhausted === 0 && !`${content(withheldDump)}\n${system(withheldDump)}`.includes(B34_Q13.canary),
    `${frame(content(withheldDump)).length} frame lines; ${requestsWhileExhausted} extractor requests`);

  // Restore the budget. A settings change revokes a running consolidation (consolidate.ts:170), so none may be running.
  // From here to the save's answer no idle pass may claim the fixture row below (Q13_SCAN_HOLD). Idle passes run one at a time
  // (worker-controller.ts idleTask), so once a held scan is seen, no pass that scanned before the hold is still running.
  writeFileSync(Q13_SCAN_HOLD, "");
  const scansAtHold = idleScans();
  await stalled(ctx, "Q13 idle scan held before the fixture write", () => idleScans() > scansAtHold ? true : undefined, OWNER_FIRST_WAIT_MS, stall);
  await stalled(ctx, "Q13 no consolidation running before restore",() => pendingConsolidations(ctx, "running") === 0 ? true : undefined, 20_000, stall);
  const learningRevision = Number((await memoryStatus(ctx))?.learning?.revision);
  if (!Number.isSafeInteger(learningRevision)) throw new Error("memory status carried no learning revision");
  // Fixture write (the adapter's only one): the unrelated note becomes a source held by the spend ceiling whose month has
  // already turned, so it is due for any scan of due work (consolidate.ts pendingMemoryConsolidationJobs) but is not
  // deferred for the processing budget, so this learning save releases nothing of it (consolidate.ts releaseDeferrals).
  const statementJob = String((intentFor(ctx, source.id) as Row | undefined)?.jobId ?? "");
  const unrelatedJob = String((one(ctx, "SELECT id FROM memory_jobs WHERE source_id=? AND source_revision=? ORDER BY rowid DESC LIMIT 1", unrelated.id, unrelated.revision) ?? {}).id ?? "");
  if (!statementJob || !unrelatedJob) throw new Error("Q13 deferred intents carried no job id");
  const file = String((one(ctx, "PRAGMA database_list") ?? {}).file ?? "");
  const fixtureWrite = (sql: string, ...values: Array<string | number>) => {
    const writer = new DatabaseSync(file);
    try { writer.exec("PRAGMA busy_timeout=5000"); return Number(writer.prepare(sql).run(...values).changes); } finally { writer.close(); }
  };
  // Due for the spend ceiling now; a run that wrote its intent late (after the wait above) is moved the same way.
  let moved = fixtureWrite(`UPDATE memory_scope_bindings SET intent=json_set(intent,'$.reason','spend-ceiling','$.retryAfter',?) WHERE subject_type='system'
    AND subject_id='consolidation-pending' AND json_extract(intent,'$.sourceId')=? AND json_extract(intent,'$.status')='deferred'`, Date.now() - 1, unrelated.id);
  if (!moved && !unrelatedDeferred && !intentFor(ctx, unrelated.id)) moved = fixtureWrite(`INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent)
    SELECT ?,scope_id,subject_type,subject_id,revision,state,json_set(intent,'$.sourceId',?,'$.jobId',?,'$.status','deferred','$.reason','spend-ceiling','$.retryAfter',?)
    FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='consolidation-pending' AND json_extract(intent,'$.sourceId')=?`,
    `consolidation:b34-q13-unrelated-${unrelatedJob}`, unrelated.id, unrelatedJob, Date.now() - 1, source.id);
  if (moved !== 1) throw new Error(`Q13 unrelated note intent not moved (${moved})`);
  if (idlePassesBeforeSave) {
    // the macOS nightly's order: idle passes come between the fixture write and the save (two, so the first one's run has ended)
    const at = idleScans();
    await stalled(ctx, "Q13 two idle passes after the fixture write", () => idleScans() >= at + 2 ? true : undefined, OWNER_FIRST_WAIT_MS, stall);
  }
  rmSync(Q13_SOURCE_RUNS, { force: true });
  await ctx.setup("restored-budget-configured", "POST", "/api/memory/action", { action: "configure", learning: { callsPerMinute: OPEN_BUDGET.callsPerMinute }, learningRevision }, 200, response => ({
    ok: response.body?.learning?.settings?.callsPerMinute === OPEN_BUDGET.callsPerMinute && response.body?.health?.synthesis?.state === "configured"
      && response.body?.configuration?.extractorInstanceId === B34_EXTRACTOR_INSTANCE_ID,
    note: `synthesis ${String(response.body?.health?.synthesis?.state ?? "missing")}`,
  }));
  // The save runs, as the owner's request, exactly the sources it released: the statement it deferred for the budget, and no other
  // due work, as the owner or not (the route answers after it handed them to the controller, index.ts memory configure).
  const ran = sourceRuns(), owned = ran.filter(run => run.owner).map(run => run.jobId);
  const statementOwned = owned.includes(statementJob), unrelatedRan = ran.some(run => run.jobId === unrelatedJob);
  ctx.check("owner-save-runs-exactly-released", statementOwned && !unrelatedRan && new Set(owned).size === owned.length,
    `${ran.length} source runs (${owned.length} as owner); statement as owner ${flag(statementOwned)}; unrelated ${flag(unrelatedRan)}`);
  rmSync(Q13_SCAN_HOLD, { force: true });
  // The unrelated note leaves the queue, so nothing below waits for it (a run already claimed is left to finish).
  fixtureWrite(`DELETE FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='consolidation-pending'
    AND json_extract(intent,'$.sourceId')=? AND json_extract(intent,'$.status')='deferred'`, unrelated.id);
  // Deferred budget work retries at the next minute boundary (consolidate.ts:118) through the idle poll
  // (worker-controller.ts:57-63), which asks the owner-first gate; the bound also covers one revoked 65 s lease (consolidate.ts:146).
  const recovered = await stalled(ctx, "Q13 deferred source learned after restore", () => {
    if (intentFor(ctx, source.id)?.status !== "complete") return undefined;
    return recordsCiting(ctx, source.id).filter(record => record.kind === "fact");
  }, 125_000 + OWNER_FIRST_MAX_DEFER_MS, stall);
  const fact = recovered.find(record => record.state === "active");
  ctx.check("recovered-learning-cites-source", recovered.length === 1 && Boolean(fact) && fact!.assertion === "owner-statement" && fact!.ownerPinned === 0
    && fact!.text.includes(B34_Q13.canary) && String(fact!.basis ?? "").startsWith("Source-entailed owner statement") && sameSet(evidenceSources(ctx, fact!), [source.id]),
  `${recovered.length} fact records; active ${Boolean(fact)}`);
  if (!fact) throw new Error("Q13 deferred source was not learned after the budget was restored");

  // Positive control for the withheld request: the same kind of question now receives the learned fact.
  await ctx.until("Q13 recovered fact indexed", () => lexicalStatus(ctx, fact) === "indexed" ? true : undefined, 30_000);
  const followUpDump = await ctx.send(bot, B34_Q13.followUp, false, followUpTask);
  const followUpLines = frame(content(followUpDump));
  ctx.check("recovered-fact-delivered-after-restore", followUpLines.some(line => line.includes(B34_Q13.canary) && line.includes(OWNER_FACT_LINE)), `${followUpLines.length} frame lines`);

  // Quiesce on evidence, then count: the deferred source was extracted and grounded exactly once. Every owner turn is a learnable
  // source, and a source's consolidation intent exists only from its first attempt, so an empty pending queue alone does not mean the
  // question's and follow-up's extractions are done: one reserved (memory status) after the ledger was read made the reservation
  // check below see one request more than the ledger (1.0.3 nightly 39418993474: 3 billable requests, the 4th reserved just after).
  // Wait until each of the three owner sources is consolidated, so nothing billable is still to come when both are read.
  for (const [label, threadId, text] of [["question", questionTask, B34_Q13.question], ["follow-up", followUpTask, B34_Q13.followUp]] as const) {
    const other = await waitSource(ctx, `Q13 ${label} captured`, threadId, text);
    await consolidated(ctx, `Q13 ${label} source consolidated`, other, bot.id, 125_000 + OWNER_FIRST_MAX_DEFER_MS);
  }
  await stalled(ctx, "Q13 consolidation queue drained", () => pendingConsolidations(ctx) === 0 ? true : undefined, 180_000, stall);
  const final = ledger(ctx);
  const extractions = requests(final, "extract").filter(entry => entry.sourceSha256 === b34Sha256(B34_Q13.statement));
  const groundings = requests(final, "ground", "q13-fact");
  ctx.check("recovered-source-extracted-once", extractions.length === 1 && extractions[0].rules.includes("q13-fact") && groundings.length === 1 && groundings[0].supported === true,
    `${extractions.length} extraction and ${groundings.length} grounding requests for the deferred source`);
  const status = await memoryStatus(ctx);
  // The product's daily reservation ledger is keyed by UTC day (extract.ts:75,82); compare only within one day.
  if (utcDay() === day && status?.learning?.ceiling !== undefined) {
    const billable = final.filter(entry => entry.family === "extract" || entry.family === "ground");
    const input = billable.reduce((sum, entry) => sum + Number(entry.inputBytes ?? 0) + 2048, 0), output = billable.reduce((sum, entry) => sum + Number(entry.maxTokens ?? 0), 0);
    ctx.check("reservations-match-extractor-requests", status.learning.ceiling.inputUsed === input && status.learning.ceiling.outputUsed === output,
      `${billable.length} billable requests; reserved ${String(status.learning.ceiling.inputUsed)}/${String(status.learning.ceiling.outputUsed)}, requests ${input}/${output}; ${JSON.stringify(final.map(entry => [entry.at, entry.family, entry.rules.join(","), entry.inputBytes ?? null, entry.maxTokens ?? null, (entry.sourceSha256 ?? "").slice(0, 8)]))}`);
  }
  checkExtractorBounds(ctx);

  return {
    row: "Q13", extractorInstanceId: B34_EXTRACTOR_INSTANCE_ID,
    budget: {
      sourceId: source.id, deferredReason: "budget-exhausted",
      withheldWhileExhausted: { match: B34_Q13.question, canary: B34_Q13.canary },
      recovered: { record: ref(fact), sourceIds: [source.id] },
    },
  };
}

/** q1025-cut6 (fd-deleteaudit-1025 row 6): the owner's statement is sent and its turn is held after the line is stored and before the engine
 * is handed it (index.ts startTurnAdmitting: the pre-handshake wait, PendingTurnCancellations.waitForClear), so its send is not submitted
 * (send_replay_exclusions keeps it) while its capture completes and the learning judges it withheld (owner-first lets background work run
 * once the turn has waited OWNER_FIRST_MAX_DEFER_MS). The hold is then removed: the engine takes the turn, the line is acknowledged
 * (submitted), the turn ends. The line is due for learning when its turn ends (index.ts prepareTerminalEvent judgeOwnerMessagesAtTurnEnd),
 * not after a retry timer, and is learned. The fixture hook only delays the real wait while the hold file names the thread. */
const TURN_END_HOLD = "q1025-cut6-handshake-hold";
const B34_TURN_END_INSTRUMENTATION = [
  B34_EXTRACTOR_INSTRUMENTATION,
  "const c6fs=await import('node:fs'),c6path=await import('node:path'),c6dir=process.env.MURAGE_DATA_DIR;",
  `const {PendingTurnCancellations:C6Pending}=await import(${JSON.stringify(new URL("../../turn-dispatch-guard.ts", import.meta.url).href)});`,
  "const c6wait=C6Pending.prototype.waitForClear;",
  `C6Pending.prototype.waitForClear=async function(threadId,...rest){const hold=c6path.join(c6dir,${JSON.stringify(TURN_END_HOLD)});`,
  "  while(c6fs.existsSync(hold)&&c6fs.readFileSync(hold,'utf8')===threadId)await new Promise(resolve=>setTimeout(resolve,200));return c6wait.call(this,threadId,...rest);};",
].join("\n");
async function runTurnEndLearning(ctx: B34AdapterContext): Promise<null> {
  const model = await verificationModel(ctx);
  await selectExtractor(ctx, OPEN_BUDGET, "scripted-extractor-configured", "configured");
  const bot = await createBot(ctx, "B34 cut6 turn end", model);
  writeFileSync(join(ctx.dataDir, TURN_END_HOLD), bot.threadId);
  const before = turnSettlement(ctx, bot.threadId).turns;
  await ctx.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: B34_Q13.statement }).catch(() => undefined);
  const source = await waitSource(ctx, "cut6 owner statement captured", bot.threadId, B34_Q13.statement);
  const excluded = () => Boolean(one(ctx, "SELECT 1 AS x FROM send_replay_exclusions WHERE thread_id=? AND message_id=(SELECT message_id FROM memory_sources WHERE id=?)", bot.threadId, source.id));
  const debt = () => one(ctx, "SELECT b.subject_id FROM memory_scope_bindings b JOIN memory_jobs j ON b.id='checkpoint-debt:'||j.id WHERE j.source_id=? AND j.stage='capture'", source.id)?.subject_id;
  const sendState = () => { try {
    const attempts = all(ctx, "SELECT phase,delivery FROM send_attempts WHERE thread_id=?", bot.threadId).map(row => `${code(row.phase)}/${code(row.delivery)}`);
    return `attempts ${JSON.stringify(attempts)} excluded ${excluded()} capture ${captureComplete(ctx, source)} debt ${code(debt())} intent ${code(intentFor(ctx, source.id)?.status)}/${code(intentFor(ctx, source.id)?.reason)}`;
  } catch (error) { return `sendState ${code(String(error))}`; } };
  // the checkpoint roll judges the line while its send is open (background work runs once the owner turn has waited OWNER_FIRST_MAX_DEFER_MS):
  // it settles the debt as withheld (no-current-completed-evidence); a build that keeps it owed instead runs out the same bound
  const heldFrom = Date.now();
  const settled = await ctx.until("cut6 statement judged while its send is open", () => captureComplete(ctx, source) && excluded() && debt() === "checkpoint-disposition" ? true : undefined,
    OWNER_FIRST_WAIT_MS + 30_000).catch(() => false);
  const judgedState = `${sendState()}; judged ${settled ? "withheld" : "not settled"} ${Math.round((Date.now() - heldFrom) / 1000)} s into the hold`;
  ctx.check("cut6-open-while-judged", captureComplete(ctx, source) && excluded(), judgedState);
  // no open-send state (fd-deleteaudit-1025 row 6): the roll settles the line while its send is open, it does not keep it owed for a retry
  ctx.check("cut6-no-open-state", settled === true, judgedState);
  rmSync(join(ctx.dataDir, TURN_END_HOLD), { force: true });
  await stalled(ctx, "cut6 statement turn settled", () => {
    const now = turnSettlement(ctx, bot.threadId);
    return now.turns > before && now.working === 0 ? true : undefined;
  }, 120_000, () => stallDetail(ctx, bot.id, bot.threadId, source));
  const settledAt = Date.now();
  const learned = await stalled(ctx, "cut6 statement learned", () => {
    const facts = recordsCiting(ctx, source.id).filter(record => record.kind === "fact" && record.state === "active");
    return facts.length ? facts : undefined;
  }, 120_000, () => stallDetail(ctx, bot.id, bot.threadId, source)).catch(() => []);
  ctx.check("cut6-learned", learned.length === 1 && learned[0]!.text.includes(B34_Q13.canary) && sameSet(evidenceSources(ctx, learned[0]!), [source.id]),
    `${learned.length} active fact records citing the line ${Math.round((Date.now() - settledAt) / 1000)} s after the turn end; ${sendState()}`);
  return null;
}

export const b34Q03Adapter: B34Adapter = { row: "Q03", launch: { instrumentationSource: B34_EXTRACTOR_INSTRUMENTATION }, run: runQ03 };
export const b34Q13Adapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_INSTRUMENTATION }, run: ctx => runQ13(ctx) };
export const b34Q13TerminalRollAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: q13TerminalInstrumentation(false) }, run: ctx => runQ13(ctx, "covered") };
export const b34Q13InterruptedRollAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: q13TerminalInstrumentation(true) }, run: ctx => runQ13(ctx, "interrupted") };
/** q1026-relfixN1 witness: Q13 with idle passes between the unrelated note's fixture write and the learning save (macOS nightly 49847739032). */
export const b34Q13IdlePassAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_INSTRUMENTATION }, run: ctx => runQ13(ctx, undefined, true) };
/** Not a runner row: the q1025-cut6 witness (turn-end learning); adapter-artifacts-valid is FAIL by design, as for the upgrade adapter. */
export const b34TurnEndLearningAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_TURN_END_INSTRUMENTATION }, run: runTurnEndLearning };
