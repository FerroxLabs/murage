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
// through ctx.setup; the database is only read, except one Q13 fixture write
// (an unrelated source made due for another limit, see runQ13). Canaries appear only in
// distilled fact text, never in a sent message (lane-5/CLAUDE4-ADAPTER-HANDOFF.md
// note 2). Check details carry identifiers, counts and states only.
//
// Importing this module has no side effect. The types come from the local
// structural mirror because scripts/b34-receipt-matrix.ts is absent here.
import { personalityImprint } from "../../../shared/bot-identity.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE } from "../../../shared/memory.ts";
import type { AdapterArtifactsFor, AdapterRecordRef, B34Adapter, B34AdapterContext, Bot, Dump } from "./b34-adapter-types.ts";
import { B34_EXTRACT_HELD, B34_EXTRACT_HOLD, B34_EXTRACTOR_INSTANCE_ID, B34_Q03, B34_Q13, b34Sha256, readB34ExtractorLedger, type B34LedgerEntry, type B34RuleId } from "./b34-scripted-extractor.ts";
import { OWNER_FIRST_MAX_DEFER_MS } from "../../owner-first.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
const B34_Q13_INSTRUMENTATION = [
  B34_EXTRACTOR_INSTRUMENTATION,
  `const {appendFileSync}=await import("node:fs");globalThis.__b34SourceRun=(jobId,owner)=>appendFileSync(${JSON.stringify(Q13_SOURCE_RUNS)},jobId+" "+(owner?1:0)+"\\n");`,
  "const {registerHooks}=await import('node:module');",
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/memory/worker-controller.ts'))return loaded;",
  "  const source=String(loaded.source),anchor=/completedSource\\(jobId:string(,owner=false)?\\)\\{/;",
  "  if(!anchor.test(source))throw new Error('source-run probe anchor moved');",
  "  return {...loaded,source:source.replace(anchor,match=>match+'globalThis.__b34SourceRun?.(jobId,arguments[1]===true);')};}});",
].join("\n");
/** Q13 terminal roll only (q1025-nightlyfix4 (D), the macOS nightly's order made deterministic): while the hold file exists the controller's
 * checkpoint roll answers "gate closed" (worker-controller.ts refreshCheckpoint's own null), as it does under a held turn on a slow runner,
 * so the owner statement's owed checkpoint is still unrolled when its reply ends the turn and the turn-end roll (terminal.ts) covers it. */
const Q13_ROLL_HOLD = join(tmpdir(), `b34-q13-roll-hold-${randomUUID()}`);
const B34_Q13_TERMINAL_ROLL_INSTRUMENTATION = [
  B34_Q13_INSTRUMENTATION,
  `const {existsSync:b34HoldExists}=await import("node:fs");globalThis.__b34RollHold=()=>b34HoldExists(${JSON.stringify(Q13_ROLL_HOLD)});`,
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/memory/worker-controller.ts'))return loaded;",
  "  const source=String(loaded.source),anchor=/private refreshCheckpoint\\(jobId:string,startingOnly=false,[^)]*\\)[^{]*\\{/;",
  "  if(!anchor.test(source))throw new Error('roll-hold anchor moved');",
  "  return {...loaded,source:source.replace(anchor,match=>match+'if(globalThis.__b34RollHold?.())return null;')};}});",
].join("\n");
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

  // 4. D1 refuses assistant sources before consolidation. Prove no intent, extraction or learned fact.
  await ctx.send(failing, B34_Q03.failedTurnMessage, false, failing.threadId);
  const claim = await waitSource(ctx, "Q03 failed-turn assistant text captured", failing.threadId, B34_Q03.failedTurnReply, false);
  await ctx.until("Q03 failed-turn assistant capture complete", () => captureComplete(ctx, claim) ? true : undefined, 45_000);
  const settledFailed = Boolean(claim.turnId && one(ctx, "SELECT 1 AS ok FROM memory_sources WHERE kind='turn' AND thread_id=? AND turn_id=? AND outcome='failed'", claim.threadId, claim.turnId));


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
  ctx.check("failed-turn-claim-refused-at-learnable-gate", settledFailed && !intentFor(ctx, claim.id) && failedExtractions === 0
    && failedRecords.every(record => record.kind === "source"),
  `turn failed ${settledFailed}; ${failedExtractions} extraction requests; ${failedRecords.filter(record => record.state === "candidate").length} candidates`);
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
    refused: [{ sourceId: claim.id, outcome: "failed" }],
    reuse: { match: B34_Q03.question, canary: B34_Q03.currentCanary },
    staleWithheld: { match: B34_Q03.question, canary: B34_Q03.staleCanary },
  };
}

