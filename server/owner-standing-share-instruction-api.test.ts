// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H-OWNERWORDS2 (8) (owner standing, 1.0.26): a bot's excerpt the owner shares into a room (room-shares.ts, copyOf) is posted as the owner's
// line, but its words are the bot's. It never becomes the instruction a browser navigation and its checker run on. Real server, real share
// routes (POST /api/groups/:id/room-shares, POST /api/room-shares/:id/share), the real Claude driver over the fake CLI; the only
// instrumentation exposes the server's own ownerInstruction reader (server/testing/owner-instruction-reader.ts).
//
// Needs a POSIX host (the fake CLI is a shebang script).
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { launchMemoryVerificationServer } from "./testing/memory-verification-fixture.ts";
import { OWNER_INSTRUCTION_READER } from "./testing/owner-instruction-reader.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const NOTE = "The kettle shop is at https://bot-named.test/kettle and opens at nine.";
const SAY = [["delta", NOTE.slice(0, 10)], ["delta", NOTE.slice(10)], ["text", NOTE]];
const SCRIPT = JSON.stringify([SAY, SAY, SAY, SAY]);

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed, text };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
const isIdle = async (botId: string) => (await api("GET", "/api/bots")).body?.bots?.find((b: any) => b.id === botId)?.busy === false;
const instruction = async (threadId: string) => (await api("GET", `/api/fixture/owner-instruction?thread=${threadId}`)).body?.instruction ?? null;
const wait = { timeout: 90_000, interval: 300 };

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  const instance = { driver: "claudeAgent", displayName: "Claude fixture share", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: SCRIPT } };
  fixture = await launchMemoryVerificationServer({ MURAGE_TEST_DOOR_TOKEN: process.env.MURAGE_TEST_DOOR_TOKEN }, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.share=${JSON.stringify(instance)};
    fs.writeFileSync(file,JSON.stringify(cfg));
    ${OWNER_INSTRUCTION_READER}
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("the owner shares a bot's excerpt into a room: the room has no owner instruction from the bot's words", async () => {
  const created = await api("POST", "/api/bots", { name: "Fixture share words bot", modelSelection: { instanceId: "share", model: "claude-sonnet-5" } });
  expect(created.status, created.text).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Where is the kettle shop?" });
  expect(sent.status, sent.text).toBe(202);
  await expect.poll(async () => (await transcript(bot.threadId)).some(m => m.role === "bot" && m.text === NOTE) && await isIdle(bot.id), wait).toBe(true);
  const made = await api("POST", "/api/groups", { name: "Share words room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, made.text).toBeLessThan(300);
  const room = made.body.group as { id: string; threadId: string };

  const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
  expect([asked.status, typeof asked.body?.shareId], asked.text).toEqual([200, "string"]);
  const card = await api("GET", `/api/room-shares/${asked.body.shareId}`);
  const botExcerpt = ((card.body?.share?.excerpts ?? []) as Array<{ messageId: string; text: string }>).filter(e => e.text.includes("bot-named.test"));
  expect(botExcerpt.length, card.text).toBe(1);
  const shared = await api("POST", `/api/room-shares/${asked.body.shareId}/share`, { nonce: card.body.share.nonce, digest: card.body.share.digest, keep: botExcerpt.map(e => e.messageId) });
  expect([shared.status, shared.body?.status], shared.text).toEqual([200, "shared"]);
  // setup: the shared line is in the room as the owner's line carrying the bot's words
  const line = (await transcript(room.threadId)).find(m => m.role === "user" && String(m.text).includes("bot-named.test"));
  expect(line?.copyOf?.messageIds, JSON.stringify(line)).toEqual([botExcerpt[0]!.messageId]);
  expect(await instruction(room.threadId), "a shared bot excerpt became the owner's browser instruction").toBeNull();
  // control: the reader is live in this room; the owner's own typed line after the share is the instruction
  const owner = "Open https://owner-named.test/kettle for me";
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: owner, sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id })).status).toBe(202);
  let ownerLine: any;
  await expect.poll(async () => (ownerLine = (await transcript(room.threadId)).find(m => m.role === "user" && m.text === owner)), wait).toBeTruthy();
  expect((await instruction(room.threadId))?.id, "the owner's own room line is not the instruction").toBe(ownerLine.id);
  await expect.poll(() => isIdle(bot.id), wait).toBe(true);
}, 240_000);
