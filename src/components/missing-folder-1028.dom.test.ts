// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { openSse } from "../../server/testing/sse";
import { launchVerificationServer } from "../../scripts/control-murage";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale } from "../lib/i18n";
import { MessagesList } from "./ChatView";
import { Transcript } from "./GroupView";

const fixture = vi.hoisted(() => ({ computer: true, dispatch: vi.fn(), state: {
  config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [], bots: [], focusMessage: null,
} as any }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => fixture, useStoreSelector: () => fixture.state,
  useStoreSnapshot: () => () => fixture.state, api: vi.fn(async () => ({})),
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useOwnersComputer: () => fixture.computer }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await setLocale("en"); await settle(); fixture.dispatch.mockReset(); fixture.computer = true; });

const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const view = (bot: any, messages: any[], group?: any) => {
  const props = { messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
  return mount(group ? h(Transcript, { ...props, group, members: [bot] }) :
    h(MessagesList, { ...props, bot, editingId: null, editDrafts: {}, lastBotTextId: undefined, canRetryLast: true, engine: undefined,
      onStartEdit: vi.fn(), onCancelEdit: vi.fn(), onSubmitEdit: vi.fn(), onDraftEdit: vi.fn(), onRegenerate: vi.fn() }));
};

it.each(["direct", "delegate", "ask", "room"])("missing folder on %s reaches the right bot's settings", async path => {
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const file = join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(readFileSync(file, "utf8"));
    for (const mode of ["plain", "delegate-peer", "ask-peer"]) cfg.instances[mode] = {
      driver: "grokAgent", config: { cli: join(process.cwd(), "server/testing/fake-acp-cli.ts"), fullAuto: true },
      environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready",
        FAKE_ACP_MODE: mode, FAKE_ACP_DELEGATE_TO: "Sable" }
    };
    writeFileSync(file, JSON.stringify(cfg));
  ` });
  try {
    const { url, dataDir } = server.info;
    const { secret } = await fetch(url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
    const api = async (route: string, body?: unknown, method = body ? "POST" : "GET") => {
      const r = await fetch(url + "/api/" + route, { method, headers: { "content-type": "application/json",
        "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify(body) });
      expect(r.ok, route + " " + r.status).toBe(true);
      return r.json() as Promise<any>;
    };
    const bot = async (name: string, instanceId: string) => {
      const { bot } = await api("bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
      await api("bots/" + bot.id, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false }, "PATCH");
      return bot;
    };
    const target = await bot("Sable", "plain");
    const peer = path === "delegate" || path === "ask";
    const source = peer ? await bot("Nova", path + "-peer") : target;
    const room = path === "room" && (await api("groups", { name: "Study", memberIds: [target.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: target.id } } })).group;
    const folder = join(dataDir, "chosen-work");
    mkdirSync(folder);
    const route = room ? "groups/" + room.id : "bots/" + target.id;
    await api(route, { cwd: folder }, "PATCH");
    renameSync(folder, folder + "-away");
    const threadId = room ? room.threadId : source.threadId;
    await api((room ? route : "bots/" + source.id) + "/messages", { threadId, text: path === "ask" ? "Ask Sable to reply." : peer ? "please hand this to @Sable" : "Hello" });
    const read = async (id: string) => (await api("threads/" + id + "/messages?limit=100")).messages as any[];
    let rows: any[] = [];
    await expect.poll(async () => {
      rows = await read(threadId);
      return rows.some(m => path === "delegate" ? m.delegationHeld : m.tool?.ok === false);
    }, { timeout: 20000 }).toBe(true);
    const roster = await api("bots?view=sidebar");
    fixture.state.bots = roster.bots;
    const worker = roster.bots.find((b: any) => b.id === target.id);
    const group = room && roster.groups.find((g: any) => g.id === room.id);
    if (room) {
      expect(group.pinnedCwd).toBe(folder);
      const change = await fetch(url + "/api/" + route, { method: "PATCH", headers: { "content-type": "application/json",
        "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify({ cwd: folder + "-away" }) });
      expect(change.status).toBe(409);
    }
    const replies = async () => (await read(worker.threadId)).filter(m => m.role === "bot" && m.text === "hello from fake acp");
    if (peer) {
      expect(await replies()).toHaveLength(0);
      const ref = (await read(worker.threadId)).filter(m => m.tool?.ok === false);
      expect.soft(ref.length).toBeGreaterThan(0);
      expect.soft(ref.every(m => m.startFailure?.code === "working_folder_missing")).toBe(true);
    }
    const failed = rows.filter(m => m.tool?.ok === false);
    expect(JSON.stringify(failed)).not.toContain(folder);
    expect.soft(failed.find(m => m.startFailure)?.startFailure).toMatchObject({ code: "working_folder_missing", botId: target.id });
    const app = view(source, failed, group);
    await settle();
    expect.soft(document.body.textContent).toContain("Sable can't find its folder");
    const retry = path === "direct";
    const message = () => document.querySelector(".lk-error-text")?.textContent;
    expect.soft(message()).toBe(`The folder ${folder} can't be found. Restore it${retry ? ", then press Send again" : ""}. To use a new folder, start a new task.`);
    expect.soft(Boolean(button("Send again")?.closest(".lk-error"))).toBe(retry);
    app.unmount();
    await setLocale("de");
    const german = view(source, failed, group);
    await settle();
    expect.soft(message()).toBe(`Der Ordner ${folder} wurde nicht gefunden. Stelle ihn wieder her${retry ? " und drücke dann auf „Erneut senden“" : ""}. Für einen neuen Ordner starte eine neue Aufgabe.`);
    expect.soft(Boolean(button("Ordner auswählen"))).toBe(true);
    expect.soft(Boolean(button("Erneut senden")?.closest(".lk-error"))).toBe(retry);
    german.unmount();
    await setLocale("en");
    const english = view(source, failed, group);
    await settle();
    expect.soft(document.body.textContent).not.toMatch(/Models & engines|Open Settings/);
    await act(async () => button("Choose folder")?.click());
    expect.soft(fixture.dispatch.mock.calls.map(([a]) => a)).toContainEqual({ type: "toggleSettings", open: true, botId: target.id,
      intent: { section: "access", anchor: "bot-setting-folder" } });
    if (path === "direct") expect.soft(button("Send again")).toBeTruthy();
    if (path === "delegate") {
      const held = rows.find(m => m.delegationHeld).delegationHeld.id;
      expect(button("Dismiss")).toBeTruthy();
      expect(button("Send again")).toBeTruthy();
      expect(fixture.dispatch.mock.calls.some(([a]) => a.type === "resendDelegation")).toBe(false);
      renameSync(folder + "-away", folder);
      fixture.dispatch.mockImplementation(a => {
        if (a.type === "resendDelegation") void api("delegations/" + a.delegationId + "/send-again", { threadId: a.threadId }).then(a.settled.resolve, a.settled.reject);
      });
      await act(async () => { button("Send again")!.click(); });
      expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "resendDelegation", delegationId: held, threadId }));
      await expect.poll(async () => (await replies()).length,
        { timeout: 15000 }).toBe(1);
      expect((await read(threadId)).some(m => m.delegationHeld)).toBe(false);
    }
    english.unmount();
    fixture.computer = false;
    const remote = view(source, failed, group);
    await settle();
    expect.soft(document.body.textContent).toContain("Sable can't find its folder");
    expect.soft(message()).toBe("The folder can't be found. The owner can restore it or choose a new folder for new tasks.");
    expect(document.body.textContent).not.toContain(folder);
    expect(button("Choose folder")).toBeUndefined();
    remote.unmount();
    await setLocale("de");
    view(source, failed, group);
    await settle();
    expect.soft(message()).toBe("Der Ordner wurde nicht gefunden. Der Eigentümer kann ihn wiederherstellen oder für neue Aufgaben einen neuen Ordner wählen.");
    expect(document.body.textContent).not.toContain(folder);
    expect(button("Ordner auswählen")).toBeUndefined();

    if (path === "direct") {
      // Send again forks the last user message on the same task, which still uses its original folder.
      const resend = async () => {
        const last = (await read(threadId)).findLast(m => m.role === "user");
        await api(route + "/messages/" + last.id + "/edit", { threadId, text: last.text, sendId: crypto.randomUUID() });
      };
      await api(route, { cwd: folder + "-away" }, "PATCH");
      await resend();
      await expect.poll(async () => (await read(threadId)).some(m => m.startFailure?.code === "working_folder_missing" &&
        !failed.some(old => old.id === m.id))).toBe(true);
      expect(await replies()).toHaveLength(0);
      renameSync(folder + "-away", folder);
      const events = await openSse(url + "/api/events", { "x-murage-surface": "desktop", "x-murage-surface-secret": secret });
      try {
        await resend();
        await events.until(event => event.threadId === threadId && event.message?.text === "hello from fake acp");
        expect(await replies()).toHaveLength(1);
      } finally { events.close(); }
    }
  } finally { await server.close(); }
});