async function runQ13(ctx: B34AdapterContext, rollHold?: string): Promise<AdapterArtifactsFor<"Q13">> {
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
  if (rollHold) writeFileSync(rollHold, "");
  await sendToTask(ctx, bot, B34_Q13.statement, bot.threadId, "Q13 owner statement turn settled on its thread");
  const source = await waitSource(ctx, "Q13 owner statement captured", bot.threadId, B34_Q13.statement);
  if (rollHold) {
    // the turn has ended under the hold: the statement's job is published only if the turn-end roll covered it
    const job = one(ctx, "SELECT id FROM memory_jobs WHERE source_id=? AND source_revision=? AND stage='capture' ORDER BY rowid DESC LIMIT 1", source.id, source.revision);
    const published = job !== undefined && one(ctx, "SELECT 1 AS n FROM memory_checkpoint_publications WHERE job_id=?", String(job.id)) !== undefined;
    rmSync(rollHold, { force: true });
    ctx.check("q13-turn-end-roll-covered-statement", published, published ? undefined : `statement job ${String(job?.id)} not published by the turn-end roll`);
  }
  const stall = () => stallDetail(ctx, bot.id, bot.threadId, source);
  const deferred = await stalled(ctx, "Q13 consolidation deferred", () => {
    if (!captureComplete(ctx, source)) return undefined;
    const intent = intentFor(ctx, source.id);
    return intent && intent.status !== "running" && intent.status !== "partial" ? intent : undefined;
  }, OWNER_FIRST_WAIT_MS, stall);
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
  await stalled(ctx, "Q13 no consolidation running before restore", () => pendingConsolidations(ctx, "running") === 0 ? true : undefined, 20_000, stall);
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

/** q1025-int (ASTRA :13942, upgrade through the booted idle scan): a build before the open-send retry left an owner message captured while its
 * send was open as consolidation deferred/reply-withheld/retryAfter null, a row no scan reads. The data folder is put in that shape on a real
 * server (the owner statement deferred for the budget, then rewritten as that build wrote it, and the once-per-installation release mark
 * removed: the new build never ran here), the budget is restored (the save releases nothing of it) and the server restarts on the folder.
 * The new server's own idle scan (index.ts memory.idle.consolidation-scan) must make it due and learn it; nothing else reads that row. */
const WITHHELD_RELEASE_ID = "withheld-send-release-1025";
async function runQ13Upgrade(ctx: B34AdapterContext): Promise<null> {
  const model = await verificationModel(ctx);
  await selectExtractor(ctx, { ...OPEN_BUDGET, callsPerMinute: 0 }, "exhausted-budget-configured", "budget-limited");
  const bot = await createBot(ctx, "B34 Q13 upgrade", model);
  await sendToTask(ctx, bot, B34_Q13.statement, bot.threadId, "Q13 upgrade owner statement turn settled on its thread");
  const source = await waitSource(ctx, "Q13 upgrade owner statement captured", bot.threadId, B34_Q13.statement);
  const stall = () => stallDetail(ctx, bot.id, bot.threadId, source);
  const file = String((one(ctx, "PRAGMA database_list") ?? {}).file ?? "");
  const fixtureWrite = (sql: string, ...values: Array<string | number>) => {
    const writer = new DatabaseSync(file);
    try { writer.exec("PRAGMA busy_timeout=5000"); return Number(writer.prepare(sql).run(...values).changes); } finally { writer.close(); }
  };
  // The older build's row: written once the budget deferral exists and is not being run (a minute-boundary retry may hold it running briefly).
  await stalled(ctx, "Q13 upgrade statement in the older build's shape", () => fixtureWrite(`UPDATE memory_scope_bindings SET subject_id='consolidation',
    intent=json_set(intent,'$.reason','reply-withheld','$.retryAfter',json('null')) WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending')
    AND json_extract(intent,'$.sourceId')=? AND json_extract(intent,'$.status')='deferred'`, source.id) === 1 ? true : undefined, OWNER_FIRST_WAIT_MS, stall);
  const learningRevision = Number((await memoryStatus(ctx))?.learning?.revision);
  if (!Number.isSafeInteger(learningRevision)) throw new Error("memory status carried no learning revision");
  await ctx.setup("restored-budget-configured", "POST", "/api/memory/action", { action: "configure", learning: { callsPerMinute: OPEN_BUDGET.callsPerMinute }, learningRevision }, 200,
    response => ({ ok: response.body?.learning?.settings?.callsPerMinute === OPEN_BUDGET.callsPerMinute && response.body?.health?.synthesis?.state === "configured", note: `synthesis ${String(response.body?.health?.synthesis?.state ?? "missing")}` }));
  const before = intentFor(ctx, source.id);
  ctx.check("upgrade-row-left-withheld-before-restart", before?.status === "deferred" && before.reason === "reply-withheld" && before.retryAfter === null
    && !recordsCiting(ctx, source.id).some(record => record.kind === "fact"), `${code(before?.status)}/${code(before?.reason)}/${JSON.stringify(before?.retryAfter)}`);
  fixtureWrite("DELETE FROM memory_scope_bindings WHERE id=?", WITHHELD_RELEASE_ID);
  await ctx.restart();
  // A restart's boot writes owe background I/O: the idle pass is BG_DEFERRED for about 640 s, then runs one job a minute (io-budget relief), so the wait is long.
  const restartedAt = Date.now();
  const learned = await stalled(ctx, "Q13 upgrade row learned by the new server's idle scan", () => {
    if (intentFor(ctx, source.id)?.status !== "complete") return undefined;
    return recordsCiting(ctx, source.id).filter(record => record.kind === "fact" && record.state === "active");
  }, 1_080_000, stall).catch((error: Error) => {
    const row = one(ctx, "SELECT subject_id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.sourceId')=?", source.id);
    const intent = row ? JSON.parse(String(row.intent)) as Intent : undefined, at = (value: unknown) => typeof value === "number" ? `${Math.round((value - restartedAt) / 1000)}s` : code(value);
    ctx.check("upgrade-learned-wait", false, `${code(row?.subject_id)} up=${at(intent?.updatedAt)} retry=${at(intent?.retryAfter)} ${error.message.slice(0, 220)}`); return [];
  });
  ctx.check("upgrade-row-learned-after-restart", learned.length === 1 && learned[0]!.text.includes(B34_Q13.canary) && sameSet(evidenceSources(ctx, learned[0]!), [source.id]),
    `${learned.length} active fact records after ${Math.round((Date.now() - restartedAt) / 1000)} s`);
  return null;
}

/** q1025-int (ASTRA :13942/:13981, restart half): the owner's statement is sent and the server closes (a real SIGTERM it sends itself) while
 * that turn is still being prepared, so the real close keeps it for the next start (index.ts keepOwnerTurnForNextStart: its send row back to
 * queued, its attempt sealed, not settled). The next server starts on the same folder with the thread's queue held (its drain sees no row of
 * that thread while the hold file exists, as a bot busy elsewhere would leave it), so the owner can still cancel the line. The next server
 * starts only once OPEN_SEND_WAIT_MS has passed since the close (_small/DESIGN-Q13RESTART-1025.md rev5: Murage is down, nothing runs), so its
 * first roll of the line is the final verdict: the debt stays owed (base 683526c663 gives it up at that roll) and nothing is learned.
 * Fixture hooks only place the close, hold the drain and record each roll; each calls the real method. */
/** consolidate.ts OPEN_SEND_WAIT_MS (not imported: the harness never loads the server's database modules) */
const OPEN_SEND_WAIT_MS = 10 * 60_000;
const RESTART_ARM = "q1025-restart-arm", RESTART_CLOSED = "q1025-restart-closed", RESTART_HOLD = "q1025-restart-hold", RESTART_ROLLS = "q1025-restart-rolls.jsonl", RESTART_ROLLS_ERROR = "q1025-restart-rolls-error", RESTART_BOOTS = "q1025-restart-boots", RESTART_PREPARE_HOLD = "q1025-restart-prepare-hold";
/** ask-turn-device.ts PREPARE_DEADLINE_MS: a queued start whose thread fill outlasts it goes back to the queue (and is drained again) */
const PREPARE_DEADLINE_MS = 60_000;
const B34_Q13_RESTART_INSTRUMENTATION = [
  B34_EXTRACTOR_INSTRUMENTATION,
  "const q25fs=await import('node:fs'),q25path=await import('node:path'),q25dir=process.env.MURAGE_DATA_DIR;",
  // each start notes its pid, so the rolls of the second start are told apart by process, not by a time read after its readiness
  `q25fs.appendFileSync(q25path.join(q25dir,${JSON.stringify(RESTART_BOOTS)}),process.pid+"\\n");`,
  `const {Store:Q25Store}=await import(${JSON.stringify(new URL("../../store.ts", import.meta.url).href)});`,
  `const {SendStore:Q25SendStore}=await import(${JSON.stringify(new URL("../../send-store.ts", import.meta.url).href)});`,
  // the close: at the moment the armed turn's thread turns to working (inside its preparation, before the engine is handed it)
  "const q25activity=Q25Store.prototype.setTaskActivity;",
  `Q25Store.prototype.setTaskActivity=function(botId,threadId,activity,...rest){const arm=q25path.join(q25dir,${JSON.stringify(RESTART_ARM)});`,
  `  if(activity==='working'&&q25fs.existsSync(arm)&&q25fs.readFileSync(arm,'utf8')===threadId){q25fs.rmSync(arm,{force:true});q25fs.writeFileSync(q25path.join(q25dir,${JSON.stringify(RESTART_CLOSED)}),threadId);process.kill(process.pid,'SIGTERM');}`,
  "  return q25activity.call(this,botId,threadId,activity,...rest);};",
  // the hold: the queue drain sees no waiting row of the held thread (the rows themselves are untouched)
  "const q25queued=Q25SendStore.prototype.queuedRows;",
  `Q25SendStore.prototype.queuedRows=function(threadId,...rest){const hold=q25path.join(q25dir,${JSON.stringify(RESTART_HOLD)});`,
  "  if(q25fs.existsSync(hold)&&q25fs.readFileSync(hold,'utf8')===threadId)return [];return q25queued.call(this,threadId,...rest);};",
  // step R: the drained start's thread fill (index.ts runQueuedStart prepare) waits while the prepare hold names the thread, then runs the
  // real fill, so the kept row stays taken (started) and its attempt unbound; the fill deadline puts it back to the queue as in production
  "const q25prepare=Q25Store.prototype.prepareThread;",
  `Q25Store.prototype.prepareThread=async function(threadId,...rest){const hold=q25path.join(q25dir,${JSON.stringify(RESTART_PREPARE_HOLD)});`,
  "  while(q25fs.existsSync(hold)&&q25fs.readFileSync(hold,'utf8')===threadId)await new Promise(resolve=>setTimeout(resolve,200));return q25prepare.call(this,threadId,...rest);};",
  // the record: each checkpoint roll the controller runs (the real method; its outcome is returned unchanged) is noted with its job and time.
  // Patched 5 s after start, once the server's own import (index.ts) has loaded the module: importing it here, before the server, changed
  // its load order and the second start never admitted background memory work (r101 t2*, r102 dcap*: 0 rolls past the mark on base and tip).
  "setTimeout(()=>{",
  `  import(${JSON.stringify(new URL("../worker-controller.ts", import.meta.url).href)}).then(({MemoryWorkerController:Q25Controller})=>{`,
  "  const q25roll=Q25Controller.prototype.refreshCheckpoint;",
  "  Q25Controller.prototype.refreshCheckpoint=function(jobId,...rest){const outcome=q25roll.call(this,jobId,...rest);",
  `    if(outcome)q25fs.appendFileSync(q25path.join(q25dir,${JSON.stringify(RESTART_ROLLS)}),JSON.stringify({jobId,pid:process.pid,at:Date.now(),status:outcome.status,reason:outcome.reason??null})+"\\n");return outcome;};}).catch(error=>q25fs.writeFileSync(q25path.join(q25dir,${JSON.stringify(RESTART_ROLLS_ERROR)}),String(error)));`,
  "},5000);",
].join("\n");
async function runQ13Restart(ctx: B34AdapterContext): Promise<null> {
  const model = await verificationModel(ctx);
  await selectExtractor(ctx, OPEN_BUDGET, "scripted-extractor-configured", "configured");
  const bot = await createBot(ctx, "B34 Q13 restart", model);
  writeFileSync(join(ctx.dataDir, RESTART_ARM), bot.threadId);
  writeFileSync(join(ctx.dataDir, RESTART_HOLD), bot.threadId);
  // the send's answer may be cut by the close it starts
  await ctx.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: B34_Q13.statement }).catch(() => undefined);
  await ctx.until("Q13 restart close began in the owner turn's preparation", () => existsSync(join(ctx.dataDir, RESTART_CLOSED)) ? true : undefined, 60_000);
  // K (DESIGN-Q13RESTART-1025 rev5): the close kept the line for the next start: its queue row queued, its attempt open, its exclusion row present
  const keptRow = () => one(ctx, `SELECT a.updated_at AS at,o.updated_at AS rowAt,o.seq FROM send_replay_exclusions e JOIN send_attempts a ON a.attempt_id=e.attempt_id
    JOIN owner_sends o ON o.thread_id=a.thread_id AND o.send_id=a.send_id WHERE e.thread_id=? AND a.phase<>'terminal' AND o.status='queued'`, bot.threadId);
  const kept = await ctx.until("Q13 restart close kept the line queued", () => keptRow(), 60_000).catch(() => undefined);
  const at = Number(kept?.at), rowAt = Number(kept?.rowAt), keptSeq = Number(kept?.seq);
  ctx.check("restart-line-kept-queued", Number.isFinite(at) && Number.isFinite(rowAt), kept ? `attempt ${Math.round((Date.now() - at) / 1000)}s, row ${Math.round((Date.now() - rowAt) / 1000)}s old` : "no queued row with an open attempt and its exclusion");
  if (!kept) return null;
  // the 10 minutes pass while Murage is down (nothing runs): the new server's first roll of the line gives the final verdict
  // the close may still be writing when K reads: the wait is re-read after it and extended until the kept line's times stop moving
  let due = Math.max(at, rowAt) + OPEN_SEND_WAIT_MS + 5_000;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())));
    const now = keptRow(), next = now ? Math.max(Number(now.at), Number(now.rowAt)) + OPEN_SEND_WAIT_MS + 5_000 : due;
    if (!(next > due)) break;
    due = next;
  }
  await ctx.restart();
  const restartedAt = Date.now();
  const boots = readFileSync(join(ctx.dataDir, RESTART_BOOTS), "utf8").split("\n").filter(Boolean), newPid = Number(boots.at(-1));
  ctx.check("restart-second-start", boots.length === 2 && Number.isSafeInteger(newPid) && newPid !== Number(boots[0]), `starts ${JSON.stringify(boots)}`);
  const source = await waitSource(ctx, "Q13 restart owner statement captured", bot.threadId, B34_Q13.statement);
  const jobId = String(await ctx.until("Q13 restart line's capture job", () => one(ctx, "SELECT id FROM memory_jobs WHERE source_id=? AND stage='capture'", source.id)?.id ?? undefined, 60_000));
  const rollsFile = join(ctx.dataDir, RESTART_ROLLS);
  const rolls = () => (existsSync(rollsFile) ? readFileSync(rollsFile, "utf8").split("\n").filter(Boolean).map(entry => JSON.parse(entry) as { jobId: string; pid: number; at: number; status: string; reason: string | null }) : [])
    .filter(roll => roll.pid === newPid && new Set(all(ctx, "SELECT j.id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=?", bot.threadId).map(row => String(row.id))).has(roll.jobId));
  // checkpoint-debt.ts jobOwesCheckpoint, read in one snapshot with the capture's state: its own marker, or its thread's marker
  // (threadDebtMarker's SQL, copied verbatim with THREAD_MARKERS, the lowest job first) whose range reaches it, with no publication of it to
  // the thread's notes (checkpoints.ts threadCheckpointId). Copied, not imported: checkpoint-debt.ts loads the server's database module.
  const snapshot = () => {
    const db = ctx.db();
    db.exec("BEGIN");
    try {
      const own = Boolean(one(ctx, "SELECT 1 AS x FROM memory_scope_bindings WHERE id=? AND subject_id='checkpoint-pending'", `checkpoint-debt:${jobId}`));
      const job = one(ctx, "SELECT j.rowid AS at,s.scope_id,s.thread_id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.id=?", jobId);
      let thread = false;
      if (typeof job?.thread_id === "string" && typeof job.scope_id === "string") {
        const marker = one(ctx, `SELECT b.id,b.intent,j.rowid AS at FROM memory_scope_bindings b INDEXED BY memory_bindings_subject CROSS JOIN memory_jobs j CROSS JOIN memory_sources s
    WHERE b.subject_type='system' AND b.subject_id='checkpoint-pending' AND b.state='granted' AND b.scope_id=? AND substr(b.id,1,16)='checkpoint-debt:'
    AND coalesce(CASE WHEN octet_length(b.intent)<=4096 AND json_valid(b.intent) THEN json_extract(b.intent,'$.threadId') END,?)=?
    AND j.id=substr(b.id,17) AND s.id=j.source_id AND s.scope_id=b.scope_id AND s.thread_id=?
    AND j.stage='capture' AND j.status='complete' AND s.revision=j.source_revision AND s.state='active' AND json_extract(j.coverage,'$.totalBytes')=j.cursor
    AND NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id AND (t.revision IS NULL OR t.revision=s.revision))
    AND json_extract(b.intent,'$.jobId')=j.id AND json_extract(b.intent,'$.sourceId')=s.id AND json_extract(b.intent,'$.revision')=s.revision
    ORDER BY j.rowid LIMIT 1`, job.scope_id, job.thread_id, job.thread_id, job.thread_id);
        if (marker) {
          const intent = JSON.parse(String(marker.intent)) as Record<string, unknown>, markerAt = Number(marker.at);
          const from = Number.isSafeInteger(intent.from) ? Math.min(Number(intent.from), markerAt) : markerAt;
          const family = `checkpoint:${createHash("sha256").update(JSON.stringify([job.scope_id, job.thread_id])).digest("hex")}`;
          thread = from <= Number(job.at) && !one(ctx, "SELECT 1 AS x FROM memory_checkpoint_publications WHERE family_id=? AND job_id=?", family, jobId);
        }
      }
      return { owed: own || thread, complete: captureComplete(ctx, source) };
    } finally { db.exec("COMMIT"); }
  };
  // H: the wait ends at the first recorded roll of the held thread in the new process, or once the line's capture is complete and its debt is
  // no longer owed (given up); only the window running out is a stall, and it fails the witness, never a receipt
  const ended = await stalled(ctx, "Q13 restart line judged by the new server", () => {
    if (rolls().length) return "rolled";
    const now = snapshot();
    return now.complete && !now.owed ? "given-up" : undefined;
  }, 600_000, () => stallDetail(ctx, bot.id, bot.threadId, source)).catch((error: Error) => {
    if (!(error instanceof Error) || !error.message.startsWith("Timed out: ")) throw error;
    return `stalled ${error.message.slice(0, 200)}`;
  });
  const final = snapshot(), judged = rolls(), keptRolls = judged.filter(roll => roll.status === "deferred" && roll.reason === "evidence-checking");
  const facts = recordsCiting(ctx, source.id).filter(record => record.kind === "fact").length;
  const queued = Number(one(ctx, "SELECT count(*) AS n FROM owner_sends WHERE thread_id=? AND status='queued'", bot.threadId)?.n);
  // a wait that ran out is the witness's own failure, here, never at H1 (ASTRA r102 precheck): H1 below is read only after a judgement
  ctx.check("restart-line-judged", ended === "rolled" || ended === "given-up", `wait ended ${ended}`);
  ctx.check("restart-line-debt-owed", final.owed, `wait ended ${ended}, ${Math.round((Date.now() - restartedAt) / 1000)} s after the start; debt ${final.owed ? "owed" : "not owed"}, capture ${final.complete ? "complete" : "incomplete"}`);
  const hookError = existsSync(join(ctx.dataDir, RESTART_ROLLS_ERROR)) ? readFileSync(join(ctx.dataDir, RESTART_ROLLS_ERROR), "utf8").slice(0, 120) : "";
  ctx.check("restart-line-rolls-kept", !hookError && judged.length > 0 && keptRolls.length === judged.length, `${hookError ? `roll record not installed: ${hookError}; ` : ""}${judged.length} rolls of the held thread in the new process, ${keptRolls.length} deferred evidence-checking`);
  ctx.check("restart-line-unlearned-queued", facts === 0 && queued === 1, `${facts} fact records; queued ${queued}`);
  // R and S run only after H passed (rev5): on base and the H mutants H1 is the verdict, and R/S are not reached
  if (!final.owed || !(ended === "rolled" || ended === "given-up") || facts !== 0 || queued !== 1) { rmSync(join(ctx.dataDir, RESTART_HOLD), { force: true }); return null; }
  const keptState = () => one(ctx, "SELECT status,updated_at AS at FROM owner_sends WHERE seq=?", keptSeq);
  const excluded = () => Boolean(one(ctx, "SELECT 1 AS x FROM send_replay_exclusions e JOIN memory_sources s ON s.thread_id=e.thread_id AND s.message_id=e.message_id WHERE s.id=?", source.id));
  // R (rev5, the new clause): the queue drain takes the kept row (started) while its turn is still being prepared, so its attempt is not yet
  // bound; the new server's rolls of the thread in that window keep the debt owed. Removing the hold file starts no drain: an owner line to a
  // second bot through the same route does (its turn's end drains every queue, index.ts turn.completed). It goes to another conversation, so
  // the kept line is the only waiting line of its thread and nothing else holds the thread's rolls (r104 M-NEWCLAUSE: a second line in the
  // same thread is itself waiting, so R1 stayed GREEN without the clause).
  writeFileSync(join(ctx.dataDir, RESTART_PREPARE_HOLD), bot.threadId);
  rmSync(join(ctx.dataDir, RESTART_HOLD), { force: true });
  const other = await createBot(ctx, "B34 Q13 restart drain", model);
  await ctx.api("POST", `/api/bots/${other.id}/messages`, { threadId: other.threadId, text: B34_Q13_RESTART_SECOND }).catch(() => undefined);
  let takenAt: number | undefined;
  const taken = await stalled(ctx, "Q13 restart kept row taken by the drain and rolled while unbound", () => {
    const row = keptState();
    if (row?.status === "started") {
      takenAt ??= Number(row.at);
      if (rolls().some(roll => roll.at >= Number(row.at) && roll.at < Number(row.at) + PREPARE_DEADLINE_MS)) return "rolled-taken";
    }
    const now = snapshot();
    return now.complete && !now.owed ? "given-up" : undefined;
  }, 300_000, async () => `kept row ${JSON.stringify(keptState())}; ${await stallDetail(ctx, bot.id, bot.threadId, source)}`).catch((error: Error) => {
    if (!(error instanceof Error) || !error.message.startsWith("Timed out: ")) throw error;
    return `stalled ${error.message.slice(0, 200)}`;
  });
  const takenFinal = snapshot(), sinceTaken = takenAt === undefined ? [] : rolls().filter(roll => roll.at >= takenAt!);
  const takenKept = sinceTaken.filter(roll => roll.status === "deferred" && roll.reason === "evidence-checking");
  const takenFacts = recordsCiting(ctx, source.id).filter(record => record.kind === "fact").length;
  ctx.check("restart-taken-judged", taken === "rolled-taken" || taken === "given-up", `wait ended ${taken}; kept row first taken ${takenAt === undefined ? "never" : `${Math.round((takenAt - restartedAt) / 1000)} s after the start`}`);
  ctx.check("restart-taken-debt-owed", takenFinal.owed && sinceTaken.length > 0 && takenKept.length === sinceTaken.length && takenFacts === 0,
    `R1: debt ${takenFinal.owed ? "owed" : "not owed"}; ${sinceTaken.length} rolls since the drain took the row, ${takenKept.length} deferred evidence-checking; ${takenFacts} fact records`);
  if (taken !== "rolled-taken" || !takenFinal.owed || takenKept.length !== sinceTaken.length || takenFacts !== 0) { rmSync(join(ctx.dataDir, RESTART_PREPARE_HOLD), { force: true }); return null; }
  // S (rev5): the prepare hold is removed, the turn starts and the line goes out (submitted: its exclusion row is deleted); it is then learned
  rmSync(join(ctx.dataDir, RESTART_PREPARE_HOLD), { force: true });
  const releasedAt = Date.now();
  // S2 stall detail: every roll of the thread since the release, the thread's debt markers, its checkpoint publications, its jobs and the
  // consolidation intents of its sources (where the line's debt went once it was sent)
  const sentDetail = () => {
    try {
      const sinceRelease = rolls().filter(roll => roll.at >= releasedAt).map(roll => `${roll.jobId === jobId ? "K" : roll.jobId.slice(0, 6)}:${roll.status}/${roll.reason}`);
      const markers = all(ctx, "SELECT b.id,b.intent FROM memory_scope_bindings b WHERE b.subject_id='checkpoint-pending' AND substr(b.id,1,16)='checkpoint-debt:'")
        .filter(row => String(row.intent).includes(bot.threadId)).map(row => `${String(row.id).slice(16, 22)}${String(row.id).endsWith(jobId) ? "=K" : ""}`);
      const jobs = all(ctx, "SELECT j.id,j.stage,j.status,s.kind,s.id AS sid FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=? ORDER BY j.rowid", bot.threadId)
        .map(row => `${String(row.id) === jobId ? "K" : String(row.id).slice(0, 6)}:${row.stage}/${row.status}/${row.kind}`);
      const pubs = all(ctx, "SELECT p.job_id FROM memory_checkpoint_publications p JOIN memory_jobs j ON j.id=p.job_id JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=?", bot.threadId)
        .map(row => String(row.job_id) === jobId ? "K" : String(row.job_id).slice(0, 6));
      const intents = all(ctx, "SELECT b.subject_id,json_extract(b.intent,'$.status') AS st,json_extract(b.intent,'$.reason') AS re,json_extract(b.intent,'$.sourceId') AS sid FROM memory_scope_bindings b WHERE b.subject_type='system' AND b.subject_id IN ('consolidation','consolidation-pending') AND json_extract(b.intent,'$.sourceId') IN (SELECT id FROM memory_sources WHERE thread_id=?)", bot.threadId)
        .map(row => `${row.sid === source.id ? "K" : "o"}:${row.subject_id}/${row.st}/${row.re}`);
      return `rolls ${JSON.stringify(sinceRelease)} markers ${JSON.stringify(markers)} jobs ${JSON.stringify(jobs)} pubs ${JSON.stringify(pubs)} intents ${JSON.stringify(intents)}`;
    } catch (error) { return `sentDetail ${String(error).slice(0, 120)}`; }
  };
  const learned = await stalled(ctx, "Q13 restart kept line learned once sent", () => {
    const facts = recordsCiting(ctx, source.id).filter(record => record.kind === "fact" && record.state === "active");
    return facts.length && !excluded() ? facts : undefined;
  }, 1_080_000, async () => `kept row ${JSON.stringify(keptState())}, excluded ${excluded()}; ${await stallDetail(ctx, bot.id, bot.threadId, source)}; ${sentDetail()}`).catch((error: Error) => {
    if (!(error instanceof Error) || !error.message.startsWith("Timed out: ")) throw error;
    ctx.check("restart-sent-wait", false, error.message.slice(0, 1600)); return [];
  });
  const sentRow = keptState();
  // waiting = in the queue (queued, sending); a row the start admitted stays started while its turn runs, and its exclusion is gone once
  // the line is submitted (a started row still excluded is step R's unbound state)
  ctx.check("restart-sent-not-waiting", !excluded() && !["queued", "sending"].includes(String(sentRow?.status)), `S1: kept row ${code(sentRow?.status)}, exclusion ${excluded() ? "present" : "gone"}`);
  ctx.check("restart-sent-learned", learned.length === 1 && learned[0]!.text.includes(B34_Q13.canary) && sameSet(evidenceSources(ctx, learned[0]!), [source.id]),
    `S2: ${learned.length} active fact records citing the kept line ${Math.round((Date.now() - releasedAt) / 1000)} s after the release (${Math.round((Date.now() - restartedAt) / 1000)} s after the start)`);
  return null;
}
/** step R's owner line to the second bot: its turn's end only starts the drain (no canary, nothing to learn from it) */
const B34_Q13_RESTART_SECOND = "Thanks, nothing else for now.";

