// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetwit (owner: q1025-forgetwit for the row; the Forget fix it guards: q1025-forgetblank, porting Cloud fd-forgetsimple4;
// rulings MAIN :17436 (1) and :17446 (3)). S1b, the bot-turn recall leg of the over-forget bar: one owner message holds two facts, the
// owner Forgets one through the real server (POST /api/memory/action), and the bot's next turn still RECALLS the other (the sibling) before
// the drain, after it, and after the pre-Forget backup is restored, reviewed, activated and the restored app started. "Recalls" means the
// sibling record is its own remembered-context line in the prompt the engine received (bundle.ts through readable.ts readableMemoryRecord,
// the gate the owner's Inspect and search in server/memory/forgetwit-1025.test.ts S1 never pass): the same words also reach the turn
// through the transcript, so only the record's line counts.
// GUARD, GREEN on v6a 667b31e785 and on the forgetblank tip b8bb40755a; a port must keep it GREEN. The bot, its thread and the owner's
// message go through the real routes; the two records on the message's bytes (and a duplicate of the forgotten one) are written on the
// stopped server's own database file (fixture state, not the path under test).
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory/memory-revocation.ts";
import { insertMemoryRecord } from "./memory/record-write.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { owingJobs } from "./testing/forgetblank-server.ts";

const WORD = "quillotern";
const TEXT = `I like ferns. My locker code is ${WORD}.`;
const SIBLING = "fixture-forgetwit-recall-ferns", RECORD = "fixture-forgetwit-recall-record", DUP = "fixture-forgetwit-recall-dup";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const open = (readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const owed = () => { const look = open(); try { return owingJobs(look).length > 0; } finally { look.close(); } };
/** Whether a revocation job row is still open (any phase), as memory-revocation.ts revocationWorkPending reads it. */
const jobOpen = () => { const look = open(); try { return Boolean(look.prepare("SELECT 1 FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked') LIMIT 1").get(REVOCATION_JOB_SUBJECT)); } finally { look.close(); } };
const turns = (): Array<{ threadId: string | null; prompt: string }> => existsSync(fixture.fixtureTurnLogPath)
  ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
/** The sibling as a recalled record: its own remembered-context line (bundle.ts referenceLine), not the transcript's copy of the message. */
const recalled = (prompt: string) => /^- m\d+ \([^)\n]*\) "The owner likes ferns\."$/m.test(prompt);

