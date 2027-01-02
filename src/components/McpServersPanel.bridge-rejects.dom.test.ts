// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// SR14 (SWEEP-bricking-1210): the desktop bridge rejects Sign in and Remove while the server child restarts (its handlers are emptied
// then). Every Test, Sign in and Remove button in the Connectors panel stayed disabled with a spinner and no error until the panel was
// reopened. The real McpServersPanel and the real api(); only fetch and the shell's bridge (window.muragebox.mcpServers) answer.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import "@/lib/settings-copy";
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
const byText = (root: HTMLElement, text: string) => buttons(root).find((b) => (b.textContent?.trim() === text || b.querySelector("[id]")?.textContent === text)) as HTMLButtonElement | undefined;
const openMenu = async (root: HTMLElement) => {
  const trigger = root.querySelector<HTMLButtonElement>('button[aria-label="Actions for notes_svc"]')!;
  expect(trigger.disabled).toBe(false);
  await act(async () => trigger.click());
  const menu = root.querySelector<HTMLElement>('[role="menu"]')!;
  expect(menu).toBeTruthy();
  return menu;
};
const rowButtons = async (root: HTMLElement) => {
  const menu = await openMenu(root);
  return ["Test", "Sign in"].map(text => {
    const button = byText(menu, text)!;
    return button.disabled || button.getAttribute("aria-disabled") === "true";
  });
};

it("a Sign in the bridge rejects gives every row button back and says why", async () => {
  const view = mount(createElement(McpServersPanel));
  await tick(10);
  const signIn = byText(await openMenu(view.container), "Sign in");
  expect(signIn?.disabled).toBe(false);
  await act(async () => { signIn!.click(); });
  await tick(10);
  expect(bridge.signIn).toHaveBeenCalledWith("notes_svc");
  expect(await rowButtons(view.container), "Test and Sign in are usable again").toEqual([false, false]);
  expect(view.container.textContent).toContain(NOT_READY);
});

it("a Remove the bridge rejects gives every row button back and says why", async () => {
  const view = mount(createElement(McpServersPanel));
  await tick(10);
  const menu = await openMenu(view.container);
  await act(async () => { byText(menu, "Remove")!.click(); });
  await act(async () => { byText(view.container, "Remove")!.click(); });
  await tick(10);
  expect(bridge.remove).toHaveBeenCalledWith("notes_svc");
  expect(await rowButtons(view.container), "Test and Sign in are usable again").toEqual([false, false]);
  expect(view.container.textContent).toContain(NOT_READY);
});

it("Add server opens a cancellable dialog without changing saved tools", async () => {
  const view = mount(createElement(McpServersPanel));
  await tick(10);
  await act(async () => byText(view.container, "Add server")!.click());
  const dialog = view.container.querySelector<HTMLDialogElement>("dialog[open]");
  expect(dialog?.querySelector("textarea")).toBeTruthy();
  await act(async () => byText(dialog!, "Cancel")!.click());
  expect(view.container.querySelector("dialog[open]")).toBeNull();
  expect(view.container.textContent).toContain(row.name);
});

it("explains what a server does on the empty Settings page and still opens Add a server", async () => {
  vi.stubGlobal("fetch", async () => answer(200, { servers: [] }));
  const { container } = mount(createElement<NonNullable<Parameters<typeof McpServersPanel>[0]>>(McpServersPanel, { embedded: true }));
  await tick(10);
  const add = byText(container, "Add a server");
  expect(add?.disabled).toBe(false);
  expect(add?.closest(".lk-empty")?.textContent).toContain("Give your bots more tools.");
  await act(async () => add!.click());
  expect(container.querySelector("#mcp-add-input")).not.toBeNull();
});

it("takes the first character on a cold Add server click and closes on native Escape", async () => {
  const { container } = mount(createElement(McpServersPanel));
  await tick(10);
  const add = byText(container, "Add server")!;
  add.focus();
  act(() => add.click());
  const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
  const input = dialog.querySelector("textarea")!;
  expect(document.activeElement).toBe(input);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "h");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await tick(10);
  expect(input.value).toBe("h");
  expect(byText(dialog, "Continue")?.disabled).toBe(false);
  act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(container.querySelector("dialog[open]")).toBeNull();
});