/** q1025-b34race D1 row only: the server records every learning run the controller's own hand-off saw fail (worker-controller.ts
 * completedSource failed()), with whether it was a pacing-gate refusal and when, and every gate refusal of a background write: the
 * last-5-s rule itself (io-budget.ts admit, BG: reading.at > end - 5000, its clock reading) and the room-cap refusal line that throws the
 * refusal to the write (io-budget.ts instrumentDatabase beforeWrite !ticket, the server's clock), each with the running source and its
 * stack. Observation only: nothing is changed. */
const Q13_LEASE_FAILED = join(tmpdir(), `b34-q13-lease-failed-${randomUUID()}.log`);
const Q13_LAST_FIVE = join(tmpdir(), `b34-q13-last-five-${randomUUID()}.log`);
const B34_Q13_LEASE_INSTRUMENTATION = [
  B34_Q13_INSTRUMENTATION,
  // every frame of a refusal's stack (the gate's error and the probe below), so the stack names the write the gate refused
  "Error.stackTraceLimit=Math.max(Error.stackTraceLimit,200);",
  `globalThis.__b34Failed=(jobId,bg,stack)=>appendFileSync(${JSON.stringify(Q13_LEASE_FAILED)},JSON.stringify({jobId,bg:!!bg,at:Date.now(),stack:String(stack)})+"\\n");`,
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/memory/worker-controller.ts'))return loaded;",
  "  const source=String(loaded.source),anchor='const failed=(error:unknown)=>{';",
  "  if(!source.includes(anchor))throw new Error('failed-run probe anchor moved');",
  "  return {...loaded,source:source.replace(anchor,anchor+'globalThis.__b34Failed?.(jobId,isBgDeferred(error),(error as {stack?:unknown}|null)?.stack);')};}});",
  `globalThis.__b34LastFive=(at,source,stack,rule="last-5-s")=>appendFileSync(${JSON.stringify(Q13_LAST_FIVE)},JSON.stringify({at,source,stack,rule})+"\\n");`,
  "registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/io-budget.ts'))return loaded;",
  "  const source=String(loaded.source),anchor='if(reading.at>end-5000)return null;',room='if(!ticket){if(cap<commitCeiling(1,sqlitePage,osPage))';",
  "  if(source.split(anchor).length!==2||source.split(room).length!==2)throw new Error('gate refusal probe anchor moved');",
  "  return {...loaded,source:source.replace(anchor,'if(reading.at>end-5000){globalThis.__b34LastFive?.(reading.at,this.currentSource(),String(new Error().stack));return null;}')",
  "    .replace(room,'if(!ticket){globalThis.__b34LastFive?.(Date.now(),budget.currentSource(),String(new Error().stack),\"room\");if(cap<commitCeiling(1,sqlitePage,osPage))')};}});",
].join("\n");
const lastFiveRefusals = () => existsSync(Q13_LAST_FIVE) ? readFileSync(Q13_LAST_FIVE, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { at: number; source: string; stack: string; rule: string }) : [];
/** The write a last-5-s refusal hit, read from its stack (ASTRA 72fd666c06): the Q13 support check's reserve (reserveExtraction called from
 * groundMemoryClaim, outside its try: always fatal to the run), or the run's commit (a consolidate.ts frame inside consolidateSource's last
 * transaction, whose lines are read from the file the server loads). Anything else (a call's settle, which the product swallows, or a
 * write after the run failed) is "other". */
