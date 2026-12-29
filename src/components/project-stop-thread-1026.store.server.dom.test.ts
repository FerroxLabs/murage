// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// q1026-stopthread (MAIN r248 item 1): Stop and Inject in one project thread leave the project's other threads running, and the box of
// an idle thread does not say the team is working because another thread is. The real StoreProvider, GroupView and Composer run against
// a booted Murage server through the app's own api() and event stream; each bot's engine holds its turn until its gate file exists,
// then answers.
import { DatabaseSync } from "node:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server", "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, restore: () => void;
const bots: Record<"lead" | "finch" | "wren", string> = { lead: "", finch: "", wren: "" };
type BotName = keyof typeof bots;
/** What the page itself posted to /interrupt. */
let interrupts: unknown[] = [];
const remote = async (method: string, path: string, body?: unknown) => (await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
const gate = (bot: BotName) => join(server.info.dataDir, `gate-${bot}`);
const finish = (bot: BotName) => writeFileSync(gate(bot), "");
const room = async (id: string) => ((await remote("GET", "/api/bots?messages=0")).groups as any[]).find((g) => g.id === id);
const working = async (id: string) => Object.keys((await room(id)).workingThreads ?? {}).sort();
const queued = (threadId: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT 1 FROM room_requests WHERE target_thread_id=? AND state='queued'").all(threadId).length; } finally { db.close(); }
};
const answers = async (threadId: string) => ((await remote("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[])
  .filter((row) => row.role === "bot" && row.kind === "text" && !row.murageLine).map((row) => row.text as string);

class BrowserEvents {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  controller = new AbortController();
  static all: BrowserEvents[] = [];
  constructor(url: string) { BrowserEvents.all.push(this); void this.read(url); }
  async read(url: string) {
    try {
      const response = await transport(new URL(url, server.info.url), { signal: this.controller.signal });
      this.onopen?.();
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const id = block.split("\n").find((l) => l.startsWith("id: "))?.slice(4) ?? "";
          for (const l of block.split("\n")) if (l.startsWith("data: ")) this.onmessage?.({ data: l.slice(6), lastEventId: id });
        }
      }
    } catch (error) { if (!this.controller.signal.aborted) throw error; }
  }
  close() { this.controller.abort(); }
}

function Page({ id }: { id: string }) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((row) => row.id === id);
  useEffect(() => { if (group) dispatch({ type: "select", id }); }, [Boolean(group)]);
  return group && !group.messagesUnloaded ? h(GroupView, { group }) : null;
}
const openPage = async (id: string) => {
  interrupts = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/interrupt")) interrupts.push(init?.body ? JSON.parse(String(init.body)) : null);
    return transport(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init);
  });
  vi.stubGlobal("EventSource", BrowserEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(box()));
};
const box = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Message "]');
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const press = async (label: string) => { const el = button(label); if (el) await act(async () => { el.click(); }); return Boolean(el); };
/** The box in words: its placeholder text, wherever this layout draws it. */
const boxText = () => `${box()?.placeholder ?? ""} ${box()?.parentElement?.textContent ?? ""}`;
const teamWorking = () => /is working/.test(boxText());