posixOnly("the bot still recalls the sibling fact of a forgotten one (MAIN :17436 over-forget bar, bot-turn leg)", () => {
  beforeAll(async () => {
    // while `revocation-held` is in the data folder the server's revocation runner does no slice (memory-revocation.ts tick): the "before the
    // drain" turn runs with the Forget's job still open (Astra 2652fba9f1)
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

  it("S1b the sibling reaches the bot's turn as recalled memory before the drain, after it and after a restore of the pre-Forget backup", { timeout: 600_000 }, async () => {
    onTestFailed(() => console.error(`turn log:\n${turns().map(row => JSON.stringify(row).slice(0, 600)).join("\n")}\nserver log:\n${readFileSync(fixture.info.logPath, "utf8").slice(-6000)}`));
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: "Fixture recall bot", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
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
    /** Whether the bot's turn recalls the sibling; a recall index still catching up gets up to `tries` turns. */
    const recalls = async (tries: number) => { for (let n = 0; n < tries; n++) if (recalled(await turn("Please just answer: which plants do I like? ferns"))) return true; return false; };

    await turn(TEXT);
    // the owner's message as memory holds it (its capture), polled on the server's own file
    let source: { id: string; revision: number; scope: string; text: string } | undefined;
    await expect.poll(() => {
      const db = open();
      try { const row = db.prepare("SELECT s.id,s.revision,s.scope_id,json_extract(v.payload,'$.text') AS text FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND s.speaker='owner' AND instr(v.payload,?)>0 LIMIT 1").get(bot.threadId, WORD);
        source = row ? { id: String(row.id), revision: Number(row.revision), scope: String(row.scope_id), text: String(row.text) } : undefined; return Boolean(source); } finally { db.close(); }
    }, { timeout: 90_000 }).toBe(true);
    expect(source!.text.startsWith(TEXT), `setup: the captured text holds the message at byte 0 (${source!.text})`).toBe(true);

    // two facts saved from the one message (the sibling on "I like ferns.", the forgotten one and its duplicate on the locker sentence),
    // written on the stopped server's file; then the owner's backup before the Forget (the installation archive, as the app writes it)
    const root = mkdtempSync(join(tmpdir(), "murage-forgetwit-recall-"));
    try {
      await fixture.stop();
      const db = open(false);
      try {
        const record = (id: string, words: string, from: number, to: number) => {
          insertMemoryRecord(db, { id, version: 1, scopeId: source!.scope, kind: "fact", text: words, assertion: "owner-statement", state: "active", validFrom: Date.now() - 1000, createdAt: Date.now() });
          db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, source!.id, source!.revision, from, to);
        };
        record(SIBLING, "The owner likes ferns.", 0, 13);
        record(RECORD, `The owner's locker code is ${WORD}.`, 14, Buffer.byteLength(TEXT));
        record(DUP, `Locker code: ${WORD}.`, 14, Buffer.byteLength(TEXT));
      } finally { db.close(); }
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart(); await reconnect();

      // precondition: before the Forget the bot's turn recalls the sibling (the recall path works and the row is not vacuous)
      const before = await recalls(6);
      expect(before, "before the Forget: the bot's turn recalls the sibling").toBe(true);
      // the runner held: the turn after the Forget's own commit runs before the drain, then the runner is let go and the job drains
      const hold = join(fixture.info.dataDir, "revocation-held");
      writeFileSync(hold, "held");
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: RECORD });
      const openAtAnswer = jobOpen(), owedDuring = owed(), during = await recalls(1), openAfterTurn = jobOpen();
      unlinkSync(hold);
      console.info(`S1B_DURING ${JSON.stringify({ openAtAnswer, openAfterTurn, owedDuring, during })}`);
      // precondition of the during leg: nothing drained between the Forget's answer and that turn (a job the Forget left open is still open
      // once the turn's prompt was built). A build whose Forget finishes in its own commit leaves no job open (b8bb40755a and v6a: no
      // pre-drain state exists there, and the turn reads the first state after the Forget); one that owes a job gets the turn before its drain.
      expect({ openAtAnswer, openAfterTurn }, "before the drain: the runner did not drain the Forget's job before the turn").toEqual({ openAtAnswer, openAfterTurn: openAtAnswer });
      await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
      const after = await recalls(2);

      // the pre-Forget archive restored over this installation (installation-restore.ts restoreInstallation), reviewed, activated, started;
      // a restored copy opens with its engines off and their launch settings dropped, so the owner points the engine at its CLI again and
      // turns it on (PATCH /api/instances/:id, as Models & engines does) before asking
      await fixture.stop();
      // the engine the owner had picked (a restore keeps only its driver, turned off: installation-restore-preparation.ts config.json)
      const cli = String(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).instances.verification.config.cli);
      // the fixture's own loader files and fake engine CLI in the data folder (scripts/control-murage.ts), not app data: the restore swaps the
      // folder without them
      const plumbed = readdirSync(fixture.info.dataDir).map(name => join(fixture.info.dataDir, name)).filter(path => path.startsWith(join(fixture.info.dataDir, ".verification")) || path === cli)
        .map(path => [path, readFileSync(path), statSync(path).mode] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes, mode] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes, { mode });
      await fixture.restart(); await reconnect();
      await api("PATCH", "/api/instances/verification", { cli });
      await api("PATCH", "/api/instances/verification", { enabled: true });
      // and a restored memory opens paused (memory/restore.ts pauseRestoredMemory): the owner resumes it (settings.ts configure)
      await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
      await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
      const forgotten = (() => { const look = open(); try { return look.prepare("SELECT state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(RECORD) as { state: string; text: string } | undefined; } finally { look.close(); } })();
      // precondition of the restored leg: the restore kept the Forget (the forgotten record is not back), so the leg reads the state after a Forget
      expect(forgotten?.state !== "active" || !String(forgotten?.text).includes(WORD), `the restore kept the Forget (record ${JSON.stringify(forgotten)})`).toBe(true);
      const restored = await recalls(3);

      // S1b (GUARD, MAIN :17436 / :17446 (3)): the sibling fact still reaches the bot's turn as recalled memory
      expect({ before, during, after, restored }, `S1b the bot's turn recalls the sibling fact (job open during: ${openAtAnswer}, owed: ${owedDuring})`).toEqual({ before: true, during: true, after: true, restored: true });
    } finally { removeTempDirSync(root); }
  });
});
