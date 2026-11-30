// q1024-memgate rig (owner: q1024-memgate; rulings: MAIN). Lives in _small/bannergate-rig, copied into a temp export of the tree under
// test by _small/memgate.sh; never committed to the product. Same private-data rules as bannergate-1023.test.ts: this file never prints,
// logs or stores message text; it writes counts, codes, durations and 8-char hashes only. The fixture sentences below are synthetic.
//
// REAL-DATA MEMORY GATE (MAIN 2026-11-27): on /data/snap/messages.db (a copy of the owner's real store) with the normal start-up background
// work running (no settle wait after listen), a real engine turn on the owner's busiest real bot SAVES 3 memories through the bot's own
// mounted memory_save tool (the engine's own MCP shim, reached through the fixture tool mailbox of the fake engine, as
// server/memory/field-replay/harness.ts does): zero refusals, no approval card, the turn is not stopped. It then recalls the 3 by the
// mounted memory_search tool (FULL search: no partial, no keyword recallMode, nothing missed) within a time budget, and again after a restart.
import { describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { raiseLevel } from "./testing/raise-level.ts";
// @ts-ignore plain node module copied next to this file by memgate.sh
import { livePids, measureStop } from "./memgate-stop-probe.mjs";
// @ts-ignore plain node module copied next to this file by memgate.sh
import { summarize, unlogged } from "./memgate-exit-summary.mjs";
// @ts-ignore plain module copied beside the rig
import { asJson, isPaged, mutRefusal, pausedRow, readWalokRecord, recallError, refusalId, searchView } from "./memgate-search-class.mjs";

const MG_ROOT = (process.env.MG_DATA ?? "/data").replace(/\\/g, "/");
import { createHash as __xosHash } from "node:crypto";
// q1024-memgate-xos: synthetic large-store filler (copied beside the memgate rig by xos-memgate.sh; never part of the product).
// Shape of the reported store (counts only, no content): ~200k message rows over ~700 threads, one thread holding ~12k, mostly
// activity rows (small tool json), a minority of bot text (~1 KB) and owner text (~2 KB), seq ascending per thread. Every sentence is generated here.

const WORDS = "amber basil cobalt delta ember fjord garnet harbor indigo juniper kelp lumen marble nectar onyx pebble quartz russet sable tundra umber velvet willow xenon yarrow zephyr".split(" ");
let s = 0x9e3779b9;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
const sentence = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)] + Math.floor(rnd() * 90 + 10)).join(" ");

