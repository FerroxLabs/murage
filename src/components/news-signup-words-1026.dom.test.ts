// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H30 (MAIN-RULING :20332): the Settings news card never says "You are on the list". The site may send a confirm
// mail or the setup guide; the card's words hold either way. Rendered through the real card: a saved address,
// and a fresh sign-up through the button.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";

const answers: Record<string, unknown> = {};
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => answers[path]),
  useStore: () => ({ state: { config: { profile: { email: "sam@example.com", name: "Sam" } } }, dispatch: vi.fn() }),
}));
import { NewsSignupSettings } from "./NewsSignupSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
afterEach(() => { host?.remove(); host = null; });
async function mount() {
  host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(NewsSignupSettings)); });
  return host;
}
const status = (el: HTMLElement) => el.querySelector('[role="status"]')?.textContent ?? "";

it("H30 a saved address reads 'We have your email.', not 'on the list'", async () => {
  answers["/api/news"] = { onList: true };
  const el = await mount();
  expect(status(el)).toBe("We have your email.");
});

it("H30 a fresh sign-up reads 'Thanks. Check your email for the next step.'", async () => {
  answers["/api/news"] = { onList: false };
  answers["/api/subscribe"] = { ok: true };
  const el = await mount();
  const button = el.querySelector("button")!;
  await act(async () => { button.click(); });
  expect(status(el)).toBe("Thanks. Check your email for the next step.");
});
