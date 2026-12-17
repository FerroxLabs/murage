// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

type Turn = {
  pid: number;
  promptWallMs: number;
  claimDepth: number | null;
  prompt: unknown;
  mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } };
};

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, {
    method, signal: AbortSignal.timeout(20_000), headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
async function signIn() {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  await signIn();
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: true } })).status).toBe(200);
  await fixture.restart();
  await signIn();
}, 120_000);
afterAll(async () => { await fixture?.close(); });

function findTurn(matches: (env: Record<string, string>) => boolean, after = 0): Turn | undefined {
  const log = fixture.fixtureDumpLogPath;
  return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n")
    .map(line => withTurnSecrets(JSON.parse(line) as Turn))
    .findLast(turn => turn.promptWallMs > after && matches(turn.mcpConfig?.mcpServers.agents?.env ?? {})) : undefined;
}
async function waitForTurn(matches: (env: Record<string, string>) => boolean, after = 0): Promise<Turn> {
  await expect.poll(() => Boolean(findTurn(matches, after)), { timeout: 20_000 }).toBe(true);
  return findTurn(matches, after)!;
}
const turnOn = (threadId: string, after = 0) => waitForTurn(env => env.MURAGE_THREAD_ID === threadId, after);
function send(turn: Turn, toBotId: string, message: string) {
  const env = turn.mcpConfig.mcpServers.agents!.env;
  return api("POST", "/api/internal/delegate-bot", {
    fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId, message,
  }, { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN });
}
async function handoff(turn: Turn, toBotId: string, message: string) {
  const accepted = await send(turn, toBotId, message);
  expect(accepted).toMatchObject({ status: 200, body: { queued: true, taskId: expect.any(String) } });
  return "handoff-" + String(accepted.body.taskId);
}
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");

