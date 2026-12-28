// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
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
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_PERM_ANY_LINE='1';
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT=JSON.stringify({command:'printf "sample inventory"' });
  ` });
  await authenticate();
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it.each(["bound", "wrong-root", "lowered", "plain-room"] as const)("W-P10A: %s continuation of a desktop owner's project turn after a failed ask", async (mode) => {
  const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  async function bot(name: string) {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(made.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return made.body.bot as { id: string; threadId: string };
  }
  const asker = await bot("Asking bot"), peer = await bot("Answering bot");
  expect((await raiseLevel(api, asker.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const made = mode === "plain-room"
    ? await api("POST", "/api/groups", { name: "Review the stock", memberIds: [asker.id, peer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: asker.id } } })
    : await api("POST", "/api/projects", { clientId: `wake-project-${mode}`, purpose: "Review the sample inventory", mode: "chat", members: [asker.id, peer.id], leadBotId: asker.id });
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
        JSON.stringify({ v: 1, kind: "home", human: "owner", rootRequestId: parent.root_id }));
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
  expect({ state: wake().state, cards: cards().map(row => row.actor_via), command: answer?.text }).toEqual(mode === "bound" || mode === "plain-room" // at No limits only a wipe asks, in an ordinary room as in a project (ROOMBROWSERASK-1028)
    ? { state: "done", cards: [], command: "permission: allowed" }
    : { state: "waiting_owner", cards: [mode === "lowered" ? "murage" : "other-human"], command: undefined });
  if (mode === "wrong-root" || mode === "lowered") await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 90_000);
