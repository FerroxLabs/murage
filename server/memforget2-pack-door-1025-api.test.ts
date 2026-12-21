// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memforget2 (OPUS board 6ab5e9001e H3; DESIGN-MEMRAW-1025 section 6 "the transcript look-up is behind the one door ... on every
// audience"; MAIN-RULING 2026-11-28T17:44:06Z "pause stops capture and recall at once"). Owners: door + witness = q1025-memforget2;
// rulings = MAIN. A delegated job's first pack page (releaseDelegationPacks, dispatched at server/index.ts) is recall of another chat:
// in off, paused and capture only the job runs with its message but without the lent lines. The pack is lent while memory is on and the
// mode moves before the job is dispatched, so the pack row exists and only the release can keep the words out.
// Drives the real server over HTTP with the isolated fake Claude CLI; the target's prompt is read from the fake's dump.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { launchMemoryVerificationServer } from "./testing/memory-verification-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};
const dump = () => existsSync(fixture.fixtureDumpPath) ? withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))) : undefined;
const promptReached = async (text: string) => {
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(text), { timeout: 15_000 }).toBe(true);
};
const packRefs = (sourceThreadId: string, targetBotId: string): string[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT refs FROM delegation_packs WHERE source_thread_id=? AND target_bot_id=? ORDER BY rowid DESC LIMIT 1").get(sourceThreadId, targetBotId) as { refs: string } | undefined;
    return row ? JSON.parse(row.refs) as string[] : [];
  } finally { db.close(); }
};
const isBusy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId).busy === true;
const createBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

/** The source holds a turn whose words carry `word`, delegates to a new target, then `mode` is set before the source finishes (the finish
 * drains the queued job). Returns the target's dispatched prompt and the pack the delegation lent. */
const delegateAcross = async (mode: "active" | "off" | "paused" | "capture", word: string) => {
  const source = await createBot(`Pack door source ${mode}`);
  const target = await createBot(`Pack door target ${mode}`);
  const sourceText = `__fixture_hold_authority__ the plan is ${word} for the launch`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: sourceText, threadId: source.threadId })).status).toBe(202);
  await promptReached(sourceText);
  const held = dump()!;
  const token = held.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  const targetText = `pack door job ${mode}: summarise what was agreed`;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: targetText, depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const refs = packRefs(source.threadId, target.id);
  if (mode !== "active") expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
  await promptReached(targetText);
  // the fake dumps the stream-json user message; its text is message.content (a string, or text blocks once images ride along)
  const content = dump()!.prompt?.message?.content;
  const prompt = typeof content === "string" ? content : (content as Array<{ type?: string; text?: string }>).filter(b => b.type === "text").map(b => b.text).join("\n");
  await expect.poll(() => isBusy(target.id), { timeout: 15_000 }).toBe(false);
  await expect.poll(() => isBusy(source.id), { timeout: 15_000 }).toBe(false);
  return { prompt, refs, targetText };
};

beforeAll(async () => {
  fixture = await launchMemoryVerificationServer({});
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it("control, memory on: the delegated job's prompt carries the source chat's lent lines", async () => {
  const { prompt, refs, targetText } = await delegateAcross("active", "OSPREY_packon");
  expect(refs.length, "the delegation lent the source chat's lines").toBeGreaterThan(0);
  expect(prompt).toContain(targetText);
  expect(prompt).toMatch(/kind=delegation-context>>/);
  expect(prompt).toContain("OSPREY_packon");
}, 90_000);

// One row per release site that puts another chat's lines into a turn (SITES.md): here the dispatch-time first pack page.
it.each(["off", "paused", "capture"] as const)("memory %s at dispatch: the delegated job runs with its message and none of the lent lines", async (mode) => {
  const word = `OSPREY_pack${mode}`;
  try {
    const { prompt, refs, targetText } = await delegateAcross(mode, word);
    expect(refs.length, `memory ${mode}: the pack was lent while memory was on`).toBeGreaterThan(0);
    expect(prompt, `memory ${mode}: the job still runs with its own message`).toContain(targetText);
    expect(prompt, `memory ${mode}: a delegated job got another chat's lines through the pack`).not.toContain(word);
  } finally {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  }
}, 90_000);