async function project(label: string) {
  const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  const members: string[] = [];
  for (const role of ["Lead", "First", "Second", "Other"]) {
    const created = await api("POST", "/api/bots", { name: role + " " + label, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    const id = created.body.bot.id;
    expect((await api("PATCH", "/api/bots/" + id, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    members.push(id);
  }
  const made = await api("POST", "/api/groups", { name: label, memberIds: members, setup: {
    bulletin: "", defaultResponder: { kind: "member", botId: members[0] },
  }, channelProject: { goal: label } });
  expect(made.status).toBe(201);
  const { id, threadId } = made.body.group as { id: string; threadId: string };
  const path = "/api/groups/" + id;
  expect((await api("POST", path + "/messages", { text: "Start " + label })).status).toBe(202);
  return { path, threadId, members, root: await turnOn(threadId) };
}
const refused = (error: string) => ({ status: 409, body: { error } });
const cycle = refused("That bot is already part of this chain of hand-offs, so I can't hand the work back to it.");
const exhausted = refused("This task has already handed off as many times as it can. Tell the owner, and finish what you can without another hand-off.");
const unavailable = refused("I can't hand work on from here. Tell the owner and ask them to start the task again.");

it("W-PROJECT-ANCESTRY: a nested worker can hand off once, but cannot repeat an ancestor or extend the chain", async () => {
  const { path, members: [lead, first, second, other], root } = await project("Ancestry");
  try {
    const firstThread = await handoff(root, first, "First work");
    finish(root);
    const worker = await turnOn(firstThread);
    expect.soft(await send(worker, lead, "Repeat the lead")).toEqual(cycle);
    const secondThread = await handoff(worker, second, "Allowed second hop");
    finish(worker);
    const nested = await turnOn(secondThread);
    expect.soft(await send(nested, first, "Repeat the first worker")).toEqual(cycle);
    expect.soft(await send(nested, other, "Third delegated hop")).toEqual(
      refused("This chain of hand-offs is as long as it can get. Finish this work yourself instead of handing it on."),
    );
    // The verification CLI probes the live ask route with the mounted turn credential.
    expect(nested.claimDepth).toBe(2);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it("W-PROJECT-ANCESTRY: siblings and a result wake share the original root's spent allowance", async () => {
  const { path, threadId, members: [, first, second, other], root } = await project("Shared allowance");
  try {
    const firstThread = await handoff(root, first, "Spend from first worker");
    const secondThread = await handoff(root, second, "Try from sibling");
    for (let i = 0; i < 14; i++) await handoff(root, first, "Root work " + i);
    finish(root);
    const worker = await turnOn(firstThread);
    const sibling = await turnOn(secondThread);
    for (let i = 0; i < 16; i++) await handoff(worker, other, "Nested work " + i);
    expect.soft(await send(sibling, other, "One over the shared root allowance")).toEqual(exhausted);
    finish(worker);
    const wake = await turnOn(threadId, root.promptWallMs);
    expect(await send(wake, other, "One over the allowance after the result came back")).toEqual(exhausted);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it.each(["parent", "allowance"])("W-PROJECT-ANCESTRY: a missing %s cannot create a fresh allowance", async (missing) => {
  const { path, threadId: rootThread, members: [, first, second], root } = await project("Missing " + missing);
  try {
    expect((await api("POST", path + "/project/control/pause", {})).status).toBe(200);
    const threadId = await handoff(root, first, "Work before ancestry loss");
    finish(root);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 10_000 });
    try {
      const row = db.prepare("SELECT state FROM room_requests WHERE target_thread_id=?");
      await expect.poll(() => row.get(threadId)?.state, { timeout: 10_000 }).toBe("queued");
      if (missing === "parent") {
        expect(db.prepare("UPDATE room_requests SET parent_id=? WHERE target_thread_id=?").run("missing-parent", threadId).changes).toBe(1);
      }
    } finally { db.close(); }
    if (missing === "allowance") {
      await fixture.stop();
      unlinkSync(join(fixture.info.dataDir, "coordination-roots.json"));
      await fixture.restart();
      await signIn();
    }
    expect((await api("POST", path + "/project/control/resume", {})).status).toBe(200);
    const worker = await turnOn(threadId);
    if (missing === "parent") {
      expect.soft(await send(worker, second, "Must fail closed")).toEqual(unavailable);
    }
    finish(worker);
    const wake = await turnOn(rootThread, root.promptWallMs);
    expect(await send(wake, second, "Must not reopen the root allowance")).toEqual(unavailable);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it("W-PROJECT-ANCESTRY: a default desk result wakes the lead with the original spent allowance", async () => {
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } })).status).toBe(200);
  await fixture.restart();
  await signIn();
  const { path, threadId, members: [, first, second], root } = await project("Desk allowance");
  try {
    for (let i = 0; i < 16; i++) await handoff(root, first, "Desk work " + i);
    finish(root);
    const worker = await waitForTurn(env => env.MURAGE_BOT_ID === first);
    expect(worker.mcpConfig.mcpServers.agents!.env.MURAGE_THREAD_ID).not.toMatch(/^handoff-/);
    for (let i = 0; i < 16; i++) await handoff(worker, second, "Work from the desk " + i);
    finish(worker);
    const wake = await turnOn(threadId, root.promptWallMs);
    expect(await send(wake, second, "One over the allowance after the desk result")).toEqual(exhausted);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

async function deskMode() {
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } })).status).toBe(200);
  await fixture.restart();
  await signIn();
}
function requests(sql: string, ...args: string[]) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 10_000 });
  try { return db.prepare(sql).all(...args) as Record<string, string | null>[]; } finally { db.close(); }
}
/** The result wake of the desk ask from `from` to `to`. */
const deskResultWake = (from: string, to: string) => requests(`SELECT w.state, w.outcome_note AS note, w.to_bot_id AS bot, w.target_thread_id AS thread
  FROM room_requests w JOIN room_requests a ON w.parent_id = a.id WHERE w.verb = 'wake' AND a.verb = 'ask'
  AND a.admission_key LIKE 'project-desk-delegation:%' AND a.from_bot_id = ? AND a.to_bot_id = ?`, from, to)[0];
async function eventually<T>(read: () => T | undefined, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end && read() === undefined;) await new Promise(r => setTimeout(r, 100));
  return read();
}
async function settled(from: string, to: string) {
  for (const end = Date.now() + 30_000; Date.now() < end && [undefined, "queued"].includes(deskResultWake(from, to)?.state ?? undefined);) await new Promise(r => setTimeout(r, 100));
  return deskResultWake(from, to) ?? {};
}
/** A to B to C on desks: B's turn ends before C's result comes back. */
async function nestedDesks(label: string) {
  await deskMode();
  const made = await project(label);
  const [, first, second] = made.members;
  await handoff(made.root, first, "Ask the second worker");
  finish(made.root);
  const worker = await waitForTurn(env => env.MURAGE_BOT_ID === first);
  const desk = worker.mcpConfig.mcpServers.agents!.env.MURAGE_THREAD_ID;
  await handoff(worker, second, "Nested desk work");
  finish(worker);
  const nested = await waitForTurn(env => env.MURAGE_BOT_ID === second);
  return { ...made, worker, desk, nested, nestedDesk: nested.mcpConfig.mcpServers.agents!.env.MURAGE_THREAD_ID };
}

it("W-PROJECT-DESK-RETURN: a nested default desk result wakes the first worker's desk and returns up the chain", async () => {
  const { path, threadId, root, members: [lead, first, second, other], worker, desk, nested } = await nestedDesks("Desk return");
  try {
    const leadReturn = await turnOn(threadId, root.promptWallMs);
    expect(leadReturn.mcpConfig.mcpServers.agents!.env.MURAGE_BOT_ID).toBe(lead);
    finish(leadReturn);
    finish(nested);
    expect(await settled(first, second)).toMatchObject({ bot: first, thread: desk, state: "running" });
    const resumed = await waitForTurn(env => env.MURAGE_BOT_ID === first && env.MURAGE_THREAD_ID === desk, worker.promptWallMs);
    expect(JSON.stringify(resumed.prompt)).toContain("Second Desk return");
    expect(JSON.stringify(resumed.prompt)).toContain("Fixture turn finished.");
    expect.soft(await send(resumed, lead, "Back to the lead")).toEqual(cycle);
    finish(resumed);
    await expect.poll(() => deskResultWake(first, second)?.state, { timeout: 20_000 }).toBe("done");
    const answer = await eventually(() => findTurn(env => env.MURAGE_THREAD_ID === threadId, resumed.promptWallMs));
    expect(answer?.mcpConfig.mcpServers.agents!.env.MURAGE_BOT_ID).toBe(lead);
    expect(JSON.stringify(answer!.prompt)).toContain("First Desk return");
    expect(JSON.stringify(answer!.prompt)).toContain("Fixture turn finished.");
    expect(await send(answer!, other, "Onward from the finished answer")).toMatchObject({ status: 200 });
    const roots = JSON.parse(readFileSync(join(fixture.info.dataDir, "coordination-roots.json"), "utf8")).roots as { paths: string[][] }[];
    expect(roots.find(item => item.paths.some(hop => hop.join() === [lead, other].join()))?.paths).toContainEqual([lead, first]);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 120_000);

it("W-PROJECT-DESK-RETURN: a desk result addressed to an unrelated desk is not started there", async () => {
  const { path, members: [, first, second], nested, nestedDesk } = await nestedDesks("Unrelated desk");
  try {
    expect(requests(`UPDATE room_requests SET return_thread_id = ? WHERE verb = 'ask' AND from_bot_id = ? AND to_bot_id = ?
      AND admission_key LIKE 'project-desk-delegation:%' RETURNING id`, nestedDesk, first, second)).toHaveLength(1);
    finish(nested);
    expect(await settled(first, second)).toMatchObject({ bot: first, thread: nestedDesk, state: "cancelled", note: "the room is gone" });
    expect(findTurn(env => env.MURAGE_BOT_ID === first && env.MURAGE_THREAD_ID === nestedDesk)).toBeUndefined();
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 120_000);
