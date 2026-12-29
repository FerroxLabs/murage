// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// murage #58: Connected apps run through Flux Router, so the card says it and the question before a disconnect names what stops.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { FluxRouterConnection } from "./FluxRouterConnection";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(cleanup);
const card = (configured: boolean) => mount(h(FluxRouterConnection, { configured, onSave: async () => {}, onTest: async () => ({ modelCount: 1 }), onDisconnect: async () => {} })).container;

it.each([true, false])("the card says that Connected apps run through Flux Router (connected: %s)", configured => {
  expect(card(configured).textContent).toContain("Connected apps, such as mail and calendar, also run through Flux Router, whichever model your bots use.");
});

it("the question before a disconnect says that Connected apps stop", () => {
  const view = card(true);
  act(() => [...view.querySelectorAll("button")].find(button => button.textContent === "Disconnect")!.click());
  const question = [...view.querySelectorAll("p")].find(p => p.textContent!.startsWith("Disconnect Flux Router?"))!;
  expect(question.textContent).toBe("Disconnect Flux Router? Connected apps, such as mail and calendar, stop until you connect it again. Bots using Flux models will need another model connection.");
});

it("the named Flux Router heading follows live skin changes without resizing", async () => {
  const root = document.documentElement;
  const previous = root.getAttribute("data-skin");
  try {
    root.dataset.skin = "light";
    const view = card(false);
    const logo = view.querySelector<HTMLImageElement>('#flux-router-heading img[alt="Flux Router"]');
    expect(logo?.src ?? "").toContain("flux-wordmark-light");
    const height = logo!.height;
    expect(height).toBeGreaterThan(0);
    await act(async () => { root.dataset.skin = "dark"; });
    expect(logo!.src).toContain("flux-wordmark-dark");
    expect(logo!.height).toBe(height);
  } finally {
    await act(async () => {
      if (previous === null) root.removeAttribute("data-skin");
      else root.dataset.skin = previous;
    });
  }
});
