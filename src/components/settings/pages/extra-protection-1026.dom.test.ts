// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// H71 (Sean 10-28): the Diagnostics card shows "Extra protection on this computer: On / Not available" from the server's answer
// (server/extra-protection-1026.test.ts proves the answer), shows nothing while the server is still checking, and never says sandbox.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../../testing/dom-harness";
import { DiagnosticsRow } from "./about-rows";

const fixture = vi.hoisted(() => ({ answer: null as unknown, paths: [] as string[] }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: {}, dispatch: vi.fn() }),
  api: vi.fn(async (path: string) => { fixture.paths.push(path); return fixture.answer; }),
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.paths = []; vi.stubGlobal("muragebox", { exportDiagnostics: vi.fn() }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ["on", "Extra protection on this computer: On"],
  ["not-available", "Extra protection on this computer: Not available"],
  ["checking", null],
])("the Diagnostics card shows the server's answer %s as one line", async (state, line) => {
  fixture.answer = { extraProtection: state };
  const { container } = mount(h(DiagnosticsRow));
  await settle();
  expect(fixture.paths).toContain("/api/diagnostics/protection");
  expect(container.querySelector('[data-testid="extra-protection"]')?.textContent ?? null).toBe(line);
  expect(container.textContent).not.toMatch(/sandbox/i);
});
