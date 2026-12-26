// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The Needs you list per bot. The real Inbox (door mode), its rows, quick answers and respond hook; only the
// transport is an in-memory server, which stamps each row with the bot it belongs to as server/inbox.ts does.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeInbox, listInbox } from "../../../server/inbox.ts";
import type { InboxItem } from "../../../shared/inbox";

type Row = { id: string; bot: string; botId?: string; threadId: string; at: number };
const server = vi.hoisted(() => ({ rows: [] as Row[], listed: null as InboxItem[] | null, answers: [] as string[] }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<Record<string, unknown>>()), useDesktopSurface: () => true }));
vi.mock("@/state/store", async (original) => {
  const api = async (path: string, init?: RequestInit) => {
    await Promise.resolve();
    if (path.startsWith("/api/inbox?")) {
      const items = server.listed?.filter(item => item.kind !== "request" || server.rows.some(row => `msg-${row.id}` === item.link.messageId)) ?? server.rows.map(row => ({
        id: `item-${row.id}`, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false,
        title: "Approval needed", summary: "", sourceLabel: `${row.bot} · Chat`, ...(row.botId ? { botId: row.botId } : {}), at: row.at, read: true, snoozedUntil: null,
        duplicates: 1, bulk: "ok", toolKind: "command", link: { threadId: row.threadId, messageId: `msg-${row.id}` },
      }));
      return { items, total: items.length, unread: 0, decisions: items.length, questions: 0, page: 0, pageSize: 25 };
    }
    const messages = path.match(/^\/api\/threads\/([^/]+)\/messages\?around=msg-([^&]+)/);
    if (messages) {
      const row = server.rows.find(entry => entry.id === messages[2]);
      return { messages: row ? [{ id: `msg-${row.id}`, card: { title: "Approval needed", subtitle: `ls ${row.id}`, options: ["Allow", "Deny"], requestId: `req-${row.id}`, tool: "Bash", lowRisk: true } }] : [] };
    }
    if (/^\/api\/threads\/[^/]+\/respond$/.test(path)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const id = String(body.requestId ?? body.requestHandle ?? "").replace(/^req-/, "");
      server.answers.push(id);
      server.rows = server.rows.filter(entry => entry.id !== id);
      return { ok: true };
    }
    if (path === "/api/inbox/approve-all/surface") return { show: false };
    return {};
  };
  return { ...(await original<typeof import("@/state/store")>()), api, useStoreIfAny: () => undefined };
});
const { Inbox } = await import("../Inbox");

let root: Root;
const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const render = async () => { await act(async () => root.render(createElement(Inbox, { door: true, initialView: "decisions", refreshKey: 0, onOpen: () => {} } as never))); await settle(); };
const rows = (botId: string | undefined, ids: string[], from: number, bot = "Petra"): Row[] => ids.map((id, at) => ({ id, bot, botId, threadId: `thread-${botId ?? ids[0]}`, at: from + at * 1000 }));
// ONE LOOK (1.0.27): the bots are one list to choose from, a line per bot
const chips = () => [...document.querySelectorAll<HTMLOptionElement>("select[data-needs-chips] option, [data-needs-chips] select option")];
const choose = async (option: HTMLOptionElement | undefined) => {
  expect(option).toBeTruthy();
  await act(async () => { const list = option!.closest("select")!; list.value = option!.value; list.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
};
const bulk = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-needs-bot-approve-all]")];
const shown = () => [...document.querySelectorAll("li[data-needs-row]")].map(row => row.getAttribute("data-needs-row"));
const click = async (button: HTMLButtonElement | undefined) => { expect(button).toBeTruthy(); await act(async () => { button!.click(); }); await settle(); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.rows = []; server.listed = null; server.answers = [];
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it("a chip and its button act on the rows of the chip", async () => {
  server.rows = [...rows("bot-one", ["a", "b", "c"], 1_000), ...rows("bot-two", ["x", "y"], 9_000)];
  await render();
  expect(bulk(), "a list of two bots offers no single bot's button").toHaveLength(0);
  expect(chips().map(chip => chip.textContent), "one chip per bot, told apart").toEqual(["All bots", "Petra 3", "Petra (2) 2"]);
  await choose(chips()[2]);
  expect(shown()).toEqual(["item-x", "item-y"]);
  expect(bulk()[0]?.textContent).toBe("Approve all 2 from Petra (2)");
  await click(bulk()[0]);
  expect(server.answers).toEqual(["x", "y"]);
});

it("a long list has one group and one button per source", async () => {
  server.rows = [...rows("bot-one", Array.from({ length: 11 }, (_, i) => `a${i}`), 1_000), ...rows("bot-two", Array.from({ length: 10 }, (_, i) => `b${i}`), 90_000)];
  await render();
  expect(bulk().map(button => button.textContent)).toEqual(["Approve all 11 from Petra", "Approve all 10 from Petra (2)"]);
  await click(bulk()[1]);
  expect(server.answers).toEqual(Array.from({ length: 10 }, (_, i) => `b${i}`));
});

it("rooms and bots are listed separately", async () => {
  server.rows = [...rows("bot-one", ["a", "b"], 1_000), ...rows(undefined, ["r", "s"], 9_000)];
  await render();
  await choose(chips()[1]);
  await click(bulk()[0]);
  expect(server.answers).toEqual(["a", "b"]);
});

// The rows are the ones server/inbox.ts lists. A sign-in card in a room carries the bot that posted it and the room's name.
it.each([["Launch room", "Approve all 2 from Petra", ["All bots", "Launch room 3", "Petra 2"]], ["Petra", "Approve all 2 from Petra", ["All bots", "Petra (2) 3", "Petra 2"]]])("a room's sign-in card stays with the room (%s), apart from its bot's own chat", async (name, button, listed) => {
  server.rows = [...rows("bot-one", ["a", "b"], 1_000), ...rows(undefined, ["r", "s"], 5_000)];
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
  initializeInbox(db);
  const put = (threadId: string, message: { id: string; at: number; kind: string } & Record<string, unknown>) => db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'bot',?,NULL,?)")
    .run(threadId, message.id, message.at, message.kind, JSON.stringify({ role: "bot", ...message }));
  for (const row of server.rows) put(row.threadId, { id: `msg-${row.id}`, at: row.at, kind: "options", card: { requestId: `req-${row.id}`, title: "Approval needed", subtitle: `ls ${row.id}`, options: ["Allow", "Deny"], tool: "Bash" } });
  put("thread-r", { id: "signin", at: 9_000, kind: "mcpSignIn", from: { botId: "bot-one", name: "Petra" }, mcpSignIn: { name: "notes", host: "notes.example", bot: "Petra", botId: "bot-one", status: "required", resumeKey: "k", title: "Sign in to notes.example", body: "Sign in again." } });
  const page = listInbox(db, { view: "decisions" }, { owner: true, threads: [{ threadId: "thread-bot-one", label: "Petra · Chat", botId: "bot-one" }, { threadId: "thread-r", label: `${name} · Chat` }] });
  db.close();
  server.listed = page.items.map(item => (item.kind === "request" ? { ...item, bulk: "ok" } : item));
  expect(server.listed.find(item => item.kind === "connection"), "the bot is still named for the card's own dismiss").toMatchObject({ botId: "bot-one", dismissVia: "mcp-sign-in" });
  await render();
  expect(chips().map(chip => chip.textContent)).toEqual(listed);
  await choose(chips().find(chip => chip.textContent === "Petra 2"));
  expect(bulk().map(entry => entry.textContent)).toEqual([button]);
  await click(bulk()[0]);
  expect(server.answers).toEqual(["a", "b"]);
});
