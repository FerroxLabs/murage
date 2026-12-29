// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F8 (design memory-files-2 section 3.4), mounted: an opened file onto the next message of the chat it belongs to.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneAction } from "@/lib/workspace-pane";
import { WorkspacePaneSurface } from "../WorkspacePane";

let clean: () => void;
const sable = { botId: "sable", threadId: "task" }, moss = { botId: "moss", threadId: "m" };
const root = { scope: sable, state: "ready", label: "Sable's folder", managed: true, displayPath: "/home/sable" };
const file = (name: string) => ({ name, relativePath: name, kind: "file", state: "local", bytes: 5, modifiedAt: 1, revision: "r1.abcdefghij5" });
const api = async (path: string) => path.includes("/root") ? root
  : path.includes("/read") ? { scope: sable, relativePath: "x", revision: "r1.abcdefghij5", encoding: "utf-8", bom: false, newline: "lf", bytes: 5, modifiedAt: 1, content: "Hello" }
    : { entries: [file("plan.md"), file("old.zip")], incomplete: false };
const ask = vi.fn(async () => true);
beforeEach(() => {
  clean = installDOMHarness(); ask.mockReset(); ask.mockResolvedValue(true); localStorage.removeItem("murage-files-above");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1500);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const wait = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); for (let i = 0; i < 10; i++) await settle(); };
async function menu(actions: WorkspacePaneAction[], onAskAbout: typeof ask | undefined = ask) {
  const start = [{ type: "show" } as WorkspacePaneAction, ...actions].reduce(workspacePaneReducer, initialWorkspacePaneState);
  function Fixture() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, start);
    return createElement(WorkspacePaneSurface, { scope: sable, pane, dispatch, labelForScope: () => "Sable", botName: of => (of.botId === "sable" ? "Sable" : "Moss"), api, probeMs: 60_000, onAskAbout });
  }
  const view = mount(createElement(Fixture)).container; await wait();
  const dots = view.querySelector<HTMLElement>('[data-testid="workspace-document"] [aria-haspopup="menu"]');
  if (dots) { await act(async () => { dots.click(); }); await wait(); }
  return { view, items: [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')] };
}
const open = (relativePath: string, scope = sable): WorkspacePaneAction => ({ type: "open", scope, relativePath, id: relativePath });
const pick = async (item: HTMLElement) => { await act(async () => { item.click(); }); await wait(); };

describe("Send to the bot", () => {
  it("comes first, says what it does, and puts exactly this file on this chat's message", async () => {
    const { view, items } = await menu([open("plan.md")]);
    expect(items[0]!.textContent).toBe("Send to SableAdds it to your next message in this chat");
    await pick(items[0]!);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(sable, [{ relativePath: "plan.md", bytes: 5 }], "Sable's folder", root);
    // The chip in the message box beside it says it.
    expect(view.querySelector('[data-testid="workspace-document-notice"]')).toBeNull();
  });
  it("a file Murage cannot show can be sent too", async () => {
    const { items } = await menu([open("old.zip")]);
    await pick(items[0]!);
    expect(ask).toHaveBeenCalledWith(sable, [{ relativePath: "old.zip", bytes: 5 }], "Sable's folder", root);
  });
  it("another chat's file has no such entry", async () => {
    const other = await menu([open("plan.md", moss)]);
    expect(other.items.length).toBeGreaterThan(0);
    expect(other.items.some(item => item.textContent!.includes("Send to"))).toBe(false);
  });
  it("text that is not saved yet does not reach the bot, so it is off until it is saved", async () => {
    const { items } = await menu([open("plan.md"), { type: "setDirty", id: "plan.md", dirty: true }]);
    expect(items[0]!.textContent).toContain("Send to Sable");
    expect(items[0]!.disabled || items[0]!.getAttribute("aria-disabled") === "true").toBe(true);
  });
  it("on a full page the panel says it was added; when it was not, it says that", async () => {
    const full = await menu([open("plan.md"), { type: "setExpanded", expanded: true }]);
    await pick(full.items[0]!);
    expect(full.view.querySelector('[data-testid="workspace-document-notice"]')!.textContent).toBe("Added to your next message in this chat.");
    ask.mockResolvedValue(false);
    const refused = await menu([open("plan.md")]);
    await pick(refused.items[0]!);
    expect(refused.view.querySelector('[data-testid="workspace-document"] [role="alert"]')!.textContent).toContain("couldn’t be added");
  });
});
