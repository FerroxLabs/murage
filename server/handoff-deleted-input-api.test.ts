// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { handoffInputEngine } from "./testing/handoff-input-engine.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const marker = (tag: string) => `test-orchard-${tag}`;
const api = async <T = unknown>(method: string, path: string, body?: unknown): Promise<T> => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json() as T;
  expect(response.status, `${method} ${path} ${JSON.stringify(result)}`).toBeLessThan(300);
  return result;
};
type EngineRead = { tag: string; botId?: string; text: string; queued?: { status: number; body: { id?: string } } };
function reads(): EngineRead[] {
  const file = join(fixture.info.dataDir, "handoff-inputs.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: handoffInputEngine() });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
}, 30_000);
afterAll(async () => { await fixture?.close(); });

async function bot(name: string) {
  const made = await api<{ bot: { id: string; threadId: string; name: string } }>("POST", "/api/bots", { name, modelSelection: { instanceId: "handoff", model: "late-1" } });
  expect((await raiseLevel(async (method, path, body) => ({ status: 200, body: await api(method, path, body) }), made.bot.id, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return made.bot;
}

const promptSeen = (tag: string) => expect.poll(() => reads().some(row => row.tag === tag), { timeout: 20_000 }).toBe(true);
const threadMessages = async (threadId: string) => (await api<{ messages: Array<{ role: string; text?: string }> }>("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
const idle = (botId: string, lane?: { id: string; threadId: string }) => expect.poll(async () => {
  const state = await api<{ bots: Array<{ id: string; busy?: boolean }>; groups?: Array<{ id: string; workingThreads?: Record<string, unknown> }> }>("GET", "/api/bots?messages=0");
  const owner = state.bots.find(bot => bot.id === botId);
  const room = lane && state.groups?.find(group => group.id === lane.id);
  return Boolean(owner?.busy || (lane && room?.workingThreads?.[lane.threadId]));
}, { timeout: 20_000 }).toBe(false);

/** The author says the deleted chat's words in the room. Its memory may not have them yet on a busy machine: then it is asked again. */
async function saidIn(author: { id: string; name: string }, room: { id: string; threadId: string }, tag: string) {
  for (const end = Date.now() + 30_000; ;) {
    const before = reads().filter(row => row.tag === `read-${tag}`).length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `@${author.name} FIXTURE read ${tag} Remind me of the orchard name` });
    await expect.poll(() => reads().filter(row => row.tag === `read-${tag}`).length, { timeout: 20_000 }).toBeGreaterThan(before);
    await idle(author.id, room);
    if ((await threadMessages(room.threadId)).some(row => row.role === "bot" && row.text?.includes(marker(tag)))) return;
    if (Date.now() > end) throw new Error("setup: the author never had the words");
  }
}

it.each(["own", "third", "kept"] as const)("checks the %s input of a hand-off that waited for a worker", async tag => {
  const asker = await bot(`Asker${tag}`), worker = await bot(`Worker${tag}`);
  const author = tag === "own" ? asker : await bot(`Author${tag}`);
  const gone = (await api<{ task: { threadId: string } }>("POST", `/api/bots/${author.id}/tasks`, {})).task.threadId;
  await api("POST", `/api/bots/${author.id}/messages`, { threadId: gone, text: `FIXTURE teach ${tag} Name an orchard` });
  await promptSeen(`teach-${tag}`);
  await idle(author.id);
  const room = author === asker ? undefined : (await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: `Shared ${tag}`, memberIds: [author.id, asker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: author.id } } })).group;
  if (room) {
    await saidIn(author, room, tag);
  }
  await api("POST", `/api/bots/${worker.id}/messages`, { threadId: worker.threadId, text: `FIXTURE hold ${tag}` });
  await promptSeen(`hold-${tag}`);
  try {
    const text = `FIXTURE queue ${tag} ${worker.id} Ask for the orchard sign`;
    if (room) await api("POST", `/api/groups/${room.id}/messages`, { text: `@${asker.name} ${text}` });
    else await api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text });
    await promptSeen(`queue-${tag}`);
    const queued = reads().find(row => row.tag === `queue-${tag}`)?.queued;
    expect(queued?.status, JSON.stringify(queued)).toBe(200);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const row = () => db.prepare("SELECT id,phase,item FROM pending_delegations WHERE source_thread_id=? AND to_bot_id=?").get(room?.threadId ?? asker.threadId, worker.id);
      expect(String(row()?.item)).toContain(marker(tag));
      await expect.poll(() => [row()?.phase, reads().some(read => read.tag === `work-${tag}`)], { timeout: 20_000 }).toEqual(["busy", false]);
      await api("DELETE", `/api/bots/${author.id}/tasks/${tag === "kept" ? author.threadId : gone}`);
      writeFileSync(join(fixture.info.dataDir, `release-${tag}`), "");
      await expect.poll(() => row(), { timeout: 20_000 }).toBeUndefined();
      expect(reads().find(read => read.tag === `work-${tag}`)?.text.includes(marker(tag)) ?? false).toBe(tag === "kept");
    } finally { db.close(); }
  } finally { writeFileSync(join(fixture.info.dataDir, `release-${tag}`), ""); }
}, 60_000);

