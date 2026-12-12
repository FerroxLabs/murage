// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// SR14 (SWEEP-bricking-1210): the desktop bridge rejects Sign in and Remove while the server child restarts (its handlers are emptied
// then). Every Test, Sign in and Remove button in the Connectors panel stayed disabled with a spinner and no error until the panel was
// reopened. The real McpServersPanel and the real api(); only fetch and the shell's bridge (window.muragebox.mcpServers) answer.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { McpServersPanel } from "./McpServersPanel";

vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), useStore: () => ({ state: {}, dispatch: vi.fn() }) }));

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const row = { name: "notes_svc", kind: "remote", url: "https://notes.example.test/mcp", host: "notes.example.test", auth: "oauth", headerNames: [], enabled: true, status: "needs-sign-in" };
const NOT_READY = "Murage is still starting. Try again in a moment.";
const bridge = {
  mode: vi.fn(async () => "desktop"),
  signIn: vi.fn(async () => { throw new Error(NOT_READY); }),
  remove: vi.fn(async () => { throw new Error(NOT_READY); }),
};
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers();
  (window as unknown as { muragebox?: unknown }).muragebox = { mcpServers: bridge };
  vi.stubGlobal("fetch", async (url: string) => url === "/api/mcp/servers" ? answer(200, { servers: [row] }) : answer(200, {}));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); delete (window as unknown as { muragebox?: unknown }).muragebox; });

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const buttons = (root: HTMLElement) => [...root.querySelectorAll("button")];
const byText = (root: HTMLElement, text: string) => buttons(root).find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const rowButtons = (root: HTMLElement) => ["Test", "Sign in"].map((text) => byText(root, text));

it("a Sign in the bridge rejects gives every row button back and says why", async () => {
  const view = mount(createElement(McpServersPanel));
  await tick(10);
  const signIn = byText(view.container, "Sign in");
  expect(signIn?.disabled).toBe(false);
  await act(async () => { signIn!.click(); });
  await tick(10);
  expect(bridge.signIn).toHaveBeenCalledWith("notes_svc");
  expect(rowButtons(view.container).map((b) => b?.disabled), "Test and Sign in are usable again").toEqual([false, false]);
  expect(view.container.textContent).toContain(NOT_READY);
});

it("a Remove the bridge rejects gives every row button back and says why", async () => {
  const view = mount(createElement(McpServersPanel));
  await tick(10);
  await act(async () => { (view.container.querySelector('[aria-label="Remove notes_svc"]') as HTMLButtonElement).click(); });
  await act(async () => { byText(view.container, "Remove")!.click(); });
  await tick(10);
  expect(bridge.remove).toHaveBeenCalledWith("notes_svc");
  expect(rowButtons(view.container).map((b) => b?.disabled), "Test and Sign in are usable again").toEqual([false, false]);
  expect(view.container.textContent).toContain(NOT_READY);
});
