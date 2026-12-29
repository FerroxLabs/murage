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
import { emitInboxChanged } from "@/lib/inbox-changed";
import type { InboxItem } from "../../../shared/inbox";

type Row = { id: string; bot: string; botId?: string; threadId: string; at: number; segment?: string; bulk?: string; card?: object };
const server = vi.hoisted(() => ({ outcome: undefined as string | undefined, rows: [] as Row[], listed: null as InboxItem[] | null, answers: [] as string[], posts: [] as object[], extra: {} as object, later: [] as object[], fail: false, delay: null as Promise<void> | null }));
const engines = vi.hoisted(() => ({ setup: null as object | null, instances: [] as object[], spent: false, refresh: vi.fn(), dispatch: vi.fn(), writes: [] as string[] }));
vi.mock("../FirstRunChrome", () => ({ useSetupView: () => ({ view: engines.setup, refresh: engines.refresh }) }));
vi.mock("../today/use-engine-health", () => ({ useEngineReading: () => ({ health: null, flux: engines.spent ? "allowance-used-up" : "ready" }) }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<Record<string, unknown>>()), useDesktopSurface: () => true }));
vi.mock("@/state/store", async (original) => {
  const api = async (path: string, init?: RequestInit) => {
    await Promise.resolve();
    if (path.endsWith("/use-fuigo") && init?.method === "POST") {
      const { threadId, engineRev, fluxAuto, inboxInstanceId } = JSON.parse(String(init.body));
      engines.writes.push([path, threadId, engineRev, fluxAuto, inboxInstanceId].join(":"));
      if (threadId === "notes") throw new Error("Offline");
      return {};
    }
    if (path.startsWith("/api/bots/") && init?.method === "PATCH") {
      engines.writes.push(path);
      if (path.endsWith("/notes")) throw new Error("Offline");
      return {};
    }
    if (path === "/api/images/settings" && init?.method === "POST") {
      server.posts.push(JSON.parse(String(init.body)));
      return {};
    }
    if (path.startsWith("/api/inbox?")) {
      const items: object[] = server.listed?.filter(item => item.kind !== "request" || server.rows.some(row => `msg-${row.id}` === item.link.messageId)) ?? server.rows.map(row => ({
        id: `item-${row.id}`, version: "1", kind: "request", segment: row.segment ?? "approval", status: "pending", decision: true, toRead: false,
        title: "Approval needed", summary: "", sourceLabel: `${row.bot} · Chat`, ...(row.botId ? { botId: row.botId } : {}), at: row.at, read: true, snoozedUntil: null,
        duplicates: 1, bulk: row.bulk ?? "ok", toolKind: "command", link: { threadId: row.threadId, messageId: `msg-${row.id}` },
      }));
      if (path.includes("includeSnoozed=true")) items.push(...server.later);
      return { items, total: items.length, unread: 0, decisions: items.length, questions: 0, page: 0, pageSize: 25, ...server.extra };
    }
    const messages = path.match(/^\/api\/threads\/([^/]+)\/messages\?around=msg-([^&]+)/);
    if (messages) {
      await server.delay;
      const row = server.rows.find(entry => entry.id === messages[2]);
      return { messages: row ? [{ id: `msg-${row.id}`, card: { title: "Approval needed", subtitle: `ls ${row.id}`, options: ["Allow", "Deny"], requestId: `req-${row.id}`, tool: "Bash", lowRisk: true, ...row.card } }] : [] };
    }
    if (/^\/api\/threads\/[^/]+\/respond$/.test(path)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const id = String(body.requestId ?? body.requestHandle ?? "").replace(/^req-/, "");
      if (server.fail) throw new Error("Offline");
      server.answers.push(id); server.posts.push(body);
      server.rows = server.rows.filter(entry => entry.id !== id);
      return { ok: true, outcome: body.behavior === "allow" ? server.outcome : undefined };
    }
    if (path === "/api/inbox/approve-all/preview") return {
      batchId: "batch", more: 0, excluded: [], eligible: server.rows.filter(row => !row.bulk || row.bulk === "ok").map(row => ({
        threadId: row.threadId, requestId: `req-${row.id}`, messageId: `msg-${row.id}`, botId: row.botId, wants: row.id,
        kindLine: "command", digest: row.id, card: { tool: "Bash", subtitle: `ls ${row.id}` },
      })),
    };
    if (path === "/api/inbox/approve-all/surface") return { show: true, app: "desktop" };
    return {};
  };
  const real = await original<typeof import("@/state/store")>();
  const store = () => ({ state: { ...real.initialState, instances: engines.instances,
    config: { flux: { configured: true } }, bots: ["Wren", "Elm", "Pine", "Oak"].map(id => ({
      id, name: id, engineRev: 4, threadId: "main", tasks: [], modelSelection: { instanceId: "old", model: "example" },
    })) }, dispatch: engines.dispatch });
  return { ...real, api, useStore: store, useStoreIfAny: () => engines.instances.length ? store() : undefined };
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
  server.outcome = undefined; server.rows = []; server.listed = null; server.answers = []; server.extra = {}; server.later = []; server.delay = null; server.fail = false; server.posts = []; localStorage.clear();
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

const named = (label: string) => [...document.querySelectorAll("button")].find(button => button.textContent === label);
const entry = (id: string) => document.querySelector<HTMLElement>(`[data-needs-row="item-${id}"]`)!;

it("orders by urgency and remembers By bot with connections first and independent approval scopes", async () => {
  server.rows = [
    { ...rows("second", ["ask"], 1, "Fern")[0]!, segment: "question", bulk: "not-approval" },
    ...rows("first", ["a", "b"], 2), ...rows("second", ["c"], 4, "Fern"),
    { ...rows("third", ["link"], 9, "Leaf")[0]!, segment: "connection", bulk: "not-approval" },
  ];
  await render();
  expect(shown()).toEqual(["item-link", "item-a", "item-c", "item-b", "item-ask"]);
  await click(named("By bot"));
  expect(shown()).toEqual(["item-link", "item-ask", "item-c", "item-a", "item-b"]);
  await act(async () => root.render(null));
  await render();
  expect(named("By bot")?.getAttribute("aria-checked")).toBe("true");
  await click(bulk()[0]);
  expect(server.answers).toEqual(["a", "b"]);
  await click(named("By urgency"));
  expect(shown()).toEqual(["item-link", "item-c", "item-ask"]);
});

it("opens all risky requests with facts before a one-time answer and no task grant", async () => {
  server.rows = ["delete", "message", "pay", "sensitive"].map((bulk, i) => ({
    ...rows("first", [bulk], i)[0]!, bulk, card: { taskAllowKey: "scope",
      ...(bulk === "message" ? { grantRequest: { rows: [{ app: "Mail", action: "Send", destinations: ["team@example.test"], findings: [] }] } } : {}),
      ...(bulk === "sensitive" ? { publish: { files: [{ path: "guide.txt" }], url: "https://example.test/guide" } } : {}),
    },
  }));
  await render();
  expect(entry("message").textContent).toContain("team@example.test");
  expect(entry("delete").textContent).toContain("File names not provided");
  expect(entry("pay").textContent).toContain("Address not provided");
  expect(entry("sensitive").textContent).toContain("guide.txt");
  expect(entry("sensitive").textContent).toContain("https://example.test/guide");
  for (const row of server.rows) {
    expect(entry(row.id).textContent).toContain("Allow once");
    expect(entry(row.id).textContent).toContain("Deny");
    expect(entry(row.id).textContent).not.toContain("Allow for this task");
  }
  expect(bulk()).toEqual([]);
  await click(named("Deny"));
  await click(named("Allow once"));
  expect(server.posts).toEqual([{ requestId: "req-delete", behavior: "deny", message: "Denied by the user." }, { requestId: "req-message", behavior: "allow" }]);
});

it("opening a risky task request manually still offers no task grant", async () => {
  server.rows = [{ ...rows("first", ["a"], 0)[0]!, bulk: "delete", card: { taskAllowKey: "scope" } }];
  await render();
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-open]")!);
  expect(entry("a").textContent).not.toContain("Allow once");
  expect(entry("a").textContent).not.toContain("Deny");
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-open]")!);
  expect(entry("a").textContent).toContain("Allow once");
  expect(entry("a").textContent).not.toContain("Allow for this task");
});

