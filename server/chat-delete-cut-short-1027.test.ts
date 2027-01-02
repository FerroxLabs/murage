// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner deletes a conversation and the list of chats cannot be saved right after its messages are gone (the app stops, or the write
// fails). Every row goes through the real server: the DELETE the app sends, the stop, the next start.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { freePortBlock } from "./testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "./testing/strict-fs.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const NOW = Date.now() - 3_600_000;
const task = (threadId: string) => ({ threadId, title: `Fixture ${threadId}`, createdAt: NOW, resumeCursors: {} });
const desk = (threadId: string) => join(DATA_DIR, "workspaces", "finch", "threads", threadId);
const ARM = join(DATA_DIR, "fixture-arm");
useOutsideStoreFixture();
beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });
afterEach(() => closeDatabase());

function say(threadId: string, id: string) {
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(threadId, id, NOW, `Hello ${id}`, JSON.stringify({ id, role: "user", kind: "text", text: `Hello ${id}`, at: NOW }));
}
async function home(chats: string[]) {
  for (const chat of [...chats, "room-main", "room-old"]) say(chat, `m-${chat}`);
  closeDatabase(); await stopWalMaintenance();
  for (const chat of [...chats, "room-main", "room-old"]) { mkdirSync(desk(chat), { recursive: true }); writeFileSync(join(desk(chat), "report.md"), `# ${chat}\n`); }
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "finch", name: "Finch", threadId: chats[0], section: "Ops", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, tasks: chats.map(task) }]));
  writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify([{ id: "room", name: "Room", threadId: "room-main", memberIds: ["finch"], defaultResponder: { kind: "member", botId: "finch" }, bulletin: "", unread: false, createdAt: NOW, tasks: ["room-main", "room-old"].map(task) }]));
}
type Call = (method: string, path: string) => Promise<{ status: number; body: any }>;
async function onServer<T>(use: (call: Call, run: ReturnType<typeof startServer>) => Promise<T>, env: Record<string, string> = {}): Promise<T> {
  const port = await freePortBlock([0, 1], 19_961, 2_000), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, ...env,
    NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${new URL("./testing/idle-load-preload.mjs", import.meta.url).href}`].filter(Boolean).join(" ") });
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    return await use(async (method, path) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers }); return { status: response.status, body: await response.json() }; }, run);
  } finally {
    run.child.kill("SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }
}
const rows = (threadId: string) => { const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=?").get(threadId)!.n); } finally { db.close(); } };
/** The owner's delete, with the save of `list` stopped once: `how` "stop" kills the app there, "fail" refuses the write (a full disk). */
async function deleteCutShort(path: string, list: "bots.json" | "groups.json", how: "stop" | "fail") {
  const hook = join(DATA_DIR, "fixture-hook.mjs");
  writeFileSync(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(join(DATA_DIR, list))} && fs.existsSync(${JSON.stringify(ARM)})) {
    ${how === "stop" ? 'process.kill(process.pid, "SIGKILL");' : 'throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });'}
  }
  return rename(from, to);
};
syncBuiltinESMExports();`);
  await onServer(async (call, run) => {
    writeFileSync(ARM, "");
    const answer = await call("DELETE", path).catch(() => null);
    if (how === "stop") expect(answer, "setup: the app stopped inside the delete").toBeNull();
    else { expect(answer, "setup: the delete was let through and is not said done").toMatchObject({ status: 500, body: { error: expect.stringContaining("ENOSPC") } }); run.child.kill("SIGKILL"); }
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  rmSync(ARM, { force: true });
}
/** The next start: what the app lists, and which task folders are left once the start's cleanup had its time. */
const nextStart = (gone: string) => onServer(async call => {
  const listed = async () => ({ bots: (await call("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === "finch").tasks.map((item: any) => item.threadId) as string[],
    room: JSON.parse(readFileSync(join(DATA_DIR, "groups.json"), "utf8"))[0].tasks.map((item: any) => item.threadId) as string[] });
  for (let i = 0; i < 80 && existsSync(desk(gone)); i++) await new Promise(resolve => setTimeout(resolve, 100));
  return { ...await listed(), folder: existsSync(desk(gone)) };
});

it.each(["stop", "fail"] as const)("a deleted chat stays deleted after a start, its folder too, when the list could not be saved (%s)", { timeout: 300_000 }, async how => {
  await home(["chat-kept", "chat-old"]);
  await deleteCutShort("/api/bots/finch/tasks/chat-old", "bots.json", how);
  expect({ rows: rows("chat-old"), listed: readFileSync(join(DATA_DIR, "bots.json"), "utf8").includes("chat-old") }, "setup: messages gone, list not saved").toEqual({ rows: 0, listed: true });
  expect(await nextStart("chat-old")).toEqual({ bots: ["chat-kept"], room: ["room-main", "room-old"], folder: false });
  expect([rows("chat-kept"), existsSync(join(desk("chat-kept"), "report.md")), readFileSync(join(DATA_DIR, "bots.json"), "utf8").includes("chat-old")]).toEqual([1, true, false]);
});

it("a deleted room conversation stays deleted after a start, its folder too, when the list could not be saved", { timeout: 300_000 }, async () => {
  await home(["chat-kept"]);
  await deleteCutShort("/api/groups/room/tasks/room-old", "groups.json", "stop");
  expect({ rows: rows("room-old"), listed: readFileSync(join(DATA_DIR, "groups.json"), "utf8").includes("room-old") }, "setup: messages gone, list not saved").toEqual({ rows: 0, listed: true });
  expect(await nextStart("room-old")).toEqual({ bots: ["chat-kept"], room: ["room-main"], folder: false });
  expect(rows("room-main")).toBe(1);
});

it("a chat that came back empty in an older version and was used again is kept whole", { timeout: 300_000 }, async () => {
  await home(["chat-kept", "chat-old"]);
  await deleteCutShort("/api/bots/finch/tasks/chat-old", "bots.json", "stop");
  say("chat-old", "m-new"); closeDatabase(); await stopWalMaintenance();
  rmSync(join(DATA_DIR, "pending-deletions.json"), { force: true });
  expect(await onServer(async call => (await call("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === "finch").tasks.map((item: any) => item.threadId))).toEqual(["chat-kept", "chat-old"]);
  expect([rows("chat-old"), existsSync(join(desk("chat-old"), "report.md"))]).toEqual([1, true]);
});

// The bot's own delete records its chats first and saves the list after: a stop between the two leaves the bot listed, and an empty chat looks
// like one that was deleted by itself.
it.each(["bot", "room"] as const)("a whole %s whose delete was cut off before the list was saved stays, with its folders and notebooks", { timeout: 300_000 }, async what => {
  const chats = what === "bot" ? ["chat-empty"] : ["chat-kept"], notes = ["finch", "finch.general", "finch.teams/team-a", "finch.rooms/room"].map(at => join(DATA_DIR, "workspaces", ...at.split("/"), "MEMORY.md"));
  await home(chats);
  const db = database(); for (const chat of what === "bot" ? ["chat-empty"] : ["room-main", "room-old"]) db.prepare("DELETE FROM messages WHERE thread_id=?").run(chat);
  closeDatabase(); await stopWalMaintenance();
  for (const note of notes) { mkdirSync(dirname(note), { recursive: true }); writeFileSync(note, "# Memory\n\n- The fern is mine.\n"); }
  await deleteCutShort(what === "bot" ? "/api/bots/finch" : "/api/groups/room", what === "bot" ? "bots.json" : "groups.json", "stop");
  const list = what === "bot" ? "bots.json" : "groups.json";
  expect(JSON.parse(readFileSync(join(DATA_DIR, list), "utf8")).map((item: any) => item.id), "setup: still listed").toEqual([what === "bot" ? "finch" : "room"]);
  for (const start of [1, 2]) {
    const after = await onServer(async call => {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return { bots: (await call("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === "finch")?.tasks.map((item: any) => item.threadId), room: JSON.parse(readFileSync(join(DATA_DIR, "groups.json"), "utf8"))[0]?.tasks.map((item: any) => item.threadId) };
    });
    expect({ start, ...after, notes: notes.map(note => existsSync(note)), desks: [...chats, "room-main", "room-old"].map(chat => existsSync(join(desk(chat), "report.md"))) })
      .toEqual({ start, bots: chats, room: ["room-main", "room-old"], notes: notes.map(() => true), desks: [true, true, true] });
  }
});

it("a finished delete whose chat could not leave the list at the start keeps its record, and a later start cleans its folder", { timeout: 300_000 }, async () => {
  await home(["chat-kept", "chat-old"]);
  await deleteCutShort("/api/bots/finch/tasks/chat-old", "bots.json", "stop");
  // the place for set-aside memories cannot be opened: the delete refuses before it changes anything, so the chat is still listed
  const place = join(DATA_DIR, "memory-set-aside.db"); rmSync(place, { force: true }); mkdirSync(place);
  const pending = () => { try { return JSON.parse(readFileSync(join(DATA_DIR, "pending-deletions.json"), "utf8")).filter((entry: any) => entry.threadIds.includes("chat-old")).length; } catch { return 0; } };
  const held = await onServer(async call => {
    const retried = await call("POST", "/api/deletions/retry");
    return { retried: retried.status, listed: (await call("GET", "/api/bots?messages=0")).body.bots[0].tasks.some((item: any) => item.threadId === "chat-old") };
  });
  expect({ listed: held.listed, pending: pending(), folder: existsSync(join(desk("chat-old"), "report.md")) }, "still listed: nothing of it goes, the record stays").toEqual({ listed: true, pending: 1, folder: true });
  rmSync(place, { recursive: true });
  expect(await nextStart("chat-old")).toEqual({ bots: ["chat-kept"], room: ["room-main", "room-old"], folder: false });
});

it("a failed proof lookup at startup keeps the listed chat and its journal", { timeout: 120_000 }, async () => {
  await home(["chat-kept", "chat-old"]);
  await deleteCutShort("/api/bots/finch/tasks/chat-old", "bots.json", "stop");
  // Keep the roster save blocked so triage has to check the still-listed chat.
  const place = join(DATA_DIR, "memory-set-aside.db"); rmSync(place, { force: true }); mkdirSync(place);
  const hook = join(DATA_DIR, "fixture-read.mjs");
  writeFileSync(hook, `import { DatabaseSync } from "node:sqlite";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(query) {
      if (query.includes("JOIN owner_deleted_threads") && new Error().stack.includes("ConversationDeletions.committed")) throw new Error("proof unavailable");
      return prepare.call(this, query);
    };`);
  await onServer(async (call, run) => {
    expect(run.out()).toContain("proof unavailable");
    const bots = (await call("GET", "/api/bots?messages=0")).body.bots;
    expect(bots[0].tasks.map((task: any) => task.threadId)).toEqual(["chat-kept", "chat-old"]);
    const file = join(DATA_DIR, "pending-deletions.json");
    const journal = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    expect(journal.some((entry: any) => entry.threadIds.includes("chat-old"))).toBe(true);
    expect(existsSync(join(desk("chat-old"), "report.md"))).toBe(true);
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  rmSync(place, { recursive: true });
  expect(await nextStart("chat-old")).toEqual({ bots: ["chat-kept"], room: ["room-main", "room-old"], folder: false });
});
