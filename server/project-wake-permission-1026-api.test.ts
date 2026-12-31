// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
async function authenticate() {
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
async function api(method: string, route: string, body?: unknown) {
  const response = await fetch(fixture.info.url + route, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
function rows(sql: string, ...args: string[]) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { dumpLog: true, instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN="1";
    process.env.FAKE_CLAUDE_MENTION_MARKER="Count the blue boxes";
    process.env.FAKE_CLAUDE_MENTION_REPLY="Three blue boxes. __fixture_permission_tool__";
    process.env.FAKE_CLAUDE_HOLD_MARKER="Three blue boxes.";
    process.env.FAKE_CLAUDE_HOLD_GATE=process.env.MURAGE_DATA_DIR+"/release-command";
    process.env.FAKE_CLAUDE_HOLD_SEEN=process.env.MURAGE_DATA_DIR+"/ready-command";
    process.env.FAKE_CLAUDE_PERM_ANY_LINE='1';
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT=JSON.stringify({command:'printf "sample inventory"' });
  ` });
  await authenticate();
}, 60_000);
afterAll(async () => { await fixture?.close(); });

async function bot(name: string) {
  const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return made.body.bot as { id: string; threadId: string };
}

it.each(["bound", "nonmember", "wrong-root", "lowered", "plain-room"] as const)("W-P10A: %s continuation of a desktop owner's project turn after a failed ask", async (mode) => {
  const asker = await bot("Asking bot"), peer = await bot("Answering bot");
  expect((await raiseLevel(api, asker.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const made = mode === "plain-room"
    ? await api("POST", "/api/groups", { name: "Review the stock", memberIds: [asker.id, peer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: asker.id } } })
    : await api("POST", "/api/projects", { clientId: `wake-project-${mode}`, purpose: "Review the sample inventory", mode: "chat", members: [asker.id, mode === "nonmember" ? (await bot("Team member")).id : peer.id], leadBotId: asker.id });
  expect(made.status).toBe(mode === "plain-room" ? 201 : 200);
  const groupId = made.body.group.id as string, threadId = made.body.group.threadId as string;
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "__fixture_permission_tool__ Review the inventory", threadId, responderId: asker.id, sendId: "bound-wake-owner" });
  expect(sent.status).toBe(202);
  const original = () => rows("SELECT * FROM room_requests WHERE group_id=? AND verb='room_turn' AND to_bot_id=?", groupId, asker.id)[0];
  await expect.poll(() => original()?.state, { timeout: 20_000 }).toBe("done");
  const parent = original();
  expect(parent).toMatchObject({ origin: "desktop", from_kind: "owner", target_thread_id: threadId, root_thread_id: threadId, not_owner_audience: 0 });
  expect(parent.source_message_id).toBeTruthy();
  if (mode === "lowered") {
    expect((await api("PATCH", `/api/bots/${asker.id}`, { autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  }
  const prior = new Set(rows("SELECT id FROM approval_records WHERE thread_id=?", threadId).map(row => row.id));

  // A crash left a result for the still-waiting room turn. Keep the authentic source message and request.
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now();
  const wakeId = `fixture-result-wake-${mode}`, askId = `fixture-failed-ask-${mode}`;
  try {
    db.prepare("UPDATE room_requests SET state='waiting_bot',finished_at=NULL,result_message_id=NULL WHERE id=?").run(parent.id);
    db.prepare(`INSERT INTO room_requests(id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,target_thread_id,
      audience_fingerprint,not_owner_audience,unattended,admission_key,priority,state,created_at,finished_at,return_thread_id,execution_audience)
      VALUES(?,?,?,?,'ask','bot',?,?,'desktop',?,?,'owner',0,0,?,'work','failed',?,?,?,?)`)
      .run(askId, parent.root_id, parent.id, groupId, asker.id, peer.id, threadId, peer.threadId, `fixture-peer-ask-${mode}`, at - 2, at - 1, threadId,
        JSON.stringify({ v: 1, kind: "home", human: "owner", rootRequestId: parent.root_id,
          admission: mode === "nonmember" ? { kind: "owner-no-limits-admitted", level: "no-limits", admittedAt: at - 2,
            principal: { personId: "workspace-owner", bindingId: "local", revision: 1 }, requestId: askId,
            fromBotId: asker.id, sourceThreadId: threadId, toBotId: peer.id } : undefined }));
    db.prepare(`INSERT INTO room_requests(id,root_id,parent_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,
      audience_fingerprint,not_owner_audience,unattended,admission_key,priority,state,created_at,execution_audience,payload_text)
      VALUES(?,?,?,?,'wake','murage',?,'desktop',?,?,'owner',0,0,?,'coordinator','queued',?,?,?)`)
      .run(wakeId, mode === "wrong-root" ? "unrelated-fixture-root" : parent.root_id, parent.id, groupId, asker.id, threadId, threadId, `wake:${parent.id}`, at, parent.execution_audience,
        JSON.stringify([{ requestId: askId, botId: peer.id, state: "failed" }]));
  } finally { db.close(); }
  await fixture.restart();
  await authenticate();

  const wake = () => rows("SELECT state,dispatched_at FROM room_requests WHERE id=?", wakeId)[0];
  const cards = () => rows("SELECT id, actor_via FROM approval_records WHERE thread_id=? AND bot_id=?", threadId, asker.id).filter(row => !prior.has(row.id));
  await expect.poll(() => wake()?.dispatched_at, { timeout: 20_000 }).toBeTruthy();
  await expect.poll(() => wake()?.state === "done" || cards().length > 0, { timeout: 20_000 }).toBe(true);
  const thread = await api("GET", `/api/threads/${threadId}/messages?limit=100`);
  const answer = (thread.body.messages as any[]).findLast(line => line.requestId === wakeId && line.role === "bot" && line.kind === "text");
  expect({ state: wake().state, cards: cards().map(row => row.actor_via), command: answer?.text }).toEqual(mode === "bound" || mode === "nonmember" || mode === "plain-room" // at No limits only a wipe asks, in an ordinary room as in a project (ROOMBROWSERASK-1028)
    ? { state: "done", cards: [], command: "permission: allowed" }
    : { state: "waiting_owner", cards: [mode === "lowered" ? "murage" : "other-human"], command: undefined });
  if (mode === "wrong-root" || mode === "lowered") await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 90_000);

it.each(["private", "desk", "ask", "onward", "shared", "changed", "outside", "mid-turn"] as const)("project return %s checks the lead's next command", async mode => {
  async function member(name: string) {
    const { id } = await bot(name);
    expect((await raiseLevel(api, id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    return id;
  }
  // With memory active a sharing change can retire the turn before its command reaches the permission decision.
  if (mode === "mid-turn") expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  const gate = join(fixture.info.dataDir, "release-command");
  const ready = join(fixture.info.dataDir, "ready-command");
  if (mode === "mid-turn" || mode === "ask") {
    if (existsSync(ready)) unlinkSync(ready);
    if (existsSync(gate)) unlinkSync(gate);
  } else writeFileSync(gate, "go");
  const lead = await member("Stock lead"), worker = await member("Stock counter"), peer = await member("Stock reviewer");
  if (mode === "desk") expect((await api("PATCH", "/api/bots/" + lead, { approvePeerComms: true, alwaysAllow: ["delegate_bot:" + worker] })).status).toBe(200);
  if (mode === "shared") expect((await api("PATCH", "/api/bots/" + peer + "/sharing", { mode: "all" })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: "stock-" + mode, purpose: "Check the stock", mode: "chat", members: mode === "ask" ? [lead, peer] : [lead, worker, peer], leadBotId: lead });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  const path = "/api/groups/" + id;
  try {
    if (mode === "outside") {
      const sent = await fetch(fixture.info.url + path + "/messages", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "__fixture_permission_tool__ Count the stock", threadId, responderId: lead, sendId: crypto.randomUUID() }) });
      expect(sent.status).toBe(202);
      await expect.poll(() => rows("SELECT actor_via FROM approval_records WHERE thread_id=?", threadId), { timeout: 20_000 })
        .toEqual([{ actor_via: "other-human" }]);
      return;
    }
    expect((await api("POST", path + "/messages", { text: "__fixture_hold_authority__ Check the stock", threadId, responderId: lead, sendId: crypto.randomUUID() })).status).toBe(202);
    async function send(fromThreadId: string, fromBotId: string, toBotId: string, message: string) {
      const current = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1)
        .map(line => withTurnSecrets(JSON.parse(line))).findLast(turn => turn.mcpConfig?.mcpServers.agents?.env.MURAGE_THREAD_ID === fromThreadId) : undefined;
      await expect.poll(() => !!current(), { timeout: 20_000 }).toBe(true);
      const turn = current(), env = turn.mcpConfig.mcpServers.agents.env;
      const sent = await fetch(fixture.info.url + (mode === "ask" ? "/api/internal/ask-bot" : "/api/internal/delegate-bot"), { method: "POST",
        headers: { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId, fromThreadId, toBotId, message }) });
      expect(sent.status).toBe(200);
      const { taskId, timeout } = await sent.json() as { taskId: string; timeout?: boolean };
      if (mode === "ask") expect(timeout).toBe(true);
      if (mode === "changed") expect((await api("PATCH", "/api/bots/" + worker + "/sharing", { mode: "all" })).status).toBe(200);
      writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
      return taskId;
    }
    const source = mode === "onward" ? "handoff-" + await send(threadId, lead, worker, "__fixture_hold_authority__ Check the boxes") : threadId;
    const asker = mode === "onward" ? worker : lead, target = mode === "onward" ? peer : worker;
    const taskId = await send(source, asker, target, mode === "ask" ? "Count the blue boxes. Three blue boxes." : "Count the blue boxes");
    const parent = mode === "ask" ? rows("SELECT parent_id FROM room_requests WHERE id=?", taskId)[0].parent_id as string : taskId;
    if (mode === "ask") {
      await expect.poll(() => rows("SELECT state FROM room_requests WHERE id=?", parent)[0]?.state, { timeout: 20_000 }).toBe("waiting_bot");
      writeFileSync(gate, "go");
    }
    const wake = () => rows("SELECT id,state FROM room_requests WHERE parent_id=? AND verb='wake' AND to_bot_id=?", parent, asker)[0];
    if (mode === "mid-turn") {
      await expect.poll(() => existsSync(ready), { timeout: 20_000 }).toBe(true);
      expect(wake()?.state).toBe("running");
      expect((await api("PATCH", "/api/bots/" + worker + "/sharing", { mode: "all" })).status).toBe(200);
      writeFileSync(gate, "go");
    }
    const cards = () => rows("SELECT actor_via FROM approval_records WHERE thread_id=? AND bot_id=?", source, asker);
    await expect.poll(() => wake()?.state === "done" || wake()?.state === "failed" || (wake()?.state === "waiting_owner" && cards().length > 0), { timeout: 20_000 }).toBe(true);
    const task = rows("SELECT verb,from_bot_id,to_bot_id,state FROM room_requests WHERE id=?", taskId)[0];
    expect(task).toMatchObject({ verb: mode === "desk" || mode === "ask" ? "ask" : "room_turn", from_bot_id: asker, to_bot_id: target, state: "done" });
    const answer = (await api("GET", "/api/threads/" + source + "/messages?limit=100")).body.messages
      .find((line: any) => line.requestId === wake().id && line.role === "bot" && line.kind === "text");
    expect({ state: wake().state, cards: cards().map(row => row.actor_via), command: answer?.text }).toEqual(mode === "private" || mode === "desk" || mode === "ask" || mode === "onward"
      ? { state: "done", cards: [], command: "permission: allowed" }
      : { state: "waiting_owner", cards: [mode === "mid-turn" ? "murage" : "other-human"], command: undefined });
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it.each(["private", "specialist", "lead"] as const)("project return with an inline answer from a bot outside the project (%s) checks the lead's next command", async mode => {
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  const gate = join(fixture.info.dataDir, "release-command"), ready = join(fixture.info.dataDir, "ready-command");
  for (const file of [gate, ready]) if (existsSync(file)) unlinkSync(file);
  const ids: string[] = [];
  for (const name of ["Stock lead", "Stock counter", "Stock archive"]) {
    const { id } = await bot(name);
    expect((await raiseLevel(api, id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    ids.push(id);
  }
  const [lead, worker, helper] = ids as [string, string, string];
  const made = await api("POST", "/api/projects", { clientId: "stock-inline-" + mode, purpose: "Check the stock", mode: "chat", members: [lead, worker], leadBotId: lead });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  const path = "/api/groups/" + id;
  const current = async (thread: string) => {
    const find = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1)
      .map(line => withTurnSecrets(JSON.parse(line))).findLast(turn => turn.mcpConfig?.mcpServers.agents?.env.MURAGE_THREAD_ID === thread) : undefined;
    await expect.poll(() => !!find(), { timeout: 20_000 }).toBe(true);
    return find();
  };
  const finish = async (thread: string, ending = "finish") => writeFileSync(join(fixture.fixtureFinishGateDir, String((await current(thread)).pid)), ending);
  const send = async (verb: "ask" | "delegate", fromThreadId: string, fromBotId: string, toBotId: string, message: string) => {
    const env = (await current(fromThreadId)).mcpConfig.mcpServers.agents.env;
    const sent = await fetch(fixture.info.url + `/api/internal/${verb}-bot`, { method: "POST",
      headers: { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId, fromThreadId, toBotId, message }) });
    const body = await sent.json() as { taskId?: string; text?: string };
    expect(sent.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const inline = (from: string, to: string) => rows("SELECT state,outcome_note FROM room_requests WHERE group_id=? AND verb='ask' AND from_bot_id=? AND to_bot_id=?", id, from, to)[0];
  try {
    expect((await api("POST", path + "/messages", { text: "__fixture_hold_authority__ Check the stock", threadId, responderId: lead, sendId: crypto.randomUUID() })).status).toBe(202);
    if (mode === "lead") expect((await send("ask", threadId, lead, helper, "Check the old list")).text).toBeTruthy();
    const { taskId } = await send("delegate", threadId, lead, worker, "__fixture_hold_authority__ Check the boxes");
    await finish(threadId);
    const workThread = "handoff-" + taskId;
    if (mode !== "lead") expect((await send("ask", workThread, worker, helper, "Check the old list")).text).toBeTruthy();
    await expect.poll(() => inline(mode === "lead" ? lead : worker, helper), { timeout: 20_000 }).toMatchObject({ state: "done", outcome_note: "delivered" });
    await finish(workThread, "reply:Three blue boxes. __fixture_permission_tool__");
    const wake = () => rows("SELECT id,state FROM room_requests WHERE parent_id=? AND verb='wake' AND to_bot_id=?", taskId!, lead)[0];
    // The lead has resumed on the specialist's result alone and has not used a command yet.
    await expect.poll(() => existsSync(ready), { timeout: 20_000 }).toBe(true);
    expect(wake()?.state).toBe("running");
    if (mode !== "private") expect((await api("PATCH", "/api/bots/" + helper + "/sharing", { mode: "all" })).status).toBe(200);
    writeFileSync(gate, "go");
    const cards = () => rows("SELECT actor_via FROM approval_records WHERE thread_id=? AND bot_id=?", threadId, lead);
    await expect.poll(() => wake()?.state === "done" || wake()?.state === "failed" || (wake()?.state === "waiting_owner" && cards().length > 0), { timeout: 20_000 }).toBe(true);
    const line = (await api("GET", "/api/threads/" + threadId + "/messages?limit=100")).body.messages
      .find((row: any) => row.requestId === wake().id && row.role === "bot" && row.kind === "text");
    expect({ state: wake().state, cards: cards().map(row => row.actor_via), command: line?.text }).toEqual(mode === "private"
      ? { state: "done", cards: [], command: "permission: allowed" }
      : { state: "waiting_owner", cards: ["murage"], command: undefined });
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);
