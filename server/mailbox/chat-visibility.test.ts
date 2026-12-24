// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

let server: VerificationServer;
let desktop: Record<string, string>;
let threadId: string;
let botId: string;
const proof = "c".repeat(64);
const phone = { "x-murage-companion": "1", "x-murage-companion-token": proof, "x-murage-door-token": proof };
const text = "The delivery arrives on Thursday.";
// A row the phone may read: since q1026-h122-transcript (MAIN-RULING :27965, transcript-page.ts senderWithheld) a reader is not shown
// rows sent from another context, so the phone's leg reads the line the phone itself sent; the desktop (no viewer) reads every row.
const phoneText = "The phone asks for a Friday slot.";
const request = (path: string, body?: unknown, headers = desktop) => fetch(new URL(path, server.info.url), {
  headers: { "content-type": "application/json", ...headers },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, {
    env: { MURAGE_COMPANION_TOKEN: proof },
    instrumentationSource: `
      const { StatementSync } = await import("node:sqlite");
      const { appendFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      for (const method of ["get", "all", "iterate", "run"]) {
        const original = StatementSync.prototype[method];
        StatementSync.prototype[method] = function (...args) {
          const result = original.apply(this, args);
          if (/\\bmailbox_(sealed_|accounts|messages)/i.test(this.sourceSQL))
            appendFileSync(join(process.env.MURAGE_DATA_DIR, "chat-sql"), "mailbox\\n");
          else if (/\\bFROM messages\\b/i.test(this.sourceSQL))
            appendFileSync(join(process.env.MURAGE_DATA_DIR, "chat-sql"), "messages\\n");
          return result;
        };
      }`,
  });
  const { secret } = await (await request("/api/desktop-secret")).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const { instances } = await (await request("/api/instances")).json() as { instances: Array<{ instanceId: string; models: { options: { id: string }[] } }> };
  const model = instances.find(x => x.instanceId === "verification")!.models.options[0].id;
  const { bot } = await (await request("/api/bots", { name: "Delivery", modelSelection: { instanceId: "verification", model } })).json() as { bot: { id: string; threadId: string } };
  threadId = bot.threadId;
  botId = bot.id;
  expect((await request(`/api/bots/${bot.id}/messages`, { threadId, text })).status).toBe(202);
}, 60000);

afterAll(async () => { await server?.close(); });

it("X1 boots with the four empty compatibility tables and no local mailbox store", () => {
  using db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  for (const table of ["threads", "rows", "media", "media_cursor"]) {
    expect(db.prepare(`SELECT count(*) AS n FROM mailbox_sealed_${table}`).get()?.n).toBe(0);
  }
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('mailbox_accounts','mailbox_messages')").all()).toEqual([]);
});

it.each(["read", "media"])("has no separate desktop mailbox %s surface", async route => {
  const response = await request(`/api/mailbox/sealed/${route}`, { threadId, ids: ["first"], name: `${randomUUID()}.png` });
  expect(response.status).toBe(404);
});

it("serves the same chat to the computer and phone without consulting mailbox storage", async () => {
  expect((await request(`/api/bots/${botId}/messages`, { threadId, text: phoneText }, phone)).status).toBe(202);
  await expect.poll(async () => (await request(`/api/threads/${threadId}/messages`, undefined, phone)).text(), { timeout: 30000 }).toContain(phoneText);
  const trace = join(server.info.dataDir, "chat-sql");
  writeFileSync(trace, "");
  const pages: Record<string, string> = {};
  for (const [surface, headers] of [["desktop", desktop], ["phone", phone]] as const) {
    const response = await request(`/api/threads/${threadId}/messages`, undefined, headers);
    expect(response.status).toBe(200);
    pages[surface] = await response.text();
    expect(pages[surface]).toContain(phoneText);
  }
  expect(pages.desktop).toContain(text);
  const sql = readFileSync(trace, "utf8");
  expect(sql).toContain("messages");
  expect(sql).not.toContain("mailbox");
});