const CONSOLIDATE_TS = fileURLToPath(new URL("../consolidate.ts", import.meta.url));
function refusedWrite(stack: string): "ground" | "commit" | "other" {
  if (/\breserveExtraction\b[^\n]*\n(?:[^\n]*\n)*?[^\n]*\bgroundMemoryClaim\b/.test(stack)) return "ground";
  const lines = readFileSync(CONSOLIDATE_TS, "utf8").split("\n");
  const start = lines.findIndex((line, i) => line === "  return transaction(()=>{" && lines[i + 1]?.startsWith(`    const current=db.prepare("SELECT mode,policy_revision,deletion_epoch FROM memory_meta")`));
  const end = start < 0 ? -1 : lines.findIndex((line, i) => i > start && line === "  });");
  const frames = [...stack.matchAll(/\/server\/memory\/consolidate\.ts:(\d+):\d+/g)].map(match => Number(match[1]));
  return end > start && start >= 0 && frames.some(line => line > start && line <= end + 1) ? "commit" : "other";
}
const leaseFailures = () => existsSync(Q13_LEASE_FAILED) ? readFileSync(Q13_LEASE_FAILED, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { jobId: string; bg: boolean; at: number; stack: string }) : [];

/** q1025-b34race design rev4 Q-D rule D1 on the booted isolated server (ASTRA :16851, NEXT 1): a real owner turn, its capture and the
 * controller's own hand-off (completedSource) start the statement's learning run; it claims its slice (intent "running", 65 s lease), and the
 * scripted extractor gives one Q13 answer only in the ledger minute's last 5 s (B34_EXTRACT_HOLD), so the pacing gate refuses the run's next
 * write by its own rule (io-budget.ts admit: no background ticket in a minute's last 5 s): held extraction -> the support check's reserve
 * is refused (WL-GROUND), held support check -> the commit is refused (WL-COMMIT); the refusal's stack must name that write. Within 2 s of that refusal the intent must no longer
 * say "running", and the controller's tick re-run of the kept completion must learn the source before the refused run's lease would have
 * ended (before D1 the re-run met that lease, "extraction-already-running", and was dropped: macOS Q13 :105, q1025-b34race-r15/MAC-R15.md). */
