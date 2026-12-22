// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openSqlite } from "../sqlite-open.ts";
import type { Message } from "../store.ts";
import * as windows from "./chat-windows.ts";

const line: Message = { id: "flower", role: "user", kind: "text", text: "silverorchid", at: 1 };

it("owner recall flags exclude marked rows from eligibility", () => {
  expect(windows.eligible(line)).toBe(true);
  expect(windows.eligible({ ...line, withheldFromBots: false })).toBe(true);
  expect(windows.eligible({ ...line, withheldFromBots: "checking" })).toBe(true);
  expect(windows.eligible({ ...line, withheldFromBots: true })).toBe(false);
  expect(windows.eligible({ ...line, withheldFromBots: "forgotten" })).toBe(false);
});

it.each([true, "forgotten"] as const)("owner recall flags reject stale windows at hydration (%s)", async withheldFromBots => {
  const core = openSqlite(":memory:"), messages = openSqlite(":memory:");
  try {
    messages.exec("CREATE TABLE messages(thread_id TEXT, seq INTEGER, json TEXT)");
    messages.prepare("INSERT INTO messages VALUES('chat',1,?)").run(JSON.stringify(line));
    windows.setChatWindowHost({ core: () => core, messages: () => messages, placeOf: () => "place", excluded: () => false, shown: () => true });
    windows.chatRowCommitted("chat", 1, true);
    const search = () => windows.searchWindows(line.text!, ["place"], 1, "reader");
    await expect.poll(search).toMatchObject([{ text: "Owner: silverorchid" }]);
    messages.prepare("UPDATE messages SET json=?").run(JSON.stringify({ ...line, withheldFromBots }));
    expect(search()).toEqual([]);
  } finally { windows.setChatWindowHost(null); messages.close(); core.close(); }
});

it.each([true, "forgotten"] as const)("a visible neighbour stays searchable while a flagged window is refreshed (%s)", withheldFromBots => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "recall-flags-")), path = join(dir, "core.db");
  const core = openSqlite(path), reader = openSqlite(path), messages = openSqlite(":memory:");
  const neighbour: Message = { ...line, id: "fern", text: "copperfern" };
  const shown = vi.fn(() => true);
  let sendWaiting = false, activeCore = core;
  try {
    core.exec("PRAGMA journal_mode=WAL");
    messages.exec("CREATE TABLE messages(thread_id TEXT, seq INTEGER, json TEXT)");
    const insert = messages.prepare("INSERT INTO messages VALUES('chat',?,?)");
    windows.setChatWindowHost({ core: () => activeCore, messages: () => messages, placeOf: () => "place", excluded: () => false, shown, sendWaiting: () => sendWaiting });
    insert.run(1, JSON.stringify(line));
    windows.chatRowCommitted("chat", 1, true);
    insert.run(2, JSON.stringify(neighbour));
    windows.chatRowCommitted("chat", 2, true);
    vi.advanceTimersByTime(100);
    const search = (query: string) => windows.searchWindows(query, ["place"], 1, "reader");
    activeCore = reader;
    expect(search(neighbour.text!)).toMatchObject([{ firstSeq: 1, text: "Owner: silverorchid\nOwner: copperfern" }]);
    activeCore = core;

    sendWaiting = true;
    const update = messages.prepare("UPDATE messages SET json=? WHERE seq=?");
    update.run(JSON.stringify({ ...line, withheldFromBots }), 1);
    windows.chatRowCommitted("chat", 1);
    vi.advanceTimersByTime(100);
    const waiting = search(neighbour.text!);
    const onlyNeighbour = [{ id: 2, firstSeq: 2, text: "Owner: copperfern" }];
    // A rendered label word plus the hidden word must not match the visible neighbour through the old posting.
    const labelled = search(`owner ${line.text}`), labelledNeighbour = search(`owner ${neighbour.text}`);

    // Read via a second connection after the writer deletes the old window, then force a rollback.
    const overlap: Array<{ ids: unknown; visible: windows.WindowHit[]; hidden: windows.WindowHit[]; labelled: windows.WindowHit[] }> = [];
    core.function("observe_refresh", () => {
      activeCore = reader;
      try { overlap.push({ ids: reader.prepare("SELECT ids FROM win").get()?.ids, visible: search(neighbour.text!), hidden: search(line.text!), labelled: search(`owner ${line.text}`) }); }
      finally { activeCore = core; }
      return 0;
    });
    core.exec("CREATE TEMP TRIGGER stop_refresh BEFORE INSERT ON win BEGIN SELECT observe_refresh(); SELECT RAISE(ABORT, 'fixture holds refresh'); END");
    sendWaiting = false;
    vi.advanceTimersByTime(100);
    expect(overlap).toMatchObject([{ ids: JSON.stringify([line.id, neighbour.id]), visible: onlyNeighbour, hidden: [], labelled: [] }]);
    expect(waiting).toMatchObject(onlyNeighbour);
    expect(labelled).toEqual([]);
    expect(labelledNeighbour).toMatchObject(onlyNeighbour);
    expect(core.prepare("SELECT ids FROM win").get()?.ids).toBe(JSON.stringify([line.id, neighbour.id]));
    expect(search(neighbour.text!)).toMatchObject(onlyNeighbour);
    expect(shown).toHaveBeenLastCalledWith("reader", "chat", [neighbour.id]);
    shown.mockReturnValueOnce(false);
    expect(search(neighbour.text!)).toEqual([]);
    expect(search(line.text!)).toEqual([]);
    update.run(JSON.stringify({ ...neighbour, text: "edited copperfern" }), 2);
    expect(search(neighbour.text!)).toEqual([]);
    update.run(JSON.stringify(neighbour), 2);
    core.exec("DROP TRIGGER stop_refresh");
    vi.advanceTimersByTime(100);
    expect(core.prepare("SELECT ids FROM win").get()?.ids).toBe(JSON.stringify([neighbour.id]));
    expect(search(neighbour.text!)).toMatchObject(onlyNeighbour);
    expect(search(line.text!)).toEqual([]);
  } finally { windows.setChatWindowHost(null); messages.close(); reader.close(); core.close(); rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); }
});

it("owner recall flags are checked by the memory route even for previously approved window ids", async () => {
  const install = vi.spyOn(windows, "setChatWindowHost");
  vi.stubEnv("MURAGE_MEMCORE", "1");
  try {
    await import("../memory/routes.ts");
    const host = install.mock.calls.at(-1)![0]!;
    const { appendMessage } = await import("../message-db.ts");
    appendMessage("chat", line);
    expect(host.shown("reader", "chat", [line.id])).toBe(true);
    const update = host.messages().prepare("UPDATE messages SET json=? WHERE thread_id='chat' AND id=?");
    for (const withheldFromBots of [true, "forgotten"]) {
      update.run(JSON.stringify({ ...line, withheldFromBots }), line.id);
      expect(host.shown("reader", "chat", [line.id])).toBe(false);
    }
  } finally {
    vi.unstubAllEnvs();
    windows.setChatWindowHost(null);
    install.mockRestore();
    (await import("./door.ts")).closeMemcore();
    (await import("../message-db.ts")).closeMessageDb();
  }
});