// A project's hand-off: "card" waits on the owner's answer, "setup" on its engine's set-up, "retry" was stopped at work and is run again.
it.each([["card", true], ["card", false], ["setup", true], ["setup", false], ["retry", true], ["retry", false]] as const)("a project hand-off that waited on its %s, made with a deleted chat: %s", async (wait, deleted) => {
  const tag = `${wait}${deleted ? "gone" : "stays"}`, at = (name: string) => join(fixture.info.dataDir, name);
  const author = await bot(`Author${tag}`), asker = await bot(`Asker${tag}`), worker = await bot(`Worker${tag}`);
  if (wait === "card") await api("PATCH", `/api/bots/${asker.id}`, { approvePeerComms: true, alwaysAllow: [] });
  const gone = (await api<{ task: { threadId: string } }>("POST", `/api/bots/${author.id}/tasks`, {})).task.threadId;
  await api("POST", `/api/bots/${author.id}/messages`, { threadId: gone, text: `FIXTURE teach ${tag} Name an orchard` });
  await promptSeen(`teach-${tag}`);
  await idle(author.id);
  const room = (await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: `Project ${tag}`, memberIds: [author.id, asker.id, worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: author.id } }, channelProject: { goal: "Orchard sign" } })).group;
  await saidIn(author, room, tag);
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  const request = () => db.prepare("SELECT id,state FROM room_requests WHERE from_bot_id=? AND to_bot_id=? ORDER BY rowid LIMIT 1").get(asker.id, worker.id) as { id: string; state: string } | undefined;
  const work = () => reads().filter(row => row.tag === `work-${tag}` && row.botId === worker.id);
  const keepWork = at(`keep-work-${tag}-${worker.id}`);
  const deleteChat = () => api("DELETE", `/api/bots/${author.id}/tasks/${deleted ? gone : author.threadId}`);
  const openCard = async () => (await api<{ messages: Array<{ card?: { tool?: string; requestHandle?: string; answered?: unknown } }> }>("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages.find(row => row.card?.tool === "delegate_bot" && !row.card.answered)?.card?.requestHandle;
  writeFileSync(at(`keep-queue-${tag}`), ""); writeFileSync(keepWork, "");
  try {
    await api("POST", `/api/groups/${room.id}/messages`, { text: `@${asker.name} FIXTURE queue ${tag} ${worker.id} Ask for the orchard sign` });
    await promptSeen(`queue-${tag}`);
    expect(reads().find(row => row.tag === `queue-${tag}`)?.queued?.status).toBe(200);
    if (wait === "setup") { rmSync(at("engine-open")); rmSync(at("engine-open.waiting"), { force: true }); }
    rmSync(at(`keep-queue-${tag}`));
    if (wait === "card") {
      await expect.poll(openCard, { timeout: 20_000 }).toBeTruthy();
      await idle(asker.id, room);
      await deleteChat();
      await api("POST", `/api/threads/${room.threadId}/respond`, { requestHandle: await openCard(), action: "allow" });
    } else if (wait === "setup") {
      await expect.poll(() => existsSync(at("engine-open.waiting")), { timeout: 20_000 }).toBe(true);
      await deleteChat();
      writeFileSync(at("engine-open"), "");
    } else {
      await expect.poll(() => work().length, { timeout: 20_000 }).toBe(1);
      expect(work()[0]!.text).toContain(marker(tag));
      const threadId = `handoff-${request()!.id}`;
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId });
      await expect.poll(() => request()?.state, { timeout: 20_000 }).not.toBe("running");
      await idle(worker.id, { id: room.id, threadId });
      await deleteChat();
      const again = await fetch(`${fixture.info.url}/api/groups/${room.id}/requests/${request()!.id}/retry`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
      expect([again.status, await again.json()]).toEqual(deleted ? [409, { error: "not_allowed", reason: "That conversation is gone." }] : [200, expect.anything()]);
    }
    const before = wait === "retry" ? 1 : 0;
    if (!deleted) {
      await expect.poll(() => work().length, { timeout: 20_000 }).toBe(before + 1);
      expect(work().at(-1)!.text).toContain(marker(tag));
      return;
    }
    if (wait !== "retry") await expect.poll(() => request()?.state, { timeout: 20_000 }).toBe("cancelled");
    await idle(worker.id, { id: room.id, threadId: `handoff-${request()!.id}` });
    expect(work().length).toBe(before);
  } finally {
    db.close();
    writeFileSync(at("engine-open"), ""); rmSync(at(`keep-queue-${tag}`), { force: true }); rmSync(keepWork, { force: true });
  }
}, 90_000);