it("a matching sentence or a different working folder refusal never offers Choose folder", async () => {
  const bot = { id: "worker", threadId: "chat", name: "Sable", modelSelection: { instanceId: "plain" } };
  fixture.state.bots = [bot];
  view(bot, [{ id: "line", role: "bot", kind: "activity", at: 1, tool: { name: "error: Sable could not start: its working folder is missing", ok: false, localFailure: "working-folder" } }]);
  await settle();
  expect(document.body.textContent).toContain("working folder");
  expect(button("Choose folder")).toBeUndefined();
});

it.each([true, false])("only the owner's computer gets the exact destination pin and chooser (computer %s)", async computer => {
  fixture.computer = computer;
  const worker = { id: "worker", threadId: "other", name: "Sable", cwd: "/different", tasks: [
    { threadId: "other", cwd: "/unrelated" }, { threadId: "failed", cwd: "/old-work" },
  ] };
  fixture.state.bots = [worker];
  const sender = { id: "lead", name: "Nova", threadId: "source", modelSelection: { instanceId: "plain" } };
  view(sender, [{ id: "row", role: "bot", kind: "activity", murageLine: true, at: 1,
    startFailure: { code: "working_folder_missing", name: "Sable", botId: "worker", threadId: "failed" },
    tool: { name: "error: other words", ok: false } }]);
  await settle();
  expect.soft(document.body.textContent).toContain("Sable can't find its folder");
  expect.soft(document.body.textContent?.includes("/old-work")).toBe(computer);
  expect.soft(Boolean(button("Choose folder"))).toBe(computer);
  expect(document.body.textContent).not.toMatch(/different|unrelated|Models & engines|Open Settings/);
  expect(button("Send again")).toBeUndefined();
});