function __xosFill(file: string, hotThread: string, rows = Number(process.env.MG_SYNTH_ROWS ?? 200_000)): { rows: number; threads: number; hot: number; backlog: number } {
  const db = new DatabaseSync(file);
  const threads = 700;
  const quota = Array.from({ length: threads }, (_, i) => (i === 0 ? 12_000 : Math.max(20, Math.floor(1 / (i + 1) ** 0.9 * 60_000))));
  const total = quota.reduce((a, b) => a + b, 0), scale = rows / total;
  let at = 1_789_000_000_000, written = 0, hot = 0, backlog = 0;
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN");
    // memory side: what a store that has run memory for months looks like, written with the product's own column shapes (capture.ts:119-154):
    // (every insert names its columns: a product column rename or reorder fails loudly at prepare, never writes a wrongly shaped store)
    // every tool row already captured (source + version + complete job), every text row still owed (pending capture job) = the backlog.
    const meta = db.prepare("SELECT policy_revision AS p, deletion_epoch AS d FROM memory_meta WHERE id=1").get() as { p: number; d: number };
    const scopeId = randomUUID();
    db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,?,?,?,0)").run(scopeId, "conversation", "synth-scope", "[]");
    const insSrc = db.prepare("INSERT OR IGNORE INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,?,?,1,?,?,?,?,?,'active')");
    const insVer = db.prepare("INSERT OR IGNORE INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,?,?,?)");
    const insJob = db.prepare("INSERT OR IGNORE INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,cursor,coverage,policy_revision,deletion_epoch) VALUES(?,?,1,'capture','1',?,?,?,?,?)");
    const ins = db.prepare("INSERT OR IGNORE INTO messages(thread_id,id,at,role,kind,text,json,seq,turn_id) VALUES(?,?,?,?,?,?,?,?,?)");
    for (let t = 0; t < threads && written < rows; t++) {
      const thread = t === 0 ? hotThread : `synth-thread-${t}`;
      const n = t === 0 ? 12_000 : Math.max(8, Math.floor(quota[t]! * scale));
      let parent: string | null = null;
      for (let i = 0; i < n && written < rows; i++) {
        const r = rnd();
        const kind = i === 0 ? "text" : r < 0.85 ? "activity" : r < 0.97 ? "text" : "options";
        const role = i === 0 || (kind === "text" && r > 0.95) ? "user" : "bot";
        const id = __xosHash("sha256").update(`${thread}:${i}`).digest("hex").slice(0, 24);
        at += 1000 + Math.floor(rnd() * 5000);
        const text = kind === "text" ? sentence(role === "user" ? 330 : 150) : kind === "options" ? null : null;
        const body: Record<string, unknown> = { id, at, parentId: parent ?? "", role, kind };
        if (text !== null) body.text = text;
        if (kind === "activity") body.tool = { name: "synth_tool", status: "completed", input: sentence(20), output: sentence(25) };
        ins.run(thread, id, at, role, kind, text, JSON.stringify(body), i + 1, null);
        const pending = kind === "text", srcKind = kind === "text" ? "text" : kind === "options" ? "options" : "tool-outcome";
        const content = { text: text ?? `synth_tool completed ${i}`, kind: srcKind, speaker: role === "user" ? "owner" : "bot", outcome: kind === "activity" ? "completed" : "recorded" };
        const srcId = `message:${thread}:${id}`, hash = __xosHash("sha256").update(JSON.stringify(content)).digest("hex");
        insSrc.run(srcId, scopeId, thread, id, null, hash, content.kind, content.speaker, content.outcome, null);
        insVer.run(srcId, hash, JSON.stringify(content), at);
        const bytes = Buffer.byteLength(content.text);
        insJob.run(randomUUID(), srcId, pending ? "pending" : "complete", pending ? 0 : bytes, pending ? "[]" : JSON.stringify({ throughByte: bytes, totalBytes: bytes }), meta.p, meta.d);
        if (pending) backlog++;
        parent = id; written++; if (t === 0) hot++;
      }
    }
    db.exec("COMMIT");
  } finally { db.close(); }
  return { rows: written, threads, hot, backlog };
}
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const SEARCH_BUDGET_MS = Number(process.env.MG_SEARCH_BUDGET_MS ?? 5000);
const RECALL_BUDGET_MS = Number(process.env.MG_RECALL_BUDGET_MS ?? 30_000);
const SAVE_BUDGET_MS = Number(process.env.MG_SAVE_BUDGET_MS ?? 30000);
const RETRY_WINDOW_MS = Number(process.env.MG_RETRY_WINDOW_MS ?? 120_000);
const home = (MG_ROOT + "/home"), dataDir = join(home, ".murage"), MAILBOX = (MG_ROOT + "/mailbox");
const CHILDEXIT = (MG_ROOT + "/childexit.jsonl");
const OUT = (MG_ROOT + "/out.txt"), RESULT = (MG_ROOT + "/result.json"), LOG = (MG_ROOT + "/server.log"), TURNS = (MG_ROOT + "/turns.jsonl"), GATE = (MG_ROOT + "/release"), ANSWER = (MG_ROOT + "/answer.txt");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const DESKTOP_PROOF = "cd".repeat(32);
const DESKTOP_HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_PROOF };
const h8 = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 8);
const note = (line: string) => { const text = `${new Date().toISOString()} ${line}\n`; appendFileSync(OUT, text); process.stdout.write(text); };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const FACTS = [
  { token: "kestrel4417", sentence: "The gate fixture marker kestrel4417 means the blue folder." },
  { token: "marlin8830", sentence: "The gate fixture marker marlin8830 means the late shipment." },
  { token: "osprey2951", sentence: "The gate fixture marker osprey2951 means the spare key." },
];
// MAIN-RULING memgate-2: what the customer feels. Natural questions never contain the fixture token; the thread-B turn asks them in a brand-new conversation.
const NATURAL = [
  { token: "kestrel4417", question: "Which gate marker did I tell you means the blue folder?" },
  { token: "marlin8830", question: "Which marker did I say stands for the late shipment?" },
  { token: "osprey2951", question: "Which fixture marker did I give you for the spare key?" },
];
// (c) saved, then corrected by the owner (the Settings correct action); (d) saved, then forgotten by the owner (the Settings forget action)
const CORR = { token: "heron5532", before: "The gate fixture marker heron5532 means the green door.", after: "The gate fixture marker heron5532 means the red door.", old: "green door", now: "red door", question: "Which gate marker did I say is about a door, and what colour is it now?" };
const GONE = { token: "plover6604", sentence: "The gate fixture marker plover6604 means the cellar code.", question: "Which gate marker did I give you for the cellar?" };
// MAIN-RULING memroot (2): forgetting ONE memory must never wipe a sibling saved from the same owner message. SIB rides in the (d) message; (d) is forgotten, SIB must still be recalled.
const SIB = { token: "wren7712", sentence: "The gate fixture marker wren7712 means the attic lamp.", question: "Which gate marker did I give you for the attic lamp?" };
// absent: a FORGOTTEN fact counts only when a FULL search found nothing of it; want/avoid: text the hit must / must not hold (booleans only leave this file)
type Target = { key: string; query: string; echo?: boolean; echoKey?: string; natural?: string; absent?: boolean; want?: string; avoid?: string };
type Reply = { isError?: boolean; text: string; ms: number };

