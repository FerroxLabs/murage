// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import * as lease from "./data-dir-lease.mjs";
import * as selection from "./installation-selection.mjs";
import { desktopStepUpLanguage } from "./step-up-locale.mjs";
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

test("Backup mode keeps both buttons through a failed check and shows the retry result in the same window", async () => {
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
    isDestroyed() { return false; }
  }
  let handle, ready = false, check = Promise.withResolvers();
  const save = vi.fn(() => ({ filePath: "/copy.age" }));
  const identity = vi.spyOn(backup, "readBackupIdentity").mockReturnValue({ recipient: "fixture" });
  const dom = new JSDOM(read("index.html"), { runScripts: "outside-only" });
  try {
    const { window } = openInstallationRecoveryWindow({
      BrowserWindow: Window, ipcMain: { handle: (_, fn) => { handle = fn; } },
      baseDir: fileURLToPath(new URL(".", import.meta.url)), context: { backupMode: true },
      isAvailable: () => true, encryptedAvailable: () => ready,
      verifyEncrypted: async () => {
        ready = await check.promise;
        if (!ready) throw Object.assign(Error(), { code: "BACKUP_UNAVAILABLE" });
      },
      dialog: { showSaveDialog: save, showOpenDialog: () => ({ filePaths: ["/key"] }), showMessageBox: () => ({ response: 1 }) },
      run: (operation, { output }) => ({ ok: true, operation, path: output }),
    });
    const sender = window.webContents;
    const act = action => handle({ sender, senderFrame: sender.mainFrame }, { action });
    const page = dom.window, byId = id => page.document.getElementById(id);
    page.murageRecovery = { action: act };
    page.eval(read("messages.js"));
    page.eval(read("renderer.js"));
    await new Promise(resolve => setImmediate(resolve));
    const make = byId("make-backup");
    expect(visibleButtons(page.document).map(button => button.id)).toEqual(expect.arrayContaining(["make-backup", "choose"]));
    make.click();
    await new Promise(resolve => setImmediate(resolve));
    expect((await act("state")).busy).toBe(true);
    expect((await act("backup-encrypted")).error).toBe("RECOVERY_BUSY");
    expect(visibleButtons(page.document).map(button => button.id)).toEqual(expect.arrayContaining(["make-backup", "choose"]));
    expect(make.disabled).toBe(true);
    check.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(byId("error").dataset.code).toBe("BACKUP_UNAVAILABLE");
    expect(save).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
    expect(make.disabled).toBe(false);
    check = Promise.withResolvers();
    make.click();
    expect(byId("error").hidden).toBe(true);
    check.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(byId("status").textContent).toContain("Backup saved and checked: /copy.age");
    expect(save).toHaveBeenCalledTimes(1);
  } finally { identity.mockRestore(); dom.window.close(); }
});

test("reloading during backup shows its eventual result without a second press", async () => {
  const dom = new JSDOM(read("index.html"), { runScripts: "outside-only" });
  try {
    const page = dom.window;
    let busy = true;
    const refresh = vi.spyOn(page, "setTimeout").mockImplementation(() => 1);
    page.murageRecovery = { action: async action => {
      expect(action).toBe("state");
      return { busy, available: true, encryptedAvailable: true, context: { backupMode: true },
        result: busy ? null : { ok: true, operation: "backup-encrypted", path: "/copy.age" } };
    } };
    page.eval(read("messages.js"));
    page.eval(read("renderer.js"));
    await new Promise(resolve => setImmediate(resolve));
    expect(page.document.getElementById("make-backup").disabled).toBe(true);
    busy = false;
    refresh.mock.calls.at(-1)?.[0]();
    await new Promise(resolve => setImmediate(resolve));
    expect(page.document.getElementById("status").textContent).toContain("Backup saved and checked: /copy.age");
  } finally { dom.window.close(); }
});

