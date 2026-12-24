// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H-OWNERWORDS2 (7) (owner words, 1.0.26): Retry on a room request runs by the one Send again rule (send-store.ts resendOrigin): the owner's
// press carries the original's owner standing only when the original had it. An owner_send queued from an unproven caller stays unproven
// when the owner presses Retry on the desktop; its words are never re-run as the owner's. Real server, real room send and retry routes.
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const gates = mkdtempSync(join(tmpdir(), "owner-words-room-retry-"));
const gate = join(gates, "open"), seen = join(gates, "seen");
const MARK = "HOLDROOMRETRYFIXTURE";
const wait = { timeout: 30_000, interval: 200 };
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, text };
};
// the stored request rows, as the room dispatcher reads them
const requests = (): { id: string; verb: string; state: string; origin: string; payload_text: string | null }[] => {
  for (const name of readdirSync(fixture.info.dataDir).filter(file => file.endsWith(".db"))) {
    const db = new DatabaseSync(join(fixture.info.dataDir, name), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_requests'").get()) continue;
      return db.prepare("SELECT id, verb, state, origin, payload_text FROM room_requests ORDER BY rowid").all() as any[];
    } finally { db.close(); }
  }
  return [];
};
const seenCount = () => existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n").filter(Boolean).length : 0;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_HOLD_MARKER: MARK, FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: seen } as any });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 120_000);
afterAll(async () => { writeFileSync(gate, ""); await fixture?.close(); rmSync(gates, { recursive: true, force: true }); });

/** A room send from `sender` that waits behind the owner's held turn, runs, and is retried by the owner on the desktop. */
const queuedThenRetried = async (tag: string, sender: Record<string, string>) => {
  rmSync(gate, { force: true }); rmSync(seen, { force: true });
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: `Room retry words ${tag}`, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string };
  const made = await api("POST", "/api/groups", { name: `Room retry words room ${tag}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, made.text).toBeLessThan(300);
  const room = made.body.group as { id: string; threadId: string };
  // the owner's turn holds the room busy, so the next send waits as a queued owner_send request
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `${MARK} owner turn ${tag}`, sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id })).status).toBe(202);
  await expect.poll(seenCount, wait).toBeGreaterThan(0);
  const words = `Room words to retry ${tag}`;
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: words, sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id }, sender)).status).toBe(202);
  let queued: ReturnType<typeof requests>[number] | undefined;
  await expect.poll(() => (queued = requests().find(row => row.payload_text === words)), wait).toBeTruthy();
  writeFileSync(gate, "");
  await expect.poll(() => requests().find(row => row.id === queued!.id)?.state, wait).toMatch(/^(done|failed|cancelled|refused|stopped)$/);

  const retried = await api("POST", `/api/groups/${room.id}/requests/${queued!.id}/retry`, {});
  expect(retried.status, retried.text).toBe(200);
  const again = requests().find(row => row.id === retried.body.request.id);
  expect(again?.payload_text).toBe(words);
  return { queued: queued!, again };
};

it("Retry by the owner of a room request an unproven caller queued: the retried request stays unproven", async () => {
  const { queued, again } = await queuedThenRetried("u", {});
  // setup: the queued request is the unproven caller's, as sent
  expect([queued.verb, queued.origin]).toEqual(["owner_send", "unproven"]);
  expect(again?.origin, "the owner's Retry re-ran an unproven caller's words as the owner's").toBe("unproven");
}, 120_000);

it("control: Retry by the owner of the owner's own desktop room send still runs as the owner's", async () => {
  const { queued, again } = await queuedThenRetried("d", desktop);
  expect([queued.verb, queued.origin]).toEqual(["owner_send", "desktop"]);
  expect(again?.origin, "the owner's own room send lost its owner standing on Retry").toBe("desktop");
}, 120_000);
