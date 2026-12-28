// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { pathToFileURL, fileURLToPath } from "node:url";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";
import * as backup from "./backup-mode.mjs";

const read = name => readFileSync(new URL(`./recovery/${name}`, import.meta.url), "utf8");
const visibleButtons = document => [...document.querySelectorAll("button[data-action]")].filter(button => !button.closest("[hidden]"));

for (const encryptedAvailable of [false, true]) {
  test(`stopped index renders restart as the sole primary action with encrypted backup ${encryptedAvailable}`, async () => {
    const dom = new JSDOM(read("index.html"), { runScripts: "outside-only" });
    try {
      const { window } = dom, calls = [];
      let state = { available: true, encryptedAvailable, separateAvailable: true, captureAvailable: true,
        context: { oneTimeStep: true }, selection: { separate: true }, review: { files: 1 } };
      window.murageRecovery = { action: async name => { calls.push(name); return state; } };
      window.eval(read("messages.js"));
      window.eval(read("renderer.js"));
      await new Promise(resolve => setImmediate(resolve));
      const shown = visibleButtons(window.document);
      expect(shown.filter(button => button.classList.contains("primary")).map(button => button.textContent)).toEqual(["Open Murage again"]);
      expect(shown.filter(button => button.dataset.action === "retry")).toHaveLength(1);
      const restart = shown.find(button => button.dataset.action === "retry");
      expect(restart.disabled).toBe(false);
      expect(shown.find(button => button.dataset.action === "diagnostics")?.disabled).toBe(false);
      restart.click();
      expect(restart.disabled).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
      expect(calls).toEqual(["state", "retry"]);
      expect(restart.disabled).toBe(false);

      // Rendering ordinary recovery again restores its controls and single retry.
      state = { available: true, encryptedAvailable, context: {} };
      restart.click();
      await new Promise(resolve => setImmediate(resolve));
      const ordinary = visibleButtons(window.document);
      expect(ordinary.filter(button => button.dataset.action === "retry").map(button => button.textContent)).toEqual(["Retry startup"]);
      expect(ordinary.some(button => button.dataset.action === "choose-backup")).toBe(true);
      expect(ordinary.some(button => button.dataset.action === "choose-encrypted-backup")).toBe(encryptedAvailable);
    } finally { dom.window.close(); }
  });
}

test("every native recovery confirmation keeps Cancel first, default and escape", async () => {
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
    isDestroyed() { return false; }
  }
  let handle;
  const prompts = [], operations = [];
  const identity = vi.spyOn(backup, "readBackupIdentity").mockReturnValue({ recipient: "fixture" });
  try {
    const { window } = openInstallationRecoveryWindow({
      BrowserWindow: Window, ipcMain: { handle: (_, fn) => { handle = fn; } },
      baseDir: fileURLToPath(new URL(".", import.meta.url)), context: { dataDirectory: "/data" },
      isAvailable: () => true, encryptedAvailable: () => true, canRestoreSeparate: () => true, canCaptureSeparate: () => true,
      dialog: {
        showOpenDialog: () => ({ filePaths: ["/backup"] }),
        showSaveDialog: () => ({ filePath: "/copy" }),
        showMessageBox: (_, options) => { prompts.push(options); return { response: 0 }; },
      },
      planSeparate: () => ({ dataDirectory: "/copy" }),
      runCaptureSeparate: async confirm => { operations.push(await confirm({ destination: "/copy", installation: "/data" })); },
      run(operation) {
        operations.push(operation);
        return { ok: true, operation, snapshotId: "snapshot", sha256: "a".repeat(64), reviewHash: "b".repeat(64), activationAvailable: operation === "review" };
      },
    });
    const sender = window.webContents;
    const act = (action, ids) => handle({ sender, senderFrame: sender.mainFrame }, { action, ...ids });
    await act("backup-encrypted");
    for (const [choose, restore] of [["choose-encrypted-backup", "restore-encrypted-new"], ["choose-separate-backup", "restore-separate"], ["choose-backup", "restore"]]) {
      const { selection } = await act(choose);
      await act(restore, { selectionId: selection.id });
    }
    const { review } = await act("review-installation");
    await act("activate", { reviewId: review.id });
    await act("rollback");
    await act("capture-separate");
    expect(prompts.map(p => p.buttons)).toEqual(["Make backup", "Restore and restart", "Restore into a new folder", "Restore backup", "Open restored copy", "Undo restore", "Make recovery copy"].map(name => ["Cancel", name]));
    for (const prompt of prompts) expect(prompt).toMatchObject({ defaultId: 0, cancelId: 0, type: "warning" });
    expect.soft(prompts[1].detail).toContain("the local VM, or folders outside Murage");
    expect(prompts[1].detail).toContain("Without the recovery key a backup can't be opened.");
    expect(operations).toEqual(["inspect-encrypted", "plan-restore", "plan-restore", "review", false]);
  } finally { identity.mockRestore(); }
});