it("a held connection stays in place during the first approval read", async () => {
  const connection: InboxItem = {
    id: "item-link", version: "1", kind: "connection", segment: "connection", status: "pending", decision: true,
    title: "Sign in to Mail", summary: "", sourceLabel: "Fern · Chat", at: 1, read: true, toRead: false,
    snoozedUntil: null, duplicates: 1, link: { threadId: "mail", messageId: "sign" },
  };
  server.listed = [connection];
  await render();
  const target = entry("link").querySelector<HTMLButtonElement>("[data-needs-open]")!;
  await act(async () => { target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  let release!: () => void;
  server.delay = new Promise<void>(done => { release = done; });
  server.rows = rows("first", ["a"], 2);
  server.listed.push({ ...connection, id: "item-a", kind: "request", segment: "approval", title: "Approval needed",
    bulk: "ok", toolKind: "command", link: { threadId: "thread-first", messageId: "msg-a" } });
  await act(async () => emitInboxChanged());
  await settle();
  expect(target.isConnected, "the original sign-in control stays mounted").toBe(true);
  expect(shown()).toEqual(["item-link", "item-a"]);
  await act(async () => release());
  await settle();
  expect(entry("link").querySelector("[data-needs-open]")).toBe(target);
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-quick]")!);
  expect(server.answers).toEqual(["a"]);
});

const { usePendingApprovals } = await import("../usePendingApprovals");
const { needsPageSummary } = await import("./NeedsYouPage");
const counts = { approvals: 1, connections: 0, questions: 0, decisions: 2, snoozedOwed: 2, backupFailed: { at: 1, sentence: "Copy stopped" } };
function Badge() {
  const { decisions } = usePendingApprovals(true, true);
  return createElement("output", null, decisions);
}
it("keeps reminders and notices out of the rail", async () => {
  server.extra = counts;
  await act(async () => root.render(createElement(Badge)));
  await settle();
  expect(document.querySelector("output")?.textContent).toBe("1");
});
it("keeps reminders and notices out of Today's waiting summary", () => {
  expect(needsPageSummary({ ...counts, items: [] } as unknown as import("../../../shared/inbox").InboxPage, Date.now(), () => {}).rowsCount).toBe(1);
});
it("shows the live tab number without backup notices", async () => {
  server.rows = rows("first", ["a"], 1);
  server.extra = counts;
  await render();
  expect(document.querySelector('nav [aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Needs you (1)");
});
it("puts backup notices in Worth a look after waiting requests", async () => {
  server.rows = rows("first", ["a"], 1);
  server.extra = counts;
  await render();
  const look = [...document.querySelectorAll("h2")].find(h => h.textContent === "Worth a look");
  expect(look?.closest("section")?.textContent).toContain("Backups");
  expect(entry("a").compareDocumentPosition(look!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("shows the price once in Worth a look, uncounted, with a way to Images", async () => {
  const model = "flux-image-fast", line = "It costs more per picture.";
  server.extra = { imagePrice: { model, line } };
  const open = vi.fn();
  let visible!: (ratio: number) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: object[]) => void) {
      visible = ratio => callback([{ isIntersecting: true, intersectionRatio: ratio }]);
    }
    observe() {}
    disconnect() {}
  });
  try {
    await act(async () => root.render(createElement(Inbox, { door: true, onOpen: () => {}, onOpenSettingsPage: open })));
    await settle();
    const look = () => [...document.querySelectorAll("h2")].find(h => h.textContent === "Worth a look")?.closest("section");
    expect(look()?.textContent ?? "").toContain(line);
    expect(document.querySelector('nav [aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Needs you");
    await act(async () => visible(0.2));
    expect(server.posts).toEqual([]);
    await act(async () => visible(1));
    expect(server.posts).toEqual([{ imagePriceSeen: model }]);
    server.extra = { imagePrice: { model } };
    await act(async () => emitInboxChanged());
    await settle();
    expect(look()?.textContent ?? "").toContain(line);
    expect(look()?.querySelector("button")?.textContent).toBe("Choose another model");
    await click(named("Choose another model"));
    expect(open).toHaveBeenCalledWith("images");
    expect(server.posts).toHaveLength(1);
    server.extra = {};
    await act(async () => emitInboxChanged());
    await settle();
    expect(look()).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

it("opens a typed decision from Answer without submitting it", async () => {
  server.rows = [{ ...rows("first", ["text"], 1)[0]!, segment: "question", bulk: "not-approval", card: {
    tool: undefined, questions: [{ id: "q", question: "Which title?", options: [], allowOther: true, multiSelect: false }],
  } }];
  await render();
  await click(named("Answer"));
  expect(entry("text").querySelector("textarea, input")).toBeTruthy();
  expect(server.posts).toEqual([]);
});
it("offers working look-back links even before the first request", async () => {
  await render();
  expect(document.body.textContent).toContain("Look back");
  await click([...document.querySelectorAll("section button")].find((b): b is HTMLButtonElement => b.textContent === "Results"));
  expect(document.querySelector('nav [aria-pressed="true"]')?.textContent).toContain("Results");
});

it("names the return time while Show snoozed keeps the live total", async () => {
  server.rows = rows("first", ["a"], 1);
  const until = new Date();
  until.setDate(until.getDate() + 1);
  until.setHours(15, 0, 0, 0);
  server.extra = { ...counts, backupFailed: null, decisions: 1, snoozedOwed: 1 };
  server.later = [{ id: "later", kind: "request", status: "pending", segment: "approval", decision: true, sourceLabel: "Fern", at: 1,
    title: "Later request", snoozedUntil: until.getTime(), link: { threadId: "t", messageId: "later" } }];
  await render();
  expect(document.body.textContent).toMatch(/1 more comes back at .*3:00|1 more comes back at .*15:00/);
  await click(named("Show snoozed"));
  expect(shown()).toContain("later");
  expect(document.querySelector('nav [aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Needs you (1)");
  await click(named("Hide snoozed"));
  expect(shown()).toEqual(["item-a"]);
});

it("clears a search without changing tabs", async () => {
  server.rows = rows("first", ["a"], 1);
  await render();
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Fern");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.requestSubmit());
  await settle();
  await click(named("Clear search"));
  expect(input.value).toBe("");
  expect(shown()).toEqual(["item-a"]);
});

it("keeps an uncertain answer actionable and points to Refresh", async () => {
  server.rows = rows("first", ["a"], 1);
  server.fail = true;
  await render();
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-quick]")!);
  expect(entry("a").textContent).toContain("Your answer has not been confirmed yet.");
  expect(entry("a").textContent).toContain("Refresh");
  expect(server.posts).toEqual([]);
});

it.each(["allowed-once", "rejected", undefined])("reports the decision on the held row without offering Undo (outcome %s)", async outcome => {
  server.outcome = outcome;
  server.rows = rows("first", ["a", "b"], 1);
  await render();
  await act(async () => { entry("a").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-quick]")!);
  const receipt = document.querySelector('[data-needs-resolved="item-a"]');
  expect(server.posts).toEqual([expect.objectContaining({ behavior: "allow" })]);
  if (outcome === "allowed-once") expect(receipt?.textContent).toContain("Approved");
  else if (outcome === "rejected") expect(receipt?.textContent).toContain("Answered · Denied");
  else {
    expect(receipt?.textContent).toContain("Answered");
    expect(receipt?.textContent).not.toContain("Approved");
  }
  expect(receipt?.querySelector("button")).toBeNull();
  expect(shown()).toEqual(["item-b"]);
});

it("offers Approve all for two approvals even when only one can go together", async () => {
  server.rows = [rows("first", ["a"], 1)[0]!, { ...rows("second", ["b"], 2)[0]!, bulk: "delete" }];
  await render();
  const button = document.querySelector<HTMLButtonElement>("[data-approve-all]");
  expect(button?.disabled).toBe(false);
  expect(button?.textContent).toContain("Approve all 1");
  expect(button?.parentElement?.textContent).toMatch(/1 need.*look/);
  await click(button!);
  expect(server.posts).toEqual([]);
});

it("an only approval keeps its own Approve and has no bulk action", async () => {
  server.rows = rows("first", ["a"], 1);
  await render();
  expect(document.querySelector("[data-approve-all]")).toBeNull();
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-quick]")!);
  expect(server.answers).toEqual(["a"]);
});

it("a pointer moving before the first read cannot leave the owner without answers", async () => {
  server.rows = rows("first", ["a", "b"], 1);
  let release!: () => void;
  server.delay = new Promise<void>(resolve => { release = resolve; });
  await render();
  await act(async () => {
    const target = document.querySelector("[data-needs-row]") ?? document.querySelector('[data-box-body]')!;
    target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 24 }));
  });
  await act(async () => release());
  await settle();
  expect(entry("a").textContent).toContain("Approve");
  await click(entry("a").querySelector<HTMLButtonElement>("[data-needs-quick]")!);
  expect(server.answers).toEqual(["a"]);
  expect(entry("b").textContent).toContain("Approve");
});

const account = { instanceId: "plan", displayName: "Studio", driverKind: "codex", snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: "gpt", options: [{ id: "gpt" }] } };
afterEach(() => {
  engines.setup = null; engines.instances = []; engines.spent = false; engines.writes = []; engines.refresh.mockClear(); engines.dispatch.mockClear();
});

it("spent Flux offers only a verified subscription and opens Models without switching", async () => {
  engines.spent = true;
  engines.instances = [account, { ...account, instanceId: "key", displayName: "Metered", snapshot: { ...account.snapshot, billing: "metered" } },
    { ...account, instanceId: "checking", displayName: "Pending", snapshot: { ...account.snapshot, authUnverified: true } }];
  await render();
  const card = document.querySelector("[data-needs-flux]")!;
  expect(card.textContent).not.toMatch(/Metered|Pending/);
  const plan = [...card.querySelectorAll("button")].find(button => /Studio.*subscription/i.test(button.textContent ?? ""));
  expect(plan?.textContent ?? "").toMatch(/Studio.*subscription/i);
  await click(plan);
  expect(engines.dispatch.mock.calls).toEqual([[expect.objectContaining({ type: "toggleAppSettings", section: "models" })]]);
  expect(engines.writes).toEqual([]);
});

async function signedOut() {
  const usedBy = ["Wren", "Elm", "Pine", "Oak"].map(name => ({ id: name, name }));
  engines.setup = { agents: [{ id: "fuigo" }], signedOutAgents: [{ id: "old", name: "Old", usedBy: [...usedBy, { ...usedBy[0], threadId: "notes" }] }] };
  engines.instances = [{ ...account, instanceId: "old", snapshot: { state: "available", authenticated: false } }, { ...account, driverKind: "fuigoAgent", instanceId: "fuigo", models: { default: "flux-auto", options: [{ id: "flux-auto" }] } }];
  await render();
  return [...document.querySelectorAll<HTMLButtonElement>("[data-engine-choices] button")].filter(button => button.textContent === "Use instantly with Flux Router");
}

it("switching engines names every bot and chat and the payer before the press", async () => {
  const buttons = await signedOut();
  expect(buttons).toHaveLength(5);
  for (const button of buttons) expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toMatch(/Flux credit/i);
  expect(buttons[0].closest("li")?.textContent).toMatch(/Wren.*Elm.*Pine.*Oak.*Wren.*notes/);
  expect(engines.writes).toEqual([]);
});

it("switching engines reports the unconfirmed chat separately and refreshes the list", async () => {
  const buttons = await signedOut();
  for (const [i, button] of buttons.entries()) {
    await click(button);
    expect(engines.writes).toHaveLength(i + 1);
  }
  expect(engines.writes).toEqual(["Wren", "Elm", "Pine", "Oak", "Wren"].map((id, i) =>
    `/api/bots/${id}/use-fuigo:${i === 4 ? "notes" : ""}:4:true:old`));
  expect(engines.refresh).toHaveBeenCalledTimes(4);
  expect(document.querySelectorAll('[data-engine-choices] [role="alert"]')).toHaveLength(1);
  const last = buttons[4].closest("[data-engine-choices]")!;
  expect(last.parentElement?.textContent).toMatch(/Wren.*notes/);
  expect(last.querySelector('[role="alert"]')?.textContent).toMatch(/Check this chat/);
});
