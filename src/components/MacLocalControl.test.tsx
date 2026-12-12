// @vitest-environment jsdom
// MAC LAUNCH PROMPT: the owner's click on the Mac card is what asks macOS (launch never does).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MacLocalControl } from "./MacLocalControl";

let reasonCode = "permissions-required";
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" }, localComputer: { available: false, reasonCode } } }),
}));

const calls: string[] = [];
let root: Root, host: HTMLDivElement;
const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
  expect(found, `button ${name}`).toBeDefined();
  return found!;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls.length = 0;
  reasonCode = "permissions-required";
  (window as unknown as { muragebox: unknown }).muragebox = {
    localControl: { enable: async () => { calls.push("enable"); }, retry: async (options?: { grant?: boolean }) => { calls.push(options?.grant === false ? "retry:no-grant" : "retry"); } },
    permOpenSettings: async (pane: string) => { calls.push(`open:${pane}`); },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
});

describe("MacLocalControl owner click", () => {
  it("Open System Settings asks macOS once (enable) before the panes open", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    expect(calls).toEqual([]);
    await act(async () => button("Open System Settings").click());
    expect(calls).toEqual(["enable", "open:accessibility", "open:screen"]);
  });
  it("coming back from System Settings re-reads without asking again", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    await act(async () => button("Open System Settings").click());
    calls.length = 0;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(calls).toEqual(["retry:no-grant"]);
  });
  it("Retry is the owner's click and calls retry once", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    await act(async () => button("Retry").click());
    expect(calls).toEqual(["retry"]);
  });
  it("SR18 Mac: a driver whose exit was not confirmed shows the shipped driver-stuck sentence, not the grant card", async () => {
    reasonCode = "driver-stuck";
    await act(async () => root.render(createElement(MacLocalControl)));
    expect(host.textContent).toBe("Computer control's driver didn't stop when asked. Restart Murage to use Local control again.");
  });
});
