// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
import path from "node:path";

export const BACKUP_PROGRESS_STEPS = Object.freeze({ references: 1, capture: 2, "artifact-readback": 3, return: 4 });

export const BACKUP_PROGRESS_KINDS = Object.freeze(["first", "backup", "update"]);

// Only these two worker steps report bytes. Earlier counts can be records.
const WORKER_VIEWS = Object.freeze({
  records: "copy", "database-read": "copy", "source-recheck": "copy", "database-check": "copy",
  "database-copy": "copy", "database-clean": "copy", "database-verify": "copy", "database-digest": "copy", ledger: "copy",
  inventory: "prepare", encrypt: "encrypt",
  readback: "check", "readback-entries": "check", "readback-hash": "check", flush: "save", publish: "save", done: "save",
});

export function backupWorkerView(note) {
  if (typeof note?.step !== "string" || !Object.hasOwn(WORKER_VIEWS, note.step)) return null;
  const phase = WORKER_VIEWS[note.step];
  const counted = (note.step === "encrypt" || note.step === "readback") && Number.isSafeInteger(note.done)
    && Number.isSafeInteger(note.total) && note.total > 0 && note.done >= 0 && note.done <= note.total;
  return { step: phase === "check" || phase === "save" ? 3 : 2, phase, ...(counted ? { done: note.done, total: note.total } : {}) };
}

/** Which heading the window shows, from the coordinator's status: a backup
 * before an in-app update, the very first backup (no verified one yet), or any
 * other backup (Back up now, daily). Anything unreadable reads as "backup". */
export function backupProgressKind(status) {
  const occurrence = typeof status?.job?.occurrence === "string" ? status.job.occurrence : "";
  if (/^\d+:upgrade:/.test(occurrence)) return "update";
  if (status && typeof status === "object" && !status.lastVerified) return "first";
  return "backup";
}

export function openBackupProgressWindow({ BrowserWindow, baseDir, skin = "dark", kind = "backup", language, failedStep }) {
  const win = new BrowserWindow({
    width: 520, height: 420, resizable: false, closable: Boolean(failedStep), minimizable: true, maximizable: false, title: "Murage",
    backgroundColor: skin === "light" ? "#f7f7f7" : "#0a0a0a", autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false },
  });
  let closing = false;
  if (!failedStep) win.on?.("close", event => { if (!closing) event.preventDefault(); });
  /** The app's own teardown. The window stays non-closable for the person
   * while the backup runs, and a non-closable window ignores close() on
   * macOS and cancels app.quit() everywhere (the close handler above), so
   * the app destroys it instead: no close event, nothing to cancel. */
  const destroy = () => { closing = true; try { if (!win.isDestroyed()) win.destroy(); } catch { /* already gone */ } };
  if (failedStep) {
    const timer = setTimeout(destroy, 3000);
    win.once("closed", () => clearTimeout(timer));
  }
  const shown = BACKUP_PROGRESS_KINDS.includes(kind) ? kind : "backup";
  const query = { kind: shown, ...(language ? { language } : {}), ...(skin === "light" ? { skin } : {}), ...(failedStep ? { failedStep: String(failedStep) } : {}) };
  const loaded = win.loadFile(path.join(baseDir, "recovery", "progress.html"), { query });
  let saving = false;
  let last = 1; // step 1 is shown as the window opens
  const show = step => { if (win.isDestroyed()) return; void loaded.then(() => win.webContents.executeJavaScript(`window.setBackupProgress(${step},${JSON.stringify(skin)})`)).catch(() => {}); };
  if (failedStep) void loaded.catch(destroy);
  else show(1);
  return {
    window: win,
    get returnArgs() { return last < 4 ? [`--murage-backup-stopped=${last}`] : []; },
    /** A stage name from the capture; unknown names and steps backwards are ignored. */
    stage(name) {
      // The desktop reads the published file again before committing its receipt.
      if (name === "artifact-readback" && saving) this.worker({ step: "readback" });
      const step = BACKUP_PROGRESS_STEPS[name];
      if (!Number.isInteger(step) || step <= last) return;
      last = step; show(step);
    },
    /** A note from the worker. "Checking" starts when the worker's own check
     * does, so the later stage("artifact-readback") is then a repeat. */
    worker(note) {
      const view = backupWorkerView(note);
      if (!view || view.step < last || win.isDestroyed()) return;
      saving = view.phase === "save";
      if (view.step > last) { last = view.step; show(view.step); }
      void loaded.then(() => win.webContents.executeJavaScript(`window.setBackupDetail(${JSON.stringify(view)})`)).catch(() => {});
    },
    destroy,
    close: destroy,
  };
}
