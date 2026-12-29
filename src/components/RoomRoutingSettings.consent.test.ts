// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const decider = { enabled: false, jobs: { roomRouting: false }, baseUrl: "", byoKeyConfigured: false };

vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({ state: { config: { flux: { configured: true }, decider } }, dispatch: vi.fn() }),
}));
import { RoomRoutingSettings } from "./RoomRoutingSettings";

it("ROOM-ROUTING-CONSENT the switch renders the external processing disclosure", () => {
  decider.baseUrl = "";
  decider.byoKeyConfigured = false;
  const html = renderToStaticMarkup(createElement(RoomRoutingSettings));
  expect(html).toContain("Turning this on sends your new message, recent room messages, the room name and bot names to Flux to choose who replies.");
  expect(html).toContain('role="switch"');
  expect(html).toContain('aria-checked="false"');
  expect(html).toContain('stroke="#ff6b35"');
});

it("does not brand a custom decision address as Flux Router even with a Flux account", () => {
  decider.baseUrl = "https://decision.example/v1";
  decider.byoKeyConfigured = true;
  const html = renderToStaticMarkup(createElement(RoomRoutingSettings));
  expect(html).toContain('role="switch"');
  expect(html).not.toContain('stroke="#ff6b35"');
});