test.each([
  ["restore", false], ["restore-separate", false], ["restore-encrypted-new", false], ["restore", true],
])("next launch after %s, folder replaced %s", async (action, replace) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "desktop-launch-"));
  const data = path.join(root, "data"), profile = path.join(root, "profile");
  try {
    fs.mkdirSync(profile);
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, "messages.db"), "earlier");
    const archive = path.join(root, "copy");
    fs.writeFileSync(archive, "fixture");
    const restoreData = lease.dataDirLeasePaths(data).canonicalDataDir;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { createInstallationRecoveryController } from "./electron/installation-recovery-controller.mjs";
      const [, action, dataDirectory, userData, archive] = process.argv;
      const choose = () => ({ path: archive, name: "copy" });
      const open = ({ archive }) => { if (readFileSync(archive, "utf8") === "fixture") process.exit(79); };
      const controller = createInstallationRecoveryController({
        dataDirectory, userData, isTrustedSender: () => true, isAvailable: () => true,
        encryptedAvailable: () => true, canRestoreSeparate: () => true, confirm: () => true,
        chooseBackup: choose, chooseEncryptedBackup: choose, chooseRecoveryIdentity: () => ({}),
        planSeparate: () => ({ dataDirectory: "other" }), runEncryptedSeparate: open, runSeparate: open,
        run: (operation, args) => operation === "restore" ? open(args)
          : { ok: true, operation, sha256: "a".repeat(64), snapshotId: "copy", activationAvailable: false },
      });
      const chooseAction = action === "restore" ? "choose-backup" : action === "restore-separate" ? "choose-separate-backup" : "choose-encrypted-backup";
      const { selection } = await controller.handle(null, { action: chooseAction });
      await controller.handle(null, { action, selectionId: selection.id });
    `, action, restoreData, profile, archive], { encoding: "utf8", windowsHide: true });
    expect(child.status, child.stderr).toBe(79);
    if (replace) {
      fs.renameSync(data, data + "-previous");
      fs.mkdirSync(data);
    }
    const shown = [];
    const scope = {
      fs, path, ...lease, ...selection, desktopStepUpLanguage, systemLanguage: () => "en", closedBackupRequested: false,
      process: { env: { MURAGE_DATA_DIR: data } }, app: { isPackaged: true, getPath: () => profile },
      assertDesktopStartupActive() {}, dialog: { showMessageBoxSync: options => shown.push(options.message) },
    };
    const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const start = new Function(...Object.keys(scope), `
      let desktopDataDir, desktopDataOwner, desktopRequestedDataDir, desktopSelectionActive;
      ${source.slice(source.indexOf("function acquireDesktopDataOwner() {"), source.indexOf("/** Dev/test only: an unpackaged start"))}
      acquireDesktopDataOwner();
      desktopDataOwner.release();
    `);
    start(...Object.values(scope));
    expect(shown).toEqual([replace
      ? "The restore was interrupted. Check that your previous data folder is connected before trying again."
      : "The restore was interrupted. Your previous data is still in place. To try again, open Backup mode."]);
    start(...Object.values(scope));
    expect(shown).toHaveLength(1);
    expect(fs.readFileSync(path.join(replace ? data + "-previous" : data, "messages.db"), "utf8")).toBe("earlier");
  } finally { safeWipeSync(root); }
});

test("the recovery window reports only an unfinished attempt for this installation", async () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "desktop-window-"));
  const data = path.join(root, "data"), other = path.join(root, "other");
  let handle, error, confirmed = false;
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
    isDestroyed() { return false; }
  }
  try {
    fs.mkdirSync(data);
    fs.mkdirSync(other);
    const db = path.join(data, "messages.db");
    fs.writeFileSync(db, "earlier");
    const { window } = openInstallationRecoveryWindow({
      BrowserWindow: Window, ipcMain: { handle: (_, fn) => { handle = fn; } },
      baseDir: fileURLToPath(new URL(".", import.meta.url)), context: { dataDirectory: data },
      restoreProfile: () => ({ userData: root, requestedRoot: data }), isAvailable: () => true,
      dialog: { showOpenDialog: () => ({ filePaths: ["/copy"] }), showMessageBox: () => ({ response: Number(confirmed) }) },
      run(operation) {
        if (operation === "restore" && error) throw Object.assign(Error(), { code: error });
        return { ok: true, operation, snapshotId: "copy", sha256: "a".repeat(64), activationAvailable: false };
      },
    });
    const sender = window.webContents;
    const act = input => handle({ sender, senderFrame: sender.mainFrame }, input);
    const attempt = async () => {
      const { selection } = await act({ action: "choose-backup" });
      return act({ action: "restore", selectionId: selection.id });
    };
    const next = (folder = data, language = "en") => {
      const shown = [];
      selection.resolveInstallationSelection(root, folder).interrupted?.(folder, language, message => shown.push(message));
      return shown;
    };
    await attempt();
    expect(next()).toEqual([]);
    confirmed = true;
    await attempt();
    expect(next()).toEqual([]);
    error = "ARCHIVE_INSPECTION_FAILED";
    expect((await attempt()).error).toBe(error);
    expect(next()).toEqual([]);
    error = "INVALID_RECOVERY_RESULT";
    for (const [locale, phrase] of [["en", "Backup mode"], ["fr", "mode sauvegarde"], ["de", "Sicherungsmodus"], ["es", "modo de copia"],
      ["pt-br", "modo de backup"], ["zh", "备份模式"], ["ja", "バックアップモード"], ["hi", "बैकअप मोड"]]) {
      expect((await attempt()).error).toBe(error);
      expect(next(other)).toEqual([]);
      expect(next(data, locale)).toEqual([expect.stringContaining(phrase)]);
    }
    await attempt();
    fs.writeFileSync(db, "changed");
    expect(next()).toEqual([expect.stringContaining("Check")]);
    await attempt();
    fs.writeFileSync(lease.dataDirLeasePaths(data).leasePath + ".restore.json", "{}");
    expect(next()).toEqual([]);
  } finally { safeWipeSync(root); }
});
