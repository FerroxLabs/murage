// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H53c Q1 (MAIN-RULING :35078, DESIGN-ROUTINEAUD-1026 A1): an owner bot routine made in a chat other people can read (a room) posts
// its result card there with the status line and the link only: no report, no error, no files. The report stays on the owner's own
// surfaces: the same routine made in the owner's own unshared chat keeps its full card (control against blanket suppression).
// Real path: a booted server, the bot's own routine-requests tool route from a live turn (create, then run_now: a manual owner run
// with the chat as its source), the real scheduler and card writer, and the card read back through GET /api/threads/:id/messages.
// The fake engine answers every turn with REPORT (a marker), so the run's report is known.
// Second writer (routine-run-card.ts writeRoutineRunCard, index.ts syncRoutineRunToSource): a file watch has no delivery marker, so its
// "changed" card is written there. A watch made from a room and run now twice (baseline, then after the file changed) gives that card.
// Files (routine-delivery.ts files leg): a run turn held by FAKE_CLAUDE_HOLD_MARKER saves a file through its own register-artifact
// tool route, inside the run's window; the room card carries no files, the owner's own chat keeps them.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const wait = { timeout: 60_000, interval: 250 };
const REPORT = "Routine report REPORT-X-AUDIENCE for the fixture";
const FILES_HOLD = "FILESRUN-HOLD";
const scratch = mkdtempSync(join(tmpdir(), "report-audience-"));
const gate = join(scratch, "gate");
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, text };
};
/** The live turn's tool-route credential: the engine dump of the turn whose prompt holds `marker`. */
async function turnAuth(marker: string): Promise<Record<string, string>> {
  let auth: Record<string, string> | undefined;
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").find(row => row.includes(marker));
      const token = line && withTurnSecrets(JSON.parse(line)).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
      if (token) auth = { authorization: `Bearer ${token}` };
      return Boolean(token);
    } catch { return false; }
  }, wait).toBe(true);
  return auth!;
}
const cardOf = async (threadId: string, runId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages as any[] ?? [])
  .find(message => message.kind === "routine.run" && message.routineRun?.runId === runId);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_REPLIES: JSON.stringify(Array(40).fill(REPORT)), FAKE_CLAUDE_HOLD_MARKER: FILES_HOLD, FAKE_CLAUDE_HOLD_GATE: gate } as any, instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';" });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); rmSync(scratch, { recursive: true, force: true }); });

