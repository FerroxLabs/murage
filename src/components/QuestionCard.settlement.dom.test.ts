// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale } from "../lib/i18n";
import { loadLocalePack, localeChoices } from "../locales";
import { ReplyActions } from "./ReplyActions";
import { QuestionCard } from "./QuestionCard";
import type { Message, OptionCardData } from "../state/store";

const { api, dispatch } = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(), api, useStore: () => ({ dispatch }),
}));

const question = { id: "format", question: "Which format?", multiSelect: false, allowOther: true, options: [{ label: "Summary" }, { label: "Detailed" }] };
const card = { title: "Question", subtitle: question.question, options: [], questions: [question], requestId: "q.card", answerAsSend: true };
const answered = { answered: "answer", answers: [{ id: question.id, selected: ["Detailed"] }] };
function show(fields: Partial<OptionCardData> = {}, answerText?: string) {
  const message: Message = { id: "card", at: 1, role: "bot", kind: "options", card: { ...card, ...fields } };
  return h(QuestionCard, { message, threadId: "chat", botName: "Coin", answerText });
}
const line = () => document.querySelector<HTMLButtonElement>("button[aria-expanded]");
beforeEach(() => installDOMHarness());
afterEach(async () => { vi.resetAllMocks(); await setLocale("en"); });

it("folds immediately, keeps a failed answer and retries the same pick", () => {
  mount(show());
  act(() => document.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  const sent = dispatch.mock.calls[0]![0];
  expect(line()?.textContent).toContain("Summary");
  act(() => sent.onError("Offline"));
  expect(document.body.textContent).toContain("Answer not sent");
  const again = [...document.querySelectorAll("button")].find(button => button.textContent === "Send again");
  act(() => again!.click());
  expect(dispatch.mock.calls[1]![0].displayAction).toEqual(sent.displayAction);
});

it("an answer from another device replaces a local draft and a late error", async () => {
  api.mockResolvedValue({ messages: [] });
  const view = mount(show());
  act(() => document.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  view.rerender(show(answered));
  act(() => dispatch.mock.calls[0]![0].onError("Already answered"));
  await settle();
  expect(line()?.getAttribute("aria-label")).toContain("Question from Coin, answered. Detailed");
  expect(document.body.textContent).not.toContain("Send again");
  act(() => line()!.click());
  expect(document.querySelector('[aria-checked=true]')?.textContent).toContain("Detailed");
});

it.each(["read", "sent", "waiting", "unknown", "unread", "refused"])("only the server read receipt accepts a matching answer (%s)", async answerState => {
  api.mockResolvedValue({ answerState, messages: [{ id: "card", card: { ...card, ...answered } }] });
  mount(show(answered));
  await settle();
  expect(line()?.textContent).toContain(answerState === "read" ? "Answer accepted" : answerState === "refused" ? "Answer not sent" : "Answered");
  expect(api.mock.calls[0]?.[0]).toBe("/api/threads/chat/messages?around=card&limit=1");
  if (answerState === "read") expect(document.querySelector('[role=status]')?.textContent).toContain("Answer accepted");
});

it("typed words equal to an option mark only that option, while distinct words are quoted", async () => {
  api.mockResolvedValue({ messages: [] });
  const view = mount(show({ answered: "answer" }, "Detailed"));
  expect(line()?.textContent).toContain("Detailed");
  act(() => line()!.click());
  expect(document.querySelector('[aria-checked=true]')?.textContent).toContain("Detailed");
  expect(document.body.textContent).toContain("Nothing typed.");
  view.rerender(show({ answered: "answer" }, "Later"));
  expect(line()?.textContent).toContain("“Later”");
  expect(document.querySelector('[aria-checked=true]')?.textContent).toContain("Other");
  await settle();
});

it("quotes explicitly typed words but checks the matching option, not Other", async () => {
  api.mockResolvedValue({ messages: [] });
  mount(show({ answered: "answer", answers: [{ id: question.id, selected: [], other: "Detailed" }] }));
  await settle();
  expect(line()?.textContent).toContain("“Detailed”");
  act(() => line()!.click());
  const choices = document.querySelectorAll('[aria-checked=true]');
  expect([...choices].map(node => node.textContent)).toEqual(["Detailed"]);
});

it("a late receipt from another card cannot accept this one", async () => {
  let reply!: (result: unknown) => void;
  api.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; })).mockResolvedValue({ messages: [] });
  const first = show(answered);
  const view = mount(first);
  view.rerender(h(QuestionCard, { ...first.props, message: { ...first.props.message, id: "another" } }));
  reply({ answerState: "read", messages: [{ id: "card", card: { ...card, ...answered } }] });
  await settle();
  expect(line()?.textContent).toContain("Answered");
});

