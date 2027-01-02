// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A reply kept in a draft, opened again when its message is older than the rows the app holds: the strip above the box
// says so and can be removed, so nobody addresses that message's bot without seeing it. Real GroupView and ChatView,
// real Composer and draft store; only api() and the store hooks are stood in.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn(), state: null as any, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: any) => unknown) => (typeof select === "function" ? select(fixture.state) : fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActionsIfAny: () => ({ dispatch: fixture.dispatch }),
}));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

import { httpNow } from "@/state/test-origins";
import { initialState, reducer, type Group } from "@/state/store";
import { persistDraft, readComposerDraft, setComposerDraftReply, setComposerDraftText, setDraftSubject } from "@/lib/drafts";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { GroupView } from "./GroupView";
import { setLocale } from "@/lib/i18n";
import { ChatView } from "./ChatView";

const bot = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, tasks: [], messages: [], modelSelection: { instanceId: "fixture", model: "fixture" } }) as any;
const bots = [bot("lead", "Lead"), bot("nova", "Nova")];
const recent = { id: "m-new", role: "bot", kind: "text", text: "A recent line", at: 2, from: { botId: "lead", name: "Lead" } } as any;
const older = { id: "m-old", role: "bot", kind: "text", text: "The older line", at: 1, from: { botId: "nova", name: "Nova" } } as any;
const group = { id: "room-1", threadId: "t-1", name: "Room", memberIds: ["lead", "nova"], defaultResponder: { kind: "member", botId: "lead" },
  bulletin: "", unread: false, createdAt: 1, messages: [recent], busyBotId: null } as unknown as Group;
// A room of its own per test: the draft store keeps a live copy per room for the life of the page.
let n = 0, room: Group, DRAFT = "";

let clean: () => void, read: () => Promise<unknown>;
beforeEach(() => {
  clean = installDOMHarness();
  class Inert { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  vi.stubGlobal("ResizeObserver", Inert); vi.stubGlobal("IntersectionObserver", Inert);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView ??= function () {} as never;
  localStorage.clear();
  setDraftSubject("owner");
  read = async () => ({ messages: [older] });
  n += 1; room = { ...group, id: `room-${n}`, threadId: `t-${n}` }; DRAFT = `group:room-${n}:t-${n}`;
  fixture.dispatch.mockReset();
  fixture.api.mockReset().mockImplementation((path: string) => path.includes("around=m-old") ? read() : Promise.resolve({}));
  fixture.state = { ...initialState, bots, groups: [room], config: { profile: { subject: "owner" } } };
});
afterEach(() => { clean(); setDraftSubject(undefined); localStorage.clear(); vi.unstubAllGlobals(); });

it("explains a refused picture in the room language", async () => {
  room.messages = [{ ...recent, kind: "activity", from: { botId: "nova", name: "Nova" },
    tool: { name: "error: HTTP 500: image format is not supported", ok: false } }];
  try {
    await setLocale("de");
    const view = mount(createElement(GroupView, { group: room }));
    expect(view.container.textContent).toContain("Der KI-Dienst von Nova konnte das Bild nicht verwenden.");
  } finally { await setLocale("en"); }
});

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const cancel = () => document.querySelector<HTMLButtonElement>('button[aria-label="Cancel reply"]');
const strip = () => cancel()?.parentElement?.textContent ?? "";
const sendButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
const box = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
const enter = async () => { await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); }); await flush(); };
const sends = () => fixture.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === "sendGroup" || action.type === "send");
const sent = () => vi.waitFor(async () => { await flush(); expect(sends()).toHaveLength(1); }, { timeout: 2_000 });
/** Another tab writes the same draft: its record in storage, then the event a browser gives this one. */
const otherTab = (patch: Record<string, unknown>) => {
  const key = `murage-dr2:owner:${DRAFT}`, record = JSON.parse(localStorage.getItem(key)!);
  localStorage.setItem(key, JSON.stringify({ ...record, n: record.n + 1, ...patch }));
  window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
};
async function reopen(id: string, view: Parameters<typeof mount>[0]) {
  setComposerDraftReply(id, "m-old");
  setComposerDraftText(id, "What about Friday?");
  // saved and checked: an edit still on its way stands against what another tab writes, and the owner is asked which to keep
  await persistDraft(id);
  await flush();
  mount(view);
  await flush();
}

it("a room's kept reply to an older message is shown, and removing it takes it out of the draft", async () => {
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  expect(strip()).toContain("Nova");
  expect(strip()).toContain("The older line");
  await act(async () => { cancel()!.click(); }); await flush();
  expect(cancel()).toBeNull();
  expect(readComposerDraft(DRAFT)).toMatchObject({ text: "What about Friday?" });
  expect(readComposerDraft(DRAFT).reply).toBeUndefined();
});

it("the reply is shown and can be removed while its message is still being read", async () => {
  read = () => new Promise(() => {});
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  expect(strip()).toContain("earlier message");
  await act(async () => { cancel()!.click(); }); await flush();
  expect(readComposerDraft(DRAFT).reply).toBeUndefined();
});

it("the reply is shown and can be removed when its message cannot be read", async () => {
  read = async () => { throw new Error("offline"); };
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  expect(strip()).toContain("earlier message");
  await act(async () => { cancel()!.click(); }); await flush();
  expect(readComposerDraft(DRAFT).reply).toBeUndefined();
});