// A hand-off that was itself handed on: the line it was made from is in the chat of the bot in the middle. The delete comes while its Retry waits
// for the engine's set-up.
it.each([["active", true], ["paused", true], ["off", true], ["off", false]] as const)("a handed-on hand-off run again while its engine sets up, memory %s, chat deleted: %s", async (mode, deleted) => {
  const tag = `nest${mode}${deleted ? "gone" : "stays"}`, at = (name: string) => join(fixture.info.dataDir, name);
  const author = await bot(`Author${tag}`), asker = await bot(`Asker${tag}`), middle = await bot(`Middle${tag}`), worker = await bot(`Worker${tag}`);
  const gone = (await api<{ task: { threadId: string } }>("POST", `/api/bots/${author.id}/tasks`, {})).task.threadId;
  await api("POST", `/api/bots/${author.id}/messages`, { threadId: gone, text: `FIXTURE teach ${tag} Name an orchard` });
  await promptSeen(`teach-${tag}`);
  await idle(author.id);
  const room = (await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: `Project ${tag}`, memberIds: [author.id, asker.id, middle.id, worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: author.id } }, channelProject: { goal: "Orchard sign" } })).group;
  await saidIn(author, room, tag);
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  const requests = () => db.prepare("SELECT id,state FROM room_requests WHERE from_bot_id=? AND to_bot_id=? ORDER BY rowid").all(middle.id, worker.id) as Array<{ id: string; state: string }>;
  const work = () => reads().filter(row => row.tag === `work-${tag}` && row.botId === worker.id);
  const keepWork = at(`keep-work-${tag}-${worker.id}`);
  writeFileSync(at(`nest-${tag}`), worker.id); writeFileSync(keepWork, "");
  try {
    await api("POST", `/api/groups/${room.id}/messages`, { text: `@${asker.name} FIXTURE queue ${tag} ${middle.id} Ask for the orchard sign` });
    await expect.poll(() => work().length, { timeout: 20_000, message: "setup: handed on" }).toBe(1).catch(error => { console.log("READS", JSON.stringify(reads().filter(row => row.tag.endsWith(tag)))); throw error; });
    expect(work()[0]!.text).toContain(marker(tag));
    const threadId = `handoff-${requests()[0]!.id}`;
    await api("POST", `/api/groups/${room.id}/interrupt`, { threadId });
    await expect.poll(() => requests()[0]!.state, { timeout: 20_000 }).not.toBe("running");
    await idle(worker.id, { id: room.id, threadId });
    await api("POST", "/api/memory/action", { action: "configure", mode });
    rmSync(at("engine-open")); rmSync(at("engine-open.waiting"), { force: true });
    await api("POST", `/api/groups/${room.id}/requests/${requests()[0]!.id}/retry`, {});
    await expect.poll(() => existsSync(at("engine-open.waiting")), { timeout: 20_000 }).toBe(true);
    await api("DELETE", `/api/bots/${author.id}/tasks/${deleted ? gone : author.threadId}`);
    writeFileSync(at("engine-open"), "");
    if (deleted) await expect.poll(() => work().length > 1 || !["queued", "running"].includes(requests()[1]!.state), { timeout: 20_000 }).toBe(true);
    else await expect.poll(() => work().length, { timeout: 20_000 }).toBe(2);
    expect(work().slice(1).map(row => row.text.includes(marker(tag))), "what the worker was given").toEqual(deleted ? [] : [true]);
    if (deleted) expect(requests()[1]!.state).toBe("cancelled");
  } finally {
    db.close();
    writeFileSync(at("engine-open"), ""); rmSync(keepWork, { force: true });
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  }
}, 90_000);