posixOnly("q1026-stopthread: one project thread's Stop, Inject and busy line are that thread's own", () => {
  beforeAll(async () => {
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const name of ['lead','finch','wren'])cfg.instances[name]={driver:'claudeAgent',displayName:name,config:{cli:${JSON.stringify(FAKE_CLAUDE)}},environment:{
        FAKE_CLAUDE_SCRIPT:JSON.stringify(Array(8).fill([['gate',path.join(process.env.MURAGE_DATA_DIR,'gate-'+name)],['text','Answer from '+name]]))}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const instances = (await remote("GET", "/api/instances")).instances as any[];
    for (const name of Object.keys(bots) as BotName[]) {
      const model = instances.find((i) => i.instanceId === name).models.options[0].id;
      bots[name] = (await remote("POST", "/api/bots", { name, modelSelection: { instanceId: name, model } })).bot.id;
      await remote("PATCH", `/api/bots/${bots[name]}`, { computer: "off", browser: false, composio: false });
    }
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 120000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close();
  });
  afterEach(async () => {
    cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); localStorage.clear();
    // the next row needs every bot free and every gate shut
    for (const g of (await remote("GET", "/api/bots?messages=0")).groups as any[]) if (g.working) await remote("POST", `/api/groups/${g.id}/interrupt`, {});
    await settle(async () => !((await remote("GET", "/api/bots?messages=0")).groups as any[]).some((g) => g.working));
    for (const name of Object.keys(bots) as BotName[]) rmSync(gate(name), { force: true });
  });

  const project = async (clientId: string) => {
    const group = (await remote("POST", "/api/projects", { clientId, purpose: "Plan the quiz evening", mode: "chat", members: Object.values(bots), leadBotId: bots.lead })).group;
    return { id: group.id as string, main: group.threadId as string };
  };
  const startThread = async (id: string, bot: BotName) => {
    const threadId = (await remote("POST", `/api/groups/${id}/tasks`, { title: `For ${bot}` })).task.threadId as string;
    await remote("POST", `/api/groups/${id}/messages`, { text: `Question for ${bot}`, threadId, responderId: bots[bot], sendId: `stopthread-${threadId}` });
    await settle(async () => (await room(id)).workingThreads?.[threadId]?.botId === bots[bot]);
    return threadId;
  };
  const show = (id: string, threadId: string) => remote("POST", `/api/groups/${id}/tasks/${threadId}?messages=0`);

  it("Stop in the open thread stops that thread; the other finishes with its answer", async () => {
    const { id } = await project("stopthread-stop");
    const other = await startThread(id, "finch"), open = await startThread(id, "wren");
    await openPage(id);
    await settle(() => Boolean(button("Stop this turn")));
    const { workingThreads } = await room(id);
    const before = Object.keys(workingThreads).sort();
    const turnStartedAt = workingThreads[open].startedAt;
    expect(turnStartedAt).toBeTypeOf("number");
    const pressed = await press("Stop this turn");
    await settle(async () => !(await working(id)).includes(open));
    const after = await working(id);
    finish("finch"); finish("wren");
    await settle(async () => !(await working(id)).length);
    expect({ before, pressed, posted: interrupts, after, other: await answers(other), open: await answers(open) }).toEqual({
      before: [other, open].sort(), pressed: true, posted: [{ threadId: open, turnStartedAt }], after: [other], other: ["Answer from finch"], open: [],
    });
    // the stopped thread's own box is free again
    await settle(() => !button("Stop this turn"));
    expect({ stop: Boolean(button("Stop this turn")), teamWorking: teamWorking() }).toEqual({ stop: false, teamWorking: false });
  }, 60000);

  it("Inject in the open thread runs its queued message; the other thread keeps running and answers", async () => {
    const { id } = await project("stopthread-inject");
    const other = await startThread(id, "finch"), open = await startThread(id, "wren");
    await openPage(id);
    await remote("POST", `/api/groups/${id}/messages`, { text: "One more thing", threadId: open, responderId: bots.wren, sendId: `stopthread-inject-${open}` });
    await settle(() => Boolean(button("Inject queued message now")));
    // 1.0.28: a turn runs in this thread, so Stop is there too, whatever waits behind it.
    const stopBeside = Boolean(button("Stop this turn"));
    const pressed = await press("Inject queued message now");
    await settle(async () => queued(open) === 0 && (await working(id)).includes(open));
    const after = await working(id);
    finish("finch"); finish("wren");
    await settle(async () => !(await working(id)).length);
    expect({ stopBeside, pressed, posted: interrupts, after, other: await answers(other), open: await answers(open) }).toEqual({
      stopBeside: true, pressed: true, posted: [{ threadId: open, queueIds: [expect.any(String)] }], after: [other, open].sort(), other: ["Answer from finch"], open: ["Answer from wren"],
    });
  }, 60000);

  it("an idle Main shows no Stop and no working line while another thread runs; that thread, opened, shows both", async () => {
    const { id, main } = await project("stopthread-idle-main");
    const busy = await startThread(id, "finch");
    await show(id, main);
    await openPage(id);
    const idle = { working: await working(id), stop: Boolean(button("Stop this turn")), teamWorking: teamWorking() };
    await act(async () => { await show(id, busy); });
    await settle(() => Boolean(button("Stop this turn")));
    expect({ idle, busy: { stop: Boolean(button("Stop this turn")), working: /finch is working/.test(boxText()) } }).toEqual({
      idle: { working: [busy], stop: false, teamWorking: false }, busy: { stop: true, working: true },
    });
  }, 60000);

  // a control, the same on base: the box reads one thread, but a bot still does one thing at a time
  it("a message in Main to a bot busy in another thread still waits for it, says so, and then runs", async () => {
    const { id, main } = await project("stopthread-queue");
    const busy = await startThread(id, "lead");
    await show(id, main);
    await openPage(id);
    await remote("POST", `/api/groups/${id}/messages`, { text: "Main asks the lead", threadId: main, sendId: `stopthread-queue-${main}` });
    const says = () => /lead is busy right now and will answer here/.test(document.body.textContent ?? "");
    await settle(() => queued(main) > 0 && says());
    const waiting = { queued: queued(main), says: says(), working: await working(id) };
    finish("lead");
    await settle(async () => (await answers(main)).length > 0);
    expect({ waiting, busy: await answers(busy), main: await answers(main) }).toEqual({
      waiting: { queued: 1, says: true, working: [busy] }, busy: ["Answer from lead"], main: ["Answer from lead"],
    });
  }, 60000);
});
