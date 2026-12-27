// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #9084: an iPhone keeps the focus, and so its keyboard, in the message box when a button is tapped: the keyboard
// stayed over the lower half of the bot list.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { BotListDrawerProvider, OpenBotListButton, useBotListDrawer } from "./OpenBotListButton";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(cleanup);

function Screen() {
  const { control } = useBotListDrawer(true);
  return h(BotListDrawerProvider, { value: control, children: [h(OpenBotListButton, { key: "open" }), h("textarea", { key: "box" }), h("a", { key: "link", href: "#x" }, "link")] });
}
const open = () => act(() => document.querySelector<HTMLButtonElement>("[data-open-bot-list]")!.click());

it("opening the bot list while typing closes the keyboard", () => {
  mount(h(Screen));
  document.querySelector("textarea")!.focus();
  open();
  expect(document.querySelector("[data-open-bot-list]")!.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(document.body);
});

it("focus on anything else stays where it is", () => {
  mount(h(Screen));
  document.querySelector("a")!.focus();
  open();
  expect(document.activeElement).toBe(document.querySelector("a"));
});
