// @vitest-environment jsdom
// MAIN-RULING :38166. Owners: published hand-off server and qualification = q1026-proj-core;
// Project page and browser walk = q1026-projwalk; intake = q1026-mergetrain4.
// The real store and GroupView run against a booted server. A successful asking turn publishes its
// hand-off; a waiting in-project task and an outside-bot ask have different Stop routes.
// Q5 places published asks before, between and after 200 accepted notes and reads all three pages.
// Q2 (flipped by MAIN-RULING :33263 (2), 2026-12-16 15:12Z: "'Threads at once' 1-5 selector stays as in the prototype (it is a capacity
//    setting, not the on/off switch Sean ruled out); default 3 per project, the 4-per-install cap stays."; it replaces P01 FALLBACK's
//    'not offered'. Owner q1026-projfix-core.) Advanced, and only Advanced, offers 'Threads at once' 1 to 5 showing the project's 3;
//    choosing 5 is saved on the server (GET project reads 5) and the selector shows it; the rest of Advanced stays.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../../server/testing/fixture-dump.ts";
import { raiseLevel } from "../../server/testing/raise-level.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, restore: () => void, memberId = "", leadId = "", outsideId = "";
const remote = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
  const response = await transport(`${server.info.url}${path}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
// the latest fake-engine turn whose prompt carries `tag`: its pid and its comms token (the token the bot's own MCP tools call the server with)
const turnFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30000; await new Promise((resolve) => setTimeout(resolve, 100))) {
    try {
      const text = readFileSync(server.fixtureDumpPath, "utf8");
      if (text.includes(tag)) {
        const turn = withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
        const token = Object.values(turn.mcpConfig?.mcpServers ?? {}).map((entry) => entry.env?.MURAGE_COMMS_TOKEN).find(Boolean);
        if (token) return { pid: turn.pid, token };
      }
    } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
const finish = (pid: number) => writeFileSync(join(server.fixtureFinishGateDir, String(pid)), "finish");
const openRequests = async (groupId: string, after?: string) =>
  (await remote("GET", `/api/groups/${groupId}/requests?open=1${after ? `&after=${after}` : ""}`)).body.requests as any[];
const waitingOnServer = async (groupId: string) => (await openRequests(groupId))
  .filter((row) => row.verb === "ask" || (row.verb === "room_turn" && row.fromKind === "bot"))
  .map((row) => ({ state: row.state as string, to: row.toBotId === memberId ? "member" : row.toBotId === outsideId ? "outside" : row.toBotId }))
  .sort((a, b) => a.state.localeCompare(b.state));
const startRoomTurn = async (groupId: string, threadId: string, responderId: string, tag: string) => {
  rmSync(server.fixtureDumpPath, { force: true });
  const sent = await remote("POST", `/api/groups/${groupId}/messages`, {
    text: `__fixture_hold_authority__ ${tag}`, threadId, responderId, sendId: `queued-handoff-${tag}`,
  });
  expect(sent.status).toBe(202);
  return turnFor(tag);
};
const holdOutside = async (botId: string, tag: string) => {
  const bot = (await remote("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId);
  rmSync(server.fixtureDumpPath, { force: true });
  const sent = await remote("POST", `/api/bots/${botId}/messages`, { text: `__fixture_hold_authority__ ${tag}`, threadId: bot.threadId });
  expect(sent.status).toBe(202);
  return turnFor(tag);
};
const allowOutsideAsk = async (botId: string) =>
  raiseLevel((method, path, body) => remote(method, path, body), botId, { noLimits: true, acknowledgeNoLimits: true });
// the Threads panel's Queued group: its heading (label · count; since q1026-rightbarui the count is its own badge) and each
// row's two lines (the row's leaf texts; its status dot is an empty leaf)
const queuedOnPage = () => {
  const section = document.querySelector<HTMLElement>('aside[aria-label="Side panel"] section[aria-label="Queued"]');
  if (!section) return null;
  const h3 = section.querySelector("h3"), badge = h3?.querySelector("[data-count]");
  const heading = h3 && badge ? `${(h3.textContent ?? "").replace(badge.textContent ?? "", "").trim()} · ${badge.textContent}` : h3?.textContent ?? null;
  return { heading, rows: [...section.querySelectorAll(":scope > :not(h3)")].map((el) => [...el.querySelectorAll("span, small")].filter((part) => !part.children.length && part.textContent).map((part) => part.textContent ?? "")) };
};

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
    // as a browser's EventSource: a stream the server closes (sse-buffer backpressure under Q5's 101 cancellations) is an onerror, not a throw
    } catch { if (!this.controller.signal.aborted) this.onerror?.(); }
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
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')) && Boolean(document.querySelector('aside[aria-label="Side panel"]')));
};
const project = async (clientId: string) => {
  const made = await remote("POST", "/api/projects", { clientId, purpose: "Queued hand-off fixture", mode: "chat", members: [memberId, leadId], leadBotId: leadId });
  return { groupId: made.body.group.id as string, mainId: made.body.group.threadId as string, memberIds: (made.body.group.memberIds ?? null) as string[] | null };
};

posixOnly("P01 published hand-offs in the Projects queue, 'Threads at once' 1 to 5 in Advanced, through the real store and the booted server", () => {
  beforeAll(async () => {
    server = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = (await (await transport(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true, projectsConcurrentThreads: true } });
    memberId = (await remote("POST", "/api/bots", { name: "Member fixture" })).body.bot.id;
    leadId = (await remote("POST", "/api/bots", { name: "Lead fixture" })).body.bot.id;
    outsideId = (await remote("POST", "/api/bots", { name: "Outside fixture" })).body.bot.id;
    for (const bot of [memberId, leadId, outsideId]) await remote("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false });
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

  it("Q1 a waiting hand-off is a Queued row naming who it waits for, and leaves the page once it no longer waits", async () => {
    const { groupId, mainId } = await project("queued-handoff-q1");
    const sibling = await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Held sibling" });
    expect(sibling.status).toBe(201);
    await startRoomTurn(groupId, sibling.body.task.threadId, memberId, "Q1_SIBLING_HOLD");
    const lead = await startRoomTurn(groupId, mainId, leadId, "Q1_LEAD_HOLD");
    const asked = await remote("POST", "/api/internal/delegate-bot", {
      fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message: "Handed work to Member fixture",
    }, { authorization: `Bearer ${lead.token}` });
    finish(lead.pid);
    await settle(async () => (await waitingOnServer(groupId)).length > 0);
    const server1 = await waitingOnServer(groupId);
    await openPage(groupId);
    await settle(() => queuedOnPage() !== null);
    const before = queuedOnPage();
    await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
    await settle(async () => (await waitingOnServer(groupId)).length === 0 && queuedOnPage() === null);
    expect({ asked: asked.status, server: server1, page: before, afterStop: { server: await waitingOnServer(groupId), page: queuedOnPage() } }).toEqual({
      asked: 200, server: [{ state: "queued", to: "member" }],
      page: { heading: "Queued · 1", rows: [["Handed work to Member fixture", "Queued"]] },
      afterStop: { server: [], page: null },
    });
  }, 90000);

  it("Q3 a hand-off that starts leaves Queued; one parked behind it leaves after confirmed cancellation", async () => {
    const { groupId, mainId } = await project("queued-handoff-q3");
    const sibling = await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Held sibling" });
    expect(sibling.status).toBe(201);
    const busy = await startRoomTurn(groupId, sibling.body.task.threadId, memberId, "Q3_SIBLING_HOLD");
    const lead = await startRoomTurn(groupId, mainId, leadId, "Q3_LEAD_HOLD");
    const ask = (message: string) => remote("POST", "/api/internal/delegate-bot", { fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message, depth: 0 }, { authorization: `Bearer ${lead.token}` });
    const first = await ask("Handed work to Member fixture\n__fixture_hold_authority__ Q3_FIRST_HOLD");
    const second = await ask("Handed work to Member fixture\n__fixture_hold_authority__ Q3_SECOND_HOLD");
    finish(lead.pid);
    await settle(async () => (await waitingOnServer(groupId)).length === 2);
    await openPage(groupId);
    await settle(() => queuedOnPage()?.rows.length === 2);
    const before = queuedOnPage();
    finish(busy.pid);
    await settle(async () => (await waitingOnServer(groupId)).some((row) => row.state === "running") && queuedOnPage()?.rows.length === 1, 20000);
    const started = { server: await waitingOnServer(groupId), page: queuedOnPage() };
    const queued = (await openRequests(groupId)).find((row) => row.state === "queued" && [first.body.taskId, second.body.taskId].includes(row.id));
    const stopped = await remote("POST", `/api/groups/${groupId}/requests/${queued?.id}/cancel`, {});
    const server1 = await waitingOnServer(groupId);
    await settle(() => queuedOnPage() === null, 15000);
    try {
      expect({ asked: [first.status, second.status], before, started, stopped: stopped.status, afterStop: { server: server1, page: queuedOnPage() } }).toEqual({
        asked: [200, 200], before: { heading: "Queued · 2", rows: [["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"]] },
        started: { server: [{ state: "queued", to: "member" }, { state: "running", to: "member" }], page: { heading: "Queued · 1", rows: [["Handed work to Member fixture", "Queued"]] } },
        stopped: 200, afterStop: { server: [{ state: "running", to: "member" }], page: null },
      });
      expect(stopped.body.request?.state).toBe("cancelled");
    } finally { await remote("POST", `/api/groups/${groupId}/project/control/stop`, {}); }
  }, 90000);

  it("Q4 the owner's No limits ask from the project to a busy bot outside it is a Queued row that still names who it waits for", async () => {
    const askerId = (await remote("POST", "/api/bots", { name: "Asker fixture" })).body.bot.id as string;
    await remote("PATCH", `/api/bots/${askerId}`, { computer: "off", browser: false, composio: false });
    const raised = await allowOutsideAsk(askerId);
    const made = await remote("POST", "/api/projects", { clientId: "queued-handoff-q4", purpose: "Queued hand-off fixture", mode: "chat", members: [memberId, askerId], leadBotId: askerId });
    const groupId = made.body.group.id as string, mainId = made.body.group.threadId as string, memberIds = (made.body.group.memberIds ?? null) as string[] | null;
    const busy = await holdOutside(outsideId, "Q4_OUTSIDE_BUSY");
    try {
      const lead = await startRoomTurn(groupId, mainId, askerId, "Q4_LEAD_HOLD");
      const asked = await remote("POST", "/api/internal/ask-bot", { fromBotId: askerId, fromThreadId: mainId, toBotId: outsideId, message: "Check the venue." }, { authorization: `Bearer ${lead.token}` });
      finish(lead.pid);
      await settle(async () => (await waitingOnServer(groupId)).length > 0);
      await openPage(groupId);
      await settle(() => queuedOnPage() !== null);
      expect({ raised: raised.status, asked: [asked.status, asked.body.busy], outsideIsMember: memberIds ? memberIds.includes(outsideId) : "unknown", server: await waitingOnServer(groupId), page: queuedOnPage() }).toEqual({
        raised: 200, asked: [200, true], outsideIsMember: false, server: [{ state: "queued", to: "outside" }],
        page: { heading: "Queued · 1", rows: [["Handed work to Outside fixture", "Queued"]] },
      });
      const stopped = await remote("POST", `/api/delegations/${asked.body.taskId}/stop`);
      await settle(() => queuedOnPage() === null);
      expect({ stopped: [stopped.status, stopped.body.stopped], server: await waitingOnServer(groupId), page: queuedOnPage() })
        .toEqual({ stopped: [200, true], server: [], page: null });
    } finally { finish(busy.pid); }
  }, 90000);

  it("Q5 hand-offs before, between and behind 200 open requests are all Queued rows naming who they wait for", async () => {
    const askerId = (await remote("POST", "/api/bots", { name: "Paged asker fixture" })).body.bot.id as string;
    await remote("PATCH", `/api/bots/${askerId}`, { computer: "off", browser: false, composio: false });
    expect((await allowOutsideAsk(askerId)).status).toBe(200);
    const made = await remote("POST", "/api/projects", { clientId: "queued-handoff-q5", purpose: "Queued hand-off fixture", mode: "chat", members: [outsideId, askerId], leadBotId: askerId });
    const groupId = made.body.group.id as string, mainId = made.body.group.threadId as string;
    const source = await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Hand-off source" });
    expect(source.status).toBe(201);
    const sourceId = source.body.task.threadId as string;
    const busy = await holdOutside(memberId, "Q5_MEMBER_BUSY");
    const pageFor = async (taskId: string) => {
      let after: string | undefined;
      for (let index = 0; index < 3; index++) {
        const page = await openRequests(groupId, after);
        if (page.some((row) => row.id === taskId && row.verb === "ask" && row.state === "queued")) return index;
        if (page.length < 100) break;
        after = page.at(-1)?.id;
      }
      return -1;
    };
    const publish = async (text: string, tag: string, page: number) => {
      const lead = await startRoomTurn(groupId, sourceId, askerId, tag);
      const handoff = await remote("POST", "/api/internal/ask-bot", {
        fromBotId: askerId, fromThreadId: sourceId, toBotId: memberId, message: text,
      }, { authorization: `Bearer ${lead.token}` });
      finish(lead.pid);
      await settle(async () => await pageFor(handoff.body.taskId) === page);
      return handoff;
    };
    const sends: number[] = [];
    const notes = async (from: number) => {
      for (let n = from; n < from + 100; n++) sends.push((await remote("POST", `/api/groups/${groupId}/messages`, {
        text: `Note ${n}.`, threadId: mainId, responderId: outsideId, sendId: `queued-handoff-q5-note-${n}`,
      })).status);
    };
    try {
      await startRoomTurn(groupId, mainId, outsideId, "Q5_NOTES_HOLD");
      const early = await publish("List the risks.", "Q5_SOURCE_FIRST", 0);
      await notes(1);
      const asked = await publish("Draft the outline.", "Q5_SOURCE_MIDDLE", 1);
      await notes(101);
      const late = await publish("Check the budget.", "Q5_SOURCE_LAST", 2);
      const firstPage = await openRequests(groupId);
      await openPage(groupId);
      await settle(() => queuedOnPage()?.rows.length === 3);
      expect({ sends: [...new Set(sends)], asked: [early.status, asked.status, late.status], firstPage: { rows: firstPage.length, asks: firstPage.filter((row) => row.verb === "ask").length }, page: queuedOnPage() }).toEqual({
        sends: [202], asked: [200, 200, 200], firstPage: { rows: 100, asks: 1 },
        page: { heading: "Queued · 3", rows: [["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"]] },
      });
      expect(await Promise.all([early, asked, late].map((row) => pageFor(row.body.taskId)))).toEqual([0, 1, 2]);
    } finally {
      await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
      finish(busy.pid);
      await settle(async () => (await openRequests(groupId)).length === 0, 30000);
    }
  }, 120000);

  it("Q2 Advanced offers 'Threads at once' 1 to 5 showing the project's 3, and a choice is saved on the server; the rest of Advanced is still there", async () => {
    const { groupId } = await project("queued-handoff-q2");
    await openPage(groupId);
    const gear = document.querySelector<HTMLButtonElement>('header[aria-label="Project"] button[aria-label="Project settings"]');
    await act(async () => { gear?.click(); });
    await settle(() => Boolean(document.querySelector('[role="dialog"][aria-label="Project settings"]')));
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project settings"]');
    const selector = () => dialog()?.querySelector<HTMLSelectElement>('select[aria-label="Threads at once"]') ?? null;
    const tabs = [...(dialog()?.querySelectorAll<HTMLButtonElement>("nav button") ?? [])];
    const seen: Record<string, { threadsAtOnce: boolean; pause: boolean }> = {};
    for (const tab of tabs) {
      await act(async () => { tab.click(); });
      await settle(() => tab.getAttribute("aria-current") === "page", 3000);
      await settle(() => !/Loading|not ready/i.test(dialog()?.textContent ?? ""), 3000);
      const text = dialog()?.textContent ?? "";
      seen[tab.textContent ?? ""] = { threadsAtOnce: /Threads at once/.test(text) || Boolean(selector()), pause: /Pause/.test(text) };
    }
    // Advanced is the last tab, so it is still open: read the selector, then choose 5 as an owner does
    const shown = { options: [...(selector()?.options ?? [])].map((option) => option.value), value: selector()?.value ?? null };
    const before = (await remote("GET", `/api/groups/${groupId}/project`)).body.settings?.parallelCards ?? null;
    await act(async () => {
      const element = selector();
      if (!element) return;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(element, "5");
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    let after: unknown = null;
    await settle(async () => (after = (await remote("GET", `/api/groups/${groupId}/project`)).body.settings?.parallelCards ?? null) === 5 && selector()?.value === "5", 5000);
    expect({ gear: Boolean(gear), tabs: Object.keys(seen), threadsAtOnce: Object.entries(seen).filter(([, row]) => row.threadsAtOnce).map(([name]) => name), advancedPause: seen.Advanced?.pause ?? false, shown, before, after, showsAfter: selector()?.value ?? null, alert: dialog()?.querySelector('[role="alert"]')?.textContent ?? null }).toEqual({
      gear: true, tabs: ["General", "Members", "Memory", "Usage", "Advanced"], threadsAtOnce: ["Advanced"], advancedPause: true,
      shown: { options: ["1", "2", "3", "4", "5"], value: "3" }, before: 3, after: 5, showsAfter: "5", alert: null,
    });
  }, 60000);

  it("Q3-PUBLISHED confirmed project queue cancellation removes the waiting row and leaves the sibling running", async () => {
    await remote("PATCH", "/api/config", { features: { projectsConcurrentThreads: true } });
    const { groupId, mainId } = await project("queued-handoff-published");
    const made = await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Held sibling" });
    expect(made.status).toBe(201);
    const siblingId = made.body.task.threadId as string;
    const start = async (threadId: string, responderId: string, tag: string) => {
      rmSync(server.fixtureDumpPath, { force: true });
      const sent = await remote("POST", `/api/groups/${groupId}/messages`, {
        text: `__fixture_hold_authority__ ${tag}`, threadId, responderId, sendId: `queued-handoff-${tag}`,
      });
      expect(sent.status).toBe(202);
      return turnFor(tag);
    };
    const finish = (pid: number) => writeFileSync(join(server.fixtureFinishGateDir, String(pid)), "finish");
    const sibling = await start(siblingId, memberId, "PUBLISHED_SIBLING");
    try {
      const lead = await start(mainId, leadId, "PUBLISHED_SOURCE");
      const offered = await remote("POST", "/api/internal/delegate-bot", {
        fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message: "Draft the outline.",
      }, { authorization: `Bearer ${lead.token}` });
      expect(offered.status).toBe(200);
      const taskId = offered.body.taskId as string;
      const requests = async () => (await remote("GET", `/api/groups/${groupId}/requests`)).body.requests as any[];
      const handoff = async () => (await requests()).find((row) => row.id === taskId);
      expect(await handoff()).toBeUndefined();
      finish(lead.pid);
      await settle(async () => (await handoff())?.state === "queued");
      expect(await handoff()).toMatchObject({ verb: "room_turn", state: "queued" });
      await openPage(groupId);
      await settle(() => queuedOnPage() !== null);
      const before = queuedOnPage();
      const stopped = await remote("POST", `/api/groups/${groupId}/requests/${taskId}/cancel`, {});
      await settle(() => queuedOnPage() === null);
      const siblingRunning = (await requests()).some((row) => row.threadId === siblingId && row.state === "running");
      expect({ before, stopped: [stopped.status, stopped.body.request?.state], siblingRunning, after: queuedOnPage() }).toEqual({
        before: { heading: "Queued · 1", rows: [["Draft the outline.", "Queued"]] },
        stopped: [200, "cancelled"], siblingRunning: true, after: null,
      });
    } finally { finish(sibling.pid); }
  }, 90000);

  it("Q3-DESCENDANT cancelling a waiting request clears its queued hand-off and preserves unrelated work", async () => {
    const made = await remote("POST", "/api/projects", {
      clientId: "queued-handoff-descendant", purpose: "Queued hand-off fixture", mode: "chat",
      members: [leadId, memberId, outsideId], leadBotId: leadId,
    });
    expect(made.status).toBe(200);
    const { id: groupId, threadId: mainId } = made.body.group;
    const sibling = await remote("POST", `/api/groups/${groupId}/tasks`, { title: "Held sibling" });
    expect(sibling.status).toBe(201);
    const siblingId = sibling.body.task.threadId;
    await startRoomTurn(groupId, siblingId, memberId, "DESCENDANT_SIBLING");
    const lead = await startRoomTurn(groupId, mainId, leadId, "DESCENDANT_SOURCE");
    const fromLead = { authorization: `Bearer ${lead.token}` };
    const offered = await remote("POST", "/api/internal/delegate-bot", {
      fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message: "Check the outline.",
    }, fromLead);
    expect(offered.status).toBe(200);
    const ask = transport(`${server.info.url}/api/internal/ask-bot`, {
      method: "POST",
      headers: { ...headers, ...fromLead },
      body: JSON.stringify({ fromBotId: leadId, fromThreadId: mainId, toBotId: outsideId, message: "__fixture_hold_authority__ DESCENDANT_ASK" }),
    }).then((response) => response.text());
    try {
      const peer = await turnFor("DESCENDANT_ASK");
      const requests = async () => (await remote("GET", `/api/groups/${groupId}/requests`)).body.requests as any[];
      const handoff = async () => (await requests()).find((row) => row.id === offered.body.taskId);
      finish(lead.pid);
      await settle(async () => (await handoff())?.state === "queued");
      const parent = (await requests()).find((row) => row.verb === "room_turn" && row.fromKind === "owner" && row.threadId === mainId && row.toBotId === leadId);
      expect(parent).toMatchObject({ state: "waiting_bot" });
      await openPage(groupId);
      await settle(() => queuedOnPage() !== null);
      const before = queuedOnPage();
      const stopped = await remote("POST", `/api/groups/${groupId}/requests/${parent.id}/cancel`, {});
      await settle(() => queuedOnPage() === null);
      const siblingRunning = (await requests()).some((row) => row.threadId === siblingId && row.state === "running");
      expect({ before, stopped: [stopped.status, stopped.body.request?.state], child: (await handoff())?.state, siblingRunning, after: queuedOnPage() }).toEqual({
        before: { heading: "Queued · 1", rows: [["Check the outline.", "Queued"]] },
        stopped: [200, "cancelled"], child: "cancelled", siblingRunning: true, after: null,
      });
      finish(peer.pid);
    } finally {
      await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
      await ask;
    }
  }, 90000);
});
