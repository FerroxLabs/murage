// @vitest-environment jsdom
// q1026-proj-ui P01 FALLBACK (MAIN-RULING P01 FALLBACK 2026-12-10T23:57:07Z on the q1026-proj-core question of 23:55:16Z). Owners: the Queued
// rows on the Project page, the hidden 'Threads at once' setting and this witness = q1026-proj-ui; the 1.0.25 hand-off path (unchanged code:
// delegate-bot, its queued 'ask' room request, its per-bot wait) = q1026-proj-core; the ruling = MAIN; OPEN NO-OWNER none.
// The real StoreProvider and GroupView run against a booted Murage server through the app's own api() and event stream. The lead's project
// turn hangs; inside it the lead hands work to the member through the bot's own delegate route (/api/internal/delegate-bot with the turn's
// comms token), so the hand-off waits as the server's own queued 'ask' request.
// Q1 the Threads panel shows that waiting hand-off as a Queued row naming who it waits for, and the row is gone once the hand-off no longer
//    waits (Stop all cancels it).
// Q5 (r25 Astra pass 2 High) a hand-off behind more than 100 open requests is still a Queued row: the page reads every page of the room's
//    open requests (GET /api/groups/:id/requests?open=1&after=<id>), not only the route's first 100, oldest first; three pages, so a
//    two-page reader fails too. The 200 owner notes are open queued requests that are not hand-offs, so they must not be rows.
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
const tokenFor = async (tag: string) => (await turnFor(tag)).token;
// what the server says waits: the room's open hand-off requests (the 1.0.25 path's 'ask' rows), as verb/state/who
const waitingOnServer = async (groupId: string) => ((await remote("GET", `/api/groups/${groupId}/requests?open=1`)).body.requests as any[])
  .filter((row) => row.verb === "ask").map((row) => ({ state: row.state as string, to: row.toBotId === memberId ? "member" : row.toBotId === outsideId ? "outside" : row.toBotId }))
  .sort((a, b) => a.state.localeCompare(b.state));
