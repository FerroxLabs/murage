// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A project hand-off that fails keeps its unfinished badge and briefs the lead.
// Booted server, real routes, held engine turns ended by the test.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { openSse } from "./testing/sse.ts";

type Turn = { pid: number; prompt: unknown; systemPrompt: unknown; promptWallMs: number; mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } } };
type Task = { threadId: string; projectStatus?: string; projectUnfinished?: boolean };
let fixture: VerificationServer, desktop: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(20_000), headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const findTurn = (threadId: string, after: number): Turn | undefined => existsSync(fixture.fixtureDumpLogPath)
  ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trimEnd().split("\n").map((line) => withTurnSecrets(JSON.parse(line) as Turn))
    .findLast((turn) => turn.promptWallMs > after && turn.mcpConfig?.mcpServers.agents?.env.MURAGE_THREAD_ID === threadId) : undefined;
async function turnOn(threadId: string, after = 0): Promise<Turn> {
  await expect.poll(() => Boolean(findTurn(threadId, after)), { timeout: 20_000 }).toBe(true);
  return findTurn(threadId, after)!;
}
const end = (turn: Turn, how: "finish" | "failed") => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), how);
const row = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 15_000 }); try { return db.prepare(sql).get(...args) as any; } finally { db.close(); } };
const requestState = (threadId: string) => row("SELECT state FROM room_requests WHERE target_thread_id=? AND from_kind='bot' AND verb='room_turn'", threadId)?.state;
const wakes = (groupId: string) => row("SELECT count(*) AS n FROM room_requests WHERE group_id=? AND verb='wake'", groupId).n;

/** The lead hands one piece of work to a member; the member's turn is running on the hand-off's own thread when this returns. */
async function handedOver(label: string) {
  const model = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const members: string[] = [];
  for (const role of ["Lead", "Member"]) {
    const id = (await api("POST", "/api/bots", { name: `${role} ${label}`, modelSelection: { instanceId: "verification", model } })).body.bot.id;
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    members.push(id);
  }
  const made = await api("POST", "/api/groups", { name: label, memberIds: members, setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0] } }, channelProject: { goal: label } });
  expect(made.status).toBe(201);
  const { id, threadId: main } = made.body.group as { id: string; threadId: string };
  expect((await api("POST", `/api/groups/${id}/messages`, { text: `Start ${label}` })).status).toBe(202);
  const lead = await turnOn(main), env = lead.mcpConfig.mcpServers.agents!.env;
  const accepted = await api("POST", "/api/internal/delegate-bot", { fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId: members[1], message: `Write the ${label} part` },
    { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
  expect(accepted).toMatchObject({ status: 200, body: { queued: true, taskId: expect.any(String) } });
  end(lead, "finish");
  const thread = `handoff-${accepted.body.taskId}`;
  const status = async () => { const task = ((await api("GET", `/api/groups/${id}/tasks/${thread}`)).body.task ?? {}) as Task; return [task.projectStatus, task.projectUnfinished ?? false]; };
  return { id, main, thread, worker: await turnOn(thread), status };
}

it("W-UNFINISHED: a hand-off whose turn failed says so on its thread, live and on reload, and briefs the lead; the owner's next message there clears it", async () => {
  const { id, main, thread, worker, status } = await handedOver("Poster");
  const stream = await openSse(`${fixture.info.url}/api/events`, desktop);
  try {
    expect(await status(), "while the member works").toEqual(["working", false]);
    end(worker, "failed");
    await expect.poll(() => requestState(thread), { timeout: 20_000 }).toBe("failed");
    await expect.poll(async () => (await status())[0], { timeout: 20_000 }).toBe("idle");
    expect(await status(), "the thread says its work did not finish").toEqual(["idle", true]);
    // the open page gets no reload: the last room frame it was sent has to say the same
    await expect.poll(() => { const task = stream.frames.filter((frame) => frame?.kind === "group" && frame.group?.id === id).at(-1)?.group.tasks?.find((entry: Task) => entry.threadId === thread); return [task?.projectStatus, task?.projectUnfinished ?? false]; },
      { timeout: 5_000 }).toEqual(["idle", true]);
    expect(wakes(id), "the failed hand-off briefs the lead once").toBe(1);
    const wake = await turnOn(main, worker.promptWallMs);
    const input = JSON.stringify([wake.prompt, wake.systemPrompt]);
    expect(input).toContain("Member Poster");
    expect(input).toContain("Write the Poster part");
    expect(input).toContain("could not finish");
    end(wake, "finish");

    expect((await api("POST", `/api/groups/${id}/messages`, { text: "Carry on", threadId: thread })).status).toBe(202);
    const next = await turnOn(thread, worker.promptWallMs);
    expect(await status(), "the owner's message carries the work on").toEqual(["working", false]);
    end(next, "finish");
    await expect.poll(status, { timeout: 20_000 }).toEqual(["idle", false]);
  } finally { stream.close(); await api("POST", `/api/groups/${id}/project/control/stop`, {}); }
}, 90_000);

it.each(["finished", "stopped"] as const)("W-UNFINISHED: a hand-off that %s stays a plain idle thread", async (how) => {
  const { id, thread, worker, status } = await handedOver(how === "finished" ? "Menu" : "Banner");
  try {
    if (how === "finished") end(worker, "finish");
    else expect((await api("POST", `/api/groups/${id}/interrupt`, { threadId: thread })).status).toBe(200);
    await expect.poll(() => ["done", "failed", "cancelled"].includes(requestState(thread)), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await status())[0], { timeout: 20_000 }).toBe("idle");
    expect(await status()).toEqual(["idle", false]);
  } finally { await api("POST", `/api/groups/${id}/project/control/stop`, {}); }
}, 90_000);