/** One owner bot routine made from a live turn in `where` (the bot's own chat or a room), run now; returns its settled card there. */
async function routineCard(tag: string, where: "own" | "room", kind: "report" | "watch" | "files" = "report") {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: `Report audience ${tag}`, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  // No limits: the bot's own routine proposals are filed without a card, so the test needs no confirm step
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const folder = join(scratch, `work-${tag}`);
  if (kind === "watch") {
    mkdirSync(folder);
    writeFileSync(join(folder, "status.txt"), "first");
    const cwd = await api("PATCH", `/api/bots/${bot.id}`, { cwd: folder });
    expect(cwd.status, cwd.text).toBe(200);
  }
  const hold = `__fixture_hold_authority__ REPORTAUDIENCE-${tag}`;
  let threadId = bot.threadId, stop: () => Promise<unknown>;
  if (where === "room") {
    const made = await api("POST", "/api/groups", { name: `Report audience room ${tag}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, made.text).toBeLessThan(300);
    const room = made.body.group as { id: string; threadId: string };
    threadId = room.threadId;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: hold, sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id })).status).toBe(202);
    stop = () => api("POST", `/api/groups/${room.id}/interrupt`, {});
  } else {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: hold })).status).toBe(202);
    stop = () => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
  }
  const auth = await turnAuth(`REPORTAUDIENCE-${tag}`);
  let runId: string, routineId = "";
  const runs = async () => (await api("GET", "/api/routines")).body.runs as any[];
  try {
    const propose = (body: object) => api("POST", "/api/internal/routine-requests", { fromBotId: bot.id, fromThreadId: threadId, ...body }, auth);
    const instructions = kind === "files" ? `Files fixture ${FILES_HOLD} ${tag}` : `Report audience fixture ${tag}`;
    const watch = kind === "watch" ? { watch: { relativePath: "status.txt", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxChecks: 10 } } : {};
    const made = await propose({ action: "create", routine: { name: `Report ${tag}`, instructions, schedule: { type: "interval", everyMinutes: 60 }, ...watch } });
    expect(made.status, made.text).toBe(201);
    const run = await propose({ action: "run_now", routineId: made.body.resultId });
    expect(run.status, run.text).toBe(201);
    runId = run.body.resultId;
    routineId = made.body.resultId;
  } finally { await stop(); }
  if (kind === "watch") {
    // setup: the first check (the run above, once the chat's turn has stopped) is the baseline (no card); the file then changes and the
    // owner's Run checks it again. The routine was made in `where`, so that chat is the run's source.
    await expect.poll(async () => (await runs()).find(r => r.id === runId)?.watch?.outcome, wait).toBe("baseline");
    const first = (await runs()).find(r => r.id === runId);
    // A repeat press within a second returns the first manual run.
    await expect.poll(() => Date.now() - first.createdAt, wait).toBeGreaterThanOrEqual(1000);
    writeFileSync(join(folder, "status.txt"), "second, changed");
    const again = await api("POST", `/api/routines/${routineId}/run`, {});
    expect(again.status, again.text).toBeLessThan(300);
    runId = again.body.run?.id ?? again.body.id;
    expect(runId, again.text).toBeTruthy();
    expect(runId).not.toBe(first.id);
    await expect.poll(async () => (await runs()).find(r => r.id === runId)?.watch?.outcome, wait).toBe("changed");
  }
  if (kind === "files") {
    // the run's own turn, held: it saves a file in its own workspace through its register-artifact tool route, then the gate opens
    const line = await (async () => {
      let found: any;
      await expect.poll(() => {
        try { found = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(row => JSON.parse(row)).find(row => JSON.stringify(row.prompt ?? "").includes(`${FILES_HOLD} ${tag}`)); }
        catch { found = undefined; }
        return Boolean(found);
      }, wait).toBe(true);
      return found;
    })();
    writeFileSync(join(line.cwd, `result-${tag}.txt`), "fixture output");
    const token = withTurnSecrets(line).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    const saved = await api("POST", "/api/internal/register-artifact", { relativePath: `result-${tag}.txt` }, { authorization: `Bearer ${token}` });
    expect(saved.status, saved.text).toBe(201);
    writeFileSync(gate, "open");
    try {
      await expect.poll(async () => (await runs()).find(r => r.id === runId)?.status, wait).toBe("completed");
    } finally { rmSync(gate, { force: true }); }
    let card: any;
    await expect.poll(async () => (card = await cardOf(threadId, runId))?.routineRun?.status, wait).toBe("completed");
    return { card, artifactId: saved.body.artifact.id as string };
  }
  if (kind === "watch") {
    let card: any;
    await expect.poll(async () => (card = await cardOf(threadId, runId))?.routineRun?.status, wait).toBe("completed");
    return card;
  }
  await expect.poll(async () => (await runs()).find(r => r.id === runId)?.status, wait).toBe("completed");
  // setup: the run's own report carries the marker (so a card without it is the destination rule, not an empty run)
  expect(((await api("GET", "/api/routines")).body.runs as any[]).find(r => r.id === runId)?.output ?? "").toContain("REPORT-X-AUDIENCE");
  let card: any;
  await expect.poll(async () => (card = await cardOf(threadId, runId))?.routineRun?.status, wait).toBe("completed");
  return card;
}

it("control: an owner bot routine made in the owner's own unshared chat keeps its full report on its card", async () => {
  const card = await routineCard("own", "own");
  expect(card.routineRun.summary ?? "", "the owner's own chat lost the routine's report").toContain("REPORT-X-AUDIENCE");
}, 240_000);

it("an owner bot routine made in a room: its card there shows the status line and the link only, no report", async () => {
  const card = await routineCard("room", "room");
  // the status line and the link stay
  expect([card.routineRun.status, Boolean(card.routineRun.executionThreadId), card.text]).toEqual(["completed", true, "Routine “Report room” completed"]);
  expect({ summary: card.routineRun.summary, error: card.routineRun.error, files: card.artifactIds ?? [] }, "the room reads the owner routine's report").toEqual({ summary: undefined, error: undefined, files: [] });
}, 240_000);

it("control: a file watch made in the owner's own unshared chat: its changed card there keeps the report", async () => {
  const card = await routineCard("watch-own", "own", "watch");
  expect(card.routineRun.summary ?? "", "the owner's own chat lost the watch's report").toContain("status.txt");
}, 240_000);

it("a file watch made in a room: its changed card there (the second card writer) shows the status line and the link only", async () => {
  const card = await routineCard("watch-room", "room", "watch");
  expect(card.routineRun.status).toBe("completed");
  expect({ summary: card.routineRun.summary, error: card.routineRun.error }, "the room reads the owner watch's report").toEqual({ summary: undefined, error: undefined });
}, 240_000);

it("control: a run made in the owner's own unshared chat that saves a file keeps the file on its card", async () => {
  const { card, artifactId } = await routineCard("files-own", "own", "files");
  expect(card.artifactIds ?? [], "the owner's own chat lost the run's file").toContain(artifactId);
}, 240_000);

it("a run made in a room that saves a file: its card there carries no files", async () => {
  const { card } = await routineCard("files-room", "room", "files");
  expect(card.routineRun.status).toBe("completed");
  expect({ files: card.artifactIds ?? [], summary: card.routineRun.summary }, "the room reads the owner run's files").toEqual({ files: [], summary: undefined });
}, 240_000);