// the Threads panel's Queued group: its heading and each row's two lines
const queuedOnPage = () => {
  const section = document.querySelector<HTMLElement>('aside[aria-label="Side panel"] section[aria-label="Queued"]');
  if (!section) return null;
  return { heading: section.querySelector("h3")?.textContent ?? null, rows: [...section.querySelectorAll(":scope > :not(h3)")].map((el) => [...el.querySelectorAll("span, small")].map((part) => part.textContent ?? "")) };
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

posixOnly("q1026-proj-ui P01 FALLBACK: an honest Queued row per waiting hand-off, 'Threads at once' 1 to 5 in Advanced, through the real store and the booted server", () => {
  beforeAll(async () => {
    server = await launchVerificationServer(process.env).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = (await (await transport(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true } });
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
    // the owner asks the project; the lead's turn hangs, and inside it the lead hands work to the member (the bot's own delegate route)
    await remote("POST", `/api/groups/${groupId}/messages`, { text: "Plan the launch. __fixture_hold_authority__ Q1_LEAD_HOLD", threadId: mainId });
    const token = await tokenFor("Q1_LEAD_HOLD");
    const asked = await remote("POST", "/api/internal/delegate-bot", { fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message: "Draft the outline. __fixture_hold_authority__ Q1_MEMBER_HOLD" }, { authorization: `Bearer ${token}` });
    await settle(async () => (await waitingOnServer(groupId)).length > 0);
    const server1 = await waitingOnServer(groupId);
    await openPage(groupId);
    await settle(() => queuedOnPage() !== null);
    const before = queuedOnPage();
    // Stop all: the server cancels the waiting hand-off (and stops the lead's turn); the page must not keep claiming it waits
    await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
    await settle(async () => (await waitingOnServer(groupId)).length === 0 && queuedOnPage() === null);
    expect({ asked: asked.status, server: server1, page: before, afterStop: { server: await waitingOnServer(groupId), page: queuedOnPage() } }).toEqual({
      asked: 200, server: [{ state: "queued", to: "member" }],
      page: { heading: "Queued · 1", rows: [["Handed work to Member fixture", "Queued"]] },
      afterStop: { server: [], page: null },
    });
  }, 90000);

  it("Q3 a hand-off that starts leaves Queued; one parked behind it and stopped on its own Stop line (no room frame on that path) leaves too", async () => {
    const { groupId, mainId } = await project("queued-handoff-q3");
    rmSync(server.fixtureDumpPath, { force: true });
    await remote("POST", `/api/groups/${groupId}/messages`, { text: "Plan the launch. __fixture_hold_authority__ Q3_LEAD_HOLD", threadId: mainId });
    const lead = await turnFor("Q3_LEAD_HOLD");
    // two hand-offs to the member in the lead's turn: the first runs (and hangs) on the member's hand-off thread, the second parks behind it
    const ask = (message: string) => remote("POST", "/api/internal/delegate-bot", { fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message, depth: 0 }, { authorization: `Bearer ${lead.token}` });
    const first = await ask("Draft the outline. __fixture_hold_authority__ Q3_FIRST_HOLD");
    const second = await ask("Then list the risks.");
    await settle(async () => (await waitingOnServer(groupId)).length === 2);
    await openPage(groupId);
    await settle(() => queuedOnPage()?.rows.length === 2);
    const before = queuedOnPage();
    // the lead's turn ends: the first hand-off starts, the second waits for the member
    writeFileSync(join(server.fixtureFinishGateDir, String(lead.pid)), "finish");
    await settle(async () => (await waitingOnServer(groupId)).some((row) => row.state === "running") && queuedOnPage()?.rows.length === 1, 20000);
    const started = { server: await waitingOnServer(groupId), page: queuedOnPage() };
    // the owner presses Stop on the second one's waiting line (409 until it parked)
    let stopped = 0;
    await settle(async () => (stopped = (await remote("POST", `/api/delegations/${second.body.taskId}/stop`)).status) === 200, 20000);
    const server1 = await waitingOnServer(groupId);
    await settle(() => queuedOnPage() === null, 15000);
    expect({ asked: [first.status, second.status], before, started, stopped, afterStop: { server: server1, page: queuedOnPage() } }).toEqual({
      asked: [200, 200], before: { heading: "Queued · 2", rows: [["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"]] },
      started: { server: [{ state: "queued", to: "member" }, { state: "running", to: "member" }], page: { heading: "Queued · 1", rows: [["Handed work to Member fixture", "Queued"]] } },
      stopped: 200, afterStop: { server: [{ state: "running", to: "member" }], page: null },
    });
  }, 90000);

  it("Q4 the owner's No limits ask from the project to a busy bot outside it is a Queued row that still names who it waits for", async () => {
    // the asking lead is at No limits, so its ask may reach a bot outside the project (server/gnl-mounts-room-api.test.ts H2); that bot is busy
    const askerId = (await remote("POST", "/api/bots", { name: "Asker fixture" })).body.bot.id as string;
    await remote("PATCH", `/api/bots/${askerId}`, { computer: "off", browser: false, composio: false });
    const raised = await raiseLevel((method, path, body) => remote(method, path, body), askerId, { noLimits: true, acknowledgeNoLimits: true });
    const made = await remote("POST", "/api/projects", { clientId: "queued-handoff-q4", purpose: "Queued hand-off fixture", mode: "chat", members: [memberId, askerId], leadBotId: askerId });
    const groupId = made.body.group.id as string, mainId = made.body.group.threadId as string, memberIds = (made.body.group.memberIds ?? null) as string[] | null;
    const outside = (await remote("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === outsideId);
    rmSync(server.fixtureDumpPath, { force: true });
    await remote("POST", `/api/bots/${outsideId}/messages`, { text: "Hold on. __fixture_hold_authority__ Q4_OUTSIDE_BUSY", threadId: outside.threadId });
    await turnFor("Q4_OUTSIDE_BUSY");
    rmSync(server.fixtureDumpPath, { force: true });
    await remote("POST", `/api/groups/${groupId}/messages`, { text: "Plan the launch. __fixture_hold_authority__ Q4_LEAD_HOLD", threadId: mainId });
    const lead = await turnFor("Q4_LEAD_HOLD");
    const asked = await remote("POST", "/api/internal/ask-bot", { fromBotId: askerId, fromThreadId: mainId, toBotId: outsideId, message: "Check the venue." }, { authorization: `Bearer ${lead.token}` });
    await settle(async () => (await waitingOnServer(groupId)).length > 0);
    await openPage(groupId);
    await settle(() => queuedOnPage() !== null);
    expect({ raised: raised.status, asked: [asked.status, asked.body.busy], outsideIsMember: memberIds ? memberIds.includes(outsideId) : "unknown", server: await waitingOnServer(groupId), page: queuedOnPage() }).toEqual({
      raised: 200, asked: [200, true], outsideIsMember: false, server: [{ state: "queued", to: "outside" }],
      page: { heading: "Queued · 1", rows: [["Handed work to Outside fixture", "Queued"]] },
    });
    await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
  }, 90000);

  it("Q5 hand-offs before, between and behind 200 open requests are all Queued rows naming who they wait for", async () => {
    const { groupId, mainId } = await project("queued-handoff-q5");
    rmSync(server.fixtureDumpPath, { force: true });
    await remote("POST", `/api/groups/${groupId}/messages`, { text: "Plan the launch. __fixture_hold_authority__ Q5_LEAD_HOLD", threadId: mainId });
    const lead = await turnFor("Q5_LEAD_HOLD");
    const ask = (message: string) => remote("POST", "/api/internal/delegate-bot", { fromBotId: leadId, fromThreadId: mainId, toBotId: memberId, message, depth: 0 }, { authorization: `Bearer ${lead.token}` });
    // one hand-off before the owner's notes: it is on the route's first page, so a reader that keeps only its last page loses it
    const early = await ask("List the risks.");
    // the owner keeps writing while the lead's turn runs: each send is accepted (202) and waits as the room's own queued request, older than the hand-off
    const sends: number[] = [];
    const notes = async (from: number) => { for (let n = from; n < from + 100; n++) sends.push((await remote("POST", `/api/groups/${groupId}/messages`, { text: `Note ${n}.`, threadId: mainId })).status); };
    await notes(1);
    const asked = await ask("Draft the outline.");
    await notes(101);
    // a third hand-off after 100 more notes: 203 open requests, so it is on the route's third page (a reader that stops after two pages loses it)
    const late = await ask("Check the budget.");
    // the route's own first page (100, oldest first) holds the early hand-off and 99 notes: the later hand-offs are past it
    const firstPage = (await remote("GET", `/api/groups/${groupId}/requests?open=1`)).body.requests as any[];
    await openPage(groupId);
    await settle(() => queuedOnPage()?.rows.length === 3);
    expect({ sends: [...new Set(sends)], asked: [early.status, asked.status, late.status], firstPage: { rows: firstPage.length, asks: firstPage.filter((row) => row.verb === "ask").length }, page: queuedOnPage() }).toEqual({
      sends: [202], asked: [200, 200, 200], firstPage: { rows: 100, asks: 1 },
      page: { heading: "Queued · 3", rows: [["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"], ["Handed work to Member fixture", "Queued"]] },
    });
    // Stop all: the room settles empty before the next test (each of the 203 cancellations is a room frame)
    await remote("POST", `/api/groups/${groupId}/project/control/stop`, {});
    await settle(async () => (await remote("GET", `/api/groups/${groupId}/requests?open=1`)).body.requests.length === 0, 30000);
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
});
