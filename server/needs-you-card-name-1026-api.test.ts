// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// q1026-auditui (MAIN r280 item 4): two project cards that stopped at a restart must be told apart in Needs you by number and title, and a
// title the owner forgot must never be sent there. Booted server, real routes, the owner's real Forget. The stopped cards are what an
// older version left (1.0.26 starts no card). The page side is ProjectInboxRows.inbox.dom.test.ts.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { FORGET_OWED_KEY } from "./memory/forgotten-phrases.ts";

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

it("Needs you names each stopped card by number and title, and never by a forgotten title", async () => {
  const marker = "Ask about the quillmarsh order";
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "Lead", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: "needs-you-names", purpose: "Plan the fair", mode: "chat", members: [lead], leadBotId: lead });
  expect(made.status, "setup: project").toBe(200);
  const { id: groupId, threadId } = made.body.group as { id: string; threadId: string };
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status, "setup: memory on").toBe(200);
  expect((await api("POST", `/api/groups/${groupId}/messages`, { threadId, text: marker, sendId: "needs-you-names-source" })).status, "setup: message").toBe(202);
  let sourceId: string | undefined;
  await expect.poll(async () => {
    sourceId = (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body?.messages?.find((line: any) => line.role === "user" && line.text === marker)?.id;
    return Boolean(sourceId);
  }, { timeout: 15_000 }).toBe(true);
  const stopped = async (title: string, sources: string[]) => {
    const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: `stopped-card-${++cardsMade}`, title })).body.card as { id: string; number: number };
    write("UPDATE project_work_items SET state='waiting', waiting_on=?, source_message_ids=? WHERE id=?", JSON.stringify({ kind: "restart" }), JSON.stringify(sources), card.id);
    return card;
  };
  const hall = await stopped("Book the hall", []), print = await stopped("Print the posters", []), cited = await stopped(marker, [sourceId!]);
  const row = async () => (await api("GET", "/api/inbox?view=decisions")).body.projects.find((entry: any) => entry.groupId === groupId);
  const names = async () => Object.fromEntries(((await row())?.deadWaitCards ?? []).map((card: any) => [card.cardId, { number: card.number, title: card.title }]));
  expect(await names()).toEqual({
    [hall.id]: { number: hall.number, title: "Book the hall" }, [print.id]: { number: print.number, title: "Print the posters" }, [cited.id]: { number: cited.number, title: marker },
  });
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${threadId}:${sourceId}` })).status, "setup: forget").toBe(200);
  expect(JSON.stringify(await row())).not.toContain("quillmarsh");
  // a Forget does not mark every card that repeats its words (a bot's own Forget of words marks none): cards from before it show their numbers
  // alone, and a card made after it shows its title
  await new Promise((resolve) => setTimeout(resolve, 5));
  const later = await stopped("Order the chairs", []);
  expect(await names()).toEqual({ [hall.id]: { number: hall.number, title: "" }, [print.id]: { number: print.number, title: "" }, [later.id]: { number: later.number, title: "Order the chairs" } });
  // while a Forget is still being worked off (its owed row, forgotten-phrases.ts FORGET_OWED_KEY), no title at all
  const owed = `${FORGET_OWED_KEY}${JSON.stringify([lead, "0".repeat(64)])}`;
  write("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,3,0,0)", owed);
  expect((await names())[later.id]).toEqual({ number: later.number, title: "" });
  // the Forget is worked off: the titles it did not reach come back, and only those
  write("DELETE FROM transcript_index_state WHERE name=?", owed);
  expect(await names()).toEqual({ [hall.id]: { number: hall.number, title: "" }, [print.id]: { number: print.number, title: "" }, [later.id]: { number: later.number, title: "Order the chairs" } });
  // a card whose creation time is no number shows its number alone
  write("UPDATE project_work_items SET created_at='unreadable' WHERE id=?", later.id);
  expect((await names())[later.id]).toEqual({ number: later.number, title: "" });
}, 90_000);