it("a bot chat's kept reply to an older message is shown too", async () => {
  const lead = { ...bots[0], messages: [recent] };
  fixture.state = { ...fixture.state, bots: [lead, bots[1]] };
  await reopen("bot:lead:t-lead", createElement(ChatView, { bot: lead } as never));
  expect(strip()).toContain("The older line");
});

it("a send waits until the quoted message is read, then goes to that message", async () => {
  let found = (_: unknown) => {};
  read = () => new Promise(resolve => { found = resolve; });
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  await enter();
  await act(async () => { sendButton().click(); }); await new Promise(resolve => setTimeout(resolve, 300)); await flush();
  expect(sends()).toEqual([]);
  expect(readComposerDraft(DRAFT)).toMatchObject({ text: "What about Friday?", reply: "m-old" });
  await act(async () => { found({ messages: [older] }); }); await flush();
  expect(strip()).toContain("Nova");
  await enter(); await sent();
  expect(sends()[0]).toMatchObject({ type: "sendGroup", replyToId: "m-old", text: "What about Friday?" });
});

it.each([["fails", async () => { throw new Error("offline"); }], ["finds nothing", async () => ({ messages: [recent] })]] as const)("when the read %s nothing is sent until the owner removes the quote", async (_, answer) => {
  read = answer;
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  await enter(); await new Promise(resolve => setTimeout(resolve, 300)); await flush();
  expect(sends()).toEqual([]);
  expect(strip()).toContain("earlier message");
  await act(async () => { cancel()!.click(); }); await flush();
  await enter(); await sent();
  expect(sends()[0].replyToId).toBeUndefined();
});

it.each([["another message", "m-other", "Lead"], ["no message", undefined, ""]] as const)("a reply another tab changes to %s during the press is not sent: the words stay and the new state shows", async (_, reply, name) => {
  const other = { ...recent, id: "m-other", text: "Another line" };
  room = { ...room, messages: [{ ...older }, other, recent] };
  fixture.state = { ...fixture.state, groups: [room] };
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  expect(strip()).toContain("Nova");
  // The press waits for the draft's lock; the other tab's change lands in that wait.
  await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); otherTab({ reply }); });
  await new Promise(resolve => setTimeout(resolve, 300)); await flush();
  expect(sends()).toEqual([]);
  expect(readComposerDraft(DRAFT).text).toBe("What about Friday?");
  expect(readComposerDraft(DRAFT).reply).toBe(reply);
  if (name) expect(strip()).toContain(name); else expect(cancel()).toBeNull();
  // the next press sends what is shown now
  await enter(); await sent();
  expect(sends()[0].replyToId).toBe(reply);
});

it.each(["Enter", "the button"])("a send that waits for the quoted message says why after %s, and the line goes when it is read", async (how) => {
  let found = (_: unknown) => {};
  read = () => new Promise(resolve => { found = resolve; });
  await reopen(DRAFT, createElement(GroupView, { group: room }));
  const why = () => document.querySelector('[data-reply-unread]')?.textContent ?? "";
  expect(why()).toBe("");
  if (how === "Enter") await enter(); else { await act(async () => { sendButton().click(); }); await flush(); }
  expect(why()).toBe("Not sent yet: the message you are replying to has not loaded. Your words are still here. Wait a moment, or cancel the reply and send.");
  expect(sends()).toEqual([]);
  await act(async () => { found({ messages: [older] }); }); await flush();
  expect(why()).toBe("");
});

it("a numbered room switch shows saved words and the temporary notice", async () => {
  const threadId = "garden";
  const saved = { ...recent, seq: 1, text: "Plant the marigolds" };
  const notice = { id: "notice", parentId: saved.id, at: 3, role: "bot", kind: "activity", murageLine: true, unstored: true,
    tool: { name: "error: Your disk is almost full. Free some space to make changes again.", ok: false } } as const;
  const switched = { ...room, threadId, messages: [saved, notice], newestSeq: 1, hasMore: false };
  const show = () => createElement(GroupView, { group: fixture.state.groups[0] });
  const view = mount(show());
  fixture.state = reducer(fixture.state, { type: "groupPatched", group: switched, origin: httpNow });
  view.rerender(show()); await flush();
  const text = () => view.container.textContent ?? "";
  expect(text()).toContain(saved.text);
  expect(text()).toContain("Your disk is almost full");
  expect(fixture.state.groups[0].tail).toBe(1);
  fixture.state = reducer(fixture.state, { type: "messageRetracted", threadId, messageId: notice.id });
  view.rerender(show()); await flush();
  expect(text()).not.toContain("Your disk is almost full");
  expect(text()).toContain(saved.text);
  fixture.state = reducer(fixture.state, { type: "messageAdded", threadId, message: notice, newestSeq: 1 });
  view.rerender(show()); await flush();
  expect(text()).toContain("Your disk is almost full");
  const { unstored: _, ...stored } = notice;
  fixture.state = reducer(fixture.state, { type: "messageAdded", threadId, message: { ...stored, seq: 2 }, newestSeq: 2 });
  view.rerender(show()); await flush();
  expect(text().match(/Your disk is almost full/g)).toHaveLength(1);
  expect(fixture.state.groups[0].tail).toBe(2);
});
