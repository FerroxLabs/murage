// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28: a held approval always has one visible place. The real ChatView and GroupView with the real message box, on the real
// store; only the network answers are fixtures. With a message box the approval is its box; where there is none (a contact's
// read-only room, a home whose bot lacks its engine's sign-in) the chat has a row that says where it can be answered.
import { act, createElement as h } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StoreProvider, useStore, type Action, type AppState } from "@/state/store";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { placeOf } from "./QuestionNav";

const cloud = vi.hoisted(() => ({ home: false }));
vi.mock("@/lib/cloud-workspace", async original => ({ ...(await original<typeof import("@/lib/cloud-workspace")>()), isCloudHome: () => cloud.home }));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
class InertObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
let clean: () => void, dispatch: (action: Action) => void, state: AppState, container: HTMLElement;
let signedIn: boolean;

const nova = { id: "bot-1", name: "Nova", threadId: "t-1", modelSelection: { instanceId: "codex", model: "fixture" } };
const from = { botId: "bot-1", name: "Nova" };
const T0 = Date.parse("2026-12-20T10:00:00Z");
const asked = { id: "u", role: "user", kind: "text", text: "Please do it", at: T0 };
const held = (n: number) => ({ id: `c${n}`, at: T0 + n * 1000, role: "bot", kind: "options", turnId: "T", from, card: { requestId: `r${n}`, requestHandle: `p.c${n}`, title: "Approval needed", subtitle: `touch ./f${n}`, options: ["Allow", "Deny"], tool: "Bash" } });

function Screen({ room }: { room: boolean }) {
  const store = useStore();
  dispatch = store.dispatch; state = store.state;
  const bot = store.state.bots.find(one => one.id === "bot-1"), group = store.state.groups.find(one => one.id === "room-1");
  return room ? (group ? h(GroupView, { group }) : null) : bot ? h(ChatView, { bot }) : null;
}
const flush = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); }); };
async function show({ room = false, readOnly = false, messages = [asked, held(1)] as unknown[], busy = true, activity = "waiting-on-you" } = {}) {
  container = mount(h(StoreProvider, null, h(Screen, { room }))).container;
  await flush();
  const group = { id: "room-1", threadId: "t-room", name: "Room", memberIds: ["bot-1"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages, ...(busy ? { busyBotId: "bot-1" } : {}), ...(readOnly ? { readOnlyReason: "This is a channel person's delegated conversation." } : {}) };
  await act(async () => { dispatch({ type: "hydrate", source: "http", sentAt: Date.now(), expired: false, bots: [{ ...nova, messages: room ? [] : messages, busy, activity: busy ? activity : "idle" }], groups: room ? [group] : [], instances: [{ instanceId: "codex", driverKind: "codex" }], computerControl: {} } as unknown as Action); });
  if (cloud.home) await act(async () => { dispatch({ type: "configStatus", config: { features: {}, flux: { configured: true } } } as unknown as Action); });
  await flush();
}
const until = async (what: () => unknown) => { await expect.poll(async () => { await flush(); return Boolean(what()); }, { timeout: 10_000 }).toBe(true); };
const box = (id: string) => container.querySelector<HTMLElement>(`[data-approval-panel][data-approval-request="${id}"]`);
const waitingRow = () => container.querySelector<HTMLElement>('[data-approval-waiting="r1"]');

beforeEach(() => {
  clean = installDOMHarness();
  localStorage.clear();
  cloud.home = false;
  signedIn = false;
  vi.stubGlobal("CSS", { escape: (value: string) => value }); // jsdom has none; the ids here need no escaping
  vi.stubGlobal("ResizeObserver", InertObserver);
  vi.stubGlobal("IntersectionObserver", InertObserver);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView ??= function () {} as never;
  vi.stubGlobal("fetch", ((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes("/api/cloud/engine-signins")
    ? { bots: [{ id: "bot-1", name: "Nova", instanceId: "codex", engine: "codex", label: "Codex", signedIn, uses: null, signedInEngines: [] }] } : {}))) as typeof fetch);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); localStorage.clear(); });

it("a running Cloud chat returns the real message box and its Stop when the bot signs in", async () => {
  cloud.home = true;
  vi.stubGlobal("muragecloud", { requestSignIn: async () => ({}) });
  await show({ messages: [asked], activity: "working" });
  const gate = () => container.querySelector('[data-testid="chat-signin-gate"]');
  const stop = 'button[aria-label="Stop this turn"]';
  await until(gate);
  expect(container.querySelector("[data-composer]")).toBeNull();
  expect(container.querySelectorAll(stop)).toHaveLength(1);

  signedIn = true;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await until(() => !gate());
  expect(container.querySelector("[data-composer-pill] textarea")).not.toBeNull();
  expect(container.querySelector(`[data-composer] ${stop}`)).not.toBeNull();
  expect(container.querySelectorAll(stop)).toHaveLength(1);
});

