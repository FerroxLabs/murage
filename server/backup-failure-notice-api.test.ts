// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-D7 (0.1.60 Windows customer re-test 2): a backup that stopped was only
// visible in Settings > Backups. The desktop now reports the stage and code
// after the restart that follows it; the Inbox says what failed and what to
// do until the review is cleared, and one notification goes out.
//
// HEADLESS ONLY: a throwaway temp HOME and a probed port, clear of 8799.
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { renameSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let base: string, home: string, child: ChildProcess, stderr = "";
let desktopHeaders: Record<string, string> = {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const request = async (method: string, path: string, body?: unknown, headers = desktopHeaders): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};

describe("a backup that stopped is announced in the Inbox (W-D7)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_999, 200);
    base = `http://127.0.0.1:${port}`;
    home = mkdtempSync(join(tmpdir(), "murage-backup-failure-notice-"));
    expect(home.startsWith(tmpdir())).toBe(true);
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_BACKUP_CONTROL_DIR: join(home, "control"), MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await sleep(150);
    }
    const proof = await request("GET", "/api/desktop-secret", undefined, {});
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);
  afterAll(async () => {
    await stopFixtureServer(child);
    await removeTempDir(home);
  });

  it("only the desktop can report, and only the finite stage and code", async () => {
    expect((await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "BACKUP_FILE_IN_USE" }, {})).status).toBe(404);
    expect((await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "BACKUP_FILE_IN_USE", message: "C:\\Users\\Sam Lee" })).status).toBe(400);
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed).toBeUndefined();
  });

  // 0.1.60 audit A-01: the item inside the data folder is named; a path
  // anywhere else is never shown.
  it("names the item inside the data folder, and nothing outside it", async () => {
    const inside = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "INVALID_INSTALLATION_RECORDS", path: "routines.json" });
    expect(inside.body.sentence).toContain("The item is routines.json in Murage's data folder.");
    const outside = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "BACKUP_FILE_IN_USE", path: "C:\\Users\\Sam Lee" });
    expect(outside.status).toBe(200);
    expect(outside.body.sentence).not.toContain("Sam Lee");
    await request("POST", "/api/backup-failure-notice", { action: "clear" });
  });

  // 0.1.60 Windows final L1: named as Settings names it.
  it("names a missing backup folder by its own name", async () => {
    const reported = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "references", code: "BACKUP_FOLDER_MISSING", folder: "Murage Backups" });
    expect(reported.status).toBe(200);
    expect(reported.body.sentence).toContain('Murage couldn\'t find your backup folder "Murage Backups".');
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed.sentence).toContain('"Murage Backups"');
    await request("POST", "/api/backup-failure-notice", { action: "clear" });
  });

  // 0.1.60 Windows final D1: backups that can't run say so, with what to do.
  it("says plainly when backups can't run from this window, without a review to clear", async () => {
    const tool = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "precondition", code: "BACKUP_TOOL_UNCHECKED", notify: true });
    expect(tool.status).toBe(200);
    expect(tool.body.sentence).toMatch(/^Backups can't run right now because Murage couldn't check its backup tool\. .*quit Murage and open it again/);
    expect(tool.body.sentence).not.toContain("to clear it");
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed.sentence).toBe(tool.body.sentence);
    const closing = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "precondition", code: "BACKUP_WORKSPACE_CLOSING" });
    expect(closing.body.sentence).toMatch(/Quit Murage and open it again, then back up\./);
    await request("POST", "/api/backup-failure-notice", { action: "clear" });
  });

  // WIN-BACKUP-RT-1018: Run as administrator is a whole sentence (cause and way out), stored with its code so the
  // Inbox can say it in the person's language (shared/backup-capture-failure.mjs backupNoticeSentence).
  it("a backup started as administrator says exactly its own sentence, and the Inbox row carries the code", async () => {
    const english = (JSON.parse(readFileSync(join(SERVER_DIR, "..", "src", "locales", "en.json"), "utf8")) as Record<string, string>)["backup.stopped.administrator"];
    const reported = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "precondition", code: "BACKUP_STARTED_AS_ADMINISTRATOR", notify: true, next: "paused" });
    expect(reported.status).toBe(200);
    expect(reported.body.sentence, "no stage before it and no Inbox step after it").toBe(english);
    const row = (await request("GET", "/api/inbox?view=decisions")).body.backupFailed;
    expect(row).toMatchObject({ sentence: english, code: "BACKUP_STARTED_AS_ADMINISTRATOR" });
    await request("POST", "/api/backup-failure-notice", { action: "clear" });
  });

  // 0.1.60 Windows final L3: who a held-up backup still waits for.
  it("says who a backup is waiting on right now, to the desktop only", async () => {
    expect((await request("GET", "/api/backup-waiting", undefined, {})).status).toBe(404);
    const now = await request("GET", "/api/backup-waiting");
    expect(now.status).toBe(200);
    expect(now.body).toEqual({ bots: [] });
  });

  it("QUITBOUND a recovered tool clears its warning without a newer backup", async () => {
    const path = "/api/backup-failure-notice";
    await request("POST", path, {action:"report",stage:"precondition",code:"BACKUP_TOOL_UNCHECKED"});
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed?.code).toBe("BACKUP_TOOL_UNCHECKED");
    await request("POST", path, {action:"clear",verifiedAt:0});
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed).toBeUndefined();
  });

  it("QUITBOUND an unwritable status still warns the desktop Inbox", async () => {
    const control = join(home, "control"), path = "/api/backup-failure-notice";
    mkdirSync(control, {recursive:true});
    renameSync(control, control + "-held");
    writeFileSync(control, "blocked");
    try {
      const report = await request("POST", path, {action:"report",stage:"capture",code:"BACKUP_DISK_FULL"});
      const shown = (await request("GET", "/api/inbox?view=decisions")).body.backupFailed;
      expect([shown?.code, report.body?.reported, report.body?.persisted]).toEqual(["BACKUP_DISK_FULL",true,false]);
    } finally {
      renameSync(control, control + "-block");
      renameSync(control + "-held", control);
      await request("POST", path, {action:"clear"});
    }
  });

  it("the Inbox says what failed and what to do until it is cleared", async () => {
    const reported = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "BACKUP_FILE_IN_USE", notify: true });
    expect(reported.status).toBe(200);
    expect(reported.body.reported).toBe(true);
    // The desktop shows the notification itself, with these words.
    expect(reported.body.sentence).toMatch(/Another program was holding a file/);
    // Owed, so counted in the Needs you number the badge and the tab read
    // (rt4 L2), and gone from it once cleared.
    expect((await request("GET", "/api/inbox?view=decisions")).body.decisions).toBe(1);
    expect((await request("GET", "/api/inbox?view=routines")).body.decisions).toBe(1);
    for (const view of ["decisions", "to-read", "all"]) {
      const inbox = (await request("GET", `/api/inbox?view=${view}`)).body;
      expect(inbox.backupFailed.sentence).toMatch(/while copying your workspace/);
      expect(inbox.backupFailed.sentence).toMatch(/Another program was holding a file/);
      expect(inbox.backupFailed.sentence).toMatch(/Open Settings, then Backups/);
      expect(inbox.backupFailed.sentence).not.toMatch(/recovery key|BACKUP_|\u2014/);
    }
    // BACKUP-SILENT-STOP: the row says the schedule stopped, and what to do once it runs again.
    const automatic = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "unknown", code: "RECOVERY_OPERATION_FAILED", notify: true, next: "automatic" });
    expect(automatic.body.sentence).toMatch(/Murage will try again by itself\.$/);
    const paused = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "unknown", code: "RECOVERY_OPERATION_FAILED", notify: true, next: "paused" });
    expect(paused.body.sentence).toMatch(/Daily backups are paused\. Open Settings, then Backups and storage, to clear it and back up again\.$/);
    const retry = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "unknown", code: "RECOVERY_OPERATION_FAILED", notify: false, next: "retry" });
    expect(retry.body.sentence).toMatch(/Daily backups are back on\. Open Settings, then Backups and storage, and choose Back up now\.$/);
    expect(retry.body.sentence).not.toMatch(/BACKUP_|RECOVERY_|\u2014/);
    const off = await request("POST", "/api/backup-failure-notice", { action: "report", stage: "unknown", code: "RECOVERY_OPERATION_FAILED", notify: false, next: "off" });
    expect(off.body.sentence).toMatch(/Daily backups are off\. Open Settings, then Backups and storage, and choose Back up now\.$/);
    expect((await request("POST", "/api/backup-failure-notice", { action: "report", stage: "unknown", code: "RECOVERY_OPERATION_FAILED", next: "other" })).status).toBe(400);
    // A code outside the closed set is never passed through.
    await request("POST", "/api/backup-failure-notice", { action: "report", stage: "capture", code: "SOMETHING_PRIVATE" });
    expect((await request("GET", "/api/inbox?view=decisions")).body.backupFailed.sentence).not.toContain("SOMETHING_PRIVATE");
    expect((await request("POST", "/api/backup-failure-notice", { action: "clear" })).body).toEqual({ cleared: true });
    const cleared = (await request("GET", "/api/inbox?view=decisions")).body;
    expect(cleared.backupFailed).toBeUndefined();
    expect(cleared.decisions).toBe(0);
  });
});
