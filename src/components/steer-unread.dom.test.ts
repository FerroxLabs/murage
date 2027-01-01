// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 7A-DF D2 W2-5: the REAL ChatView and the REAL Composer. A steered line the engine may not have read shows the notice, and
// "Send again" fills the composer without sending: an empty box takes the text, a typed draft keeps its words and gets the text after.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { readComposerDraft, setDraftSubject } from '../lib/drafts';
import { initialState, type AppState, type Bot } from '../state/store';
import { ChatView } from './ChatView';

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn(), api: vi.fn(async () => ({ connections: [], outcomes: [], items: [] })) }));
vi.mock('@/state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: 'linux' } }, ready: true }) }));
vi.mock('./CallControls', () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock('./ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('./PendingApprovalQueue', () => ({ PendingApprovalQueue: () => null }));
vi.mock('./PushToTalk', () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

let restore: () => void;
let bot: Bot;
let seq = 0;
beforeAll(() => { restore = installDOMHarness(); Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} }); });
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo'); });
beforeEach(() => {
  vi.clearAllMocks();
  seq += 1;
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } })));
  bot = {
    id: `unread-bot-${seq}`, name: 'Fixture', threadId: 'unread-thread', color: 'blue', title: 'Fixture', description: '', notifications: false, unread: false,
    activity: 'idle', busy: false, tasks: [], modelSelection: { instanceId: 'inst1', model: 'm' },
    messages: [
      { id: 'sent', at: 1, role: 'user', kind: 'text', text: 'Joined fine', steered: true, steerId: 's1' },
      { id: 'late', at: 2, role: 'user', kind: 'text', text: 'Use the blue one instead', steered: true, steerId: 's2', steerUnread: true },
    ],
  } as unknown as Bot;
  setDraftSubject('owner');
  fixture.state = { ...initialState, bots: [bot], instances: [], config: { profile: { name: 'Owner', email: '', subject: 'owner' } } as AppState['config'] };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const draft = () => readComposerDraft(`bot:${bot.id}:${bot.threadId}`).text;
const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')!;
async function sendAgain(app: ReturnType<typeof mount>) {
  const button = app.container.querySelector<HTMLButtonElement>('[data-steer-send-again]');
  expect(button).not.toBeNull();
  await act(async () => { button!.click(); });
  await settle();
}
const sendCalls = () => fixture.dispatch.mock.calls.filter(([a]) => /send|edit/i.test(String(a?.type)));

it('a steerUnread line shows the notice instead of "sent mid-turn"; a joined steered line keeps its label', async () => {
  const app = mount(h(ChatView, { bot })); await settle();
  expect(app.container.querySelectorAll('[data-steer-unread]')).toHaveLength(1); // @T:W2-5-notice
  expect(app.container.textContent).toContain('It may not have read this before it finished.');
  expect(app.container.textContent?.match(/sent mid-turn/g)).toHaveLength(1);
});
it('Send again fills an empty composer and sends nothing', async () => {
  const app = mount(h(ChatView, { bot })); await settle();
  expect(draft()).toBe('');
  await sendAgain(app);
  expect(draft()).toBe('Use the blue one instead');
  expect(sendCalls()).toEqual([]);
});
it('Send again after a typed draft keeps the draft and adds the text on a new line', async () => {
  const app = mount(h(ChatView, { bot })); await settle();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), 'abc');
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
  expect(draft()).toBe('abc');
  await sendAgain(app);
  expect(draft()).toBe('abc\nUse the blue one instead'); // @T:W2-5-draft
  expect(sendCalls()).toEqual([]);
});
it('Send again on a steer that quoted a reply selects that quote in the composer again', async () => {
  bot = { ...bot, messages: [
    { id: 'q1', at: 1, role: 'assistant', kind: 'text', text: 'Which colour do you want?' },
    { id: 'late-q', at: 2, role: 'user', kind: 'text', text: 'The blue one', replyToId: 'q1', steered: true, steerId: 's3', steerUnread: true },
  ] } as unknown as Bot;
  fixture.state = { ...fixture.state, bots: [bot] };
  const app = mount(h(ChatView, { bot })); await settle();
  expect(app.container.querySelectorAll('[aria-label="Cancel reply"]')).toHaveLength(0);
  await sendAgain(app);
  expect(app.container.querySelectorAll('[aria-label="Cancel reply"]')).toHaveLength(1); // @T:W2-5-quote
  expect(draft()).toBe('The blue one');
  expect(sendCalls()).toEqual([]);
});

it.each(["steerUnread", "steerUnconfirmed", "ordinary"])("R2 card transcript retains %s", async flag => {
  bot.messages = [
    { id: "question", at: 1, role: "bot", kind: "options", card: { title: "Day", options: [], subtitle: "", answerAsSend: true,
      answered: "answer", requestId: "q.question", requestHandle: "q.question", questions: [{ id: "q1", question: "Which day?", options: [{ label: "Monday" }] }] } },
    { id: "answer", at: 2, role: "user", kind: "text", text: "Friday", sendId: "ask-question", queueId: "answer-question-1", steered: true, [flag]: flag !== "ordinary" },
    { id: "other", at: 3, role: "user", kind: "text", text: "Separate line", sendId: "ask-question-r1", queueId: "ordinary" },
  ] as unknown as Bot["messages"];
  const app = mount(h(ChatView, { bot }));
  await settle();
  await act(async () => { await vi.dynamicImportSettled(); });
  if (flag === "steerUnread") {
    expect(app.container.textContent).toContain("It may not have read this before it finished.");
    await sendAgain(app);
    expect(draft()).toBe("Friday");
    expect(sendCalls()).toEqual([]);
  } else if (flag === "steerUnconfirmed") {
    expect(app.container.textContent).toContain("hasn't confirmed yet");
  } else {
    const transcript = app.container.querySelector('[data-testid="chat-scroll"]')!;
    const visibleText = () => {
      // JSDOM textContent includes the folded card's hidden disclosure.
      const copy = transcript.cloneNode(true) as Element;
      copy.querySelectorAll("[hidden]").forEach(node => node.remove());
      return copy.textContent ?? "";
    };
    const answers = () => visibleText().match(/Friday/g) ?? [];
    expect(visibleText()).toContain("Separate line");
    expect(answers()).toHaveLength(1);

    const disclosure = transcript.querySelector<HTMLButtonElement>('button[aria-label^="Question from Fixture,"]')!;
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { disclosure.click(); });
    expect(answers()).toHaveLength(2);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");

    press("Escape", disclosure);
    expect(answers()).toHaveLength(1);
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(disclosure);
  }
});
