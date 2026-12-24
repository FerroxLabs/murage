// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN-REVOKE-SIMPLE-1026 P1 on the production route (ASTRA :18109 on c86488704d; owners: route + witness = q1026-l5revokewalk,
// design = q1026-revokesimple, rulings = MAIN). TARGETS row "forget / hide a line": the owner hides one of their own lines through
// POST /api/memory/action (the Memory screen's door, the route every line forget/hide reaches); from the response on, that line and the rest
// of its chat after it read withheld to every bot reader class, while another chat's reply still reads shown (NOT PROMISED, S1 :273).
// revocation-matrix.test.ts commits the revoke directly and only counts the point mark; this file drives the route on a started server.
// Verdicts are read from the server's own file with the production reader (deny-read.ts denyLookup): the content reader (audience null,
// owner's flag honoured) and the bot door reader (bot-read.ts doorReader: ownFlag false, stored marks only).
// Synthetic fixture text only; loopback server, no network or credentials.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { denyLookup } from "./memory/deny-read.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const store = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); db.exec("PRAGMA busy_timeout=5000");
  try { return work(db); } finally { db.close(); }
};
const idle = async () => !(await call("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

/** A bot with one finished turn in its own chat: its owner line and its reply line. */
async function botWithTurn(name: string, text: string) {
  const model = (await call("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const bot = (await call("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
  const rows = store(db => db.prepare("SELECT id, role FROM messages WHERE thread_id=? ORDER BY at, id").all(bot.threadId) as Array<{ id: string; role: string }>);
  const owner = rows.find(row => row.role === "user")!, reply = rows.filter(row => row.role === "bot").pop()!;
  expect(owner).toBeTruthy(); expect(reply).toBeTruthy();
  return { bot, owner: owner.id, reply: reply.id };
}
const READERS = { content: { audience: null }, door: { audience: null, ownFlag: false } } as const;
const verdict = (reader: keyof typeof READERS, threadId: string, messageId: string, author: "owner" | "generated") =>
  store(db => denyLookup(db, { threadId, lines: [{ messageId, author }] }, READERS[reader]).get(messageId)!.state);

it("W-P1-HTTP the owner hides their own line on the Memory screen's route: that line and its chat's later reply read withheld to every bot reader; another chat's reply stays shown", async () => {
  const a = await botWithTurn("Finch", "My locker code is 4417.");
  const b = await botWithTurn("Wren", "The plant on my desk is a fern.");
  for (const reader of ["content", "door"] as const) {
    expect(verdict(reader, a.bot.threadId, a.owner, "owner"), `${reader}: the owner line before the hide`).toBe("shown");
    expect(verdict(reader, a.bot.threadId, a.reply, "generated"), `${reader}: its chat's reply before the hide`).toBe("shown");
  }
  expect((await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${a.bot.threadId}:${a.owner}` })).status).toBe(200);
  for (const reader of ["content", "door"] as const) {
    // P1 target: the hidden line itself, from the response on (the owner line's verdict the matrix test could not read through commitRevoke)
    expect(verdict(reader, a.bot.threadId, a.owner, "owner"), `${reader}: P1 the hidden owner line`).toBe("withheld");
    // P1 range: the rest of that chat from the hidden line on
    expect(verdict(reader, a.bot.threadId, a.reply, "generated"), `${reader}: P1 its chat's later reply`).toBe("withheld");
    // NOT PROMISED / no spill (S1 :273): another chat's reply is not touched and never reads "checking"
    expect(verdict(reader, b.bot.threadId, b.reply, "generated"), `${reader}: another chat's reply`).toBe("shown");
  }
}, 240000);
