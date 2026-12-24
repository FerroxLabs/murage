// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H97 (owner words, 1.0.26): Send again of a refused room chip runs by the one Send again rule (send-store.ts resendOrigin). The owner's
// press carries the chip's owner standing only when the chip had it: a chip an unproven caller sent stays unproven when the owner presses
// Send again on the desktop, and the chip the owner sent from the desktop still runs as the owner's. Real server, real room send route
// (POST /api/groups/:id/messages with the chip's sendId + resend + a fresh actionId, what the Composer sends for a refused chip).
// Fixture: a REAL refused room chip (sent to a pinned member while the lead works; the member is hidden, the lead's turn ends, the
// dispatcher refuses it), as owner-room-resend-retire-1025-api.test.ts makes one. The lead works again at the press, so the Send again
// waits as a room request; the witness reads that request's stored origin (room_requests.origin), the standing it is queued with.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const wait = { timeout: 20_000, interval: 100 };
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, text };
};
const sql = <T,>(query: string, ...args: string[]): T[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
};
// the stored room requests of a room, as the room dispatcher reads them
const requests = (groupId: string, text: string): { verb: string; origin: string }[] => {
  for (const name of readdirSync(fixture.info.dataDir).filter(file => file.endsWith(".db"))) {
    const db = new DatabaseSync(join(fixture.info.dataDir, name), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_requests'").get()) continue;
      return db.prepare("SELECT verb, origin FROM room_requests WHERE group_id=? AND payload_text=? ORDER BY rowid").all(groupId, text) as any[];
    } finally { db.close(); }
  }
  return [];
};
/** The pid of the hanging engine turn whose prompt holds `needle` (the newest turn's dump). */
const held = (needle: string): number | undefined => {
  const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
  if (!existsSync(dumpFile)) return undefined;
  const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
  return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
};
const bot = async (name: string, model: string) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model } });
  expect(created.status, created.text).toBe(201);
  const id = created.body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return id;
};
const holdRoom = async (roomId: string, words: string) => {
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: words })).status).toBe(202);
  await expect.poll(() => held(words), wait).toEqual(expect.any(Number));
};
/** A real refused room chip sent by `sender`, and the lead working again so the Send again waits as a room request. */
const refusedChip = async (tag: string, text: string, sendId: string, sender: Record<string, string>) => {
  const model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options[0].id;
  const lead = await bot(`Lead ${tag}`, model);
  const pinned = await bot(`Pinned ${tag}`, model);
  const made = await api("POST", "/api/groups", { name: `Resend words ${tag}`, memberIds: [lead, pinned], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } });
  expect(made.status, made.text).toBe(201);
  const room = made.body.group as { id: string; threadId: string };
  await holdRoom(room.id, `lead holds ${tag}`);
  const first = await api("POST", `/api/groups/${room.id}/messages`, { text, sendId, responderId: pinned }, sender);
  expect({ status: first.status, queued: first.body?.queued }, first.text).toEqual({ status: 202, queued: true });
  expect((await api("PATCH", `/api/bots/${pinned}`, { hidden: true })).status).toBe(200);
  process.kill(held(`lead holds ${tag}`)!, "SIGKILL"); // the lead's turn ends; the dispatcher refuses the send to the hidden member
  await expect.poll(() => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", sendId).map(row => row.status), wait).toEqual(["refused"]);
  expect((await api("PATCH", `/api/bots/${pinned}`, { hidden: false })).status).toBe(200);
  await holdRoom(room.id, `lead holds again ${tag}`);
  return { room, pinned };
};
/** The owner presses Send again on the desktop; the origin the waiting room request runs with. */
const pressSendAgain = async (room: { id: string }, pinned: string, text: string, sendId: string, actionId: string) => {
  const before = requests(room.id, text).length;
  const again = await api("POST", `/api/groups/${room.id}/messages`, { text, sendId, responderId: pinned, resend: true, actionId });
  expect({ status: again.status, queued: again.body?.queued }, again.text).toEqual({ status: 202, queued: true });
  let rows: { verb: string; origin: string }[] = [];
  await expect.poll(() => (rows = requests(room.id, text)).length, wait).toBe(before + 1);
  return rows[rows.length - 1]!;
};

describe.skipIf(process.platform === "win32")("H97 Send again of a refused room chip runs by the one Send again rule", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      cfg.features={...(cfg.features??{}),roomsQueue:true};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("the owner's Send again of a chip an unproven caller sent stays unproven", async () => {
    const text = "Unproven caller words the room refused", sendId = "ownerwords_resend_unproven_1";
    const { room, pinned } = await refusedChip("u", text, sendId, {});
    // setup: the refused chip is the unproven caller's, as sent
    expect(sql<{ origin: string }>("SELECT origin FROM owner_sends WHERE send_id=?", sendId).map(row => row.origin)).toEqual(["unproven"]);
    const request = await pressSendAgain(room, pinned, text, sendId, "ownerwords-resend-press-u");
    expect(request.verb).toBe("owner_send");
    expect(request.origin, "the owner's Send again re-ran an unproven caller's words as the owner's").toBe("unproven");
  }, 120_000);

  it("control: the owner's Send again of the owner's own desktop chip still runs as the owner's", async () => {
    const text = "Owner desktop words the room refused", sendId = "ownerwords_resend_owner_1";
    const { room, pinned } = await refusedChip("d", text, sendId, desktop);
    expect(sql<{ origin: string }>("SELECT origin FROM owner_sends WHERE send_id=?", sendId).map(row => row.origin)).toEqual(["desktop"]);
    const request = await pressSendAgain(room, pinned, text, sendId, "ownerwords-resend-press-d");
    expect(request.origin, "the owner's own chip lost its owner standing on Send again").toBe("desktop");
  }, 120_000);
});
