// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.29: a room that waits for the owner's answer opens at the question. The real GroupView and the real sidebar row on the real
// store; only the network answers are fixtures. jsdom has no layout, so "in view" is the row the app asked the browser to bring in.
import { act, createElement as h } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openNotificationTarget, StoreProvider, useStore, type Action, type AppState } from "@/state/store";
import { setQuestionThreads } from "@/lib/thread-attention";
import { forgetDeletedDrafts, setDraftSubject } from "@/lib/drafts";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { GroupView } from "./GroupView";
import { Sidebar } from "./Sidebar";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
class InertObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
let clean: () => void, dispatch: (action: Action) => void, state: AppState, container: HTMLElement, landed: string[], narrow: boolean;

const T0 = Date.parse("2026-12-20T10:00:00Z");
const from = { botId: "bot-1", name: "Nova" };
const text = (n: number) => ({ id: `m${n}`, role: n % 2 ? "user" : "bot", kind: "text", text: `Line ${n}`, at: T0 + n * 1000, ...(n % 2 ? {} : { from }) });
const question = (id: string, n: number, more: object = {}) => ({ id, at: T0 + n * 1000, role: "bot", kind: "options", from,
  card: { requestId: `r-${id}`, requestHandle: `q.${id}`, title: "Question", subtitle: `Which colour for ${id}?`, options: [],
    questions: [{ id: "q1", question: `Which colour for ${id}?`, options: [{ label: "Red" }, { label: "Blue" }], multiSelect: false, allowOther: true }], ...more } });
const lines = (start: number, count: number) => Array.from({ length: count }, (_, i) => text(start + i));
const WAITING = [...lines(1, 120), question("first", 121), ...lines(122, 60), question("second", 182), ...lines(183, 60)];
const room = (messages: unknown[], more: object = {}) => ({ id: "room-1", threadId: "t-room", name: "Studio", memberIds: ["bot-1"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages,
  tasks: [{ threadId: "t-room", title: "Main", createdAt: 1, lastActivityAt: 30 }, { threadId: "t-late", title: "Late", createdAt: 2, lastActivityAt: 20 }, { threadId: "t-early", title: "Early", createdAt: 3, lastActivityAt: 10 }], ...more });
let asked: string[], served: Record<string, unknown[]>, arrive: (page: object) => void, older: ((url: string) => Promise<object>) | undefined;

function Screen() {
  const store = useStore();
  dispatch = store.dispatch; state = store.state;
  const group = store.state.groups.find(one => one.id === store.state.selectedId);
  return h("div", null, h(Sidebar, { open: true, onClose: () => {} }), group && store.state.activeView === "chat" ? h(GroupView, { group }) : null);
}
const flush = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); }); };
const until = async (what: () => unknown) => { await expect.poll(async () => { await flush(); return Boolean(what()); }, { timeout: 10_000 }).toBe(true); };
/** Long enough for a landing that should not happen to have happened. */
const rest = async () => { await act(async () => { await new Promise(done => setTimeout(done, 300)); }); await flush(); };
async function start(group: object, bot: object = {}) {
  container = mount(h(StoreProvider, null, h(Screen))).container;
  await flush();
  await act(async () => { dispatch({ type: "hydrate", source: "http", sentAt: Date.now(), expired: false, bots: [{ id: "bot-1", name: "Nova", threadId: "t-1", modelSelection: { instanceId: "codex", model: "fixture" }, messages: [], busy: false, ...bot }], groups: [group], instances: [{ instanceId: "codex", driverKind: "codex" }], computerControl: {} } as unknown as Action); });
  await act(async () => { dispatch({ type: "select", id: "bot-1" }); });
  await flush();
  landed.length = 0;
}
const clickRoom = async () => {
  await until(() => container.querySelector('[data-sb-kind="channel"]'));
  await act(async () => { container.querySelector<HTMLElement>('[data-sb-kind="channel"]')!.click(); });
  await until(() => container.querySelector("[data-composer-pill]"));
};
const focusedQuestion = () => document.activeElement?.matches('[data-question-state="open"]') ? document.activeElement.closest<HTMLElement>("[data-mid]")?.dataset.mid : undefined;

