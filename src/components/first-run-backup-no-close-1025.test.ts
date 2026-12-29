// @vitest-environment node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every in-app backup closes the window and reopens it (Back up now ->
// restartForBackup). Finishing the first run must leave the window open AND
// leave backups on: mounting the closing card sets backups up (schedule on,
// folder and key made) but never takes a backup there and then; the first
// backup runs at its scheduled time, like every later one (MAIN 2026-12-07
// 11:15Z ruling (1), q1025-firstrunbackup, correcting 10:16Z (1)).
//
// The real closing card is mounted over the REAL desktop schedule host and the
// REAL coordinator (as in backup-setup-real-host.test.ts); only the OS edges
// are recorded. "relaunch:backup" is the backup restart that closes the
// window. One row per path that reached it from the mount before: a fresh
// first run (completeBackupSetup -> runNow) and backups already on with
// nothing checked (ensureFirstRunBackup -> runNow).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackupCoordinator } from "../../server/backup-coordinator";
import { createBackupScheduleHost, setUpBackupsRequest } from "../../electron/backup-schedule-host.mjs";
import { latestBackupOccurrence } from "../../shared/backup-schedule";
import { enabledSchedule, scheduleDraft } from "./backup-schedule-ui";
import { backupSetupVerified } from "./backups-section-ui";
import { removeTempDirSync } from "../../server/testing/cleanup.ts";

const effects = vi.hoisted(() => ({ pending: [] as Array<() => void | (() => void)>, cleanups: [] as Array<() => void> }));
// A static render runs no effects; they are queued and run right after it,
// the way a mount runs them after the commit.
vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const queue = (effect: () => void | (() => void)) => { effects.pending.push(effect); }; return { ...real, useEffect: queue, useLayoutEffect: queue };
});
vi.mock("./FirstRunBackupsRow", () => new Promise(() => {}));
vi.mock("@/state/store", () => ({ api: async () => ({}), useStore: () => ({ state: {}, dispatch: () => {} }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => false }));

const fakeKey = "# public key: age1" + "q".repeat(58) + "\nAGE-SECRET-KEY-1" + "A".repeat(60) + "\n";
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); for (const cleanup of effects.cleanups.splice(0)) cleanup(); for (const root of roots.splice(0)) removeTempDirSync(root); });

function realHost() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "murage-first-run-no-close-")));
  roots.push(root);
  const installation = path.join(root, "installation"), keys = path.join(root, "keys");
  for (const folder of [installation, keys]) mkdirSync(folder);
  // A fresh data folder owes the first-run backup (Settings L5).
  writeFileSync(path.join(installation, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: null, at: 0 }));
  // One clock for the host and the coordinator (the host stamps handoffs with
  // Date.now); only Date is faked, so timers still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-09-13T12:00:00Z"));
  let binding: string | undefined;
  const calls: string[] = [];
  const host = createBackupScheduleHost({
    coordinator: new BackupCoordinator({ stateDirectory: path.join(root, "control") }),
    installation: () => installation, supported: () => true,
    readProtected: async () => binding, writeProtected: async (_key: string, value: string) => { binding = value; },
    chooseDestination: async () => { calls.push("folder"); return path.join(root, "chosen"); },
    defaultDestination: async () => { calls.push("default-folder"); return path.join(root, "default-backups"); },
    chooseKey: async () => null,
    createRecoveryKey: async () => { calls.push("create-key"); const file = path.join(keys, "murage-recovery-key.txt"); writeFileSync(file, fakeKey, { mode: 0o600 }); return { file, label: "murage-recovery-key.txt", publicKey: "age1" + "q".repeat(58) }; },
    confirmReferences: async () => { calls.push("confirm"); return true; },
    prepare: async () => { calls.push("prepare"); return async () => { calls.push("release"); }; },
    cleanupIdle: async () => {},
    // On a Mac this is the window closing for the backup (restartForBackup).
    relaunch: async (mode: string) => { calls.push("relaunch:" + mode); },
    // The encrypting worker, in the reopened Backup mode window: it writes the
    // archive; the host re-reads it and checks the sha256 before the receipt.
    capture: async ({ output }: { output: string }) => {
      calls.push("capture");
      writeFileSync(output, "first scheduled backup", { mode: 0o600 });
      const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
      return { ok: true, operation: "backup-encrypted", path: output, sha256, snapshotId: randomUUID(), coverage: { fullInstallation: false, scope: "application-data" } };
    },
  });
  // What the preload + electron/main.mjs handlers forward to the host.
  const bridge = {
    setUp: async (options?: { existingKey?: boolean } | { firstRun: true }) => { const request = setUpBackupsRequest([options]); if (!request) throw Error("INVALID_BACKUP_REQUEST"); return host.setUpBackups(request); },
    configure: (revision: number, choices: unknown) => host.configure(revision, choices),
    runNow: (revision: number) => host.runNow(revision),
    status: () => host.status(),
  };
  return { host, bridge, calls, at: () => Date.now(), setNow: (at: number) => { vi.setSystemTime(at); } };
}

