// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE04 (1.0.26): the "Murage has stopped" banner names the log file the main process reports for THIS computer
// (electron/main.mjs publishServerLifecycle, app.getPath("logs")), never the macOS Library/Logs folder on Windows or Linux, and
// offers Open log (preload openServerLog -> desktop:open-server-log). Entry point: the desktop bridge's server-lifecycle subscription.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { ServerLifecycleBanner } from "./ServerLifecycleBanner";
import { RootErrorBoundary } from "./RootErrorBoundary";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); delete (window as any).muragebox; });

it.each([
  ["Windows", "C:\\Users\\Public\\AppData\\Roaming\\Murage\\server logs\\server.log"],
  ["Linux", "/home/fixture/.config/Murage/logs/server.log"],
])("SE04 %s: the stopped banner names this computer's server.log and Open log opens it", async (_os, logPath) => {
  let push: (state: unknown) => void = () => {};
  const openServerLog = vi.fn(async () => true);
  (window as any).muragebox = { onServerLifecycle: (cb: (state: unknown) => void) => { push = cb; return () => {}; }, openServerLog };
  mount(h(ServerLifecycleBanner));
  await settle();
  push({ state: "failed", since: 1, attempt: 4, logPath });
  await settle();
  const banner = document.querySelector('[role="alert"]');
  expect(banner, document.body.innerHTML).not.toBeNull();
  expect(banner!.querySelector("button")?.title).toBe(logPath);
  expect(banner!.textContent).not.toContain("Library/Logs");
  const open = [...banner!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Open log");
  expect(open, banner!.innerHTML).toBeDefined();
  open!.click();
  expect(openServerLog).toHaveBeenCalledTimes(1);
});

it("warns that a reload can lose unfinished edits and still offers Reload", async () => {
  function Broken(): never { throw new Error("Example render error"); }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mount(h(RootErrorBoundary, null, h(Broken)));
    await settle();
    const card = document.body.textContent;
    expect(card).toContain("Unfinished edits may be lost");
    expect(card).not.toContain("loses nothing");
    expect([...document.querySelectorAll("button")].some(b => b.textContent === "Reload")).toBe(true);
  } finally { log.mockRestore(); }
});

it("warns that a restart can leave work stopped", async () => {
  (window as any).muragebox = { onServerLifecycle(cb: (state: unknown) => void) {
    cb({ state: "restarting", attempt: 1, since: 1 });
    return () => {};
  } };
  mount(h(ServerLifecycleBanner));
  await settle();
  expect(document.body.textContent).toContain("Some work may stay stopped");
});

it("explains how to restore a private temporary folder when the server is running", async () => {
  mount(h(ServerLifecycleBanner, { tempUnavailable: true }));
  await settle();
  expect(document.body.textContent).toContain("Murage can’t use a private folder for temporary files.");
  expect(document.body.textContent).toContain("Restore access to your computer’s temporary folder and restart Murage.");
});
