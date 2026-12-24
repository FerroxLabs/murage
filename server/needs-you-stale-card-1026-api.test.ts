// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// q1026-auditui (MAIN r280 item 4): a card that stopped at a restart waits in Needs you until the owner skips or cancels it. Once the
// message it was made from is forgotten, both answers are refused (project-routes.ts, FORGOTTEN_CARD_TEXT), so it must leave Needs you.
// Booted server, real routes, the owner's real Forget. The stopped card is what an older version left (1.0.26 starts no card).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
let cardsMade = 0;
const write = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.prepare(sql).run(...args); } finally { db.close(); } };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("a stopped card whose source message was forgotten leaves Needs you; the other stopped card stays and can be cancelled", async () => {
  const marker = "Ask about the quillmarsh order";
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "Lead", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: "needs-you-stale", purpose: "Plan the fair", mode: "chat", members: [lead], leadBotId: lead });
  expect(made.status, "setup: project").toBe(200);
  const { id: groupId, threadId } = made.body.group as { id: string; threadId: string };
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status, "setup: memory on").toBe(200);
  expect((await api("POST", `/api/groups/${groupId}/messages`, { threadId, text: marker, sendId: "needs-you-stale-source" })).status, "setup: message").toBe(202);
  let sourceId: string | undefined;
  await expect.poll(async () => {
    sourceId = (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body?.messages?.find((line: any) => line.role === "user" && line.text === marker)?.id;
    return Boolean(sourceId);
  }, { timeout: 15_000 }).toBe(true);

  const stopped = async (title: string, sources: string[]) => {
    const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: `stopped-card-${++cardsMade}`, title })).body.card as { id: string };
    write("UPDATE project_work_items SET state='waiting', waiting_on=?, source_message_ids=? WHERE id=?", JSON.stringify({ kind: "restart" }), JSON.stringify(sources), card.id);
    return card.id;
  };
  const cited = await stopped(marker, [sourceId!]), kept = await stopped("Book the hall", []);
  const needsYou = async () => {
    const inbox = (await api("GET", "/api/inbox?view=decisions")).body;
    const row = inbox.projects.find((entry: any) => entry.groupId === groupId);
    return { cards: (row?.deadWaitCards ?? []).map((card: any) => card.cardId).sort(), count: row?.count ?? 0, badge: inbox.decisions,
      strip: (await api("GET", `/api/groups/${groupId}/project`)).body.strip.needsYou, words: JSON.stringify(row ?? null).includes("quillmarsh") };
  };
  const before = await needsYou();
  expect(before.cards, "setup: both stopped cards wait on the owner").toEqual([cited, kept].sort());

  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${threadId}:${sourceId}` })).status, "setup: forget").toBe(200);
  const revision = async (id: string) => (await api("GET", `/api/groups/${groupId}/board`)).body.cards.find((card: any) => card.id === id)?.revision;
  const cancel = async (id: string) => (await api("PATCH", `/api/groups/${groupId}/board/cards/${id}`, { expectedRevision: await revision(id), action: "cancel" })).status;
  expect(await cancel(cited), "setup: the forgotten card refuses the owner's answer").toBe(409);
  expect(await needsYou()).toEqual({ cards: [kept], count: 1, badge: before.badge - 1, strip: 1, words: false });
  expect(await cancel(kept)).toBe(200);
  expect(await needsYou()).toEqual({ cards: [], count: 0, badge: before.badge - 2, strip: 0, words: false });
}, 90_000);
