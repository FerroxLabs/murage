// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 10 on a booted server: the owner sets the memory mode through the Memory page's own route (POST /api/memory/action
// configure), sends a turn, and the turn's lines are captured only while memory is On or Capture only. Paused and Off capture nothing.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { recordLearningEvent } from "./learning-ledger.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

// the primer's line per mode (server/capabilities-primer.ts MEMORY_LINE), as the bot reads it
const PRIMER = {
  paused: "Memory is paused by the owner: you remember only this conversation, and nothing from it is being recorded.",
  off: "Memory is off: you remember only this conversation. Do not claim to recall past chats and do not offer to remember anything for later.",
  active: "Memory is on: anything Murage recalled for this turn is already in front of you",
} as const;
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const replies = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[])
  .filter(message => message.role === "bot" && message.kind === "text" && message.text);
const captured = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const sources = Number((db.prepare("SELECT count(*) AS n FROM memory_sources WHERE thread_id=?").get(threadId) as { n: number }).n);
    const deferred = Number((db.prepare("SELECT count(*) AS n FROM memory_capture_deferred WHERE instr(source, ?) > 0").get(threadId) as { n: number }).n);
    return sources + deferred;
  } finally { db.close(); }
};

posixOnly("memory mode decides capture (GAPCHECK row 10)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: "process.env.MURAGE_MEMCORE = '0';" });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  const turnIn = async (mode: "active" | "capture" | "paused" | "off") => {
    const set = await api("POST", "/api/memory/action", { action: "configure", mode });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect((await api("GET", "/api/memory/status")).body.mode).toBe(mode);
    const created = await api("POST", "/api/bots", { name: `Mode ${mode}` });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `my locker code is 5521, said in ${mode}` })).status).toBeLessThan(300);
    await expect.poll(async () => (await replies(bot.threadId)).length, { timeout: 30000 }).toBe(1);
    return bot.threadId;
  };

  it("control: On and Capture only capture the turn", async () => {
    for (const mode of ["active", "capture"] as const) {
      const threadId = await turnIn(mode);
      await expect.poll(() => captured(threadId), { timeout: 15000 }).toBeGreaterThan(0);
    }
  }, 120000);

  it.each(["paused", "off"] as const)("W3 mode %s: the owner's turn is not captured", async (mode) => {
    const threadId = await turnIn(mode);
    // a deferred capture would land within the control's window: hold the same window and see nothing
    await new Promise(resolve => setTimeout(resolve, 15000));
    expect(captured(threadId)).toBe(0);
    const status = (await api("GET", "/api/memory/status")).body;
    expect(status.capture).toBe("off");
    // the card's sentence is chosen from this status: capture "off" selects the plain paused/off line, never "still noted"
    // (src/lib/memory-integrity-view.test.ts covers that mapping)
    // the owner's Flux memory decision as the running server makes it (startup wiring included): nothing kept, nothing injected
    expect((await api("GET", "/api/memory/flux-memory")).body.ownerTurn).toEqual({ capture: "off", inject: "off" });
    // what the bot was told on that same turn (capabilities-primer.ts): "nothing from it is being recorded" / "remember only this
    // conversation", now true beside the zero above
    const dump = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(line => line.includes(`said in ${mode}`));
    expect(dump).toContain(PRIMER[mode]);
    expect(dump).not.toContain(PRIMER.active);
  }, 120000);

  // Fable n4:9444 (capture.ts captureBranchChange): Paused and Off capture nothing new, but what was captured while On still follows the
  // branch. The owner edits and resends a line while Paused (or Off), turns memory On again: the abandoned line is retired, never active.
  const activeSources = (threadId: string, messageIds: string[]) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return Number((db.prepare("SELECT count(*) AS n FROM memory_sources WHERE thread_id=? AND state='active' AND message_id IN (SELECT value FROM json_each(?))").get(threadId, JSON.stringify(messageIds)) as { n: number }).n); }
    finally { db.close(); }
  };
  it.each(["active", "paused", "off"] as const)("W6 mode %s: a line edited away is retired, and stays retired once memory is On", async (mode) => {
    const threadId = await turnIn("active");
    const bot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.threadId === threadId) as { id: string };
    const lines = ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).filter(m => m.kind === "text" && (m.role === "user" || m.role === "bot"));
    const question = String(lines.find(m => m.role === "user").id), old = lines.map(m => String(m.id));
    expect(old).toHaveLength(2);
    await expect.poll(() => activeSources(threadId, old), { timeout: 15000 }).toBeGreaterThan(0);
    await expect.poll(async () => ((await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id) as { busy: boolean }).busy, { timeout: 30000 }).toBe(false);
    expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
    const edited = await api("POST", `/api/bots/${bot.id}/messages/${question}/edit`, { threadId, text: "my locker code is 7734 now" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(202);
    await expect.poll(async () => (await replies(threadId)).some(m => !old.includes(String(m.id))), { timeout: 30000 }).toBe(true);
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    expect(activeSources(threadId, old)).toBe(0);
  }, 120000);
  it.each(["active", "paused"] as const)("H209c a held turn delivers its reply with memory %s and stores the Remembered chip only when On", async (mode) => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const created = await api("POST", "/api/bots", { name: `Chip ${mode}` });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const words = `The ${mode} fixture keeps amber ledgers.`;
    const prompt = `${words}\n__fixture_hold_authority__`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: prompt })).status).toBe(202);
    let dump: { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } } | undefined;
    await expect.poll(() => {
      const match = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(line => line.includes(words));
      if (match) dump = withTurnSecrets(JSON.parse(match));
      return !!dump;
    }, { timeout: 20_000 }).toBe(true);
    const env = dump!.mcpConfig?.mcpServers?.["murage-memory"]?.env;
    if (!env?.MURAGE_HARNESS_URL) throw new Error("setup: the running turn has no memory mount");
    const save = async () => {
      const response = await fetch(new URL("/api/internal/memory/save", env.MURAGE_HARNESS_URL), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${turnSecret("MURAGE_MEMORY_TOKEN", env)}` },
        body: JSON.stringify({ text: words, evidence: [{ quote: words }], idempotencyKey: `chip-${mode}` }),
      });
      return { status: response.status, body: await response.json() as { state?: string; candidateId?: string } };
    };
    let saved: Awaited<ReturnType<typeof save>> | undefined;
    await expect.poll(async () => {
      saved = await save();
      return saved.status;
    }, { timeout: 30_000 }).toBe(200);
    expect(saved!.body.state, "setup: the owner note went active before the reply").toBe("active");
    const record = saved!.body.candidateId!;
    // Seed a completed automatic activation for this real save before the owner can pause.
    // Replaying the same save lets production register the chip against the pending reply.
    const seed = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      seed.exec("PRAGMA busy_timeout=5000");
      const source = seed.prepare("SELECT r.scope_id,e.source_id,e.source_revision FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=1 WHERE r.id=?").get(record)!;
      recordLearningEvent(seed, { kind: "activated", scopeId: String(source.scope_id), recordId: record, recordVersion: 1,
        sourceId: String(source.source_id), sourceRevision: Number(source.source_revision), botId: bot.id });
    } finally { seed.close(); }
    expect((await save()).body.candidateId).toBe(record);
    const chip = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return db.prepare("SELECT json_extract(detail,'$.chip') AS chip FROM memory_learning_events WHERE record_id=? AND kind='activated'")
          .get(record)?.chip;
      } finally { db.close(); }
    };
    expect(chip(), "setup: activation exists but has no reply to attach to").toBeNull();
    expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
    expect((await api("GET", "/api/memory/status")).body.mode).toBe(mode);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(dump!.pid)), "finish");
    await expect.poll(async () => (await replies(bot.threadId)).map(row => row.text), { timeout: 30_000 }).toContain("Fixture turn finished.");
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
    expect(chip(), "the paused reply may finish without writing chip metadata").toBe(mode === "paused" ? null : 1);
  }, 120_000);

});