it("a queued answer becomes accepted on turn completion, only after the read receipt", async () => {
  const value = { messages: [{ id: "card", card: { ...card, ...answered } }] };
  api.mockResolvedValueOnce({ ...value, answerState: "waiting" }).mockResolvedValue({ ...value, answerState: "read" });
  const initial = show(answered);
  const view = mount(initial);
  await settle();
  expect(line()?.textContent).toContain("Answered");
  view.rerender(h(QuestionCard, { ...initial.props, running: true }));
  await settle();
  expect(line()?.textContent).toContain("Answered");
  view.rerender(initial);
  await settle();
  expect(line()?.textContent).toContain("Answer accepted");
});

it("a failed receipt check and the absence of an answer line never imply acceptance", async () => {
  api.mockRejectedValue(new Error("Offline"));
  mount(show({ answered: "answer" }));
  await settle();
  expect(line()?.textContent).toContain("Answered");
  expect(line()?.textContent).not.toContain("accepted");
  expect(line()?.textContent).not.toContain("No answer");
});

it.each(["skipped", "expired"])("a %s record does not show the unfinished pick", async state => {
  const view = mount(show());
  act(() => document.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  view.rerender(show({ answered: state }));
  await settle();
  expect(line()?.textContent).toContain("No answer");
  expect(line()?.textContent).toContain(state === "expired" ? "Timed out" : "Skipped");
  expect(document.querySelector(".question-choice [aria-checked=true]")).toBeNull();
});

it.each(localeChoices)("the action group and accepted answer use the selected language ($code)", async ({ code }) => {
  const pack = await loadLocalePack(code);
  await setLocale(code);
  const view = mount(h(ReplyActions, { at: 1, text: "Text", latest: true, reply: vi.fn(), pin: vi.fn(), pinned: false, children: null }));
  expect(document.querySelector('[role=group]')?.getAttribute("aria-label")).toBe(pack["reply.actions"]);
  expect(document.querySelector("button")?.getAttribute("aria-label")).toBe(pack["common.copy"]);
  api.mockResolvedValue({ answerState: "read", messages: [{ id: "card", card: { ...card, ...answered } }] });
  view.rerender(show(answered));
  await settle();
  expect(line()?.textContent).toContain(pack["questions.accepted"]);
  act(() => line()!.click());
  expect(document.querySelector(".question-choice b")?.textContent).toBe(pack["questions.mine"]);
});

it("keeps a keyboard entry when Try again disappears during regeneration", () => {
  const props = { at: 1, text: "Text", latest: true, reply: vi.fn(), pin: vi.fn(), pinned: false, children: null };
  const view = mount(h(ReplyActions, { ...props, retry: vi.fn() }));
  const buttons = () => [...view.container.querySelectorAll<HTMLButtonElement>("button:enabled")].filter(button => button.tabIndex === 0);
  const retry = view.container.querySelector<HTMLButtonElement>('[aria-label="Try again"]')!;
  act(() => retry.focus());
  expect(buttons()).toEqual([retry]);
  view.rerender(h(ReplyActions, props));
  expect(buttons()).toEqual([view.container.querySelector('[aria-label="Copy"]')]);
});