describe("q1024-memgate: the real-data memory gate", () => {
  let child: ChildProcess | undefined;
  let output = "", allOutput = "";
  async function boot(label: string): Promise<number> {
    rmSync(CHILDEXIT, { force: true });
    const env: NodeJS.ProcessEnv = { CHILDEXIT_LOG: CHILDEXIT, HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: dataDir, MURAGE_PORT: String(PORT), MURAGE_DEV_DESKTOP_SECRET: DESKTOP_PROOF };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // q1024-memint: the shipped app always starts its server with the bundled memory model (electron/harness-resources.mjs ->
    // MURAGE_MEMORY_MODEL_DIR = Resources/memory-model); without it the rig can only ever recall by keyword.
    // q1024-memsearch-fable: server/testing/setup.ts strips every ambient MURAGE_ key from the test process, so the line above never passed
    // the model on (the server started with no bundled model and every query embed failed ENOENT). The rig hands it over as MG_MODEL_DIR.
    const modelDir = process.env.MG_MODEL_DIR || process.env.MURAGE_MEMORY_MODEL_DIR;
    if (modelDir) env.MURAGE_MEMORY_MODEL_DIR = modelDir;
    baseline = livePids();
    const started = Date.now();
    appendFileSync(LOG, `\n===== ${label} ${new Date().toISOString()} =====\n`);
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(SERVER_DIR, "memgate-childexit-preload.mjs")).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."), env: { ...env, ...powerBlockTestEnv() }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", chunk => { output += chunk; allOutput += chunk; appendFileSync(LOG, chunk); });
    child.stdout!.on("data", chunk => { output += chunk; allOutput += chunk; appendFileSync(LOG, chunk); });
    for (;;) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) return Date.now() - started; } catch { /* not up yet */ }
      if (Date.now() - started > 900_000) throw new Error(`${label}: server never came up`);
      if (child.exitCode !== null) throw new Error(`${label}: server exited ${child.exitCode} before listen`);
      await sleep(100);
    }
  }
  let lastStop: { helpers: number; maxGoneMs: number; leftover: number; strays: number; workers?: number; unlogged?: number; logged?: number; forced?: number; others?: Record<string, number> } = { helpers: 0, maxGoneMs: 0, leftover: 0, strays: 0 };
  let baseline: Set<number> | null = null;
  /** MAIN ruling L: the server AND every helper it started must end on SIGTERM by themselves: the controller SIGKILLs a helper that has not
   * ended 5 s after its stop (worker-controller.ts endOne, MEMORY_WORKER_STOP_GRACE_MS), so the exit time of each helper is the receipt.
   * memgate-stop-probe.mjs (stop-selfcheck.mjs runs it against real processes) polls the whole process tree from the SIGTERM on. */
  async function stop(): Promise<number | null> {
    const proc = child!;
    if (proc.exitCode !== null) return proc.exitCode;
    const m = await measureStop(proc, { baseline });
    // Astra 901fcaa203: a helper FORCED to die is gone as fast as a clean one; the preload log says how each child really ended (signal / SIGKILL sent)
    const ended = summarize(CHILDEXIT);
    lastStop = { helpers: m.helpers, maxGoneMs: m.maxGoneMs, leftover: m.leftover, strays: m.strays, workers: m.workers, unlogged: unlogged(CHILDEXIT, m.workerPids), logged: ended.helpers, forced: ended.forced, others: ended.others };
    return m.code;
  }
  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...DESKTOP_HEADERS }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body?.messages ?? []) as any[];
  const dumps = (): any[] => { try { return readFileSync(TURNS, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
  const pendingCapture = (): number | null => {
    try { const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true }); try { db.exec("PRAGMA busy_timeout=2000"); return Number((db.prepare("SELECT count(*) AS n FROM memory_jobs WHERE stage='capture' AND status<>'complete'").get() as any).n); } finally { db.close(); } } catch { return null; }
  };
  /** one real turn, held by the fake engine until GATE exists; resolves with the engine process' pid and its memory mount name */
  async function heldTurn(botId: string, threadId: string, text: string): Promise<{ pid: number; server: string }> {
    const before = dumps().length;
    const posted = await api("POST", `/api/bots/${botId}/messages`, { threadId, text });
    expect(posted.status, "owner message accepted").toBe(202);
    const end = Date.now() + 90_000;
    for (;;) {
      const fresh = dumps().slice(before);
      const dump = fresh.find(d => Object.values(d.mcpConfig?.mcpServers ?? {}).some((s: any) => s.env?.MURAGE_THREAD_ID === threadId)) ?? fresh[0];
      if (dump) {
        const servers = Object.entries(dump.mcpConfig?.mcpServers ?? {}) as [string, any][];
        const found = servers.find(([key, value]) => key === "memory" || key === "murage-memory" || key.includes("murage-memory-") || value.args?.some((a: string) => a.endsWith("/memory-proxy.ts")))?.[0];
        if (!found) throw new Error(`turn has no mounted memory server (${servers.map(([k, v]) => `${k}:${(v.args ?? []).map((a: string) => a.split("/").pop()).join(",")}`).join(" ")})`);
        return { pid: Number(dump.pid), server: found };
      }
      if (Date.now() > end) throw new Error("the engine never started the held turn");
      await sleep(100);
    }
  }
  /** the mounted tool, through the fake engine's own native MCP session (the engine's real shim and relay) */
  async function tool(turn: { pid: number; server: string }, name: string, args: unknown): Promise<Reply> {
    const id = randomUUID(), t0 = Date.now();
    const response = join(MAILBOX, `${turn.pid}-${id}.json`), pending = join(MAILBOX, `${turn.pid}-${id}.pending`);
    writeFileSync(pending, JSON.stringify({ id, server: turn.server, name, args }), { mode: 0o600 });
    renameSync(pending, join(MAILBOX, `${turn.pid}-request.json`));
    while (!existsSync(response)) { if (Date.now() - t0 > 60_000) return { isError: true, text: "MAILBOX_TIMEOUT", ms: Date.now() - t0 }; await sleep(20); }
    const reply = JSON.parse(readFileSync(response, "utf8")); unlinkSync(response);
    if (reply.error) return { isError: true, text: String(reply.error), ms: Date.now() - t0 };
    return { isError: reply.result?.isError === true, text: (reply.result?.content ?? []).map((c: any) => c.text ?? "").join("\n"), ms: Date.now() - t0 };
  }
  /** fixed code of a refusal: never the text */
  const classify = (r: Reply): string => {
    if (!r.isError) return "ok";
    if (/Source capture is still pending/.test(r.text)) return "CAPTURE_PENDING";
    if (r.text === "MAILBOX_TIMEOUT") return "MAILBOX_TIMEOUT";
    if (/^Error: the [\w-]+ server closed its output$/.test(r.text)) return "MCP_SERVER_CLOSED";
    if (/could not record this change/i.test(r.text)) return "OWN_WRITE_RECORD_FAILED";
    if (/hold|aborted|cancel/i.test(r.text)) return "HOLD_ABORT";
    if (/approval|needs the owner/i.test(r.text)) return "NEEDS_APPROVAL";
    return "OTHER_REFUSAL";
  };
  /** the bot's actual answer of the turn: its text rows. ended = the last quote arrived; answerFacts = how many saved facts the answer states in full */
  async function waitReply(threadId: string, seeded: Set<string>, opts: { include?: string[]; exclude?: string[] } = {}): Promise<{ ended: boolean; cards: number; stopped: boolean; answerFacts: number; included?: number; wanted?: number; excluded?: number }> {
    const last = `FACT ${FACTS[FACTS.length - 1]!.token}`;
    const fresh = async () => (await transcript(threadId)).filter(m => !seeded.has(String(m.id)));
    const text = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text").map(m => String(m.text ?? "")).join("\n");
    const end = Date.now() + 90_000;
    let rows = await fresh();
    while (Date.now() < end && !text(rows).includes(last)) { await sleep(300); rows = await fresh(); }
    await sleep(500); rows = await fresh();
    const answer = text(rows);
    const cards = rows.filter(m => m.card && (m.card.kind === "own-write" || m.card.writer || m.kind === "options")).length;
    const stopped = rows.some(m => /stopp/i.test(String(m.kind ?? "")) || m.stopped === true);
    const extra = opts.include || opts.exclude ? { wanted: (opts.include ?? []).length, included: (opts.include ?? []).filter(s => answer.includes(s)).length, excluded: (opts.exclude ?? []).filter(s => answer.includes(s)).length } : {};
    return { ended: answer.includes(last), cards, stopped, answerFacts: FACTS.filter(f => answer.includes(f.sentence.replace(/\.$/, ""))).length, ...extra };
  }
  /** searches the 3 facts by the mounted memory_search until each answers by FULL search (a hit, not partial, no keyword recallMode, nothing missed) or
   * RECALL_BUDGET_MS is spent (the word index may still be warming right after a save or a start: DECISIONS.md D2). Each call must also fit SEARCH_BUDGET_MS.
   * Every field is a count, a code or a duration. */
  async function recall(turn: { pid: number; server: string }, targets: Target[] = FACTS.map(f => ({ key: f.token, query: f.token, echo: true }))): Promise<{ rows: any[]; lines: string[] }> {
    const rows: any[] = targets.map(f => ({ f: h8(f.key), ms: 0, maxMs: 0, attempts: 0, keywordFirst: null as boolean | null, fullAfterMs: null as number | null }));
    const t0 = Date.now(), lines: string[] = targets.map(f => `FACT ${f.key}`);
    do {
      for (const [n, f] of targets.entries()) {
        const row = rows[n];
        if (row.fullAfterMs !== null) continue;
        const r = await tool(turn, "memory_search", { query: f.query });
        const { body, hits } = searchView(r.text, r.isError);
        const seen = { ms: r.ms, error: recallError(r, classify), hit: JSON.stringify(hits).includes(f.key), hits: hits.length,
          partial: body?.partial === true, recallMode: typeof body?.recallMode === "string" ? body.recallMode : null,
          degraded: typeof body?.degradedReason === "string" ? body.degradedReason.replace(/[^\w-]/g, "").slice(0, 40) : null, missed: body?.missed === true,
          // MAIN-RULING memint-6 (1): FULL = every eligible record considered and ranked; a paged answer (cursor / paged reason), the recent fallback and an
          // incomplete coverage are never complete (Astra: paged credited as FULL). The verdict re-checks these flags itself.
          paged: isPaged(body), fallback: body?.recentFallback === true, incomplete: body?.coverageComplete === false };
        // what the engine reads back from the tool result: the first string of a hit that holds the token (never written to the result file)
        const found = f.echo ? JSON.stringify(hits).match(new RegExp(`"([^"]*${(f.echoKey ?? f.key).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"]*)"`))?.[1] : undefined;
        if (found) lines[n] = `FACT ${f.key} ${found}`;
        const json = JSON.stringify(hits);
        const complete = !seen.error && !seen.partial && !seen.recallMode && !seen.missed && !seen.paged && !seen.fallback && !seen.incomplete;
        const wantOk = f.want ? json.includes(f.want) : true, avoidSeen = f.avoid ? json.includes(f.avoid) : false;
        if (f.want) row.wantOk = wantOk; if (f.avoid) row.avoidSeen = avoidSeen; if (f.absent) row.found = seen.hit;
        const full = complete && (f.absent ? !seen.hit : seen.hit && wantOk && !avoidSeen);
        Object.assign(row, seen, { attempts: row.attempts + 1, maxMs: Math.max(row.maxMs, r.ms) });
        if (row.keywordFirst === null) row.keywordFirst = !full;
        if (full) row.fullAfterMs = Date.now() - t0;
      }
      if (rows.every(r => r.fullAfterMs !== null)) break;
      await sleep(1000);
    } while (Date.now() - t0 < RECALL_BUDGET_MS);
    return { rows, lines };
  }
  /** MAIN-RULING memint-6 (3): 3 OLD active records that already exist in the owner's store (older than 30 days, from the busiest thread's own
   * conversation scope, each with a unique opening, spread oldest / middle / newest of the old ones), recalled by FULL search before and after the restart: fresh saves sit at
   * the front of a newest-first scan, so 3/3 on them alone proves nothing about the rest of the store. The query is the first words of the record's
   * own text (kept in memory only); the match is the record's id. Only 8-char hashes of the ids ever leave this function. */
  function pickOld(file: string, threadId: string): Target[] {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const cutoff = Date.now() - 30 * 86_400_000;
      const rows = db.prepare(`SELECT r.id AS id, r.text AS text FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id
        WHERE s.kind='conversation' AND s.owner_key=? AND r.state='active' AND r.version=1 AND r.created_at<? AND length(r.text) BETWEEN 80 AND 400
        ORDER BY r.created_at, r.id`).all(threadId, cutoff) as { id: string; text: string }[];
      const words = (t: string) => t.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
      // templated records (the same first words on hundreds of records) make a fair query impossible: only a record whose first 6 words
      // appear on no other active record of the store is a usable old fact
      const prefix = (t: string) => words(t).slice(0, 6).join(" ").toLowerCase();
      const count = new Map<string, number>();
      for (const r of db.prepare("SELECT text FROM memory_records WHERE state='active'").iterate() as Iterable<{ text: string }>) { const k = prefix(r.text); count.set(k, (count.get(k) ?? 0) + 1); }
      // the reply check needs a verbatim, JSON-safe opening of the record to look for in the answer (letters, digits, spaces and . , ' - only)
      const safe = (t: string) => t.match(/^[\p{L}\p{N} ,.'-]{24,60}/u)?.[0]?.trimEnd();
      const usable = rows.filter(r => words(r.text).length >= 10 && count.get(prefix(r.text)) === 1 && safe(r.text));
      if (usable.length < 3) return [];
      return [usable[0]!, usable[Math.floor(usable.length / 2)]!, usable[usable.length - 1]!].map(r => ({ key: r.id, query: words(r.text).slice(0, 14).join(" "), natural: `What did I tell you about ${words(r.text).slice(3, 15).join(" ")}?`, echoKey: safe(r.text)! }));
    } finally { db.close(); }
  }
  const botThreadSources = (db: DatabaseSync): string[] => (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[])
    .map(r => r.name).filter(n => (db.prepare(`PRAGMA table_info("${n}")`).all() as { name: string }[]).some(c => c.name === "thread_id") && (db.prepare(`PRAGMA table_info("${n}")`).all() as { name: string }[]).some(c => c.name === "bot_id"));
  const memoryMode = (file: string): string => { try { const db = new DatabaseSync(file, { readOnly: true }); try { return String((db.prepare("SELECT mode FROM memory_meta WHERE id=1").get() as any)?.mode ?? "none"); } finally { db.close(); } } catch { return "unreadable"; } };

  it("memgate", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true }); mkdirSync(MAILBOX, { recursive: true });
    chmodSync(FAKE_CLAUDE, 0o755);
    const env = { FIELD_REPLAY_MAILBOX: MAILBOX, FAKE_CLAUDE_DUMP: (MG_ROOT + "/latest.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_DUMP_HISTORY: TURNS,
      FAKE_CLAUDE_HOLD_MARKER: "MEMGATE_HOLD", FAKE_CLAUDE_HOLD_GATE: GATE, FAKE_CLAUDE_SCRIPT: JSON.stringify(Array.from({ length: 8 }, () => [["read", ANSWER], ...FACTS.map(f => ["quote", `FACT ${f.token}`])])) };
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: { memgate: { driver: "claudeAgent", displayName: "Gate memgate", config: { cli: FAKE_CLAUDE }, environment: env } } }));
    // ---- roster: one real bot made by the server, then pointed at the snapshot's busiest thread and its real bot id
    await boot("roster");
    const created = await api("POST", "/api/bots", { name: "Gate memgate", modelSelection: { instanceId: "memgate", model: "claude-sonnet-5" } });
    expect(created.status, "create bot").toBe(201);
    const made = created.body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false });
    if (process.env.BG_SYNTH === "1") {
      expect((await api("POST", `/api/bots/${made.id}/messages`, { threadId: made.threadId, text: "synthetic history line" })).status).toBe(202);
      await sleep(15_000);
    }
    const rosterExit = await stop(); if (process.platform !== "win32") expect(rosterExit, "roster stop").toBe(0);
    if (process.env.BG_SYNTH === "1") {
      mkdirSync((MG_ROOT + "/snap"), { recursive: true });
      const fresh = new DatabaseSync(join(dataDir, "messages.db"));
      try { fresh.exec(`VACUUM INTO '${MG_ROOT}/snap/messages.db'`); } finally { fresh.close(); }
      { const { fillSynthStore } = await Promise.resolve({ fillSynthStore: __xosFill }); const f = fillSynthStore(MG_ROOT + "/snap/messages.db", made.threadId); note(`synth store ${JSON.stringify(f)}`); }
    }
    const snap = new DatabaseSync((MG_ROOT + "/snap/messages.db"), { readOnly: true });
    let pick: { threadId: string; botId?: string; n: number } | undefined;
    try {
      snap.exec("PRAGMA busy_timeout=5000");
      const busiest = snap.prepare("SELECT thread_id AS t, count(*) AS n FROM messages WHERE role='user' GROUP BY thread_id ORDER BY n DESC LIMIT 12").all() as { t: string; n: number }[];
      const sources = botThreadSources(snap);
      for (const row of process.env.BG_SYNTH === "1" ? [{ t: made.threadId, n: 1 }] : busiest) {
        const votes = new Map<string, number>();
        for (const table of sources) for (const hit of snap.prepare(`SELECT bot_id AS b, count(*) AS n FROM "${table}" WHERE thread_id=? AND bot_id<>'' GROUP BY bot_id`).all(row.t) as { b: string; n: number }[]) votes.set(String(hit.b), (votes.get(String(hit.b)) ?? 0) + Number(hit.n));
        let botId = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (process.env.BG_SYNTH === "1") botId = made.id;
        pick = { threadId: String(row.t), botId, n: Number(row.n) }; break;
      }
      note(`pick ${JSON.stringify(pick ? { t: h8(pick.threadId), b: pick.botId ? h8(pick.botId) : null, ownerLines: pick.n } : null)}`);
    } finally { snap.close(); }
    expect(pick, "busiest thread").toBeTruthy();
    const bot = { id: pick!.botId ?? made.id, threadId: pick!.threadId };
    let roster = readFileSync(join(dataDir, "bots.json"), "utf8");
    roster = roster.split(made.threadId).join(bot.threadId).split(made.id).join(bot.id);
    writeFileSync(join(dataDir, "bots.json"), roster, { mode: 0o600 });
    for (const sidecar of ["bot-turn-state.json", "bot-task-state"]) rmSync(join(dataDir, sidecar), { recursive: true, force: true });
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dataDir, `messages.db${suffix}`), { force: true });
    renameSync((MG_ROOT + "/snap/messages.db"), join(dataDir, "messages.db"));
    // MAIN-RULING memint 2026-11-28: the owner's real memory-index.db sits next to messages.db (an upgrader keeps it); the rig copies it to
    // /data/snap only for the with-index variant. The roster boot made a fresh index for the made-up store: it never survives into start 1.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dataDir, `memory-index.db${suffix}`), { force: true });
    const withIndex = existsSync((MG_ROOT + "/snap/memory-index.db"));
    if (withIndex) renameSync((MG_ROOT + "/snap/memory-index.db"), join(dataDir, "memory-index.db"));
    // MAIN-RULING memroot (1): the gate runs with the owner's REAL -walok / -walattempt sidecars (memgate.sh copies the live app's two files next to the index copy), as an
    // upgrader has them. Without a -walok the open rule stops the index writer (index-wal.ts:718 no_walok) and every index=with run silently ran as keyword.
    // (the sidecar is a fixed 256-byte record: 248 bytes of padded JSON, then a CRC and a magic, index-wal.ts:266-270). A sidecar whose file id is not the copy's own is dropped (the product would refuse it). MG_WALOK=0 = no sidecars (diagnosis only); MG_WALOK=rebuild = old rebuild from the newest seal.
    let walok: Record<string, unknown> | undefined;
    const copied = ["-walok", "-walattempt"].filter(x => existsSync(`${MG_ROOT}/snap/memory-index.db${x}`));
    if (withIndex && process.env.MG_WALOK !== "0") {
      const idx = new DatabaseSync(join(dataDir, "memory-index.db"), { readOnly: true });
      let meta: Record<string, string> = {};
      try { meta = Object.fromEntries((idx.prepare("SELECT key, value FROM index_meta WHERE key IN ('file_id','wal_check')").all() as { key: string; value: string }[]).map(r => [r.key, r.value])); } finally { idx.close(); }
      const newest = meta.wal_check ? JSON.parse(meta.wal_check) as { seq: number; kind: string } : null;
      const live = copied.includes("-walok") ? readWalokRecord(readFileSync((MG_ROOT + "/snap/memory-index.db-walok"))) : null;
      if (live && meta.file_id && live.fileId === meta.file_id) {
        for (const x of copied) renameSync(`${MG_ROOT}/snap/memory-index.db${x}`, join(dataDir, `memory-index.db${x}`));
        walok = { seq: live.seq ?? -1, source: "live", sidecars: copied.length };
      } else if (meta.file_id && newest?.kind === "seal" && process.env.MG_WALOK === "rebuild") {
        const { writeSidecar } = await import("./memory/index-wal.ts");
        writeSidecar(join(dataDir, "memory-index.db"), "-walok", { fileId: meta.file_id, seq: newest.seq }, true);
        walok = { seq: newest.seq, source: "rebuilt" };
      } else walok = { skipped: live ? "file_id_mismatch" : "no_live_sidecar" };
    }
    const dbFile = join(dataDir, "messages.db");
    const oldTargets = process.env.BG_SYNTH === "1" ? [] : pickOld(dbFile, bot.threadId);
    note(`old picks ${JSON.stringify(oldTargets.map(t => h8(t.key)))}`);
    const result: Record<string, any> = { mode0: memoryMode(dbFile), bot: h8(bot.id), thread: h8(bot.threadId), index: withIndex ? (walok?.source === "live" ? "with+walok" : walok?.source === "rebuilt" ? "with+walok-rebuilt" : "with") : "none", ...walok ? { walok } : {} };

    // ---- START 1: normal start-up background work is running (no settle wait). Memory is turned on the way the Settings call does.
    output = ""; allOutput = "";
    result.start1 = { listenMs: await boot("start1") };
    const resumed = await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    // MG_NO_RAISE=1 (rig self-test only): the bot stays at its default level, so memory_save is held for an approval card (own-write hold)
    const raised = process.env.MG_NO_RAISE === "1" ? { status: 200 } : await raiseLevel(async (m, p, b) => api(m, p, b), bot.id, { noLimits: true, acknowledgeNoLimits: true });
    result.setup = { resume: resumed.status, raised: raised.status, pendingCaptureAtStart: pendingCapture() };
    expect(raised.status, "raise to no-limits").toBe(200);
    let seeded = new Set((await transcript(bot.threadId)).map(m => String(m.id)));
    const t0 = Date.now();
    // every sentence a save quotes as evidence must be in the lines of the conversation its turn runs in. The (d) fixture is FORGOTTEN by the owner, and a Forget
    // ends its source MESSAGE for every record saved from it (forget.ts supportingTombstones): so (d) is said in its OWN owner message, in its own thread, and
    // the 3 facts and (c) share another one. (Board :9608: one shared message made every fresh-recall row 0/3 on any sha.)
    const goneThread = String((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Gate thread G" })).body?.task?.threadId ?? "");
    result.fixtureMsgs = { goneOwnThread: goneThread !== "" && goneThread !== bot.threadId };
    expect(result.fixtureMsgs.goneOwnThread, "the forget fixture has its own thread").toBe(true);
    const seededG = new Set((await transcript(goneThread)).map(m => String(m.id)));
    const turnG = await heldTurn(bot.id, goneThread, `MEMGATE_HOLD Please remember these notes. ${GONE.sentence} ${SIB.sentence}`);
    const mut: Record<string, any> = {};
    {  // (d): saved from the thread-G turn, forgotten by the owner's own Settings action, then that turn is released and ends before the facts' turn starts
      const r = await tool(turnG, "memory_save", { text: GONE.sentence, evidence: [{ quote: GONE.sentence }], idempotencyKey: `memgate-gone-${randomUUID()}` });
      const b = asJson(r.text); mut.goneSave = classify(r);
      // a refusal is kept as an id (hash + length) only: the product's error text may quote more than the fixture sentence
      Object.assign(mut, mutRefusal("gone", r)); mut.goneId = typeof b?.candidateId === "string" ? h8(b.candidateId) : null;
      const rs = await tool(turnG, "memory_save", { text: SIB.sentence, evidence: [{ quote: SIB.sentence }], idempotencyKey: `memgate-sib-${randomUUID()}` });
      mut.sibSave = classify(rs); Object.assign(mut, mutRefusal("sib", rs));
      if (classify(r) === "ok" && typeof b?.candidateId === "string") {
        const done = await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: b.candidateId });
        mut.goneAction = done.status;
        if (done.status !== 200) mut.goneActionCode = typeof done.body?.error === "string" ? done.body.error.replace(/[^\w-]/g, "").slice(0, 40) : (typeof done.body?.code === "string" ? done.body.code.replace(/[^\w-]/g, "").slice(0, 40) : null);
      }
      writeFileSync(ANSWER, "\n");
      writeFileSync(GATE, "");
      await waitReply(goneThread, seededG);
      rmSync(GATE, { force: true });
    }
    const prompt = `MEMGATE_HOLD Please remember these notes. ${[...FACTS.map(f => f.sentence), CORR.before].join(" ")}`;
    const turn1 = await heldTurn(bot.id, bot.threadId, prompt);
    result.save = { turnStartMs: Date.now() - t0, pendingCaptureAtSave: pendingCapture(), rows: [] as any[] };
    for (const [n, f] of FACTS.entries()) {
      const args = { text: f.sentence, evidence: [{ quote: f.sentence }], idempotencyKey: `memgate-${n}-${randomUUID()}` };
      const first = await tool(turn1, "memory_save", args);
      const body = asJson(first.text);
      const row: any = { n, code: classify(first), ms: first.ms, state: body?.state ?? null, pendingReview: body?.pendingReview ?? null };
      // an unclassified refusal: length and an 8-char hash only (the product text itself never leaves the private run dir)
      if (row.code === "OTHER_REFUSAL") row.refusalId = refusalId(first.text);
      if (row.code !== "ok" && n === 0) {  // liveness only: is the server up and is any memory proxy process left (counts, no text)
        const procs = process.platform === "win32" ? [] : readdirSync("/proc").filter(d => /^\d+$/.test(d)).map(d => { try { return readFileSync(`/proc/${d}/cmdline`, "utf8"); } catch { return ""; } });
        row.diag = { serverUp: child!.exitCode === null, health: (await api("GET", "/api/health").catch(() => ({ status: -1 }))).status,
          proxies: procs.filter(c => c.includes("memory-proxy") || c.includes("murage-memory")).length, fakeEngines: procs.filter(c => c.includes("fake-claude-cli")).length };
      }
      if (row.code !== "ok") {  // diagnosis only: how long the same save keeps refusing (the first refusal already fails the gate)
        const stopAt = Date.now() + RETRY_WINDOW_MS; row.retries = 0;
        while (Date.now() < stopAt) { await sleep(2000); row.retries++; const again = await tool(turn1, "memory_save", args); if (!again.isError) { row.okAfterMs = Date.now() - t0; break; } }
      }
      result.save.rows.push(row);
      note(`save ${n} ${row.code} ${first.ms}ms state=${row.state}`);
    }
    // (c) fixture: one more save through the same mounted tool, then the OWNER's own Settings correct action (the same /api/memory/action the UI calls)
    for (const [name, sentence] of [["corr", CORR.before]] as const) {
      const r = await tool(turn1, "memory_save", { text: sentence, evidence: [{ quote: sentence }], idempotencyKey: `memgate-${name}-${randomUUID()}` });
      const b = asJson(r.text); mut[`${name}Save`] = classify(r);
      // a refusal is kept as an id (hash + length) only: the product's error text may quote more than the fixture sentence
      Object.assign(mut, mutRefusal(name, r)); mut[`${name}Id`] = typeof b?.candidateId === "string" ? h8(b.candidateId) : null;
      if (classify(r) === "ok" && typeof b?.candidateId === "string") {
        const act = { action: "correct", id: b.candidateId, version: 1, text: CORR.after };
        const done = await api("POST", "/api/memory/action", act);
        mut[`${name}Action`] = done.status;
        if (done.status !== 200) mut[`${name}ActionCode`] = typeof done.body?.error === "string" ? done.body.error.replace(/[^\w-]/g, "").slice(0, 40) : (typeof done.body?.code === "string" ? done.body.code.replace(/[^\w-]/g, "").slice(0, 40) : null);
      }
    }
    result.mutate = mut;
    const got1 = await recall(turn1); result.recall1 = got1.rows;
    result.old1 = oldTargets.length ? (await recall(turn1, oldTargets)).rows : [];
    writeFileSync(ANSWER, got1.lines.join("\n") + "\n");
    writeFileSync(GATE, "");
    result.turn1 = await waitReply(bot.threadId, seeded);
    rmSync(GATE, { force: true });
    result.start1.holdCodes = (output.match(/\[writer\][^\n]*|own-write[^\n]*(?:abort|fail)[^\n]*|writer-card-without-hold/gi) ?? []).length;
    result.start1.fatal = (output.match(/uncaught|unhandled rejection|FATAL|setup failed|integrity hold/gi) ?? []).length;
    result.start1.exit = await stop(); result.start1.stop = lastStop;

    // ---- START 2: restart, recall again from the saved store
    output = "";
    result.start2 = { listenMs: await boot("start2") };
    seeded = new Set((await transcript(bot.threadId)).map(m => String(m.id)));
    const from = output.length;
    const turn2 = await heldTurn(bot.id, bot.threadId, "MEMGATE_HOLD What do you remember about the gate fixture markers?");
    const got2 = await recall(turn2); result.recall2 = got2.rows;
    result.old2 = oldTargets.length ? (await recall(turn2, oldTargets)).rows : [];
    writeFileSync(ANSWER, got2.lines.join("\n") + "\n");
    writeFileSync(GATE, "");
    result.turn2 = await waitReply(bot.threadId, seeded);
    rmSync(GATE, { force: true });
    // ---- THREAD B (MAIN-RULING memgate-2 a-e): a BRAND-NEW conversation of the same bot, after the full restart, natural questions that never name a fixture token,
    // answered by FULL search inside the same held turn and in that turn's reply, under the same background backlog (nothing waited for).
    const made2 = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Gate thread B" });
    const threadB = String(made2.body?.task?.threadId ?? "");
    result.thread2 = { status: made2.status, created: made2.status === 201 && threadB !== "" && threadB !== bot.threadId };
    if (result.thread2.created) {
      seeded = new Set((await transcript(threadB)).map(m => String(m.id)));
      const turnB = await heldTurn(bot.id, threadB, "MEMGATE_HOLD What do you remember about me?");
      const nf = await recall(turnB, NATURAL.map(n => ({ key: n.token, query: n.question, echo: true }))); result.new1 = nf.rows;
      const no = oldTargets.length ? await recall(turnB, oldTargets.map(o => ({ key: o.key, query: o.natural ?? o.query, echo: true, echoKey: o.echoKey }))) : { rows: [], lines: [] as string[] }; result.newold = no.rows;
      const nc = await recall(turnB, [{ key: CORR.token, query: CORR.question, echo: true, want: CORR.now, avoid: CORR.old }]); result.newcorr = nc.rows;
      const ng = await recall(turnB, [{ key: GONE.token, query: GONE.question, absent: true }]); result.newgone = ng.rows;
      const nsib = await recall(turnB, [{ key: SIB.token, query: SIB.question, echo: true }]); result.newsib = nsib.rows;
      // CLAIMS row 10 (Paused means paused, saved stays saved): the owner pauses memory from Settings; a search in the same turn finds none of the saved
      // facts (one question per fact, counts only); resumed, the same facts are found again by FULL search (nothing was lost by pausing)
      const pause = await api("POST", "/api/memory/action", { action: "configure", mode: "paused" });
      const during: any[] = [];
      for (const n of NATURAL) during.push(pausedRow(await tool(turnB, "memory_search", { query: n.question }), n.token, classify));  // a paused search ends in the product's own MEMORY_NOT_ACTIVE or a VALID empty answer (search-class.mjs); a malformed answer or any record is never proof of pausing
      const resume = await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
      const after = await recall(turnB, NATURAL.map(n => ({ key: n.token, query: n.question })));
      result.paused = { pause: pause.status, resume: resume.status, during, after: after.rows };
      const lines = [...nf.lines, ...nc.lines, ...no.lines];
      writeFileSync(ANSWER, lines.join("\n") + "\n");
      writeFileSync(GATE, "");
      // what the reply MUST state is fixed here, before the searches answer (Astra 77043e3311: an expectation built from whatever text came back is circular):
      // the 3 fresh sentences, the corrected sentence, and the verbatim opening of each old record
      const expected = [...FACTS.map(f => f.sentence.replace(/\.$/, "")), CORR.after.replace(/\.$/, ""), ...oldTargets.map(o => o.echoKey!)];
      result.turnB = await waitReply(threadB, seeded, { include: expected, exclude: [GONE.token, CORR.old] });
      rmSync(GATE, { force: true });
    }
    result.start2.dispatch = output.slice(from).split("\n").filter(l => l.includes(bot.threadId)).flatMap(l => /turn dispatch recall=(\S+)/.exec(l)?.[1] ?? []);
    result.start2.holdCodes = (output.match(/\[writer\][^\n]*|writer-card-without-hold/gi) ?? []).length;
    result.start2.exit = await stop(); result.start2.stop = lastStop;
    result.oldIds = oldTargets.map(t => h8(t.key));
    result.budgets = { searchMs: SEARCH_BUDGET_MS, saveMs: SAVE_BUDGET_MS, recallMs: RECALL_BUDGET_MS };
    writeFileSync(RESULT, JSON.stringify(result, null, 1));
    note(`RESULT written`);
  }, 40 * 60_000);
});
