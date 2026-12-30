// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { Composer } from "../components/Composer";
import { GroupTaskPicker, TaskPicker } from "../components/TaskPicker";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore, type Action, type Bot, type Group } from "./store";

const transport = fetch;
let server: VerificationServer, headers: Record<string, string>, restore: () => void;
let member: Bot, main: Group, second: Group, stale: Group;
beforeAll(async () => {
  restore = installDOMHarness();
  server = await launchVerificationServer(process.env);
  const proof = await (await transport(server.info.url + "/api/desktop-secret")).json();
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  async function request(path: string, body?: object) {
    const response = await transport(server.info.url + path, { headers, method: body ? "POST" : "GET", body: JSON.stringify(body) });
    expect(response.ok, path).toBe(true);
    return response.json();
  }
  const model = (await request("/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "verification").models.options[0].id;
  member = (await request("/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model } })).bot;
  const project = (await request("/api/projects", { clientId: "delete-draft", purpose: "Notes", mode: "chat", members: [member.id], leadBotId: member.id })).group;
  const room = async () => (await request("/api/bots")).groups.find((row: Group) => row.id === project.id);
  main = await room();
  await request(`/api/groups/${main.id}/tasks`, { title: "Second" });
  second = await room();
  await request(`/api/groups/${main.id}/tasks`, { title: "Removed" });
  stale = await room();
  expect((await transport(`${server.info.url}/api/groups/${main.id}/tasks/${stale.threadId}`, { method: "DELETE", headers })).status).toBe(200);
}, 60_000);
afterAll(async () => { restore?.(); await server?.close(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = (label: string) => [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === label || el.ariaLabel === label);
const press = async (label: string) => { await act(async () => button(label)!.click()); await flush(); };

it.each(["Main", "Second", "stale task", "bot refusal", "bot busy", "server error", "network", "abort", "bot delete refused", "bot delete retry"] as const)(
  "Delete keeps unsent words until confirmation: %s", async kind => {
    const group = kind === "Main" ? main : kind === "Second" ? second : kind === "stale task" ? stale : undefined;
    const wholeBot = kind.startsWith("bot delete");
    const confirmed = kind === "Second" || kind === "bot busy" || kind === "bot delete retry";
    const subject = crypto.randomUUID();
    const bot = group ? member : { ...member, threadId: crypto.randomUUID() };
    if (!group) bot.tasks = [{ threadId: bot.threadId, title: "Notes", createdAt: 1 }];
    const threadId = group?.threadId ?? bot.threadId;
    const draftId = group ? `group:${group.id}:${threadId}` : `bot:${bot.id}:${threadId}`;
    const path = group ? `/api/groups/${group.id}` : `/api/bots/${bot.id}`;
    const deletes: string[] = [], posted: string[] = [];
    let online = false;
    let answer!: Promise<Response>;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("EventSource", class { close() {} });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      // H211 (b2): one fixed fixture Forget stamp, learned at hydrate before any press; an automatic repeat carries ?autoRetry=<it>
      if (url.endsWith("/api/forget-stamp")) return Response.json({ stamp: "fixture-forget-stamp-1" });
      if (url.endsWith("/api/config")) return Response.json({ surface: "remote", composio: {}, profile: { subject, email: "" } });
      if (url.endsWith("/api/instances")) return Response.json({ instances: [] });
      if (url.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
      if (url.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
      if (url.includes("/api/bots?view=sidebar")) return Response.json({ bots: [bot], groups: group ? [group] : [] });
      if (init?.method === "DELETE") {
        deletes.push(url);
        if (kind === "server error") return Response.json({ error: "unavailable" }, { status: 500 });
        if (kind === "network" || (kind === "bot delete retry" && deletes.length === 1)) throw new TypeError("offline");
        if (kind === "abort") throw new DOMException("cancelled", "AbortError");
        if (kind === "bot busy" && deletes.length === 1) return Response.json({ code: "DATABASE_BUSY" }, { status: 503 });
        await held;
        answer = group ? transport(server.info.url + url, { ...init, headers }) :
          Promise.resolve(confirmed ? Response.json({ ok: true }) : Response.json({ error: "refused" }, { status: 409 }));
        return answer;
      }
      if (init?.method === "POST" && url.split("?")[0]!.endsWith("/messages")) {
        const { text } = JSON.parse(String(init.body));
        if (!online && text === "kept") return Response.json({ error: "refused" }, { status: 400 });
        if (!online) throw new TypeError("offline");
        posted.push(text);
        return Response.json({ ok: true });
      }
      return Response.json({});
    });

    let dispatch!: (action: Action) => void;
    let sending: string[] = [];
    function Page() {
      const store = useStore();
      dispatch = store.dispatch;
      sending = (store.state.pendingQueued[threadId] ?? []).filter(row => row.sending).map(row => row.text).sort();
      const compact = { placeholder: "Message", sendLabel: "Send" };
      return h("main", null, group ? h(GroupTaskPicker, { group }) : h(TaskPicker, { bot }),
        h(Composer, group ? { group, members: [bot], compact } : { bot, compact }));
    }
    mount(h(StoreProvider, null, h(Page)));
    await flush(1200);
    // A non-composer send can be waiting in storage or only in this tab when storage is full.
    const save = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "murage-send-outbox-1026" && value.includes('"text":"volatile"')) throw new DOMException("full", "QuotaExceededError");
      save.call(this, key, value);
    });
    for (const text of ["earlier", "kept", "pending", "ordinary", "volatile"]) {
      const words = { text, threadId, keep: text === "kept" || text === "pending" ? { text, draftId } : undefined, onError: () => true };
      await act(async () => dispatch(group ? { ...words, type: "sendGroup", groupId: group.id } : { ...words, type: "send", botId: bot.id }));
      await flush(150);
      if (text === "earlier") {
        // An older renderer wrote ordinary sends to this key. Keep its actual pending entry and retry timer.
        localStorage.setItem("murage-send-outbox", localStorage.getItem("murage-send-outbox-1026")!);
        localStorage.removeItem("murage-send-outbox-1026");
      }
    }
    await act(async () => dispatch(wholeBot
      ? { type: "sendGroup", groupId: main.id, threadId: main.threadId, text: "sibling" }
      : group ? { type: "sendGroup", groupId: group.id, threadId: group === main ? second.threadId : main.threadId, text: "sibling" }
      : { type: "send", botId: bot.id, threadId: member.threadId, text: "sibling" }));
    await flush(100);
    const field = document.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "typed");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(150);
    const key = `murage-dr2:${subject}:${draftId}`;
    const words = () => ({
      sending, live: field.value, disk: JSON.parse(localStorage.getItem(key) ?? "{}").text,
      earlier: JSON.parse(localStorage.getItem("murage-send-outbox") ?? "[]").map((row: { text: string }) => row.text),
      pending: JSON.parse(localStorage.getItem("murage-send-outbox-1026") ?? "[]").map((row: { text: string }) => row.text),
      kept: JSON.parse(localStorage.getItem("murage-draft-failed-sends") ?? "{}")[draftId]?.map((row: { text: string }) => row.text) ?? [],
      retry: !!button("Retry"),
    });
    const full = {
      live: "typed", disk: "typed", earlier: ["earlier"], pending: ["pending", "ordinary", "sibling"],
      sending: ["earlier", "ordinary", "pending", "volatile"], kept: ["kept"], retry: true,
    };
    expect(words()).toEqual(full);
    const remove = vi.spyOn(Storage.prototype, "removeItem");
    if (wholeBot) {
      await act(async () => dispatch({ type: "deleteBot", source: "local", botId: bot.id, attempt: crypto.randomUUID() }));
    } else {
      await press("Chat list");
      const actions = document.querySelector<HTMLButtonElement>('[data-task-nav][aria-current]')!.parentElement!.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
      await act(async () => actions.click());
      await press("Delete chat");
      await press("Delete");
    }
    await flush(100);
    const waiting = words();
    await act(async () => { release(); });
    await flush(1000);
    if (group) {
      await act(async () => { expect((await answer).status).toBe(confirmed ? 200 : kind === "stale task" ? 404 : 409); });
    }
    await flush(100);
    const after = words();
    const removals = remove.mock.calls.filter(([name]) => name === key).length;
    online = true;
    await flush(6000);
    if (button("Retry")) await press("Retry");
    if (field.value) await press("Send");
    await flush(250);
    const target = wholeBot ? path : path + "/tasks/" + threadId;
    expect({ deletes, waiting, after, removals, posted: posted.sort() }).toEqual({
      deletes: Array(kind === "bot busy" || kind === "bot delete retry" ? 2 : 1).fill(target), waiting: full,
      after: confirmed ? { sending: [], live: "", disk: undefined, earlier: [], pending: ["sibling"], kept: [], retry: false } : full,
      removals: confirmed ? 1 : 0, posted: confirmed ? ["sibling"] : ["earlier", "kept", "ordinary", "pending", "sibling", "typed", "volatile"],
    });
  });