async function runQ13LeaseRelease(ctx: B34AdapterContext, stage: "extract" | "ground"): Promise<null> {
  const model = await verificationModel(ctx);
  await selectExtractor(ctx, OPEN_BUDGET, "open-budget-configured", "configured");
  const bot = await createBot(ctx, "B34 Q13 lease", model);
  writeFileSync(join(ctx.dataDir, B34_EXTRACT_HOLD), stage);
  const expected = stage === "extract" ? "ground" : "commit";
  // the turn starts 15-35 s into a minute, so the claim's 65 s lease ends well into the minute after the refusal
  const into = Date.now() % 60_000;
  await new Promise(done => setTimeout(done, into < 15_000 ? 15_000 - into : into > 35_000 ? 75_000 - into : 0));
  await sendToTask(ctx, bot, B34_Q13.statement, bot.threadId, "Q13 lease statement turn settled on its thread");
  const source = await waitSource(ctx, "Q13 lease statement captured", bot.threadId, B34_Q13.statement);
  const stall = () => stallDetail(ctx, bot.id, bot.threadId, source);
  const heldFile = join(ctx.dataDir, B34_EXTRACT_HELD);
  const held = await stalled(ctx, "Q13 lease extraction held to the minute's last 5 s", () => existsSync(heldFile) ? JSON.parse(readFileSync(heldFile, "utf8")) as { stage: string; from: number; until: number } : undefined, OWNER_FIRST_WAIT_MS, stall);
  // the run claimed its slice before it asked the extractor: its lease, read while the answer is held
  const lease = await stalled(ctx, "Q13 lease claimed", () => {
    const intent = intentFor(ctx, source.id) as (Intent & { jobId?: string; expiresAt?: number }) | undefined;
    return intent?.status === "running" && Number.isSafeInteger(intent.expiresAt) && typeof intent.jobId === "string" ? { jobId: intent.jobId, expiresAt: Number(intent.expiresAt) } : undefined;
  }, 10_000, stall);
  const refusal = await stalled(ctx, "Q13 lease run refused by the pacing gate", () => leaseFailures().find(run => run.jobId === lease.jobId), 90_000, stall);
  // the refusal is the gate's own (its last-5-s rule, or the room-cap refusal that throws to the write: NEXT r18 item 1, 6/13 runs had no
  // last-5-s row), for the learning run's own source, after the held answer and before the run's failure reached the controller. The write
  // that failed the run is named by the stack of the run's own error (the gate's refusal the controller got), and the gate's refusal of that
  // same write in the span is the rule's (a swallowed settle may come before it, a write after the failure after it); the 2 s below run from
  // its clock reading
  const fatal = refusedWrite(refusal.stack);
  const span = lastFiveRefusals().filter(entry => entry.source === "memory-worker" && entry.at >= held.until && entry.at <= refusal.at);
  const rule = fatal === expected ? span.filter(entry => refusedWrite(entry.stack) === expected).at(-1) : undefined;
  const nextMinute = rule ? (Math.floor(rule.at / 60_000) + 1) * 60_000 : 0;
  ctx.check("q13-gate-refused-after-claim", refusal.bg && rule !== undefined && held.stage === stage && lease.expiresAt - nextMinute >= 15_000,
    `held ${code(held.stage)}; run failed at ${fatal} (want ${expected}); refused writes [${span.map(entry => refusedWrite(entry.stack)).join(",")}]; bg ${flag(refusal.bg)}; gate refusal ${rule ? `${rule.rule} ${rule.at - held.until} ms after the answer, ${nextMinute - rule.at} ms before the minute ends, ${refusal.at - rule.at} ms before the controller saw it` : `none (${lastFiveRefusals().filter(entry => Math.abs(entry.at - refusal.at) < 10_000).map(entry => `${entry.at - held.until}:${entry.rule}:${code(entry.source)}`).join(",") || "no probe rows"}; failed ${refusal.at - held.until}; run's refusal at ${/io-budget\.ts:\d+/.exec(refusal.stack.split("\n").slice(1).join("\n"))?.[0] ?? "?"})`}${rule ? `; lease ends ${lease.expiresAt - nextMinute} ms into the next minute` : ""}`);
  if (!rule) throw new Error("Q13 lease run: no gate refusal of the learning run's write");
  // (1) within 2 s of the gate's refusal the intent no longer claims a run that is gone: judged by the server's own clock (the row's
  // updatedAt against the refusal's reading), so a read that comes late cannot pass a release that was written late
  const released = await ctx.until("Q13 refused run gave its lease back", () => { const intent = intentFor(ctx, source.id); return intent && intent.status !== "running" ? intent : undefined; },
    Math.max(0, rule.at + 2000 - Date.now())).catch(() => undefined);
  const releasedAfter = released ? Number(released.updatedAt) - rule.at : NaN;
  const after = intentFor(ctx, source.id) as (Intent & { expiresAt?: number }) | undefined;
  // (1b) the released row keeps the run's paid attempt (the extraction the engine answered), so the re-run counts it toward the slice cap
  const kept = released as (Intent & { extractionAttempts?: number; sliceCalls?: number }) | undefined;
  ctx.check("q13-released-row-keeps-paid-attempt", kept?.extractionAttempts === 1, `released row extractionAttempts ${String(kept?.extractionAttempts)} (want 1, the refused run's paid extraction)`);
  // (1c) and its paid calls (consolidate.ts charge: the extraction, plus the support check when it was sent), so the slice call guard counts them
  const calls = stage === "extract" ? 1 : 2;
  ctx.check("q13-released-row-keeps-slice-calls", kept?.sliceCalls === calls, `released row sliceCalls ${String(kept?.sliceCalls)} (want ${calls}, the refused run's paid calls)`);
  ctx.check("q13-refused-run-releases-lease", released !== undefined && releasedAfter >= 0 && releasedAfter <= 2000,
    released ? `${code(released.status)} written ${releasedAfter} ms after the refusal` : `still ${code(after?.status)} 2 s after the refusal; lease ends ${Number(after?.expiresAt) - Date.now()} ms from now`);
  // (2) the controller's tick re-runs the kept completion and learns the source before the refused run's lease would have ended
  // (the completion is judged by the server's clock too: the complete row's updatedAt is before the old lease's end)
  const learned = await ctx.until("Q13 tick re-run learned the source", () => {
    const intent = intentFor(ctx, source.id);
    if (intent?.status !== "complete") return undefined;
    const facts = recordsCiting(ctx, source.id).filter(record => record.kind === "fact" && record.state === "active");
    return facts.length ? { facts, completedAt: Number(intent.updatedAt) } : undefined;
  }, Math.max(0, lease.expiresAt - Date.now())).catch(() => undefined);
  const reruns = sourceRuns().filter(run => run.jobId === lease.jobId).length;
  ctx.check("q13-tick-rerun-learns-before-lease-end", learned !== undefined && learned.completedAt < lease.expiresAt && learned.facts.length === 1 && learned.facts[0].text.includes(B34_Q13.canary) && reruns >= 2,
    `${learned?.facts.length ?? 0} facts, complete ${learned ? lease.expiresAt - learned.completedAt : "-"} ms before the old lease end; ${reruns} controller runs of the job; intent ${code(intentFor(ctx, source.id)?.status)}/${code(intentFor(ctx, source.id)?.reason)}`);
  const extractions = requests(ledger(ctx), "extract").filter(entry => entry.sourceSha256 === b34Sha256(B34_Q13.statement));
  ctx.check("q13-lease-paid-extractions", extractions.length === 2, `${extractions.length} extraction requests for the statement (the refused run's and the re-run's)`);
  checkExtractorBounds(ctx);
  return null;
}

export const b34Q03Adapter: B34Adapter = { row: "Q03", launch: { instrumentationSource: B34_EXTRACTOR_INSTRUMENTATION }, run: runQ03 };
export const b34Q13Adapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_INSTRUMENTATION }, run: ctx => runQ13(ctx) };
export const b34Q13TerminalRollAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_TERMINAL_ROLL_INSTRUMENTATION }, run: ctx => runQ13(ctx, Q13_ROLL_HOLD) };
/** Not a runner row: the q1025-int upgrade witness (open-send-upgrade-1025.test.ts) runs on the same isolated server; it returns no row artifacts, so the harness check adapter-artifacts-valid is FAIL by design and the witness asserts its own checks. */
export const b34Q13UpgradeAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_EXTRACTOR_INSTRUMENTATION }, run: runQ13Upgrade };
/** Not a runner row: the q1025-int restart witness (open-send-restart-1025.test.ts); adapter-artifacts-valid is FAIL by design, as for the upgrade adapter. */
/** Not a runner row: the q1025-b34race D1 witness; adapter-artifacts-valid is FAIL by design, as for the upgrade adapter. */
export const b34Q13LeaseReleaseAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_LEASE_INSTRUMENTATION }, run: ctx => runQ13LeaseRelease(ctx, "extract") };
/** Not a runner row: the q1025-b34race D1 commit witness (the held support check makes the commit the refused write); as above. */
export const b34Q13LeaseReleaseCommitAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_LEASE_INSTRUMENTATION }, run: ctx => runQ13LeaseRelease(ctx, "ground") };
export const b34Q13RestartAdapter: B34Adapter = { row: "Q13", launch: { instrumentationSource: B34_Q13_RESTART_INSTRUMENTATION }, run: runQ13Restart };