for (const room of [false, true]) {
  const where = room ? "room" : "chat", threadId = room ? "t-room" : "t-1";
  it(`${where}: with a message box the approval is its box and nothing else`, async () => {
    await show({ room });
    await until(() => box("r1"));
    expect(waitingRow()).toBeNull();
  });

  it(`${where}: a link to a held approval goes to that request's box and is used up`, async () => {
    await show({ room, messages: [asked, held(1), held(2)] });
    await until(() => box("r1"));
    await act(async () => { dispatch({ type: "focusMessage", threadId, messageId: "c2" }); });
    await until(() => box("r2") && document.activeElement === box("r2"));
    await until(() => state.focusMessage?.consumed);
    expect(box("r1")).toBeNull();
  });

  it(`${where}: with more than one open request every action has its own line, whole and in order, and Approve all comes after the last`, async () => {
    const long = `cp ./${"nested/".repeat(40)}a.txt ./b.txt`, commands = [long, "rm ./old.txt", "git push"];
    await show({ room, messages: [asked, ...commands.map((subtitle, i) => ({ ...held(i + 1), card: { ...held(i + 1).card, subtitle } }))] });
    await until(() => box("r1"));
    const list = () => container.querySelector<HTMLElement>("[data-approval-list]")!;
    const lines = () => [...list().querySelectorAll<HTMLElement>('[role="option"]')];
    expect(lines().map(line => line.dataset.requestId)).toEqual(["r1", "r2", "r3"]);
    expect(lines().map(line => line.querySelector("[data-request-detail]")!.textContent)).toEqual(commands);
    for (const line of lines()) expect(line.textContent).toContain("Nova");
    const all = container.querySelectorAll("[data-approve-all-chat]");
    expect(all).toHaveLength(1);
    expect(list().contains(all[0]!)).toBe(true);
    expect(lines().at(-1)!.compareDocumentPosition(all[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { lines()[2]!.click(); });
    await until(() => box("r3"));
    expect(lines().map(line => line.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
  });

  it(`${where}: the running line reads Waiting for you while an approval is held${room ? ", whatever the member's own state says" : ""}`, async () => {
    const step = { id: "s1", at: T0 + 500, role: "bot", kind: "activity", turnId: "T", from, tool: { name: "Bash" } };
    for (const activity of room ? ["working", "waiting-on-you"] : ["waiting-on-you"]) {
      await show({ room, activity, messages: [asked, step, held(1)] });
      await until(() => container.querySelector('[data-testid="steps"]'));
      expect(container.querySelector('[data-testid="steps"]')!.textContent).toContain("Waiting for you");
      clean(); clean = installDOMHarness();
    }
  });

  it(`${where}: a search hit on a note inside a steps line opens the line, lands on the note, flashes it and is used up`, async () => {
    const step = (n: number, name: string) => ({ id: `s${n}`, at: T0 + n * 1000, role: "bot", kind: "activity", turnId: "T", from, tool: { name, ok: true } });
    const said = (id: string, n: number, text: string, extra = {}) => ({ id, at: T0 + n * 1000, role: "bot", kind: "text", turnId: "T", from, text, ...extra });
    await show({ room, busy: false, messages: [asked, step(1, "Read"), said("note", 2, "Now the ledger."), step(3, "Bash"), said("z", 4, "All done.", { turnTerminal: true })] });
    await until(() => container.querySelector('[data-testid="steps"]'));
    expect(container.textContent).not.toContain("Now the ledger.");
    const landed = vi.spyOn(Element.prototype, "scrollIntoView");
    await act(async () => { dispatch({ type: "focusMessage", threadId, messageId: "note" }); });
    await until(() => container.querySelector("[data-flash-target]"));
    expect(container.querySelector("[data-flash-target]")!.textContent).toBe("Now the ledger.");
    expect(landed).toHaveBeenCalled();
    await until(() => state.focusMessage?.consumed);
    landed.mockRestore();
  });
}

it.each([["a contact's read-only room", true], ["a chat whose bot lacks its engine's sign-in", false]])("%s: no message box, so the approval is one row that says where it can be answered, and opens it", async (_name, room) => {
  cloud.home = !room;
  if (cloud.home) vi.stubGlobal("muragecloud", { requestSignIn: async () => ({}) });
  await show({ room, readOnly: room });
  if (!room) await until(() => container.querySelector('[data-testid="chat-signin-gate"]'));
  expect(container.querySelector("textarea")).toBeNull();
  await until(() => waitingRow());
  expect(container.querySelectorAll("[data-approval-waiting]")).toHaveLength(1);
  expect(box("r1")).toBeNull();
  expect(waitingRow()!.textContent).toBe("Nova is waiting for you.Answer in Needs you");
  await act(async () => { dispatch({ type: "focusMessage", threadId: room ? "t-room" : "t-1", messageId: "c1" }); });
  await until(() => state.focusMessage?.consumed);
  expect(waitingRow()!.hasAttribute("data-flash-target")).toBe(true);
  await act(async () => { waitingRow()!.querySelector("button")!.click(); });
  expect(state.activeView).toBe("needs-you");
});

it("a question that is not mounted is above when the chat shows what came after it, else below", () => {
  const pane = document.createElement("div");
  const order = ["a", "q", "b", "c"].map(id => ({ id }));
  const mounted = (...ids: string[]) => { pane.innerHTML = ids.map(id => `<div data-mid="${id}"></div>`).join(""); };
  mounted("b", "c");
  expect(placeOf(pane, "q", order)).toBe("above");
  mounted("a");
  expect(placeOf(pane, "q", order)).toBe("below");
});
