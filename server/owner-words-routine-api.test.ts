// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { messageActorKind } from "../shared/message-actor.ts";

// SET A (MC63 1.0.26): a routine run's prompt line, as the real server writes it, works exactly as in 1.0.25: (1) an "until new activity"
// snooze stays asleep, (2) the actor label is routine, (3) memory captures the same origin, (4) the line still names the routine's own site.
// The first test is the expected behaviour and passes unchanged on released 1.0.25 (685e4130ed); the second is the stored shape this version
// adds (no origin, as 1.0.25 stores it, plus the server's mark automated: true).
let fixture: VerificationServer;
let desktop: Record<string, string>;
const gates = mkdtempSync(join(tmpdir(), "owner-words-routine-"));
const gate = join(gates, "open"), seen = join(gates, "seen");
const MARK = "HOLDROUTINEFIXTURE";
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...desktop, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const routineLines = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT thread_id AS threadId, json FROM messages WHERE role='user' AND kind='text' ORDER BY at, rowid").all() as { threadId: string; json: string }[])
      .map(row => ({ threadId: row.threadId, ...JSON.parse(row.json) })).filter(line => String(line.text).includes(MARK));
  } finally { db.close(); }
};
const capturedOrigin = (messageId: string) => {
  for (const name of readdirSync(fixture.info.dataDir).filter(file => file.endsWith(".db"))) {
    const db = new DatabaseSync(join(fixture.info.dataDir, name), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_sources'").get()) continue;
      const row = db.prepare("SELECT v.payload AS payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id WHERE s.id LIKE ? ORDER BY v.rowid DESC LIMIT 1").get(`%${messageId}`) as { payload: string } | undefined;
      if (row) return JSON.parse(row.payload).origin ?? null;
    } catch { /* another schema: keep looking */ } finally { db.close(); }
  }
  return undefined;
};
const seenCount = () => existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n").filter(Boolean).length : 0;
// 1.0.25's own reader of the site a bot may open (685e4130ed server/index.ts ownerInstruction): the newest user text with no origin or an owner origin
const instruction1025 = (line: any) => line.role === "user" && line.kind === "text" && Boolean(line.text?.trim()) && (line.origin === undefined || line.origin === "desktop" || line.origin === "companion");

let line: any;
let routineId = "";
let threadId = "";
beforeAll(async () => {
  writeFileSync(gate, "");
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_HOLD_MARKER: MARK, FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: seen } as any });
  desktop = {};
  const proof = await api("GET", "/api/desktop-secret");
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 120_000);
afterAll(async () => { writeFileSync(gate, ""); await fixture?.close(); rmSync(gates, { recursive: true, force: true }); });

it("a routine run's prompt: snooze stays asleep, label routine, learning unchanged, its own site still named (as 1.0.25)", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: "Routine words", modelSelection: { instanceId: "verification", model } })).body.bot as { id: string };
  const made = await api("POST", "/api/routines", { botId: bot.id, name: "Fixture routine", prompt: `Open shop.example and read the price ${MARK}`, schedule: { type: "once", at: Date.now() + 3_600_000 } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  routineId = made.body.routine.id as string;
  // first run, gate open: it makes the routine's own conversation and finishes there
  expect((await api("POST", `/api/routines/${routineId}/run`, {})).status).toBe(201);
  await expect.poll(() => routineLines().length, { timeout: 60_000 }).toBe(1);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 60_000 }).not.toBe(true);
  threadId = routineLines()[0].threadId as string;
  // the owner snoozes that conversation until new activity; the second run is held inside the engine, after its prompt line is written
  rmSync(gate);
  const snoozed = await api("PUT", `/api/thread-snoozes/${encodeURIComponent(threadId)}`, { untilActivity: true });
  expect(snoozed.status, JSON.stringify(snoozed.body)).toBe(200);
  expect((await api("POST", `/api/routines/${routineId}/run`, {})).status).toBe(201);
  await expect.poll(() => seenCount(), { timeout: 60_000 }).toBe(1);
  const lines = routineLines();
  expect(lines.length).toBe(2);
  expect(lines[1].threadId).toBe(threadId);
  line = lines[1];
  const snoozes = (await api("GET", "/api/thread-snoozes")).body.snoozes as { threadId: string }[];
  const observed = {
    stillSnoozed: snoozes.some(item => item.threadId === threadId),
    serverActor: messageActorKind(line, true),
    automation: line.automation?.kind ?? null,
    routineId: line.automation?.routineId === routineId,
    routineRunPrompt: Boolean(line.routineRunPrompt),
    names1025Site: instruction1025(line),
  };
  writeFileSync(gate, "");
  await expect.poll(() => capturedOrigin(line.id) !== undefined, { timeout: 30_000 }).toBe(true);
  const captured = capturedOrigin(line.id);
  console.log("OWNER-WORDS-ROUTINE-OBSERVED", JSON.stringify({ ...observed, origin: line.origin ?? null, automated: line.automated ?? null, captured }));
  expect(observed).toEqual({ stillSnoozed: true, serverActor: "routine", automation: "manual", routineId: true, routineRunPrompt: true, names1025Site: true });
  expect(captured).toMatchObject({ kind: "manual" });
}, 180_000);

it("the stored line keeps no origin and carries the server's mark; this version's site rule takes it, and never the mark alone", async () => {
  expect(line, "the first test wrote the run line").toBeTruthy();
  expect(line.origin).toBeUndefined();
  expect(line.automated).toBe(true);
  const { namesOwnerInstruction } = await import("./browser-extension-service.ts");
  const owner = (origin: unknown) => origin === "desktop" || origin === "companion";
  expect(namesOwnerInstruction(line, owner)).toBe(true);
  // a 1.0.25 run line (no mark) counts the same; older data with no origin and no run marker never does, with or without the mark
  const { automated: _mark, ...line1025 } = line;
  expect(namesOwnerInstruction(line1025, owner)).toBe(true);
  expect(namesOwnerInstruction({ id: "old", role: "user", kind: "text", text: "Open shop.example" }, owner)).toBe(false);
  expect(namesOwnerInstruction({ id: "marked", role: "user", kind: "text", text: "Open shop.example", automated: true } as any, owner)).toBe(false);
  // the transcript the app and the phone read carries the mark
  const page = await api("GET", `/api/threads/${encodeURIComponent(threadId)}/messages`);
  const shown = (page.body.messages ?? []).find((row: any) => row.id === line.id);
  expect(shown?.automated, JSON.stringify(Object.keys(page.body))).toBe(true);
}, 60_000);
