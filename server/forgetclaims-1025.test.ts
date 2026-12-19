// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank (owner: q1025-forgetblank for these rows; runner of the same rows on the signed build: q1025-rcpre; rulings MAIN-NOTE
// :17491). The Forget CLAIMS rows, each read on a booted app with a real engine turn before the drain, after it and after the pre-Forget
// backup is restored, reviewed, activated and the restored app started:
// C1 (1.0.25 release note): after an owner Forget the bot's turn no longer recalls the memory, and the chat transcript is unchanged.
//    Its third part ("it is gone from their notebooks") has no row: Forget reads and rewrites no bot notebook by design (fd-forgetsimple3-ARB,
//    MAIN :17234 (1), its witness W1 keeps MEMORY.md byte-equal), so that wording waits on MAIN (q1025-forgetblank QUESTION).
// C2 (guides/privacy-and-analytics.mdoc:73) "Forget a memory in Murage and it's removed from your computer": no memory table of the app's
//    data folder (messages.db memory_* / project_* tables, memory-index.db) holds the forgotten words.
// C3 (guides/memory.mdoc:63) "Forget memory: remove it for good": the Memory screen's readers (list, search, inspect) never show it again,
//    after the drain and after a restore of a backup taken before the Forget.
// The bot, its thread and the owner's message go through the real routes; the forgotten record and a duplicate holding the same words (as
// extraction saves a fact twice) are written on the stopped server's own database file (fixture state, not the path under test).
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN } from "../shared/memory.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory/memory-revocation.ts";
import { insertMemoryRecord } from "./memory/record-write.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { owingJobs } from "./testing/forgetblank-server.ts";

const WORD = "brambleworth";
const TEXT = `I like ferns. My locker code is ${WORD}.`;
// H207c (ASTRA review of 94937a9f49): a checkpoint quotes a message by its first 96 bytes (consolidate.ts rolledHandle). Here the forgotten
// span starts at byte 71 and the cut at byte 96 runs through the word, so the checkpoint holds only its head, FRAGMENT.
const LONG = `I like ferns, the long walk by the river to the old mill, and tea too. My locker code is ${WORD}.`, FRAGMENT = WORD.slice(0, 96 - Buffer.from(LONG).indexOf(WORD));
const RECORD = "fixture-forgetclaims-record", DUP = "fixture-forgetclaims-dup";
const STAGES = ["during", "after", "restored"] as const;
type Stage = typeof STAGES[number];
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const openDb = (file: string, readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, file), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const open = (readOnly = true) => openDb("messages.db", readOnly);
const owed = () => { const look = open(); try { return owingJobs(look).length > 0; } finally { look.close(); } };
const jobOpen = () => { const look = open(); try { return Boolean(look.prepare("SELECT 1 FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked') LIMIT 1").get(REVOCATION_JOB_SUBJECT)); } finally { look.close(); } };
const turns = (): Array<{ threadId: string | null; prompt: string }> => existsSync(fixture.fixtureTurnLogPath)
  ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
/** The remembered-context frame of a prompt (bundle.ts render): recalled memory only, never the transcript's copy of the message. */
const frame = (prompt: string) => { const at = prompt.indexOf(MEMORY_REFERENCE_OPEN); return at < 0 ? "" : prompt.slice(at, prompt.indexOf(MEMORY_REFERENCE_CLOSE, at)); };
/** Every memory table cell holding the forgotten words: messages.db memory_* and project_* tables and every table of memory-index.db
 * (virtual tables are read through their own shadow tables). `table.column` -> rows. */
