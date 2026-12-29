// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :44013 (r649): Stop all in Project Settings > Advanced keeps the confirmation it had in 1.0.25
// (ProjectStripDetails.tsx:133,:168-171 at 685e4130ed) and its translated words. Zero Stop calls before the confirmation
// and on Keep working or Escape, exactly one on Stop all work, and focus returns to Stop all when dismissed. Counted at the
// project client's send (POST .../project/control/stop), through the real ProjectSettingsDialog and projectClient.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api }));

import { installDOMHarness, mount, press, settle } from "@/testing/dom-harness";
import type { ProjectRead } from "@/lib/project-client";
import type { Group } from "@/state/store";
import ProjectSettingsDialog from "./ProjectSettingsDialog";

const group = { id: "g-fixture", name: "Fixture project", bulletin: "", threadId: "t-fixture" } as unknown as Group;
const project = {
  lifecycle: "active", revision: 4, goal: null, budgets: [], brief: null, sinceYouLeft: { messages: 0, cards: 0, decisions: 0 },
  strip: { line: "", needsYou: 0, usage: {} },
  settings: { workProfile: "ask", parallelCards: 3, runState: "running", revision: 4 },
} as unknown as ProjectRead;
let clean: () => void;
const onClose = vi.fn<() => void>();
beforeEach(() => {
  clean = installDOMHarness();
  api.mockReset();
  api.mockImplementation(async (path: string) => path.endsWith("/project/control/stop") ? { stopped: { requests: 0, turns: 0 } } : project);
  onClose.mockClear();
});
afterEach(() => clean());

const stops = () => api.mock.calls.filter(([path, init]) => String(path).endsWith("/project/control/stop") && init?.method === "POST").length;
const flush = async () => { for (let i = 0; i < 10; i++) await settle(); };
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await flush(); };
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}
const confirmation = () => document.querySelector('[role="group"][aria-label="Confirm Stop all"]');
async function open() {
  mount(createElement(ProjectSettingsDialog, { group, members: [], project, initialTab: "advanced", onClose, onContext: () => {}, onDelete: () => {} }));
  await flush();
  await click(button("Stop all"));
}

it("Stop all asks first; Keep working sends nothing and returns focus to Stop all", async () => {
  await open();
  expect(stops()).toBe(0);
  expect(confirmation()?.textContent).toContain("Stop all work in this project? Queued work is cancelled and running work is interrupted.");
  expect(document.activeElement).toBe(button("Keep working"));
  await click(button("Keep working"));
  expect(stops()).toBe(0);
  expect(confirmation()).toBeNull();
  expect(document.activeElement).toBe(button("Stop all"));
});

it("Escape closes only the confirmation, sends nothing and returns focus to Stop all", async () => {
  await open();
  expect(confirmation()).not.toBeNull();
  press("Escape");
  await flush();
  expect(onClose).not.toHaveBeenCalled();
  expect(confirmation()).toBeNull();
  expect(stops()).toBe(0);
  expect(document.activeElement).toBe(button("Stop all"));
});

it("Stop all work sends exactly one Stop", async () => {
  await open();
  await click(button("Stop all work"));
  expect(stops()).toBe(1);
  expect(confirmation()).toBeNull();
  expect(document.body.textContent).toContain("All threads stopped");
});

it.each([
  [{ requests: 0, turns: 2, unconfirmed: 1 }, "Threads stopped: 2. Threads that may still be running: 1.", "All threads stopped"],
  [{ requests: 0, turns: 0, unconfirmed: 3 }, "Threads stopped: 0. Threads that may still be running: 3.", "All threads stopped"],
  [{ requests: 0, turns: 2, unconfirmed: 0 }, "All threads stopped (2)", "may still be running"],
])("after Stop all %o the page says how many stopped and how many may still run (PROJECTSTOPCOUNT)", async (stopped, shown, never) => {
  api.mockImplementation(async (path: string) => path.endsWith("/project/control/stop") ? { stopped } : project);
  await open();
  await click(button("Stop all work"));
  expect(document.querySelector('[role="status"]')?.textContent).toBe(shown);
  expect(document.body.textContent).not.toContain(never);
});
