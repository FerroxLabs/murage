// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE03 (1.0.26): the held row for an item whose routine run has ended (server/index.ts noteHeldQueue: ended, no state)
// offers Run again and Dismiss, never Retry continuation. Rendered through HeldQueueRow, the row ChatView shows for murage.held.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { HeldQueueRow } from "./EngineNotes";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

it("SE03 an ended item offers Run again and Dismiss, not Retry continuation", async () => {
  const onRetry = vi.fn(async () => {}), onDismiss = vi.fn(async () => {}), onRunAgain = vi.fn();
  const items = [{ id: "item", text: "Carry on", botId: "bot", ended: true as const, routineId: "routine-1", error: "This run has ended, so this item can't continue. Run the routine again to start a new run." }];
  mount(h(HeldQueueRow, { text: "1 item is waiting", count: 1, items, onJump: vi.fn(), onRetry, onDismiss, onRunAgain } as any));
  await settle();
  const buttons = [...document.querySelectorAll("button")];
  expect(buttons.map(b => b.textContent?.trim())).toEqual(["Run again", "Dismiss"]);
  buttons[0].click();
  expect(onRunAgain).toHaveBeenCalledWith("routine-1");
  buttons[1].click();
  await settle();
  expect(onDismiss).toHaveBeenCalledWith("item", "bot");
  expect(onRetry).not.toHaveBeenCalled();
});
