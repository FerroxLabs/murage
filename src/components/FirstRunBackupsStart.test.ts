// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The backups row loads on first use. The backup step starts on mount from
// always-loaded code, with the row's chunk never arriving and the card taken
// away at once. It takes no backup (MAIN 2026-12-07 11:15Z ruling (1),
// q1025-firstrunbackup: "on mount keep the setup call ... and delete ONLY the
// immediate runNow"). This test used to expect status then runNow; that
// runNow is the backup restart that closed the window.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirstRunNextCard } from "./FirstRunNextCard";

// The row's chunk never arrives.
vi.mock("./FirstRunBackupsRow", () => {
  return new Promise(() => {});
});
vi.mock("@/state/store", () => ({ api: async () => ({}), useStore: () => ({ state: {}, dispatch: () => {} }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => false }));

afterEach(() => { vi.unstubAllGlobals(); });

describe("the first-run backup step does not wait for the row's chunk", () => {
  it("reads the schedule on mount, before the chunk resolves, and takes no backup after the card unmounts", async () => {
    const calls: string[] = [];
    let answer: (status: unknown) => void = () => {};
    // On but with nothing checked behind it: the step used to go on to take
    // a backup. The status answer is held until after the card has gone.
    const backupSchedule = {
      status: () => { calls.push("status"); return new Promise((resolve) => { answer = resolve; }); },
      runNow: async () => { calls.push("runNow"); throw new Error("held by the test"); },
    };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("muragebox", { backupSchedule });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(FirstRunNextCard, { bot: { id: "chief", threadId: undefined } as never })));
      expect(calls).toEqual(["status"]);
      expect(container.textContent).not.toContain("Setting up your backups");
    } finally {
      await act(async () => root.unmount());
    }
    await act(async () => answer({ supported: true, enabled: true, pending: false, revision: 1, firstRun: { eligible: true } }));
    expect(calls).toEqual(["status"]);
  });
});
