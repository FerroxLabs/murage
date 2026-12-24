// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 projects D5 (W5-SA): a Send again of a chip refused BEFORE the thread was marked Done reopens it while the resend waits in the
// fallback queue. The resend keeps the chip's typed time as created_at (send-store.ts resendAction), so only its admission time
// (updated_at, send-store.ts waitingSince) is newer than the Done mark. Everything runs through the real routes on a booted server:
// the refusal is made by the fallback drain (index.ts drainQueuedChannelSends -> startGroupTurn throws for a pinned member who is hidden).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const taskOf = async (groupId: string, threadId: string) => (await api("GET", "/api/bots")).body.groups.find((group: any) => group.id === groupId).tasks.find((task: any) => task.threadId === threadId);
const isDone = async (groupId: string, threadId: string) => (await taskOf(groupId, threadId)).doneAt !== undefined;
beforeAll(async () => {
  // an engine whose reply waits for a gate file, so the room can be held working and freed on cue
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.gate={driver:'claudeAgent',displayName:'Gate fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_REPLY_GATE:path.join(process.env.MURAGE_DATA_DIR,'reply-gate'),FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("W5-SA a Send again of a chip refused before Done, waiting in the fallback queue, reopens the Done thread", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  const dataDir = fixture.info.dataDir, gate = join(dataDir, "reply-gate"), dumpFile = join(dataDir, "fake-claude-dump.json");
  const instances = (await api("GET", "/api/instances")).body.instances;
  const modelOf = (id: string) => instances.find((i: any) => i.instanceId === id).models.options[0].id;
  const lead = await api("POST", "/api/bots", { name: "Gatelead", modelSelection: { instanceId: "gate", model: modelOf("gate") } }); expect(lead.status).toBe(201);
  const pinned = await api("POST", "/api/bots", { name: "Pinned", modelSelection: { instanceId: "verification", model: modelOf("verification") } }); expect(pinned.status).toBe(201);
  const leadId = lead.body.bot.id as string, pinnedId = pinned.body.bot.id as string;
  for (const id of [leadId, pinnedId]) await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: "resend-1026", purpose: "Resend", mode: "chat", members: [leadId, pinnedId], leadBotId: leadId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Resent piece" })).body.task.threadId as string;
  const holdRoom = async (n: number) => {
    const words = `redirect holds the room SA${n}`;
    expect((await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: `redirect-1026-SA${n}`, text: words, threadId })).status).toBe(200);
    await expect.poll(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").includes(words), { timeout: 20000 }).toBe(true);
  };
  const statusOf = (sendId: string) => {
    const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=?").get(threadId, sendId) as { status: string } | undefined)?.status; } finally { db.close(); }
  };
  // 1. the owner's words, pinned to a member, wait behind the lead's working turn; the member is hidden, then the room frees:
  //    the fallback drain cannot start them (index.ts startGroupTurn: pinned responder not active) and they become a refused chip
  await holdRoom(1);
  const send = { text: "pinned words to send again", threadId, sendId: "resend-sa-1026-0001", responderId: pinnedId };
  const queued = await api("POST", `/api/groups/${groupId}/messages`, send);
  expect({ status: queued.status, queued: queued.body.queued }).toEqual({ status: 202, queued: true });
  expect((await api("PATCH", `/api/bots/${pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate, "");
  await expect.poll(() => statusOf(send.sendId), { timeout: 20000 }).toBe("refused");
  rmSync(gate, { force: true });
  // 2. the thread is marked Done after the refusal (the room may still be finishing the lead's turn: Done waits for it)
  let marked = 0;
  for (let i = 0; i < 100 && marked !== 200; i++) { marked = (await api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { done: true })).status; if (marked !== 200) await new Promise((r) => setTimeout(r, 100)); }
  // 3. the room is held again, the member is back, and the owner presses Send again on the chip: the resend waits in the fallback queue
  expect((await api("PATCH", `/api/bots/${pinnedId}`, { hidden: false })).status).toBe(200);
  await holdRoom(2);
  const doneWhileHeld = await isDone(groupId, threadId);
  const resent = await api("POST", `/api/groups/${groupId}/messages`, { ...send, resend: true, actionId: "resend-sa-1026-press1" });
  try {
    expect({ marked, doneWhileHeld, resent: resent.status, queued: resent.body.queued, doneAfterResend: await isDone(groupId, threadId) })
      .toEqual({ marked: 200, doneWhileHeld: true, resent: 202, queued: true, doneAfterResend: false });
  } finally { writeFileSync(gate, ""); }
}, 90000);