beforeEach(() => {
  clean = installDOMHarness();
  localStorage.clear();
  landed = []; asked = []; served = {}; narrow = false; older = undefined;
  setQuestionThreads({});
  vi.stubGlobal("CSS", { escape: (value: string) => value }); // jsdom has none; the ids here need no escaping
  vi.stubGlobal("ResizeObserver", InertObserver);
  vi.stubGlobal("IntersectionObserver", InertObserver);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && /max-width|coarse/.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView = function (this: Element) { const id = this.closest<HTMLElement>("[data-mid]")?.dataset.mid; if (id) landed.push(id); } as never;
  const firstPage = new Promise<object>(done => { arrive = done; });
  vi.stubGlobal("fetch", ((input: RequestInfo | URL) => {
    asked.push(String(input));
    if (String(input).endsWith("/respond")) { return Promise.resolve(json({ ok: true, outcome: "answered" })); }
    if (older && String(input).includes("/api/threads/t-room/messages")) return older(String(input)).then(json);
    if (String(input).includes("/api/threads/t-room/messages")) return firstPage.then(json);
    const thread = /\/api\/groups\/room-1\/tasks\/([^?]+)/.exec(String(input))?.[1];
    return Promise.resolve(json(thread ? { group: room(served[thread] ?? [], { threadId: thread }) } : {}));
  }) as typeof fetch);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); localStorage.clear(); setQuestionThreads({}); Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });

for (const phone of [false, true]) {
  it(`${phone ? "phone" : "desktop"}: a click in the sidebar opens a waiting room at its oldest open question, with the focus on it`, async () => {
    narrow = phone;
    await start(room(WAITING));
    await clickRoom();
    await until(() => focusedQuestion() === "first");
    expect(new Set(landed)).toEqual(new Set(["first"]));
    await rest();
    expect(focusedQuestion(), "the message box does not take the focus back").toBe("first");
  });
}

it("a click on the room that is already open goes back to its question", async () => {
  await start(room(WAITING));
  await clickRoom();
  await until(() => focusedQuestion() === "first");
  await rest();
  landed.length = 0;
  (document.activeElement as HTMLElement).blur();
  await clickRoom();
  await until(() => focusedQuestion() === "first");
});

it("words being typed when the room's lines arrive keep the message box, and the chat is not moved under them", async () => {
  const { messages: _unread, ...unloaded } = room([]);
  await start(unloaded);
  await clickRoom();
  await rest();
  await act(async () => { dispatch({ type: "configStatus", config: { features: {}, profile: { subject: "owner" } } } as unknown as Action); setDraftSubject("owner"); }); // a draft belongs to the signed-in owner
  const box = container.querySelector<HTMLTextAreaElement>("[data-composer-pill] textarea")!;
  box.focus();
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Half a line"); box.dispatchEvent(new Event("input", { bubbles: true })); });
  expect([document.activeElement === box, box.value], "setup: the owner is typing").toEqual([true, "Half a line"]);
  expect(state.groups[0]!.messagesUnloaded, "setup: the lines are still on their way").toBe(true);
  await act(async () => { arrive({ messages: WAITING, hasMore: false }); });
  await until(() => container.querySelector('[data-mid="m242"]'));
  await rest();
  expect(landed).toEqual([]);
  expect([box.isConnected, box.value, document.activeElement === box]).toEqual([true, "Half a line", true]);
});

it("a dialog over the room keeps the focus", async () => {
  await start(room(WAITING));
  const dialog = document.body.appendChild(Object.assign(document.createElement("div"), { innerHTML: '<div role="dialog"><button>Later</button></div>' })), later = dialog.querySelector("button")!;
  later.focus();
  await clickRoom();
  await until(() => landed.includes("first"));
  await rest();
  expect(document.activeElement).toBe(later);
  dialog.remove();
});

it("a notification that names only the conversation opens it at the question", async () => {
  await start(room(WAITING));
  await act(async () => { openNotificationTarget(dispatch, { botId: "bot-1", threadId: "t-room" }, state); });
  await until(() => focusedQuestion() === "first");
});

it("a notification that names its own question goes to that one", async () => {
  await start(room(WAITING));
  await act(async () => { openNotificationTarget(dispatch, { botId: "bot-1", threadId: "t-room" }, state); dispatch({ type: "focusMessage", threadId: "t-room", messageId: "second" }); });
  await until(() => focusedQuestion() === "second");
  await rest();
  expect(new Set(landed)).toEqual(new Set(["second"]));
});

