// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What one step's row keeps beside its name (step-facts.ts, step-rows.ts): its kind, its end and how it ended, and no file or folder, for no reader
// and in no stored row; rows from before 1.0.28 read as they did. Made-up words only.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection, RuntimeEvent } from "./contracts.ts";
import { completedToolRow } from "./completed-tool-row.ts";
import { database } from "./database.ts";
import { loggedRuntimeEvent, windowRuntimeEvent } from "./runtime-event-out.ts";
import { askExecWipe } from "./drivers/murage-exec-wipe.ts";
import { sanitizeBotDisplayMessage } from "./transcript-page.ts";
import { cleanStep, commandKind, refusedEnd, stepEnd, stepKind } from "./step-facts.ts";
import { StepRows } from "./step-rows.ts";
import { checkStoredRow } from "./stored-row-check.ts";
import { Store, type Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const KEY = ["sk", "ant", "api03", ["Zk4Qw8Rt", "2Yp6Lm9X", "c3Vb7Nh5", "Jd1Gf0Ks"].join("")].join("-");
// a made-up token with no label and no known shape: 32 letters and digits in one run
const TOKEN = ["Qw7Rt2Yp", "6Lm9Xc3V", "b8Nh5Jd1", "Gf0KsZk4"].join("");

describe("what kind of look at files a call was", () => {
  it.each([
    ["Claude", { name: "Grep", input: { pattern: "net 45", path: "/c/notes" } }],
    ["Claude, no folder", { name: "Grep", input: { pattern: "net 45" } }],
    ["Claude", { name: "WebSearch", input: { query: "ferry times" } }],
    ["Pi", { name: "grep", input: { pattern: "net 45", path: "notes" } }],
    ["Gemini", { name: "search_file_content", input: { pattern: "net 45" } }],
    ["ACP kind", { name: "Looking for it", kind: "search", input: { query: "net 45" } }],
  ])("%s: %o is a search, and only that is said", (_engine, call) => { expect(stepKind(call)).toBe("search"); });

  it.each([
    ["a file read", { name: "Read", input: { file_path: "/c/a.md" } }],
    ["a folder listed", { name: "ls", input: { path: "exports" } }],
    ["a file by its kind", { name: "Reading the brief", kind: "read", input: { path: "a.md" } }],
    ["a command", { name: "Bash", input: { command: "grep x /c/a.md" } }],
    ["a command by kind", { name: "rg a.md", kind: "execute", input: { command: "rg a.md" } }],
    ["an app's tool", { name: "mcp__drive__search", input: { path: "/c/a.md" } }],
    ["an app's tool by its namespace", { name: "search", namespace: "mcp", input: { path: "/c/a.md" } }],
    ["a call that wraps another", { name: "search", input: { tool_name: "x", query: "y" } }],
    ["a tool nobody knows", { name: "Remember", input: { path: "/c/a.md", query: "x" } }],
    ["a tool without a name", {}],
  ])("says nothing for %s", (_what, call) => { expect(stepKind(call)).toBeUndefined(); });

  it("reads a Codex command only as Codex itself read it, and only when it was one thing", () => {
    expect(commandKind([{ type: "read", command: "cat", name: "a.md", path: "a.md" }])).toBe("read");
    expect(commandKind([{ type: "listFiles", command: "ls", path: "exports" }])).toBe("list");
    expect(commandKind([{ type: "search", command: "rg", query: "net 45", path: null }])).toBe("search");
    expect(commandKind([{ type: "search", command: "rg", query: "net 45", path: "notes" }])).toBe("search");
    expect(commandKind([{ type: "unknown", command: `echo ${KEY}` }])).toBeUndefined();
    expect(commandKind([{ type: "read", path: "a" }, { type: "read", path: "b" }])).toBeUndefined();
    for (const none of [undefined, [], "read", [null]]) expect(commandKind(none)).toBeUndefined();
  });
});

describe("how a step ended", () => {
  it("the owner is named only for an answer on a card that was open for them", () => {
    expect(refusedEnd({ behavior: "deny", source: "user" }, true)).toBe("denied");
    expect(refusedEnd({ behavior: "deny", source: "user" }, false)).toBe("blocked");
    expect(refusedEnd({ behavior: "deny", source: "auto" }, true)).toBe("blocked");
    for (const source of ["timeout", "system", "unavailable"]) expect(refusedEnd({ behavior: "deny", source }, true)).toBe("unfinished");
    expect(refusedEnd({ behavior: "allow", source: "user" }, true)).toBeUndefined();
  });
  it("a refusal nobody can name says nothing, never that the step failed", () => {
    expect(stepEnd(true, undefined, undefined)).toBe("done");
    expect(stepEnd(false, undefined, undefined)).toBe("failed");
    expect(stepEnd(false, "denied", "murage")).toBe("denied");
    expect(stepEnd(false, undefined, "murage")).toBe("blocked");
    expect(stepEnd(false, undefined, "unknown")).toBeUndefined();
  });
});

const startOf = (itemId: string, more: Record<string, unknown>) => ({ type: "item.started", itemType: "tool", origin: "engine", threadId: "t", turnId: "turn", itemId, ...more }) as never;
const endOf = (itemId: string, ok: boolean, more: Record<string, unknown> = {}) => ({ type: "item.completed", itemType: "tool", threadId: "t", turnId: "turn", itemId, ok, createdAt: "2026-12-25T10:00:00.000Z", ...more }) as never;
const resolved = (requestId: string, more: Record<string, unknown> = {}) => ({ type: "request.resolved", threadId: "t", turnId: "turn", requestId, behavior: "deny", source: "user", ...more }) as never;
const opened = (requestId: string, more: Record<string, unknown> = {}) => ({ type: "request.opened", requestType: "permission", threadId: "t", turnId: "turn", requestId, ...more }) as never;

const OF = { threadId: "t", turnId: "turn" };
/** A step's end: what its row stores. */
const complete = (rows: StepRows, end: never) => {
  const stored = rows.completed(end);
  expect(Object.keys(stored).filter((key) => !["kind", "endedAt", "ended"].includes(key))).toEqual([]);
  return stored;
};

describe("what a step's end changes", () => {
  it("only a uniquely identified call can keep the argument refusal", () => {
    const rows = new StepRows();
    const tool = "phone_timer_set";
    const start = (id: string) => rows.started(startOf(id, { title: "mcp__phoneJobs__" + tool }));
    start("first");
    rows.invalidArguments({ ...OF, turnId: "other" }, tool);
    rows.invalidArguments(OF, "phone_alarm_set");
    expect(rows.completed(endOf("first", false))).not.toHaveProperty("invalidArgs");
    start("second");
    rows.invalidArguments(OF, tool);
    expect(rows.completed(endOf("first", false))).not.toHaveProperty("invalidArgs");
    rows.written(endOf("first", false));
    rows.invalidArguments(OF, tool);
    const second = rows.completed(endOf("second", false));
    expect(cleanStep(second)).toMatchObject({ ended: "failed", invalidArgs: true });
    expect(cleanStep({ ...second, invalidArgs: "true" })).not.toHaveProperty("invalidArgs");
    expect(rows.completed(endOf("second", true))).not.toHaveProperty("invalidArgs");
  });
  it("whatever its call names and its result says, the row has its kind, its time and its ending", () => {
    const rows = new StepRows(), endedAt = Date.parse("2026-12-25T10:00:00.000Z");
    const step = (id: string, start: Record<string, unknown>, end: Record<string, unknown> = {}) => { rows.started(startOf(id, start)); return complete(rows, endOf(id, true, end)); };
    expect(step("1", { title: "Read", input: { file_path: "/c/larch.md" } }, { result: [{ type: "text", text: "larch" }] })).toEqual({ endedAt, ended: "done" });
    expect(step("2", { title: "Grep", input: { pattern: "larch", path: "/c/larch" } })).toEqual({ kind: "search", endedAt, ended: "done" });
    expect(step("3", { title: "Bash", input: { command: "cat larch.md" }, stepKind: "read" })).toEqual({ kind: "read", endedAt, ended: "done" });
    // an engine that says what the call was only with its end
    expect(step("4", { title: "Working on it" }, { stepKind: "search" })).toEqual({ kind: "search", endedAt, ended: "done" });
  });
  it("a call the driver says was refused before it ran never failed, also where nobody says who refused it", () => {
    const rows = new StepRows();
    for (const id of ["1", "2", "3"]) rows.started(startOf(id, { title: "sync", toolIdentity: { namespace: "mcp", name: "fixture__sync" }, input: {} }));
    expect(complete(rows, endOf("1", false, { denied: true })).ended).toBeUndefined();
    expect(complete(rows, endOf("2", false, { denied: true, refused: "murage" })).ended).toBe("blocked");
    expect(complete(rows, endOf("3", false)).ended).toBe("failed");
  });
  it("the owner's no survives a row write that has to be tried again", () => {
    const rows = new StepRows();
    rows.askOpened(opened("r", { itemId: "1" }));
    rows.askResolved(resolved("r"), true);
    for (let tries = 0; tries < 3; tries++) expect(complete(rows, endOf("1", false)).ended).toBe("denied");
  });
});

describe("a turn's steps are its own", () => {
  const next = { turnId: "next" };
  it("the late end of a turn that was replaced leaves the new turn's refusals and steps", () => {
    const rows = new StepRows();
    rows.started(startOf("1", { title: "Read", input: { file_path: "/c/old.md" } }));
    for (const id of ["1", "2"]) rows.started(startOf(id, { title: "Grep", input: { pattern: id }, ...next }));
    rows.askOpened(opened("r", { itemId: "1", ...next }));
    rows.askResolved(resolved("r", next), true);
    expect(rows.turnEnded(OF, (id) => id)("1")).toEqual({ ended: "unfinished" });
    rows.turnWritten(OF);
    expect(complete(rows, endOf("2", true, next))).toMatchObject({ kind: "search", ended: "done" });
    expect(complete(rows, endOf("1", false, next))).toMatchObject({ kind: "search", ended: "denied" });
  });
});

describe("a card that does not say which step it is about", () => {
  /** The shell wipe guard's own card, answered no by the owner. */
  const wipeCard = async (command: string) => {
    const events: RuntimeEvent[] = []; let finish: ((behavior: string) => Promise<boolean>) | undefined;
    const answer = askExecWipe({ provider: "codex", emit: (event) => { events.push(event); }, register: (_id, done) => { finish = done; }, remove: () => {}, confirm: () => {}, canAllow: () => true },
      "t", "turn", () => true, { command, cardCommand: "rm -rf -- '/c/build'", cwd: "/c", targets: ["/c/build"] }, new AbortController().signal);
    return { events, no: async () => { await finish!("deny"); await answer; } };
  };
  it("a policy answer without a call id cannot block even a single matching command", async () => {
    const rows = new StepRows(), card = await wipeCard("rm -rf build");
    rows.started(startOf("sh", { title: "Bash", input: { command: "rm -rf build" } }));
    rows.askOpened(card.events[0] as never);
    await card.no();
    rows.askResolved(card.events[1] as never, false);
    expect(complete(rows, endOf("sh", false)).ended).toBeUndefined();
    expect(rows.turnEnded(OF, id => id)("sh").ended).toBeUndefined();
  });
  it("the shell card: the one open command that holds the asked words was not allowed", async () => {
    const rows = new StepRows(), card = await wipeCard("rm -rf build");
    rows.started(startOf("read", { title: "Read", input: { file_path: "/c/a.md" } }));
    rows.started(startOf("sh", { title: "Bash", input: { command: "cd /c && rm  -rf build" } }));
    rows.askOpened(card.events[0] as never); await card.no(); rows.askResolved(card.events[1] as never, true);
    expect(complete(rows, endOf("sh", false)).ended).toBe("denied");
    expect(complete(rows, endOf("read", false)).ended).toBe("failed");
  });
  it("the shell card: where that is not sure, the open commands say nothing about their end", async () => {
    const rows = new StepRows(), card = await wipeCard("rm -rf build");
    for (const id of ["a", "b"]) rows.started(startOf(id, { title: "Bash", input: { command: `make ${id}` } }));
    rows.askOpened(card.events[0] as never); await card.no(); rows.askResolved(card.events[1] as never, true);
    for (const [id, ok] of [["a", false], ["b", true]] as const) expect(complete(rows, endOf(id, ok)).ended).toBeUndefined();
    rows.started(startOf("c", { title: "Bash", input: { command: "make c" } }));
    expect(complete(rows, endOf("c", false)).ended).toBe("failed");
  });
  it("the host computer card: the one open call of that tool was not allowed, and one it cannot place says nothing", () => {
    const card = { tool: "mcp__computer__click", toolIdentity: { namespace: "mcp", name: "computer__click" }, toolCall: { name: "mcp__computer__click", input: { x: 1 } }, approvalScope: "local-computer" };
    const rows = new StepRows();
    rows.started(startOf("click", { title: "click", toolIdentity: { namespace: "mcp", name: "computer__click" }, input: { x: 1 } }));
    rows.askOpened(opened("r1", card)); rows.askResolved(resolved("r1"), true);
    expect(complete(rows, endOf("click", false)).ended).toBe("denied");
    const other = new StepRows();
    other.started(startOf("x", { title: "Working on it", input: {} }));
    other.askOpened(opened("r2", card)); other.askResolved(resolved("r2"), true);
    expect(complete(other, endOf("x", true)).ended).toBeUndefined();
  });
  it("a card that comes before its step's start still finds the step, and a finished turn leaves nothing behind", async () => {
    const rows = new StepRows(), card = await wipeCard("rm -rf build");
    rows.started(startOf("read", { title: "Read", input: { file_path: "/c/a.md" } }));
    rows.askOpened(card.events[0] as never);
    rows.started(startOf("sh", { title: "Bash", input: { command: "rm -rf build" }}));
    await card.no(); rows.askResolved(card.events[1] as never, true);
    expect(complete(rows, endOf("sh", false)).ended).toBe("denied");
    expect(complete(rows, endOf("read", false)).ended).toBe("failed");
    expect(rows.turnEnded(OF, (id) => id)("sh")).toEqual({ ended: "denied" });
    rows.turnWritten(OF);
    expect(rows.turnEnded(OF, (id) => id)("sh")).toEqual({ ended: "unfinished" });
  });
  it("an answer of yes changes nothing", async () => {
    const rows = new StepRows(), card = await wipeCard("rm -rf build");
    rows.started(startOf("sh", { title: "Bash", input: { command: "rm -rf build" } }));
    rows.askOpened(card.events[0] as never);
    rows.askResolved({ ...card.events[0], type: "request.resolved", behavior: "allow", source: "user" } as never, true);
    expect(complete(rows, endOf("sh", false)).ended).toBe("failed");
  });
});

describe("a connected app's step", () => {
  const MANY = "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL";
  const ended = (ok: boolean, answer: unknown, title = MANY) => {
    const rows = new StepRows();
    rows.started(startOf("1", { title, input: { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }, { tool_slug: "NOTION_CREATE_PAGE" }] } }));
    return complete(rows, endOf("1", ok, { result: [{ type: "text", text: typeof answer === "string" ? answer : JSON.stringify(answer) }] })).ended;
  };
  const receipt = (...worked: boolean[]) => ({ data: { results: worked.map((successful, i) => ({ tool_slug: ["GMAIL_SEND_EMAIL", "NOTION_CREATE_PAGE"][i], response: { successful } })) } });
  it("is not done when its receipt says that every operation failed", () => {
    expect(ended(true, receipt(false, false))).toBe("failed");
    expect(ended(true, receipt(true, false))).toBe("done");
    expect(ended(true, receipt(true, true))).toBe("done");
  });
  it("says it failed only when a receipt does: words alone can be a refusal", () => {
    expect(ended(false, receipt(false, false))).toBe("failed");
    expect(ended(false, "The owner has blocked connected-app writes for this bot.")).toBeUndefined();
    expect(ended(false, "This tool or connected account has not been approved for this bot.", "mcp__composio__GMAIL_SEND_EMAIL")).toBeUndefined();
    expect(ended(false, "This tool or connected account has not been approved for this bot.", "mcp__murage_connectors__gmail_send_email")).toBeUndefined();
    expect(ended(false, receipt(false), "gmail_send_email")).toBeUndefined();
    // a tool of the bot's own is no app
    expect(ended(false, "no such row", "mcp__notes__find_note")).toBe("failed");
    expect(ended(false, "no such text", "Edit")).toBe("failed");
    expect(ended(true, { error: "kept in the file" }, "Read")).toBe("done");
  });
});

