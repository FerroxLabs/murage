// @vitest-environment jsdom
// q1026-proj-ui P04 step 0 item 5 (design r4 :304, 7.5 row :404; handoff q1026-proj-core FIXR :22162): a project caught mid-close
// opens with "Archiving did not finish. [Archive] [Keep open]". Owners: the line, its two buttons and this witness = q1026-proj-ui;
// the hold, POST project/close and POST project/reopen on an unfinished close (server/project-close.ts endUnfinishedClose,
// holdUnfinishedCloseForOwnerSend) and their own witness (server/project-midclose-1026-api.test.ts) = q1026-proj-core.
// The real StoreProvider and GroupView run against a booted Murage server through the app's own api() and event stream. The lead's
// engine hangs, so the close turn never ends; the owner's message to the project stops it and holds the close (the real send route).
// U1 Archive on the line: the server reads the project closed, no close turn ran or runs, and the page says it is closed; the old line
//    never offers its buttons again once the server has changed (stale).
// U2 Keep open on the line: the server reads the project open and not closing, the close's own requests are cancelled, the line is gone.
// U3 a close that is still running (not held) keeps its "Closing: waiting for <lead>'s summary" line and offers neither button.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { CLOSE_1025_INSTRUMENTATION } from "../../server/testing/project-close-1025.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, restore: () => void, memberId = "", leadId = "";
const remote = async (method: string, path: string, body?: unknown) => (await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const rows = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); } };
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
// the project's lifecycle line (ProjectLifecycleBanner, role=status) and the buttons it offers
const LINE = /^(Closing|Archiving did not finish|This project is closed|Project reopened)/;
const line = () => [...document.querySelectorAll<HTMLElement>('[role="status"]')].find((el) => LINE.test(el.textContent ?? ""));
const lineText = () => line()?.querySelector("span")?.textContent ?? null;
const offered = () => [...(line()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].map((el) => el.textContent?.trim() ?? "");
const pressOnLine = async (name: string) => { const el = [...(line()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent?.trim() === name); if (el) await act(async () => { el.click(); }); return Boolean(el); };
// after a press, until the page shows the new state: did the old line ever offer its buttons again while the server had already changed?
// (the strip frame lags up to 500 ms, server/project-frames.ts; a second press would then be refused and leave an error on screen)
const watchStale = async (groupId: string, changed: (project: any) => boolean, done: () => boolean) => {
  let stale = false; const end = Date.now() + 15000;
  while (!done() && Date.now() < end) {
    const project = await remote("GET", `/api/groups/${groupId}/project`);
    const enabled = [...(line()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].some((b) => !b.disabled && ["Archive", "Keep open"].includes(b.textContent?.trim() ?? ""));
    if (changed(project) && lineText() === "Archiving did not finish." && enabled) stale = true;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  return stale;
};
const closeTurns = (groupId: string) => rows("SELECT admission_key AS key, state FROM room_requests WHERE group_id=? AND (admission_key LIKE 'close:%' OR admission_key LIKE 'close-lesson:%') ORDER BY admission_key", groupId)
  .map((row) => `${String(row.key).split(":")[0]}=${["queued", "running", "waiting_owner"].includes(row.state) ? "live" : row.state}`);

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
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
  vi.stubGlobal("EventSource", BrowserEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')) && Boolean(line()));
  console.log("PAGE_EVIDENCE", JSON.stringify({ line: lineText(), offered: offered() }));
};

posixOnly("q1026-proj-ui P04 'Archiving did not finish. [Archive] [Keep open]' through the real store and the booted server", () => {
  beforeAll(async () => {
    // an engine whose turns hang: the lead's close summary turn never ends, so the project stays mid-close. 1.0.26 Archive runs no
    // close turn (design r4 step 0 item 5, proj-core 4c68d05f65), so a project still closing is one a 1.0.25 close left at step 1:
    // the shared fixture makes the booted server's close write what 1.0.25 wrote (MAIN-RULING :24528 (1)); assertions unchanged.
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${CLOSE_1025_INSTRUMENTATION}
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true } });
    const instances = (await remote("GET", "/api/instances")).instances as any[];
    const model = (id: string) => instances.find((i) => i.instanceId === id).models.options[0].id;
    memberId = (await remote("POST", "/api/bots", { name: "Member fixture", modelSelection: { instanceId: "verification", model: model("verification") } })).bot.id;
    leadId = (await remote("POST", "/api/bots", { name: "Lead fixture", modelSelection: { instanceId: "hold", model: model("hold") } })).bot.id;
    for (const bot of [memberId, leadId]) await remote("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false });
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 120000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close();
  });
  afterEach(() => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); localStorage.clear(); });

  // the owner closes the project; its close turn hangs, so it reads closing (step 1), not held
  const closing = async (clientId: string) => {
    const made = await remote("POST", "/api/projects", { clientId, purpose: "Mid close fixture", mode: "chat", members: [memberId, leadId], leadBotId: leadId });
    const groupId = made.group.id as string;
    const sideId = (await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Side piece" })).task.threadId as string;
    await remote("POST", `/api/groups/${groupId}/project/close`, {});
    await settle(async () => (await remote("GET", `/api/groups/${groupId}/project`)).closing === true, 10000);
    return { groupId, sideId };
  };
  // the owner's message to it starts a turn and holds the close (the real send route, design :304 "an owner message to it runs")
  const held = async (clientId: string) => {
    const project = await closing(clientId);
    await remote("POST", `/api/groups/${project.groupId}/messages`, { text: "keep going on the side piece", threadId: project.sideId });
    await settle(async () => (await remote("GET", `/api/groups/${project.groupId}/project`)).closeHeld === true, 15000);
    return project;
  };

  it("U1 Archive on 'Archiving did not finish': closed on the server, no close turn ran or runs, the page says it is closed", async () => {
    const { groupId } = await held("midclose-ui-archive");
    await openPage(groupId);
    const before = { line: lineText(), offered: offered() };
    const pressed = await pressOnLine("Archive");
    const stale = await watchStale(groupId, (p) => p.lifecycle === "closed", () => /closed/.test(lineText() ?? ""));
    await settle(async () => (await remote("GET", `/api/groups/${groupId}/project`)).lifecycle === "closed" && /closed/.test(lineText() ?? ""));
    const after = await remote("GET", `/api/groups/${groupId}/project`);
    expect({ before, pressed, stale, server: { lifecycle: after.lifecycle, closing: after.closing }, closeTurns: closeTurns(groupId), page: { line: lineText(), offered: offered() } }).toEqual({
      before: { line: "Archiving did not finish.", offered: ["Archive", "Keep open"] }, pressed: true, stale: false,
      server: { lifecycle: "closed", closing: false }, closeTurns: ["close=cancelled"],
      page: { line: "This project is closed. Routines stay paused until you resume each one.", offered: ["Reopen"] },
    });
  }, 60000);

  it("U2 Keep open on 'Archiving did not finish': open and not closing on the server, the close's requests cancelled, the line gone", async () => {
    const { groupId } = await held("midclose-ui-keep");
    await openPage(groupId);
    const before = { line: lineText(), offered: offered() };
    const pressed = await pressOnLine("Keep open");
    const stale = await watchStale(groupId, (p) => p.closing === false, () => !line());
    await settle(async () => (await remote("GET", `/api/groups/${groupId}/project`)).closing === false && !line());
    const after = await remote("GET", `/api/groups/${groupId}/project`);
    expect({ before, pressed, stale, server: { lifecycle: after.lifecycle, closing: after.closing, held: after.closeHeld ?? false }, closeTurns: closeTurns(groupId), page: { line: lineText(), offered: offered() } }).toEqual({
      before: { line: "Archiving did not finish.", offered: ["Archive", "Keep open"] }, pressed: true, stale: false,
      server: { lifecycle: "open", closing: false, held: false }, closeTurns: ["close=cancelled"],
      page: { line: null, offered: [] },
    });
  }, 60000);

  it("U3 a close still running (not held) keeps 'Closing: waiting for <lead>'s summary' and offers neither button", async () => {
    const { groupId } = await closing("midclose-ui-live");
    await openPage(groupId);
    const server = await remote("GET", `/api/groups/${groupId}/project`);
    expect({ server: { closing: server.closing, held: server.closeHeld ?? false }, closeTurns: closeTurns(groupId), page: { line: lineText(), offered: offered() } }).toEqual({
      server: { closing: true, held: false }, closeTurns: ["close=live"],
      page: { line: "Closing: waiting for Lead fixture's summary", offered: [] },
    });
  }, 60000);
});