/** Words in the "Other" answer of a question, not sent yet. */
const beginAnswer = async (id: string) => {
  const row = container.querySelector<HTMLElement>(`[data-mid="${id}"]`)!;
  if (!row.querySelector("input[type=text]")) await act(async () => { [...row.querySelectorAll<HTMLElement>("button, [role=radio]")].find(one => one.textContent?.includes("Other"))?.click(); });
  const input = row.querySelector<HTMLInputElement>("input[type=text]")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Half an answer"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(input.value, "setup: an unfinished answer").toBe("Half an answer");
  return input;
};
const answerOf = (id: string) => container.querySelector<HTMLInputElement>(`[data-mid="${id}"] input[type=text]`)?.value;

for (const here of ["before", "after"]) {
  it(`a question in another conversation of the room, which counts ${here === "before" ? "after" : "before"} the open one: the click stays and the unfinished answer too`, async () => {
    served = { "t-other": [question("other", 31)] };
    await start(room([...lines(1, 30), question("here", 31)], { tasks: [{ threadId: "t-room", title: "Main", createdAt: 1, lastActivityAt: here === "before" ? 10 : 30 }, { threadId: "t-other", title: "Other", createdAt: 2, lastActivityAt: 20 }] }));
    await clickRoom();
    await until(() => focusedQuestion() === "here");
    await beginAnswer("here");
    await act(async () => { setQuestionThreads({ "t-room": 1, "t-other": 1 }); });
    await clickRoom();
    await rest();
    expect([state.groups[0]!.threadId, answerOf("here")]).toEqual(["t-room", "Half an answer"]);
    expect(asked.filter(url => url.includes("/tasks/t-other")), "no other open device is switched").toEqual([]);
  });
}

const goTo = async (id: string) => {
  await act(async () => { dispatch({ type: "focusMessage", threadId: "t-room", messageId: id }); });
  await until(() => landed.at(-1) === id);
};
for (const begun of ["first", "second"]) {
  it(`two questions in the conversation, the ${begun} one half answered: a click on the room goes to the oldest and the answer waits in its card`, async () => {
    await start(room(WAITING));
    await clickRoom();
    await until(() => focusedQuestion() === "first");
    await rest();
    await goTo(begun);
    await beginAnswer(begun);
    landed.length = 0;
    await clickRoom();
    await until(() => landed.includes("first"));
    await rest();
    if (begun === "second") expect(container.querySelector('[data-mid="second"]'), "setup: the begun card left the page").toBeNull();
    await goTo(begun);
    expect(answerOf(begun)).toBe("Half an answer");
  });
}

it("an expired question being answered as a message keeps its words when the room goes to a newer question", async () => {
  await start(room([...lines(1, 120), question("expired", 121, { expired: true }), ...lines(122, 60), question("newer", 182), ...lines(183, 60)]));
  await clickRoom();
  await until(() => focusedQuestion() === "newer");
  await rest();
  await goTo("expired");
  await act(async () => { container.querySelector<HTMLElement>('[data-mid="expired"] .question-line')!.click(); });
  await beginAnswer("expired");
  await clickRoom();
  await until(() => landed.at(-1) === "newer");
  await rest();
  expect(container.querySelector('[data-mid="expired"]'), "setup: the card left the page").toBeNull();
  await goTo("expired");
  expect(answerOf("expired")).toBe("Half an answer");
  expect(container.querySelector<HTMLElement>('[data-mid="expired"] .question-details')!.hidden, "it comes back open").toBe(false);
});

it("a begun answer is gone once the question is answered elsewhere or its conversation is deleted", async () => {
  await start(room(WAITING));
  await clickRoom();
  await until(() => focusedQuestion() === "first");
  await rest();
  await beginAnswer("first");
  await goTo("second");
  await beginAnswer("second");
  // answered on another device, then its card is open again (an older copy of the room)
  await goTo("first");
  const patch = (card: object) => act(async () => { dispatch({ type: "messagePatched", threadId: "t-room", messageId: "first", message: { ...question("first", 121), card: { ...question("first", 121).card, ...card } } } as unknown as Action); });
  await patch({ answered: "answer", answers: [{ id: "q1", selected: ["Red"] }] });
  await rest();
  await goTo("second");
  expect(answerOf("second"), "the other answer stays").toBe("Half an answer");
  await patch({});
  await goTo("first");
  expect(answerOf("first") || undefined).toBeUndefined();
  void forgetDeletedDrafts({ threadId: "t-room" });
  await goTo("second");
  expect(answerOf("second") || undefined).toBeUndefined();
});