// The bot read the words before the delete and hands them on after it, with memory on, paused or off.
it.each([["active", true], ["paused", true], ["off", true], ["off", false]] as const)("a hand-off sent after the delete by a turn that read the chat's words before it, memory %s, chat deleted: %s", async (mode, deleted) => {
  const tag = `late${mode}${deleted ? "gone" : "stays"}`, at = (name: string) => join(fixture.info.dataDir, name);
  const author = await bot(`Author${tag}`), asker = await bot(`Asker${tag}`), worker = await bot(`Worker${tag}`);
  const gone = (await api<{ task: { threadId: string } }>("POST", `/api/bots/${author.id}/tasks`, {})).task.threadId;
  await api("POST", `/api/bots/${author.id}/messages`, { threadId: gone, text: `FIXTURE teach ${tag} Name an orchard` });
  await promptSeen(`teach-${tag}`);
  await idle(author.id);
  const room = (await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: `Late ${tag}`, memberIds: [author.id, asker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: author.id } } })).group;
  await saidIn(author, room, tag);
  await api("POST", "/api/memory/action", { action: "configure", mode });
  writeFileSync(at(`ask-${tag}`), "");
  try {
    await api("POST", `/api/groups/${room.id}/messages`, { text: `@${asker.name} FIXTURE queue ${tag} ${worker.id} Ask for the orchard sign` });
    await expect.poll(() => existsSync(at(`read-${tag}`)) && readFileSync(at(`read-${tag}`), "utf8"), { timeout: 20_000 }).toBe("words");
    await api("DELETE", `/api/bots/${author.id}/tasks/${deleted ? gone : author.threadId}`);
    rmSync(at(`ask-${tag}`));
    await promptSeen(`queue-${tag}`);
    expect(reads().find(row => row.tag === `queue-${tag}`)?.queued?.status).toBe(200);
    if (!deleted) { await promptSeen(`work-${tag}`); expect(reads().find(row => row.tag === `work-${tag}`)!.text).toContain(marker(tag)); return; }
    const db = new DatabaseSync(at("messages.db"), { readOnly: true });
    try { await expect.poll(() => db.prepare("SELECT count(*) AS n FROM pending_delegations WHERE source_thread_id=?").get(room.threadId)?.n, { timeout: 20_000 }).toBe(0); } finally { db.close(); }
    await idle(worker.id);
    expect(reads().filter(row => row.text.includes(marker(tag)) && row.tag === `work-${tag}`)).toEqual([]);
  } finally { rmSync(at(`ask-${tag}`), { force: true }); await api("POST", "/api/memory/action", { action: "configure", mode: "active" }); }
}, 90_000);
