// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";
import type { Message } from "@/state/store";
import { QueuedComposerMessages } from "./ComposerQueuedMessages";
import { ConversationTaskPicker } from "./TaskPicker";
import { ChatFindBar } from "./ChatFindBar";
import { EmailSendCard } from "./EmailSendCard";
import { BotReviewActions } from "./BotReviewSheet";
import { ImageLightbox } from "./ImageMedia";

vi.mock("@/state/store", async importOriginal => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: {}, dispatch: vi.fn() }),
}));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterEach(cleanup);
afterAll(() => restore());

it("a single queued message can be hidden and recovered without cancelling it", () => {
  const cancel = vi.fn();
  const { container } = mount(h(QueuedComposerMessages, { items: [{ queueId: "note", text: "Later" }], onCancel: cancel }));
  const fold = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Hide"));
  expect(fold).toBeTruthy();
  act(() => fold!.click());
  expect(container.textContent).not.toContain("Later");
  act(() => fold!.click());
  expect(container.textContent).toContain("Later");
  expect(cancel).not.toHaveBeenCalled();
});

it("find announces search status while Escape still closes the bar", () => {
  const close = vi.fn();
  const { container } = mount(h(ChatFindBar, { threadId: "chat", onClose: close }));
  expect(container.querySelector('[role="status"]')).toBeTruthy();
  press("Escape");
  expect(close).toHaveBeenCalled();
});

it("a settled email folds the draft and allows reading it again without offering Send", () => {
  const message = { card: { title: "Email", requestId: "draft", answered: true, subtitle: "Lunch plans", emailSend: { phase: "sent", actions: ["send"] } } } as unknown as Message;
  const { container } = mount(h(EmailSendCard, { threadId: "chat", message }));
  const summary = container.querySelector("details:not([open]) summary");
  expect(summary).toBeTruthy();
  act(() => summary!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(container.querySelector("details[open]")?.textContent).toContain("Lunch plans");
  expect(container.querySelector("button")).toBeNull();
});

it("the named review actions allow Discard alone on a read-only surface", () => {
  const action = vi.fn();
  const { container } = mount(h(BotReviewActions, { surface: "other-owner", pending: true, multiple: false, busy: false, onAction: action }));
  const group = container.querySelector('[role="group"][aria-label="Bot review"]');
  expect(group).toBeTruthy();
  expect(group!.textContent).not.toContain("Apply");
  act(() => group!.querySelector("button")!.click());
  expect(action).toHaveBeenCalledWith("discard");
});

it("the viewer groups picture controls and advances to the next picture", () => {
  const change = vi.fn();
  mount(h(ImageLightbox, { items: ["first", "second"].map(name => ({ name, alt: name, download: false, id: name, src: "/image.png", source: "attachment" as const })), index: 0, onIndexChange: change, onClose: vi.fn() }));
  const tools = document.querySelector('dialog [role="group"][aria-label]');
  expect(tools).toBeTruthy();
  act(() => tools!.querySelector<HTMLButtonElement>('button[aria-label*="Next"]')!.click());
  expect(change).toHaveBeenCalledWith(1);
});

describe("snooze and questions in the conversation list", () => {
  const now = Date.parse("2026-09-24T15:30:00-04:00");
  const noop = () => {};
  const tasks = [
    { threadId: "open", title: "Plan the launch", createdAt: now - 60_000 },
    { threadId: "quiet", title: "Weekly numbers", createdAt: now - 120_000, unread: true },
    { threadId: "asking", title: "Pick a tone", createdAt: now - 180_000, busy: true, activity: "waiting-on-you" as const },
  ];
  const render = (extra: Record<string, unknown> = {}) =>
    mount(h(ConversationTaskPicker, {
      threadId: "open", tasks, busy: false, onNew: noop, onSwitch: noop, onRename: noop, onDelete: noop,
      initialOpen: true, now, timeZone: "America/New_York", locale: "en-US",
      snoozes: new Map([["quiet", Date.parse("2026-09-25T09:00:00-04:00")]]),
      questions: { asking: 1 },
      canSnooze: true,
      ...extra,
    })).container;

  function actions(node: HTMLElement, name: string) {
    const trigger = node.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${name}"]`)!;
    act(() => trigger.click());
    const menu = node.querySelector('[role="menu"]')!;
    const markup = menu.innerHTML;
    press("Escape", menu);
    return markup;
  }

  it("marks a snoozed conversation with its time instead of Unread", () => {
    const markup = render();
    expect(markup.innerHTML).toContain("Snoozed until tomorrow, 9:00 AM");
    expect(markup.innerHTML).not.toContain(" · Unread");
    expect(actions(markup, "Weekly numbers")).toContain('aria-label="Unsnooze Weekly numbers"');
  });

  it("shows Unread again once the snooze is over", () => {
    const markup = render({ now: Date.parse("2026-09-25T09:00:01-04:00") });
    expect(markup.innerHTML).toContain(" · Unread");
    expect(markup.innerHTML).not.toContain("Snoozed until");
  });

  it("badges a waiting question and names it, and will not offer to snooze it", () => {
    const markup = render();
    expect(markup.innerHTML).toContain('data-question-badge="1"');
    expect(markup.innerHTML).toContain('aria-label="1 question for you"');
    expect(actions(markup, "Plan the launch")).toContain('aria-label="Snooze Plan the launch"');
    expect(actions(markup, "Pick a tone")).not.toContain('aria-label="Snooze Pick a tone"');
  });

  it("offers nothing to snooze where snoozing is not available", () => {
    const markup = render({ canSnooze: false });
    expect(actions(markup, "Plan the launch")).not.toContain('aria-label="Snooze Plan the launch"');
    expect(markup.innerHTML).toContain("Snoozed until tomorrow, 9:00 AM");
  });
});
