// @vitest-environment jsdom
// 1.0.26 P01bs (Sean :33223, superseding MAIN :32313's opt-in): several threads at once is on for everyone with no switch. The
// PATCH below sets the old projectsConcurrentThreads off as an older build's settings could; the server drops it, so while the
// card waits nothing is held. Before :33223 (q1026-p01bgate r4, ASTRA 0e89bd0105 High): with the setting off, a card on a thread whose turn has
// already ended holds "+ New thread" (Threads panel and Main's ⋯ menu) and the other threads. Once the card is settled the room
// is free again, so both New controls and the other threads must open again by themselves, without a reload.
// W16a skip (a question's decline: the display action skip is behavior deny, server/harness/audience-collector.ts:31-32),
// W16c answer, W16d expire (Stop on the idle room); each then reloads. The card is on Main: with the
// setting off the server refuses a switch back to Main while a card waits elsewhere, and Main's ⋯ menu holds the second New.
// The real StoreProvider and GroupView run against a booted Murage server through the app's own api() and event stream; the
// lead's engine is the fake CLI, scripted to end its turn with a ```murage-question fence (an answer-as-send question card).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { newSendId } from "../lib/send-id";
import { StoreProvider, useStore } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, folder = "", restore: () => void, lead = "";
const remote = async (method: string, path: string, body?: unknown) => {
  const response = await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
type Task = { threadId: string; title: string; projectStatus?: string };
const roomOf = async (id: string) => ((await remote("GET", "/api/bots")).body.groups as Array<{ id: string; threadId: string; working?: boolean; tasks?: Task[] }>).find((group) => group.id === id)!;
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
// text is trimmed: a thread row leads with a face or a dot (q1026-rightbarui), whose markup is whitespace only
const button = (name: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof name === "string" ? el.textContent?.trim() === name || el.getAttribute("aria-label") === name : name.test(el.textContent?.trim() ?? ""));
const press = async (el: HTMLElement | undefined) => { if (el) await act(async () => { el.click(); }); };
const named = /^\W*New (thread|chat|conversation)/i;
const newIn = (selector: string) => [...document.querySelectorAll<HTMLButtonElement>(selector)].find((el) => named.test(el.textContent ?? ""));
/** A held control is aria-disabled (it stays focusable) or natively disabled; a missing control reads as held. */
const held = (el: HTMLButtonElement | undefined) => !el || el.disabled || el.getAttribute("aria-disabled") === "true";

// The browser's EventSource, read over the real transport (project-page-1026.store.server.dom.test.ts does the same).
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
          const id = block.split("\n").find((line) => line.startsWith("id: "))?.slice(4) ?? "";
          for (const line of block.split("\n")) if (line.startsWith("data: ")) this.onmessage?.({ data: line.slice(6), lastEventId: id });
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
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
  vi.stubGlobal("EventSource", BrowserEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')));
  await settle(() => Boolean(button("Thread menu")));
  await press(button("Thread menu"));
  await settle(() => Boolean(newIn('[role="menu"] button')));
};
/** The page reloaded: a fresh store reads the room from the server again. */
const reload = async (id: string) => {
  cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = [];
  await openPage(id);
};
/** [menu New, panel New, unrelated thread, Main (the card's thread)] held? (Main's ⋯ menu is open.) */
const controls = () => [held(newIn('[role="menu"] button')), held(newIn("aside button")), held(button(/^Other thread/)), held(button(/^Main(?:$|[^a-z])/))];

const QUESTION = { questions: [{ question: "Which dock should I survey?", options: [{ label: "North" }, { label: "South" }] }] };
const FENCE = "Before I start:\n\n```murage-question\n" + JSON.stringify(QUESTION) + "\n```\n";

posixOnly("q1026-p01bgate W16: a settled card frees the Projects page by itself (setting off)", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-cardsettle-"));
    // Turns 0-2 ask (W16a, W16d, W16c in file order); turn 3 is the answered question's own turn (W16c), which replies plainly.
    const script = [[["text", FENCE]], [["text", FENCE]], [["text", FENCE]], [["text", "North it is."]]];
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.verification.environment={...(cfg.instances.verification.environment??{}),FAKE_CLAUDE_SCRIPT:${JSON.stringify(JSON.stringify(script))},FAKE_CLAUDE_SCRIPT_STATE:path.join(process.env.MURAGE_DATA_DIR,'script-turn')};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'claude-sonnet-5'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      for (const id of ['skip-project','expire-project','answer-project']) {
        createProjectRows(database(),{clientId:id,purpose:'Survey the dock',name:id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(folder)}},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
      }
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'lead-id'),lead.id);
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true, projectsConcurrentThreads: false } })).status).toBe(200);
    lead = readFileSync(join(server.info.dataDir, "lead-id"), "utf8");
    await remote("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false });
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 120000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); if (folder) rmSync(folder, { recursive: true, force: true });
  });
  afterEach(() => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); localStorage.clear(); });

  /** A project with Main and an unrelated thread, the owner on Main; the lead's turn on Main ends on a question card, and the
   *  page holds nothing (P01bs). */
  async function askedProject(id: string) {
    const path = `/api/groups/${id}`;
    const asked = (await roomOf(id)).threadId;
    expect((await remote("POST", `${path}/tasks`, { title: "Other thread" })).status).toBeLessThan(300);
    expect((await remote("POST", `${path}/tasks/${asked}`, {})).status).toBe(200);
    const sent = await remote("POST", `${path}/messages`, { text: "Survey the dock", threadId: asked, responderId: lead, sendId: newSendId() });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const card = async () => ((await remote("GET", `/api/threads/${asked}/messages?limit=200`)).body.messages as any[])
      .find((row) => row.card?.questions?.length && row.card.answerAsSend);
    await settle(async () => Boolean(await card()) && !(await roomOf(id)).working, 30000);
    const room = await roomOf(id);
    expect({ working: room.working, status: room.tasks?.find((task) => task.threadId === asked)?.projectStatus }, "the turn ended on a question").toEqual({ working: false, status: "waiting" });
    expect(room.threadId).toBe(asked);
    await openPage(id);
    await settle(() => controls().every((value) => !value), 5000);
    expect(controls(), "card pending with the old switch PATCHed off: menu New, panel New, other thread and Main all free").toEqual([false, false, false, false]);
    const row = await card();
    // the handle the chat card posts (QuestionCard.tsx questionDisplayAction): never the raw request id
    return { path, asked, requestHandle: (row.card.requestHandle ?? `q.${row.id}`) as string };
  }
  /** After the card settles on the server, the page frees itself (no reload), and again after a reload. */
  async function freed(id: string, asked: string) {
    await settle(async () => (await roomOf(id)).tasks?.find((task) => task.threadId === asked)?.projectStatus !== "waiting" && !(await roomOf(id)).working, 30000);
    expect((await roomOf(id)).tasks?.find((task) => task.threadId === asked)?.projectStatus, "the server no longer counts the card").not.toBe("waiting");
    await settle(() => controls().every((value) => !value), 5000);
    expect(controls(), "settled card: both New controls and the other thread open again by themselves").toEqual([false, false, false, false]);
    await reload(id);
    expect(controls(), "after a reload").toEqual([false, false, false, false]);
  }

  it("W16a a skipped question frees New and the other threads", async () => {
    const { asked, requestHandle } = await askedProject("skip-project");
    const skipped = await remote("POST", `/api/threads/${asked}/respond`, { requestHandle, action: "skip" });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
    await freed("skip-project", asked);
  }, 90000);

  it("W16d an expired question (Stop on the idle room) frees New and the other threads", async () => {
    const { path, asked } = await askedProject("expire-project");
    expect(await remote("POST", `${path}/interrupt`, { threadId: asked })).toEqual({ status: 200, body: { ok: true, stopped: false } });
    expect((await roomOf("expire-project")).tasks?.find(task => task.threadId === asked)?.projectStatus).toBe("waiting");
    expect(await remote("POST", `${path}/interrupt`, {})).toEqual({ status: 200, body: { ok: true } });
    await expect.poll(async () => ((await remote("GET", `/api/threads/${asked}/messages?limit=200`)).body.messages as any[])
      .some(row => row.card?.answerAsSend && row.card.expired), { timeout: 10000 }).toBe(true);
    await freed("expire-project", asked);
  }, 90000);

  it("W16c an answered question frees New and the other threads once its turn is done", async () => {
    const { asked, requestHandle } = await askedProject("answer-project");
    const answered = await remote("POST", `/api/threads/${asked}/respond`, { requestHandle, action: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await freed("answer-project", asked);
  }, 90000);
});