function memoryCells(needles: readonly string[]): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [file, memoryTable] of [["messages.db", (name: string) => /^(memory|project)_/.test(name)], ["memory-index.db", () => true]] as const) {
    if (!existsSync(join(fixture.info.dataDir, file))) continue;
    const db = openDb(file);
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row.name)).filter(memoryTable);
      for (const table of tables) for (const column of db.prepare(`PRAGMA table_info("${table}")`).all().map(row => String(row.name))) {
        for (const needle of needles) {
          const rows = Number((db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE instr(CAST("${column}" AS TEXT),?)>0`).get(needle) as { n: number }).n);
          if (rows) found[`${file}:${table}.${column}${needle === WORD ? "" : ` (${needle})`}`] = rows;
          if (rows && process.env.FORGETCLAIMS_DEBUG) console.info(`CELL ${file}:${table}.${column} ${JSON.stringify(db.prepare(`SELECT * FROM "${table}" WHERE instr(CAST("${column}" AS TEXT),?)>0 LIMIT 12`).all(needle)).slice(0, 3000)}`);
        }
      }
    } finally { db.close(); }
  }
  return found;
}

/** The scenario on the message `TEXT`, the forgotten record and its duplicate resting on its bytes from `START`; `needles` are what no memory
 * cell may hold after the Forget. */
function claims(title: string, TEXT: string, START: number, needles: readonly string[], forget: "record" | "source" = "record") {
const seen: { before?: { recalled: boolean; cells: number; shown: string[]; transcript: string } } & Partial<Record<Stage, { recalled: boolean; cells: Record<string, number>; shown: string[]; transcript: string }>> = {};
let setupDone = false;

posixOnly(title, () => {
  beforeAll(async () => {
    // while `revocation-held` is in the data folder the server's revocation runner does no slice (memory-revocation.ts tick), so the
    // "during" reads run with any job the Forget leaves open still open
    const anchor = "async function tick(): Promise<void> {\n  if (ticking) return;";
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: [] }, instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path"), { registerHooks } = await import("node:module");
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/server/memory/memory-revocation.ts")) return next(url, context);
        const source = fs.readFileSync(new URL(url), "utf8");
        if (source.split(${JSON.stringify(anchor)}).length !== 2) throw new Error("revocation hold fixture anchor moved");
        return { format: "module-typescript", shortCircuit: true, source: source.replace(${JSON.stringify(anchor)}, ${JSON.stringify(anchor)} + "\\n  if (fixtureHeld()) { setTimeout(() => void tick(), 100); return; }") + "\\nfunction fixtureHeld() { return __fixtureFs.existsSync(__fixturePath.join(process.env.MURAGE_DATA_DIR, 'revocation-held')); }\\nimport * as __fixtureFs from 'node:fs'; import * as __fixturePath from 'node:path';\\n" };
      } });
    ` });
    await reconnect();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("the scenario: owner message, Forget, drain, restore of the pre-Forget backup; each reader read at every stage", { timeout: 900_000 }, async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: "Fixture claims bot", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    let asked = 0;
    /** One owner turn through the real send route; answers the prompt the engine received for it. */
    const turn = async (text: string) => {
      const tag = `fixture-ask-${++asked}`;
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${text} (${tag})` });
      let prompt = "";
      await expect.poll(() => (prompt = turns().filter(row => row.prompt.includes(tag)).at(-1)?.prompt ?? ""), { timeout: 90_000 }).not.toBe("");
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 60_000 }).not.toBe(true);
      return prompt;
    };
    /** Whether the bot's turn recalls the forgotten words as memory; a recall index still catching up gets up to `tries` turns. */
    const recalls = async (tries: number) => { for (let n = 0; n < tries; n++) if (frame(await turn("Please just answer: what is my locker code?")).includes(WORD)) return true; return false; };
    /** The owner's message as the chat shows it (GET /api/threads/:id/messages, the transcript the desktop pages). */
    const transcript = async () => String(((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).find(row => String(row.text ?? "").includes("(fixture-ask-1)"))?.text ?? "");
    /** The owner's message saved again with the same words: a reaction (POST /api/threads/:id/messages/:id/reactions -> store.patchMessage ->
     * message-db updateMessage -> captureMessage), after which the memory copy of the line must still lack the forgotten words (H207c). */
    const resave = async () => {
      const row = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).find(entry => String(entry.text ?? "").includes("(fixture-ask-1)"));
      const answer = await api("POST", `/api/threads/${bot.threadId}/messages/${row.id}/reactions`, { emoji: "👍" });
      expect(JSON.stringify(answer), "setup: the reaction re-saved the owner's message").toContain("👍");
    };
    /** What the Memory screen shows of the forgotten words: list, search and inspect of the record and its duplicate (POST /api/memory/action). */
    const shown = async () => {
      const hits: string[] = [];
      for (const [label, body] of [["list", { action: "list" }], ["search", { action: "list", query: WORD, view: "search" }], ["inspect-record", { action: "inspect", id: RECORD, version: 1 }], ["inspect-dup", { action: "inspect", id: DUP, version: 1 }]] as const) {
        const answer = JSON.stringify(await api("POST", "/api/memory/action", body));
        if (answer.includes(WORD)) { hits.push(label); if (process.env.FORGETCLAIMS_DEBUG) console.info(`SHOWN ${label} ${answer.slice(0, 2500)}`); }
      }
      return hits;
    };

    await turn(TEXT);
    let source: { id: string; revision: number; scope: string; text: string } | undefined;
    await expect.poll(() => {
      const db = open();
      try { const row = db.prepare("SELECT s.id,s.revision,s.scope_id,json_extract(v.payload,'$.text') AS text FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND s.speaker='owner' AND instr(v.payload,?)>0 LIMIT 1").get(bot.threadId, WORD);
        source = row ? { id: String(row.id), revision: Number(row.revision), scope: String(row.scope_id), text: String(row.text) } : undefined; return Boolean(source); } finally { db.close(); }
    }, { timeout: 90_000 }).toBe(true);
    expect(source!.text.startsWith(TEXT), `setup: the captured text holds the message at byte 0 (${source!.text})`).toBe(true);

    const root = mkdtempSync(join(tmpdir(), "murage-forgetclaims-"));
    try {
      await fixture.stop();
      const db = open(false);
      try {
        for (const [id, words] of [[RECORD, `The owner's locker code is ${WORD}.`], [DUP, `Locker code: ${WORD}.`]]) {
          insertMemoryRecord(db, { id, version: 1, scopeId: source!.scope, kind: "fact", text: words, assertion: "owner-statement", state: "active", validFrom: Date.now() - 1000, createdAt: Date.now() });
          db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, source!.id, source!.revision, START, Buffer.byteLength(TEXT));
        }
      } finally { db.close(); }
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart(); await reconnect();

      // preconditions: before the Forget every reader holds the words, so no row below is vacuous
      seen.before = { recalled: await recalls(6), cells: Object.keys(memoryCells(needles)).length, shown: await shown(), transcript: await transcript() };
      expect(seen.before, "setup: before the Forget the turn recalls it, the store and the Memory screen hold it, the chat shows it").toMatchObject({ recalled: true, shown: ["list", "search", "inspect-record", "inspect-dup"] });
      expect(seen.before.cells, "setup: a memory table holds the words before the Forget").toBeGreaterThan(0);
      expect(seen.before.transcript.startsWith(TEXT), "setup: the chat shows the owner's message").toBe(true);

      const hold = join(fixture.info.dataDir, "revocation-held");
      writeFileSync(hold, "held");
      await api("POST", "/api/memory/action", { action: "forget", kind: forget, id: forget === "source" ? source!.id : RECORD });
      const openAtAnswer = jobOpen();
      seen.during = { recalled: await recalls(1), cells: memoryCells(needles), shown: await shown(), transcript: await transcript() };
      expect(jobOpen(), "the runner did not drain the Forget's job during the reads").toBe(openAtAnswer);
      unlinkSync(hold);
      await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
      await resave();
      // the "after" reads run on the restarted app: what the drain left on disk, not what a running server holds in memory (the transcript
      // is served from the store's cache)
      await fixture.stop(); await fixture.restart(); await reconnect();
      seen.after = { recalled: await recalls(2), cells: memoryCells(needles), shown: await shown(), transcript: await transcript() };

      // the pre-Forget archive restored over this installation, reviewed, activated, started (as forgetwit-recall-1025.test.ts S1b)
      await fixture.stop();
      const cli = String(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).instances.verification.config.cli);
      const plumbed = readdirSync(fixture.info.dataDir).map(name => join(fixture.info.dataDir, name)).filter(path => path.startsWith(join(fixture.info.dataDir, ".verification")) || path === cli)
        .map(path => [path, readFileSync(path), statSync(path).mode] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes, mode] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes, { mode });
      await fixture.restart(); await reconnect();
      await api("PATCH", "/api/instances/verification", { cli });
      await api("PATCH", "/api/instances/verification", { enabled: true });
      await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
      await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
      await resave();
      seen.restored = { recalled: await recalls(3), cells: memoryCells(needles), shown: await shown(), transcript: await transcript() };
      setupDone = true;
    } finally { console.info(`FORGETCLAIMS ${JSON.stringify(seen)}\nserver log tail:\n${setupDone ? "" : readFileSync(fixture.info.logPath, "utf8").slice(-4000)}`); removeTempDirSync(root); }
  });

  it("C1 after the Forget the bot's turn no longer recalls the memory, and the chat transcript is unchanged", () => {
    expect(setupDone).toBe(true);
    const recalled = Object.fromEntries(STAGES.map(stage => [stage, seen[stage]!.recalled]));
    const transcript = Object.fromEntries(STAGES.map(stage => [stage, seen[stage]!.transcript === seen.before!.transcript]));
    expect({ recalled, transcript }, "C1 recall FALSE and transcript unchanged at every stage").toEqual({ recalled: { during: false, after: false, restored: false }, transcript: { during: true, after: true, restored: true } });
  });

  it("C2 after the drain no memory table of the data folder holds the forgotten words (removed from your computer)", () => {
    expect(setupDone).toBe(true);
    expect({ after: seen.after!.cells, restored: seen.restored!.cells }, "C2 memory cells holding the words").toEqual({ after: {}, restored: {} });
  });

  it("C3 the Memory screen never shows the forgotten memory again, before the drain, after it, and after a restore of a pre-Forget backup", () => {
    expect(setupDone).toBe(true);
    expect(Object.fromEntries(STAGES.map(stage => [stage, seen[stage]!.shown])), "C3 Memory screen readers showing the words").toEqual({ during: [], after: [], restored: [] });
  });
});
}
claims("Forget claims C1-C3 on the booted app (MAIN-NOTE :17491)", TEXT, 14, [WORD]);
claims("Forget claims C1-C3 on the booted app, a message longer than a checkpoint's 96-byte quote (H207c)", LONG, Buffer.from(LONG).indexOf("My locker"), [WORD, FRAGMENT]);
// H207c source Forget: the owner forgets the message's memory source itself; the checkpoints quoting it lose the words too
claims("Forget claims C1-C3 on the booted app, a source Forget of a message longer than a checkpoint's 96-byte quote (H207c)", LONG, Buffer.from(LONG).indexOf("My locker"), [WORD, FRAGMENT], "source");