/** A room whose oldest question stands before the lines it holds; its older pages come when `bring` is called. */
const slowRoom = async () => {
  let bring = () => {};
  const loaded = new Promise<void>(done => { bring = done; });
  older = async url => { await loaded; return url.includes("around=") ? { messages: [question("oldest", 1)], hasMore: false } : { messages: [question("oldest", 1), ...lines(2, 199)], hasMore: false }; };
  await start(room([...lines(201, 100), question("newer", 301), ...lines(302, 10)], { hasMore: true, openCards: [question("oldest", 1)], openCardsLeaf: "m311" }));
  await clickRoom();
  await until(() => focusedQuestion() === "oldest");
  await until(() => asked.some(url => url.includes("around=oldest")));
  await rest();
  return async () => { bring(); await until(() => state.groups[0]!.messages.some(one => one.id === "m2")); await rest(); };
};
for (const meanwhile of ["an answer to a newer question", "a scroll", "a tap"]) {
  it(`older lines that arrive late, ${meanwhile} meanwhile: the reader stays where they are`, async () => {
    const bring = await slowRoom();
    if (meanwhile.includes("answer")) { await goTo("newer"); await beginAnswer("newer"); }
    else await act(async () => { container.querySelector('[data-testid="chat-scroll"]')!.dispatchEvent(meanwhile === "a tap" ? new MouseEvent("pointerdown", { bubbles: true }) : new WheelEvent("wheel", { deltaY: 40, bubbles: true })); });
    landed.length = 0;
    await bring();
    expect(landed).toEqual([]);
    if (meanwhile.includes("answer")) expect(answerOf("newer")).toBe("Half an answer");
  });
}

it("the oldest question is the one that was asked first, also when it stands later in the chat", async () => {
  await start(room([...lines(1, 30), question("newer", 90), ...lines(31, 10), question("older", 20), ...lines(41, 10)]));
  await clickRoom();
  await until(() => focusedQuestion());
  await rest();
  expect(focusedQuestion()).toBe("older");
});

for (const meanwhile of ["nothing", "a scroll", "a key"]) {
  it(`an older question that arrives late, ${meanwhile} meanwhile: ${meanwhile === "nothing" ? "the room goes to it" : "the reader stays"}`, async () => {
    await start(room([...lines(20, 20), question("held", 40), ...lines(41, 20)], { openCardsPending: true }));
    await clickRoom();
    await until(() => focusedQuestion() === "held");
    await rest();
    landed.length = 0;
    if (meanwhile === "a scroll") await act(async () => { container.querySelector('[data-testid="chat-scroll"]')!.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true })); });
    if (meanwhile === "a key") await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
    await act(async () => { dispatch({ type: "openCardsRefreshed", threadId: "t-room", leafId: "m60", rev: state.groups[0]!.cardsRev ?? 0, cards: [question("late-older", 5)] } as unknown as Action); });
    expect(state.groups[0]!.openCards?.map(one => one.id), "setup: the card came").toEqual(["late-older"]);
    await rest();
    expect(new Set(landed)).toEqual(new Set(meanwhile === "nothing" ? ["late-older"] : []));
  });
}

it("the landing ring is on the card, not on the whole width of the chat", async () => {
  await start(room(WAITING));
  await clickRoom();
  await until(() => focusedQuestion() === "first");
  expect(container.querySelector("[data-flash-target]")).toBe(document.activeElement);
});