async function mountClosingCard(bridge: unknown) {
  vi.stubGlobal("window", { muragebox: { backupSchedule: bridge } });
  const { FirstRunNextCard } = await import("./FirstRunNextCard");
  const markup = renderToStaticMarkup(createElement(FirstRunNextCard, { bot: { id: "chief", threadId: undefined } as never }));
  // The card really mounted: it rendered, and its effects ran.
  expect(markup).toContain("<ul");
  expect(effects.pending.length).toBeGreaterThan(0);
  for (const effect of effects.pending.splice(0)) { const cleanup = effect(); if (typeof cleanup === "function") effects.cleanups.push(cleanup); }
  for (let i = 0; i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const ROWS = [
  { site: "fresh first run: completeBackupSetup -> runNow", alreadyOn: false },
  { site: "on with nothing checked: ensureFirstRunBackup -> runNow", alreadyOn: true },
];

describe("finishing the first run leaves the window open and backups on", () => {
  it.each(ROWS)("$site", async ({ alreadyOn }) => {
    const { host, bridge, calls, at, setNow } = realHost();
    if (alreadyOn) {
      // A window that reopened after setup: backups on, nothing checked yet.
      const first = await host.setUpBackups({ existingKey: false, firstRun: true });
      await host.configure(first.revision, { ...enabledSchedule(scheduleDraft(first.schedule), first, true)!, allowIdleRestart: true });
    }
    await mountClosingCard(bridge);
    host.stopPolling();
    // Nobody pressed anything: no backup restart starts at setup.
    expect(calls).not.toContain("relaunch:backup");
    // Backups ARE set up: the default folder and a key, no picker, and the
    // daily schedule switched on.
    const set = await host.status();
    expect({ enabled: set.enabled, firstRunOwed: set.firstRun.owed, folder: set.refs?.destinationLabel }).toEqual({ enabled: true, firstRunOwed: true, folder: "default-backups" });
    expect(set.revision).toBeGreaterThan(0);
    expect(calls).toEqual(["default-folder", "create-key"]);
    // Still before the daily time: the scheduler starts nothing either.
    await host.tick();
    expect(calls).not.toContain("relaunch:backup");
    // The first scheduled backup then runs, through the normal restart.
    const configuredAt = at();
    let next = configuredAt;
    while ((latestBackupOccurrence(set.schedule, next)?.at ?? 0) < configuredAt && next < configuredAt + 2 * 86_400_000) next += 15 * 60_000;
    setNow(next + 60_000);
    await host.tick();
    host.stopPolling();
    expect(calls.filter((call) => call === "relaunch:backup")).toHaveLength(1);
    // The reopened Backup mode window takes it, checks it and goes back to
    // the workspace: the first backup exists and is checked.
    await host.resumeOffline();
    host.stopPolling();
    expect(calls.slice(calls.indexOf("relaunch:backup"))).toEqual(["relaunch:backup", "capture", "relaunch:normal"]);
    const after = await host.status();
    expect(backupSetupVerified(after)).toBe(true);
  });
});

it("first run distinguishes setup from a scheduled copy",async()=>{
 const {FirstRunBackupsRow}=await vi.importActual<typeof import("./FirstRunBackupsRow")>("./FirstRunBackupsRow");
 const row=(result:"working"|"scheduled")=>renderToStaticMarkup(createElement(FirstRunBackupsRow,{backup:{result,keyName:"",why:"",run:()=>{},keepOff:null}}));
 expect([row("working").includes("taking the first one"),/idle|quiet|not using|away|take a break/i.test(row("scheduled"))]).toEqual([false,true]);
});