describe("who else reads a step's row", () => {
  const row = { id: "m", role: "bot", kind: "activity", tool: { name: "Read", ok: true, step: { kind: "read", file: "notes/larch.md", folder: "larch", endedAt: 5, ended: "done" } } };
  const read = (ownerOnly: boolean | undefined) => (sanitizeBotDisplayMessage(row, { authorship: "bot", ownerOnly } as never) as { tool: { step: unknown } }).tool.step;
  it("the owner and other people in a shared room read the same: what kind of step it was and how it ended, never a name", () => {
    for (const reader of [true, false, undefined]) expect(read(reader)).toEqual({ kind: "read", endedAt: 5, ended: "done" });
  });
});

it("a step the engine cut off before it ran did not finish", () => {
  const end = { type: "item.completed", itemType: "tool", threadId: "t", turnId: "turn", itemId: "i", ok: false, createdAt: "2026-12-25T10:00:00.000Z" } as const;
  const rows = new StepRows();
  rows.started(startOf("i", { title: "Read" }));
  expect(complete(rows, { ...end, notRun: true } as never)).toEqual({ endedAt: Date.parse(end.createdAt), ended: "unfinished" });
  expect(complete(rows, end as never).ended).toBe("failed");
});

describe("the stored row", () => {
  const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
  let store: Store, threadId: string;
  const row = (thread: string, turnId: string, tool: NonNullable<Message["tool"]>) => store.appendMessage(thread, { role: "bot", kind: "activity", turnId, tool }).id;
  const stored = (id: string) => (database().prepare("SELECT json FROM messages WHERE id=?").get(id) as { json: string } | undefined)?.json;

  beforeAll(() => {
    removeTempDirSync(DATA_DIR);
    store = new Store(selection);
    threadId = store.createBot({ name: "Ada" }).threadId;
    store.messagesFor(threadId);
  }, 120_000);

  it("holds only the step's own fields in their own shape, and never the name of a file or folder, whoever hands it in", () => {
    expect(cleanStep({ file: "a.md", ended: "done", endedAt: 5, command: "rm", kind: "read" })).toEqual({ ended: "done", endedAt: 5, kind: "read" });
    expect(cleanStep({ file: `${KEY}/a.md`, folder: 7, search: "net 45", ended: "maybe", endedAt: "now", kind: "other" })).toBeUndefined();
    expect(cleanStep({ kind: "list", folder: "exports", ended: "done" })).toEqual({ kind: "list", ended: "done" });
    expect(cleanStep({ kind: "search", search: "net 45", file: `${TOKEN}.md` })).toEqual({ kind: "search" });
    const id = row(threadId, "turn-key", { name: "Read", ok: true, step: { file: `notes/${KEY}.md`, ended: "done" } as never });
    expect(JSON.parse(stored(id)!).tool.step).toEqual({ ended: "done" });
    expect(stored(id)).not.toContain(KEY);
    const named = row(threadId, "turn-name", { name: "Read", ok: true, step: { kind: "read", file: "larkspur-7.md", folder: "larkspur", ended: "done" } as never });
    expect(stored(named)).not.toContain("larkspur");
  });

  it("a row from before 1.0.28 gains nothing when it is read", () => {
    const old = { role: "bot", kind: "activity", tool: { name: "Read", ok: true } } as unknown as Message;
    expect(checkStoredRow(old)).toBe(old);
    expect(completedToolRow({ name: "Read" }, true, undefined, undefined)).not.toHaveProperty("step");
  });

  it("a turn's end writes how its open steps ended in the one write that already closes them", () => {
    const open = row(threadId, "turn-end", { name: "Read", step: { kind: "read" } });
    const refused = row(threadId, "turn-end", { name: "Bash" });
    const settled = row(threadId, "turn-end", { name: "Read", ok: true, step: { endedAt: 5, ended: "done" } });
    const patch = vi.spyOn(store, "patchMessagePoint");
    expect(store.markTurnToolsUnrecorded(threadId, "turn-end", (id) => ({ ...(id === open ? { kind: "read" } : {}), ended: id === refused ? "denied" : "unfinished" }))).toBe(2);
    expect(patch).toHaveBeenCalledTimes(2);
    patch.mockRestore();
    expect(JSON.parse(stored(open)!).tool).toMatchObject({ unrecorded: true, step: { kind: "read", ended: "unfinished" } });
    expect(JSON.parse(stored(refused)!).tool.step).toEqual({ ended: "denied" });
    expect(JSON.parse(stored(settled)!).tool.step).toEqual({ endedAt: 5, ended: "done" });
  });
});

it("who refused a call and what kind it was stay in the server's own event: the one a window or a log gets has neither", () => {
  const event = { type: "item.completed", itemType: "tool", threadId: "t", itemId: "i", ok: false, stepKind: "read", refused: "murage" } as unknown as RuntimeEvent;
  for (const out of [windowRuntimeEvent(event), loggedRuntimeEvent(event)]) {
    const sent = JSON.parse(JSON.stringify(out));
    expect(sent).toMatchObject({ type: "item.completed", itemId: "i", ok: false });
    expect(sent).not.toHaveProperty("stepKind");
    expect(sent).not.toHaveProperty("refused");
  }
});