it("with the oldest question on screen the button names the next one and goes to it; on the last one it is gone", async () => {
  // jsdom has no layout: the pane is 800 px high and the row that was landed on last stands in it, every other one below it
  const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON() {} }) as DOMRect;
  const measured = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches('[data-testid="chat-scroll"]')) return box(0, 800);
    const id = this.closest<HTMLElement>("[data-mid]")?.dataset.mid;
    return box(id && id === landed.at(-1) ? 100 : 2000, 300);
  });
  // a resize measures again; a scroll event would say "back at the top", as jsdom never scrolls
  const look = async () => { await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise(done => setTimeout(done, 50)); }); await flush(); };
  const button = () => container.querySelector<HTMLElement>('[data-testid="jump-to-question"]');
  try {
    await start(room([...WAITING, question("third", 243), ...lines(244, 60)], { busyBotId: "bot-1" }), { busy: true, activity: "waiting-on-you" });
    await clickRoom();
    await until(() => focusedQuestion() === "first");
    for (const next of ["second", "third"]) {
      await look();
      await until(button);
      expect(button()!.textContent).toBe("Next question");
      await act(async () => { button()!.click(); });
      await until(() => focusedQuestion() === next);
    }
    await look();
    expect(button()).toBeNull();
  } finally { measured.mockRestore(); }
});

it("with three questions, answering one offers the next oldest, and none is skipped", async () => {
  const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON() {} }) as DOMRect;
  const measured = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches('[data-testid="chat-scroll"]')) return box(0, 800);
    const id = this.closest<HTMLElement>("[data-mid]")?.dataset.mid;
    return box(id ? id === landed.at(-1) ? 100 : 2000 : 700, 300);
  });
  const button = () => container.querySelector<HTMLElement>('[data-testid="jump-to-question"]');
  const settle = (id: string, n: number) => act(async () => { dispatch({ type: "messagePatched", threadId: "t-room", messageId: id, message: question(id, n, { answered: "answer", answers: [{ id: "q1", selected: ["Red"] }] }) } as unknown as Action); });
  try {
    await start(room([...WAITING, question("third", 243), ...lines(244, 60)], { busyBotId: "bot-1" }), { busy: true, activity: "waiting-on-you" });
    await clickRoom();
    await until(() => focusedQuestion() === "first");
    await settle("first", 121);
    await until(button);
    await act(async () => { button()!.click(); });
    await until(() => focusedQuestion());
    expect(focusedQuestion()).toBe("second");
    // the last one is answered first: the one before it is still offered
    await goTo("third");
    await settle("third", 243);
    await until(button);
    await act(async () => { button()!.click(); });
    await until(() => focusedQuestion());
    expect(focusedQuestion()).toBe("second");
  } finally { measured.mockRestore(); }
});

it("a landing that was ended before it arrived does not count as shown: the oldest question is still offered", async () => {
  await start(room([...WAITING, question("third", 243), ...lines(244, 60)], { busyBotId: "bot-1" }), { busy: true, activity: "waiting-on-you" });
  await clickRoom();
  await until(() => focusedQuestion() === "first");
  await rest();
  await act(async () => { dispatch({ type: "focusMessage", threadId: "t-room", messageId: "m303" }); });
  await until(() => landed.at(-1) === "m303");
  await act(async () => { dispatch({ type: "focusMessage", threadId: "t-room", messageId: "second", landing: true }); dispatch({ type: "focusMessageGivenUp" }); });
  await until(() => container.querySelector('[data-testid="jump-to-question"]'));
  await act(async () => { container.querySelector<HTMLElement>('[data-testid="jump-to-question"]')!.click(); });
  await until(() => focusedQuestion());
  expect(focusedQuestion()).toBe("first");
});

it("questions that were answered, skipped or ran out meanwhile: the room opens as always, without an error", async () => {
  await start(room([...lines(1, 120), question("answered", 121, { answered: "answer", answers: [{ id: "q1", selected: ["Red"] }] }), question("closed", 122, { dismissed: true }), question("late", 123, { expired: true }), ...lines(124, 60)]));
  await clickRoom();
  await rest();
  expect(landed).toEqual([]);
  expect(state.focusMessage).toBeNull();
  expect(container.querySelector('[data-mid="m183"]'), "the end of the room is on screen").not.toBeNull();
  expect(state.error ?? null).toBeNull();
});

it("a question that comes while the room is open does not move the reader", async () => {
  await start(room(lines(1, 60)));
  await clickRoom();
  await rest();
  landed.length = 0;
  await act(async () => { dispatch({ type: "messageAdded", threadId: "t-room", message: question("new", 61) } as unknown as Action); });
  await rest();
  expect(landed).toEqual([]);
});
