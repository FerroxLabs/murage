// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Listing a bot exposes only persisted scopes. Saving and roster updates can create a missing scope.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const roster = {
  bots: [{ id: "a", name: "Ada", threadId: "ta", tasks: [{ threadId: "ta", title: "Ideas", createdAt: 1 }, { threadId: "ta-trip", title: "Trip", createdAt: 2 }] }, { id: "b", name: "Bo", threadId: "tb" }],
  groups: [{ id: "g", name: "Crew", threadId: "tg", memberIds: ["a"] }],
};
const act = (body: unknown) => memoryOwnerRoute("/api/memory/action", body, ownerMemoryTicket(), roster as never) as Promise<any>;
const own = () => database().prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key='a'").all().map(row => String(row.id));
/** Ada has memories in a chat of her own and in a shared place, and none under her own scope, whose row is missing. */
function world() {
  const chat = ensureScope("conversation", "ta-trip"), shared = ensureScope("bot", "a#team:x"), other = ensureScope("bot", "b");
  transaction(db => {
    const add = (id: string, scope: string, kind: string, at: number, state = "active", pinned = 0) => db.prepare("INSERT INTO memory_records VALUES(?,1,?,?,?,'owner-statement',?,?,?,NULL,NULL,?)").run(id, scope, kind, `the ferry note ${id}`, state, pinned, at, at);
    for (let n = 0; n < 60; n++) add(`chat-${n}`, chat, "fact", 1000 + n);
    add("pinned", chat, "relation", 5000, "active", 1); add("waits", shared, "fact", 6000, "candidate"); add("away", shared, "fact", 7000, "archived"); add("bos", other, "fact", 8000);
  });
  database().prepare("DELETE FROM memory_scopes WHERE kind='bot' AND owner_key='a'").run();
  expect(own()).toEqual([]);
  return { chat };
}
const requests = (chat: string): Record<string, unknown>[] => [
  { action: "list", botId: "a" }, { action: "list", botId: "a", view: "search" }, { action: "list", botId: "a", view: "recent" }, { action: "list", botId: "a", view: "important" }, { action: "list", botId: "a", view: "review" },
  { action: "list", botId: "a", query: "ferry" }, { action: "list", botId: "a", query: "ferry", state: "archived", view: "search" }, { action: "list", botId: "a", query: "nothing holds this" },
  { action: "list", botId: "a", state: "deleted" }, { action: "list", botId: "a", scopeId: chat }, { action: "list", botId: "a", kinds: ["fact"], pinnedFirst: true }, { action: "list", botId: "a", pinned: true }, { action: "list", botId: "a", since: 1020, until: 1040 },
  { action: "learned-today", since: 1 },
];
/** Compare every byte apart from the real id added by the save. */
const bytes = async (body: Record<string, unknown>) => {
  const known = new Set(database().prepare("SELECT id FROM memory_scopes").all().map(row => String(row.id)));
  const answer = await act(body).catch(error => ({ refused: String(error.message) }));
  if (Array.isArray(answer.scopeIds)) {
    expect(answer.scopeIds.filter((id: string) => !known.has(id))).toEqual([]);
    if (own().length && !body.scopeId) expect(answer.scopeIds.shift()).toBe(own()[0]);
  }
  return JSON.stringify(answer);
};

beforeEach(() => { closeMemoryIndexReader(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster as never); setMemoryMode("active"); });

describe("one bot's list with its scope row missing", () => {
  it("writes nothing: no row, and no commit another connection could see", async () => {
    const { chat } = world(), watcher = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }), version = () => watcher.prepare("PRAGMA data_version").get()!.data_version;
    try {
      for (const body of requests(chat)) { const before = version(); await act(body); expect(own(), JSON.stringify(body)).toEqual([]); expect(version(), JSON.stringify(body)).toBe(before); }
    } finally { watcher.close(); }
  });
  it("returns only real scopes and identical results before and after the missing scope is created", async () => {
    const { chat } = world(), without: string[] = [];
    for (const body of requests(chat)) { database().prepare("DELETE FROM memory_scopes WHERE kind='bot' AND owner_key='a'").run(); without.push(await bytes(body)); }
    expect(JSON.parse(without[0]).scopeIds).toContain(chat); expect(without[5]).toContain("ferry note");
    // making the row and then listing is what the list did by itself before
    const made = ensureScope("bot", "a"), after: string[] = [];
    for (const body of requests(chat)) after.push(await bytes(body));
    expect(without).toEqual(after);
    expect((await act({ action: "list", botId: "a" })).scopeIds[0]).toBe(made); expect(own()).toEqual([made]);
  });
  it("a filter on a place the bot does not have, and an unknown bot, are refused as before", async () => {
    world();
    await expect(act({ action: "list", botId: "a", scopeId: ensureScope("bot", "b") })).rejects.toThrow("MEMORY_SCOPE_DENIED");
    await expect(act({ action: "list", botId: "nobody" })).rejects.toThrow("MEMORY_SUBJECT_UNKNOWN");
  });
  it("what needs the row still makes it: the owner's save for the bot", async () => {
    world();
    const first = await act({ action: "list", botId: "a" });
    expect(own()).toEqual([]);
    await act({ action: "identity-write", botId: "a", kind: "character-canon", key: "home-town", expectedVersion: 0, text: "Ada grew up by the sea.", basis: "fiction", audience: "owner-private" });
    expect(own()).toHaveLength(1);
    expect(first.scopeIds).not.toContain(own()[0]);
    const saved = (await act({ action: "promote", id: "bos", version: 1, scopeId: own()[0] })).record;
    expect((await act({ action: "list", botId: "a", query: "bos" })).records).toContainEqual(expect.objectContaining({ id: saved.id, scopeId: own()[0] }));
    expect((await act({ action: "list", botId: "a" })).scopeIds[0]).toBe(own()[0]);
  });
  it("the roster makes it again, and a memory can then be shared into it", async () => {
    world(); await act({ action: "list", botId: "a" }); expect(own()).toEqual([]);
    reconcileMemoryRoster(roster as never);
    const [scope] = own(); expect(scope).toBeTruthy();
    const copy = (await act({ action: "promote", id: "bos", version: 1, scopeId: scope })).record;
    expect(copy.scopeId).toBe(scope);
    expect((await act({ action: "list", botId: "a", query: "bos" })).records.map((row: { id: string }) => row.id)).toContain(copy.id);
  });
});
