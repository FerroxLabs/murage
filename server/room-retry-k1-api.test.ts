// H75 (1.0.26): two Retry presses on a failed room row give exactly ONE stored message, through the production room send
// route (POST /api/groups/:id/messages, the route sendGroup posts to) on a booted server: its K1 send key (room_requests.send_id).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { api, desktopApi, home } from "./testing/index-harness.ts";
import * as ids from "../src/lib/send-id.ts";

// Before H75 a fresh ID was minted on each press.
const { roomRetrySendId = ids.newSendId } = ids;

const TEXT = "Retry me on a weak link";
async function pressTwice(name: string, sendIds: [string, string]) {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const created = await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  const room = created.body.group;
  try {
    for (const sendId of sendIds) {
      const sent = await desktopApi("POST", `/api/groups/${room.id}/messages`, { text: TEXT, sendId, threadId: room.threadId, mode: "chat", responderId: bot.id });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    }
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    let requests: number;
    try { requests = (db.prepare("SELECT COUNT(*) AS n FROM room_requests WHERE root_thread_id=? AND verb='owner_send'").get(room.threadId) as { n: number }).n; } finally { db.close(); }
    const lines = (await desktopApi("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    return { requests, stored: lines.filter((m) => m.role === "user" && m.text === TEXT).length };
  } finally {
    await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    await desktopApi("DELETE", `/api/groups/${room.id}`);
    await api("POST", `/api/bots/${bot.id}/interrupt`);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
  }
}

it("pressing Retry twice on one failed room row stores one message and one request", async () => {
  const row = "0b9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10";
  expect(await pressTwice("retry-room", [roomRetrySendId(row), roomRetrySendId(row)])).toEqual({ requests: 1, stored: 1 });
}, 60_000);

it("control: two presses with fresh ids (the old handler) store two messages, so the check above can fail", async () => {
  // the second is queued behind the first turn, so only its request row (not yet a transcript line) shows it
  expect((await pressTwice("retry-room-control", ["fresh-press-one-aaaaaaaa", "fresh-press-two-bbbbbbbb"])).requests).toBe(2);
}, 60_000);

describe("room Retry send id", () => {
  it("is stable per row, distinct across rows, and fits the server's key (16 to 80 of A-Za-z0-9_-)", () => {
    const a = "0b9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10";
    expect(roomRetrySendId(a)).toBe(roomRetrySendId(a));
    expect(roomRetrySendId(a)).not.toBe(roomRetrySendId("1c9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10"));
    expect(roomRetrySendId(a)).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
    expect(roomRetrySendId("x")).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
  });
});
