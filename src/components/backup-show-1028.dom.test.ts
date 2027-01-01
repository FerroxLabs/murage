// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Backups page says only what Murage knows: the last checked backup with its own time, a green sign only when every
// rule holds, what is not known beside it, what was left out by what is known, and what a restore does before the restart.
import "@/lib/settings-copy";
import { act, createElement, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, useStore, type Action } from "@/state/store";
import { OffsiteDetails, useBackupRemote, type RemoteController } from "./BackupRemoteSettings";
import { setSettingsMode, settingsMode, SETTINGS_MODE_KEY } from "@/lib/settings-mode";
import { BackupSettings } from "./BackupSettings";
import BackupsPage from "./settings/pages/BackupsPage";
import { StorageSettings } from "./StorageSettings";
import { StorageList } from "./StorageList";
import { setLocale } from "@/lib/i18n";
import { captureFailureSentence } from "../../shared/backup-capture-failure.mjs";
import { backupSkippedLines } from "../../shared/backup-skipped.mjs";
import { scheduleError } from "./backup-schedule-ui";
import { bannedIn } from "./settings/pages/simple-copy-words";

const JOB = "3f9c2a1e" + "0".repeat(52) + "7d04";
const refs = { installationRef: "i", destinationRef: "d", recoveryRef: "r", destinationLabel: "Murage backups", recoveryLabel: "murage-recovery-key.txt" };
const now = new Date(2026, 11, 26, 9, 0).getTime();
const at = (day: number, hour = 2, minute = 3) => new Date(2026, 11, day, hour, minute).getTime();
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const receipt = { jobId: JOB, installationRef: "i", destinationRef: "d", selectionHash: "b".repeat(64), snapshotId: "00000000-0000-4000-8000-000000000000", artifactRef: "x", sha256: "c".repeat(64), bytes: 2_400_000_000, verifiedAt: at(26) };
const schedule = { enabled: true, preUpgrade: false, time: "02:00", timezone: "UTC", catchupMs: 3_600_000, maxBytes: 1e9, maxDurationMs: 60_000, installationRef: "i", destinationRef: "d", recoveryRef: "r" };
/** Every question about this backup has a positive answer from the desktop app. */
const base = { supported: true, pending: false, enabled: true, revision: 1, phase: "returned", schedule, refs, lastVerified: receipt, binding: "current", file: "there", lastAttempt: "succeeded", dueBy: at(27, 6), lastSkipped: { count: 0, items: [], bots: {} } };

let host: HTMLDivElement, root: Root | null = null;
let restart: ReturnType<typeof vi.fn>, saveCopy: ReturnType<typeof vi.fn>, setUp: ReturnType<typeof vi.fn>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host?.remove();
  delete (window as { muragebox?: unknown }).muragebox;
  setSettingsMode("simple"); vi.useRealTimers(); vi.unstubAllGlobals();
});
function SettingsDestination() {
  const { state } = useStore();
  return createElement("output", { "data-bots": state.bots.length }, state.appSettingsOpen && state.appSettingsSection === "about" && state.appSettingsAnchor);
}
let dispatch: ReturnType<typeof useStore>["dispatch"];
function Roster() { dispatch = useStore().dispatch; return null; }
/** The real page over a desktop bridge that answers `state`. */
async function show(state: Record<string, unknown> | Error, { mode, remote, closed, backup }: { backup?: object; mode?: "simple" | "advanced"; remote?: unknown; closed?: unknown } = {}) {
  restart = vi.fn(async () => ({ restarting: false })); saveCopy = vi.fn(async () => ({ cancelled: true })); setUp = vi.fn(async () => ({ cancelled: true }));
  const status = async () => { if (state instanceof Error) throw state; return structuredClone(state); };
  (window as { muragebox?: unknown }).muragebox = {
    platform: "darwin", backup: { status: async () => ({ supported: true, pending: false }), restart, saveRecoveryKeyCopy: saveCopy, ...backup },
    backupSchedule: { status, setUp, runNow: status, clearReview: status, configure: status, selectReferences: async () => ({ cancelled: true }) },
    ...(closed ? { backupClosed: { status: async () => { if (closed instanceof Error) throw closed; return closed; } } } : {}),
    ...(remote ? { backupRemote: { status: async () => remote } } : {}),
  };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(StoreProvider, null, createElement(SettingsDestination), createElement(Roster), createElement(BackupSettings as FunctionComponent<{ mode?: "simple" | "advanced" }>, { mode }))); });
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
}
const card = () => host.querySelector("section")!;
const title = () => card().querySelector("h2, h3")!.textContent;
const text = () => (card().textContent ?? "").replace(/\s+/g, " ");
const green = () => card().getAttribute("data-backup-tone") === "ok";
const button = (label: string, within: Element = host) => [...within.querySelectorAll("button")].find((node) => node.textContent === label);
const press = async (label: string, within?: Element) => { const node = button(label, within); expect(node, label).toBeDefined(); await act(async () => { node!.click(); }); };

it("Settings notices the tool recover even with daily backups off", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now });
  const state = { ...base, enabled: false, schedule: { ...schedule, enabled: false }, supported: false, unavailable: "tool" };
  await show(state);
  expect(title()).toBe("Backups can't run right now.");
  Object.assign(state, { supported: true, unavailable: undefined });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(title()).toBe("Daily backups are off. Nothing new is being backed up.");
});

describe("the first sentence", () => {
  it.each(["desktop", "legacy"])("shows the last checked backup and both unknowns without expanding the %s status card", async layout => {
    if (layout === "desktop") await showBackupsPage();
    else await show(base);
    expect(title()).toBe(`Backed up today at ${clock(at(26))}.`);
    expect(green()).toBe(true);
    expect(text()).toContain("Checked when it was made · 2.4 GB");
    expect(text()).toContain("Changes since then go into the next backup.");
    for (const label of ["A copy on another disk", "Recovery key kept apart"]) {
      const fact = [...card().querySelectorAll("dt")].find(node => node.textContent === label)?.nextElementSibling;
      expect(fact?.closest("[hidden]")).toBeNull();
      expect(fact?.textContent).toContain("Murage doesn't know");
    }
    expect(text()).toContain("Next backupDaily at 02:00, only while Murage is open");
    await press("Save a copy", card());
    expect(saveCopy).toHaveBeenCalledTimes(1);
    expect(button("Back up now", card())!.disabled).toBe(false);
  });
  it("names yesterday, the weekday and, past a week, the date", async () => {
    for (const [day, words] of [[25, "yesterday at"], [24, "Thursday at"], [10, "on 10 December 2026 at"]] as const) {
      await show({ ...base, enabled: false, schedule: { ...schedule, enabled: false }, lastVerified: { ...receipt, verifiedAt: at(day) } });
      expect(title()).toBe("Daily backups are off. Nothing new is being backed up.");
      expect(text()).toContain(`Last checked ${words} ${clock(at(day))}. Murage can't tell whether that copy is still there.`);
      await act(async () => root!.unmount()); root = null; host.remove();
    }
  });
  it.each<[string, Record<string, unknown>, string]>([
    ["off", { enabled: false, schedule: { ...schedule, enabled: false } }, "Daily backups are off. Nothing new is being backed up."],
    ["never set up", { enabled: false, refs: undefined, lastVerified: undefined, schedule: { enabled: false, preUpgrade: false } }, "Murage is not backing up your work."],
    ["no receipt", { lastVerified: undefined }, "Backups are on. Murage has no checked backup on record."],
    ["days old, the daily ones missed", { lastVerified: { ...receipt, verifiedAt: at(23) }, dueBy: at(24, 6) }, "No checked backup for 3 days."],
    ["review waiting", { phase: "needs-review" }, "The last backup didn't finish, so daily backups are paused."],
    ["a backup while closed that never began", { lastAttempt: "closed", lastClosedResult: { status: "needs-review", at: at(26, 3), revision: 1 } }, "The last backup due while Murage was closed did not run."],
    ["skipped after the receipt", { phase: "skipped" }, "The last backup was skipped."],
    ["an error after the receipt", { error: "BACKUP_DESTINATION_UNAVAILABLE" }, "The last backup did not start or finish."],
    ["no room and no wait", { error: "BACKUP_DISK_FULL" }, "Not enough room to back up."],
    ["chat data damaged", { phase: "needs-review", captureFailure: { stage: "capture", code: "DATABASE_INTEGRITY_FAILED" } }, "The last backup was not made: Murage's chat data failed its own check."],
    ["folder, key or data changed", { phase: "needs-review", captureFailure: { stage: "references", code: "BACKUP_REFERENCE_CHANGED" } }, "Backups stopped: the folder, the key or Murage's data is not what it was at set-up."],
    ["folder not found", { phase: "waiting", waiting: { cause: "drive", drive: "backup", volumes: [], code: "BACKUP_FOLDER_MISSING", since: at(26), nextAt: at(26, 9, 30), attempts: 1 } }, "Today's backup is waiting: Murage can't find the backup folder."],
    ["a wait from an earlier day", { phase: "waiting", waiting: { cause: "drive", drive: "backup", volumes: [], code: "BACKUP_FOLDER_MISSING", since: at(24), nextAt: at(26, 9, 30), attempts: 9 } }, "A backup is waiting: Murage can't find the backup folder."],
    ["room on this computer", { phase: "waiting", waiting: { cause: "space", drive: "data", neededBytes: 1.2e9, volumes: [], code: "BACKUP_DISK_FULL", since: at(26), nextAt: at(26, 9, 30), attempts: 1 } }, "Today's backup is waiting: not enough room on this computer's disk."],
    ["a bot waits, daily", { phase: "due", error: "BACKUP_WAITING_ON_YOU", heldBy: { occasion: "daily", since: 1, bots: [{ botId: "m", name: "Moss", threadId: "t" }] } }, "Today's backup is waiting: Moss is waiting for your answer."],
    ["bots wait, Back up now", { heldBy: { occasion: "manual", since: 1, bots: [{ botId: "m", name: "Moss", threadId: "t" }, { botId: "b", name: "Bear", threadId: "u" }] } }, "The backup did not start: Moss and Bear are waiting for your answer."],
    ["a restore finishes", { restoreDeferred: true }, "Scheduled backups are paused while a restore finishes."],
    ["can't restart itself", { relaunchBlocked: "BACKUP_ELEVATED" }, "Backups can't run on this computer as Murage is now."],
    ["tool being checked", { supported: false, checking: true }, "Checking backups."],
    ["not this app", { supported: false }, "Backups need the Murage desktop app."],
  ])("is not green when: %s", async (_name, over, sentence) => {
    await show({ ...base, ...over });
    expect(title()).toBe(sentence);
    expect(green()).toBe(false);
    // Its remedy is said once.
    expect(text().split("Use a key I already have").length + text().split("save a diagnostics file").length).toBeLessThanOrEqual(3);
    expect(text()).not.toMatch(/is kept|are kept|you can undo|Backed up today/);
  });
  it("is not green when the status or the background job's status could not be read again", async () => {
    await show(new Error("no"));
    expect(title()).toBe("Murage couldn't refresh the backup status.");
    expect(green()).toBe(false);
    await act(async () => root!.unmount()); root = null; host.remove();
    // The backup itself is fine; only the background job's status can't be read.
    await show(base, { closed: new Error("no") });
    expect(title()).toBe("Murage couldn't refresh the backup status.");
    expect(green()).toBe(false);
  });
  it("names the place elsewhere only when this very backup was uploaded there", async () => {
    const remote = (jobId: string) => ({ supported: true, pending: false, configured: true, state: "connected", revision: 1, remoteRef: "one", label: "Vault B2", lastUpload: { state: "verified", jobId } });
    await show(base, { remote: remote(JOB) });
    expect(text()).toContain("\"Vault B2\" · this backup was uploaded and checked");
    await act(async () => root!.unmount()); root = null; host.remove();
    await show(base, { remote: remote("a".repeat(64)) });
    expect(text()).toMatch(/A copy on another diskMurage doesn't know/);
  });
  it("says also when Murage is closed only while the background job is there", async () => {
    const on = { ...base, schedule: { ...schedule, closedApp: true } };
    await show(on, { closed: { supported: true, state: "installed", closedApp: true } });
    expect(text()).toContain("Daily at 02:00A copy");
    await act(async () => root!.unmount()); root = null; host.remove();
    await show(on, { closed: { supported: true, state: "unconfigured", closedApp: true, blocked: "app-moved" } });
    expect(text()).toContain("Daily at 02:00, only while Murage is open");
  });
});

describe("green needs a positive answer to every question", () => {
  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a cleared failure", { phase: "idle", lastAttempt: "failed" }, /^The last backup didn't finish, and Murage has made no new one since\.$/],
    ["a refused Back up now", { lastAttempt: "refused" }, /^The last backup did not start, and Murage has made no new one since\.$/],
    ["a daily backup that was due and never made", { phase: "waiting-backup-mode", lastAttempt: "refused" }, /^A backup was due and has not been made yet\.$/],
    ["a daily backup that was missed", { dueBy: at(26, 8) }, /^A backup was due and has not been made yet\.$/],
    ["a record of the last attempt that can't be read or written", { lastAttempt: "unknown" }, /^Murage can't tell whether a later backup failed\.$/],
    ["nothing said about later runs", { lastAttempt: undefined }, /^Murage can't tell whether a later backup failed\.$/],
    ["a changed folder, key or data folder", { binding: "changed" }, /^Backups stopped: the folder, the key or Murage's data is not what it was at set-up\.$/],
    ["a folder that isn't there", { binding: "folder-missing" }, /^Murage can't find the backup folder\.$/],
    ["a key file that isn't there", { binding: "key-missing" }, /^Murage can't find the recovery key file\.$/],
    ["a folder and key that can't be checked", { binding: "unknown" }, /^Murage can't tell whether the backup folder and key are still the same\.$/],
    ["nothing said about the folder and key", { binding: undefined }, /^Murage can't tell whether the backup folder and key are still the same\.$/],
    ["another installation", { lastVerified: { ...receipt, installationRef: "other" } }, /of the data it uses now\.$/],
    ["another folder", { lastVerified: { ...receipt, destinationRef: "other" } }, /in the backup folder set now\.$/],
    ["another key", { schedule: { ...schedule, recoveryRef: "other" } }, /with the key set now\.$/],
    ["a time in the future", { lastVerified: { ...receipt, verifiedAt: at(29) } }, /^The last checked backup has a date in the future\.$/],
    ["a time that can't be read", { lastVerified: { ...receipt, verifiedAt: undefined } }, /^Murage can't read when the last backup was made\.$/],
    ["a backup from a version without the record", { lastAttempt: "none" }, new RegExp(`^The last backup is from today at ${clock(at(26))} and hasn't been checked\\.$`)],
    ["nothing said about when the next one is due", { dueBy: undefined }, /^A backup was due and has not been made yet\.$/],
    ["a backup file that is gone", { file: "gone" }, /^The last backup's file is not in the backup folder any more\.$/],
    ["a backup file of another size", { file: "changed" }, /^The last backup's file is not the size it was when Murage made it\.$/],
    ["a backup file that can't be looked for", { file: "unknown" }, /^Murage can't tell whether the last backup's file is still there\.$/],
    ["nothing said about the file", { file: undefined }, /^Murage can't tell whether the last backup's file is still there\.$/],
    ["a list that can't be read", { lastSkipped: undefined }, /Murage has no list of what was left out\.$/],
  ])("%s", async (_name, over, sentence) => {
    await show({ ...base, ...over });
    expect(green()).toBe(false);
    expect(title()).toMatch(sentence);
  });
  it.each([["refused"], ["failed"], ["closed"], ["none"]])("a backup file that is gone is said also when the last attempt is: %s", async (lastAttempt) => {
    await show({ ...base, phase: "idle", lastAttempt, file: "gone" });
    expect(green()).toBe(false);
    expect(text().split("Its file is not in the backup folder any more.")).toHaveLength(2);
    expect(text()).not.toContain("can't tell whether that copy is still there");
  });
  it("a refused press keeps the sign off, not only the message beside the button", async () => {
    let refused = false;
    await show(base);
    const bridge = (window as unknown as { muragebox: { backupSchedule: Record<string, unknown> } }).muragebox.backupSchedule;
    bridge.status = async () => structuredClone(refused ? { ...base, binding: "changed", lastAttempt: "refused" } : base);
    bridge.runNow = async () => { refused = true; throw new Error("BACKUP_REFERENCE_CHANGED"); };
    await press("Back up now"); await press("Continue");
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(green()).toBe(false);
    expect(title()).toContain("Backups stopped:");
  });
  it("the owner's morning: yesterday's backup, a failed run after it, the message cleared, the folder changed", async () => {
    await show({ ...base, phase: "idle", lastVerified: { ...receipt, verifiedAt: at(25, 1, 4) }, binding: "changed", lastAttempt: "failed" });
    expect(green()).toBe(false);
    expect(title()).toBe("Backups stopped: the folder, the key or Murage's data is not what it was at set-up.");
    expect(text()).toContain("Last checked yesterday at");
    expect(text()).toContain("What to do: Turn daily backups off, then choose Use a key I already have.");
  });
  it("a computer without a receipt: Murage doesn't know", async () => {
    await show({ ...base, enabled: false, refs: undefined, binding: undefined, lastVerified: undefined, lastSkipped: undefined, schedule: { enabled: false, preUpgrade: false } });
    expect(text()).toContain("Murage doesn't know whether there is a backup from before");
    expect(text()).not.toContain("no copy made by Murage");
  });
});

describe("a wait says what Murage knows", () => {
  const waiting = (over: Record<string, unknown>) => ({ ...base, phase: "waiting", waiting: { cause: "drive", drive: "backup", volumes: [], code: "BACKUP_FOLDER_MISSING", since: at(26), nextAt: at(26, 9, 30), attempts: 1, ...over } });
  it("a folder that isn't there may be moved or renamed; a drive is one possibility", async () => {
    await show(waiting({}));
    expect(text()).not.toContain("drive isn't connected");
    expect(text()).toContain("If it was moved or renamed, put it back");
    expect(text()).toContain(`It looks for the folder again by itself, next at ${clock(at(26, 9, 30))}.`);
  });
  it("names a disk only by what is on it, with the next try", async () => {
    await show(waiting({ cause: "space", drive: "backup", neededBytes: 1.2e9, volumes: [{ kind: "shared", requiredBytes: 1 }] }));
    expect(title()).toBe("Today's backup is waiting: not enough room on the disk with your backup folder.");
    expect(text()).toContain(`Murage checks again by itself, next at ${clock(at(26, 9, 30))}.`);
    await act(async () => root!.unmount()); root = null; host.remove();
    await show(waiting({ cause: "space", drive: null }));
    expect(title()).toBe("Today's backup is waiting: not enough room.");
    await act(async () => root!.unmount()); root = null; host.remove();
    await show(waiting({ cause: "busy", drive: null }));
    expect(text()).toContain(`Murage tries again by itself, next at ${clock(at(26, 9, 30))}.`);
  });
  it("a time that has passed is not promised again", async () => {
    await show(waiting({ nextAt: at(26, 8, 0) }));
    expect(text()).toContain("It looks for the folder again by itself.");
    expect(text()).not.toContain("next at");
  });
});

describe("what was left out", () => {
  const items = (count: number, make: (index: number) => { path: string; reason: string }) => Array.from({ length: count }, (_, index) => make(index));
  const packages = (count: number) => items(count, (index) => ({ path: `workspaces/m/site${index}/node_modules`, reason: "rebuildable" }));
  const messages = items(3, (index) => ({ path: `messages.db/conversation c1/message ${index}`, reason: "unreadable" }));
  it.each([
    { paths: ["notify-origin.json", "notify-surfaces.json"], missing: "your notification settings" },
    { paths: ["notify-origin.json"], missing: "Murage's notification defaults" },
  ])("names $missing without promising coverage of Local VM documents", async ({ paths, missing }) => {
    const settings = paths.map(path => ({ path, reason: "unrecognised" }));
    await show({ ...base, lastSkipped: { count: settings.length, items: settings } });
    expect(green()).toBe(false);
    expect.soft(card().querySelector('[role="status"] p')?.textContent).toBe(`This backup leaves out ${missing}.`);
    await press("Show details");
    expect(card().querySelector("[data-left-out=other]")?.textContent).toContain("You may need to set up notifications again after a restore.");
    expect(text()).not.toMatch(/No other items were left out|Everything else was backed up/);
    expect(text()).toContain("Backups exclude documents saved only inside a Local VM.");
  });
  it("distinguishes workspace names and incomplete lists from notification settings", async () => {
    const items = ["notify-surfaces.json", "workspaces/m/notify-origin.json"].map(path => ({ path, reason: "unrecognised" }));
    await show({ ...base, lastSkipped: { count: 3, items } });
    expect(text()).toContain("This backup leaves out your notification settings. Murage also left out 1 other item.");
    expect(text()).not.toContain("No other items");
    await press("Show details");
    expect(card().querySelector("[data-left-out=other]")?.textContent).toMatch(/files Murage doesn't recognise/i);
    expect(text()).toContain("2 of 3 listed.");
  });
  it("uses a full sentence for an unrelated omission", async () => {
    await show({ ...base, lastSkipped: { count: 1, items: [{ path: "workspaces/m/notify-surfaces.json", reason: "special" }] } });
    expect(text()).toContain("Murage did not copy 1 item.");
    expect(text()).not.toContain("notification settings");
  });
  it("stays green and calm when the whole list can be installed again", async () => {
    await show({ ...base, lastSkipped: { count: 9, items: packages(9), bots: { m: "Moss" } } });
    expect(green()).toBe(true);
    expect(title()).toBe(`Backed up today at ${clock(at(26))}.`);
    expect(text()).toContain("9 things left out");
    expect(text()).toContain("All 9 are of a kind that can be installed again.");
    await press("Show details");
    expect(card().querySelector("[data-left-out=rebuildable]")!.textContent).toContain("Installed packages and caches in Moss's folder.");
    expect(text()).toContain("All 9 listed.");
  });
  it("names a skipped chat and keeps message and thread ids off the page even for old receipts", async () => {
    await show({ ...base, lastSkipped: { count: 2, items: [
      { path: "messages.db/conversation thread-one/message row-one", reason: "unreadable" },
      { path: "messages.db/conversation thread-two/message row-two", reason: "unreadable" },
    ] } });
    await act(async () => dispatch({ type: "hydrate", source: "http", sentAt: Date.now(), expired: false, computerControl: {}, groups: [],
      bots: [{ id: "bot", name: "Moss", threadId: "thread-one", messages: [], tasks: [{ threadId: "thread-one", title: "Stock check", createdAt: 1 }] }],
    } as unknown as Action));
    expect(text()).toContain("without 2 messages");
    await press("Show details");
    expect.soft(text()).toContain("Stock check");
    expect(text()).not.toMatch(/thread-one|thread-two|row-one|row-two/);
  });
  it("keeps a complete backup free of omission notices", async () => {
    await show({ ...base, lastSkipped: { count: 0, items: [], bots: {} } });
    expect(green()).toBe(true);
    expect(text()).not.toMatch(/left out|Show details|notification settings/i);
  });
  it("says which messages are missing", async () => {
    await show({ ...base, lastSkipped: { count: 5, items: [...messages, ...packages(2)] } });
    expect(green()).toBe(false);
    expect(title()).toBe(`Backed up today at ${clock(at(26))}, without 3 messages.`);
    await press("Show details");
    expect(card().querySelector("[data-left-out=unreadable]")!.textContent).toContain("3 messages in one chat.");
  });
  it("a cut list is never calm, and what is past it has no reason", async () => {
    await show({ ...base, lastSkipped: { count: 73, items: packages(50) } });
    expect(green()).toBe(false);
    expect(title()).toBe(`Backed up today at ${clock(at(26))}, with 73 things left out.`);
    expect(text()).toContain("For 23 Murage has no reason listed.");
    await press("Show details");
    expect(text()).toContain("50 of 73 listed. Murage doesn't know why the other 23 were left out.");
    expect(text()).not.toContain("same reasons");
    expect(backupSkippedLines({ count: 73, items: packages(50) }).join(" ")).not.toContain("same reasons");
  });
  it("puts mixed reasons in three groups", async () => {
    await show({ ...base, lastSkipped: { count: 7, items: [...messages, { path: "linked", reason: "linked-folder" }, { path: "env copy", reason: "unrecognised" }, ...packages(2)] } });
    expect(title()).toContain("with 7 things left out.");
    await press("Show details");
    expect([...card().querySelectorAll("[data-left-out]")].map((node) => node.querySelector("p")!.textContent)).toEqual(["3 · Couldn't be read. Look at this", "2 · Murage doesn't copy this kind", "2 · Can be installed again"]);
  });
});

describe("what was left out, wherever Restore can be pressed", () => {
  const lost = { count: 5, items: [...Array.from({ length: 3 }, (_, index) => ({ path: `messages.db/conversation c1/message ${index}`, reason: "unreadable" })), { path: "workspaces/m/a/node_modules", reason: "rebuildable" }, { path: "workspaces/m/b/node_modules", reason: "rebuildable" }] };
  const states: [string, Record<string, unknown>][] = [
    ["off", { enabled: false, schedule: { ...schedule, enabled: false } }],
    ["too old", { lastVerified: { ...receipt, verifiedAt: at(20) }, dueBy: at(21, 6) }], ["its file gone", { file: "gone" }],
    ["waiting", { phase: "waiting", waiting: { cause: "drive", drive: "backup", volumes: [], code: "BACKUP_FOLDER_MISSING", since: at(26), nextAt: at(26, 9, 30), attempts: 1 } }],
    ["failed", { phase: "needs-review", captureFailure: { stage: "capture", code: "DATABASE_INTEGRITY_FAILED" } }],
    ["changed", { binding: "changed" }], ["cleared", { phase: "idle", lastAttempt: "failed" }], ["skipped", { phase: "skipped" }],
    ["restart blocked", { relaunchBlocked: "BACKUP_ELEVATED" }], ["can't run here", { supported: false, unavailable: "tool" }], ["running", { pending: true, phase: "capturing" }], ["fine otherwise", {}],
  ];
  it.each(states)("%s: the list is there and opens", async (_name, over) => {
    await show({ ...base, ...over, lastSkipped: lost });
    expect(button("Restore")).toBeDefined();
    expect(text()).toContain("3 messages");
    await press("Show details", card());
    expect(card().querySelector("[data-left-out=unreadable]")!.textContent).toContain("3 messages in one chat.");
  });
  it.each(states)("%s: a list that can't be read is said, never silent", async (_name, over) => {
    await show({ ...base, ...over, lastSkipped: undefined });
    expect(text()).toContain("Murage has no list of what");
  });
});

describe("before a restore", () => {
  it("explains first, names the file, folder, date and key, and only then restarts", async () => {
    await show(base, { mode: "advanced" });
    await press("Restore");
    expect(restart).not.toHaveBeenCalled();
    const panel = host.querySelector("#backup-restore-explained")!, words = panel.textContent!;
    for (const part of ["In a new folder, beside the data you use now.", `Everything after today at ${clock(at(26))} stays in the data you use now.`, "Murage refuses it when it can't carry over what you asked it to forget meanwhile.", "Sign-ins are not restored", "3f9c2a1e…7d04.age", "Murage backups", `made today at ${clock(at(26))}`, "2.4 GB", "murage-recovery-key.txt"]) expect(words).toContain(part);
    await press("Cancel", panel);
    expect(host.querySelector("#backup-restore-explained")).toBeNull();
    await press("Restore");
    await press("Close Murage and open the recovery window");
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart.mock.calls[0]).toEqual([]);
  });
  it("keeps the refusal beside it when a bot still works", async () => {
    await show(base);
    restart.mockRejectedValueOnce(new Error("BACKUP_WORK_ACTIVE"));
    await press("Restore"); await press("Close Murage and open the recovery window");
    expect(host.querySelector("[role=alert]")!.textContent).toContain("Work is still active.");
  });
  it("in Simple the name has no ending and nothing trips the page's word check", async () => {
    await show(base, { mode: "simple" });
    await press("Restore");
    const panel = host.querySelector("#backup-restore-explained")!;
    expect(panel.textContent).toContain("3f9c2a1e…7d04");
    for (const node of panel.querySelectorAll("p,h4,button")) expect(bannedIn(node.textContent!, "backups"), node.textContent!).toEqual([]);
  });
  it("does not name today's folder or key for a backup made in another folder", async () => {
    await show({ ...base, lastVerified: { ...receipt, destinationRef: "older" } });
    expect(green()).toBe(false);
    await press("Restore");
    const words = host.querySelector("#backup-restore-explained")!.textContent!;
    expect(words).not.toContain("Murage backups"); expect(words).not.toContain("murage-recovery-key.txt");
    expect(words).toContain("In the backup folder you used then");
  });
});

describe("restore names the folder and key only when the desktop app says they match", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["changed", { binding: "changed" }, "The backup folder, the key or Murage's data was changed since."],
    ["folder gone", { binding: "folder-missing" }, "Murage can't find the backup folder it used."],
    ["key gone", { binding: "key-missing" }, "Murage can't find the key file it used."],
    ["can't be checked", { binding: "unknown" }, "Murage can't tell whether the backup folder and the key are still the same."],
    ["not said", { binding: undefined }, "Murage can't tell whether the backup folder and the key are still the same."],
    ["another folder", { lastVerified: { ...receipt, destinationRef: "older" } }, "The backup folder, the key or Murage's data was changed since."],
  ])("%s", async (_name, over, sentence) => {
    await show({ ...base, ...over });
    await press("Restore");
    const words = host.querySelector("#backup-restore-explained")!.textContent!;
    expect(words).toContain(`${sentence} Choose the folder and the key you used then.`);
    expect(words).not.toContain("Murage backups"); expect(words).not.toContain("murage-recovery-key.txt"); expect(words).not.toContain("use now, or your copy");
  });
});

describe("before a restore of a backup whose file is gone", () => {
  it.each(["gone", "changed"])("%s: says so, and doesn't name today's folder", async (file) => {
    await show({ ...base, file });
    await press("Restore");
    const words = host.querySelector("#backup-restore-explained")!.textContent!;
    expect(words).toContain("Murage can't find this backup as it was made in the backup folder."); expect(words).not.toContain("In the folder Murage backups");
  });
});

describe("\"paused\" is only said when it is", () => {
  const paused = /backups are paused/;
  it("a stop that waits for the owner is paused; once cleared, and with an old closed-app result still there, it is not", async () => {
    const closed = { lastClosedResult: { status: "needs-review", at: at(26, 3), revision: 1 } };
    await show({ ...base, phase: "needs-review", lastAttempt: "failed", ...closed });
    expect(text()).toMatch(paused);
    await act(async () => root!.unmount()); root = null; host.remove();
    await show({ ...base, phase: "idle", lastAttempt: "failed", ...closed });
    expect(title()).toBe("The last backup didn't finish, and Murage has made no new one since.");
    expect(text()).not.toMatch(paused); expect(text()).not.toContain("closed needs review");
  });
});

describe("advice that can help", () => {
  it("a moved folder, key or data folder: says Murage can't tell which, and the page has the button it names", async () => {
    for (const line of [captureFailureSentence({ stage: "references", code: "BACKUP_REFERENCE_CHANGED" }), scheduleError(new Error("BACKUP_REFERENCE_CHANGED"))]) {
      expect(line).toContain("Murage's data folder is not what it was"); expect(line).toContain("can't tell which"); expect(line).toContain("Use a key I already have");
    }
    // Off, with the folder and key already chosen: the only button there made a new key.
    await show({ ...base, enabled: false, phase: "idle", schedule: { enabled: false, preUpgrade: false } });
    await press("Use a key I already have");
    expect(setUp).toHaveBeenCalledWith({ existingKey: true });
  });
  it("a copy of the conversations that fails is not blamed on other apps", () => {
    const line = captureFailureSentence({ stage: "capture", code: "DATABASE_SNAPSHOT_FAILED" });
    expect(line).not.toMatch(/Close anything else/); expect(line).toContain("may be damaged"); expect(line).toContain("support");
  });
  it("never says existing backups are kept", () => {
    for (const code of ["BACKUP_REVIEW_REQUIRED", "BACKUP_SCHEDULE_REVIEW_REQUIRED"]) expect(scheduleError(new Error(code))).not.toMatch(/kept/);
  });
});

it("a Windows backup stopped at its size limit is not described as never started",async()=>{
  await show({...base,phase:"needs-review",captureFailure:{stage:"capture",code:"BACKUP_WINDOWS_SIZE_LIMIT"}});
  expect(text()).toMatch(/20 GiB.*while it was being made.*stopped it.*no new backup/i);
  expect(text()).not.toMatch(/hasn.t started|did not start/i);
  expect(green()).toBe(false);
});

it.each(["card","Health"])("not complete on %s with the missing document's folder and count",async surface=>{
  const status={...base,lastSkipped:{count:2,items:[{path:"workspaces/project/report.doc",reason:"unreadable"},{path:"workspaces/project/node_modules",reason:"rebuildable"}],bots:{}}};
  await show(status);
  const reading=(await import("./health/health-backup")).readBackup(status as BackupScheduleStatus,now);
  expect(surface==="card"?text():reading?.line).toMatch(/not complete.*1 item.*project.*report\.doc/i);
  expect(green()).toBe(false);
  expect(reading?.state).toBe("look");
});

it.each(["heading", "setup"])("one press enables daily backups from the %s", async (entry) => {
  await show({ ...base, enabled: false, phase: "idle", schedule: { ...schedule, enabled: false } });
  const bridge = window.muragebox!.backupSchedule!;
  const configure = vi.spyOn(bridge, "configure");
  const control = entry === "setup" ? button("Turn on daily backups")! : host.querySelector<HTMLButtonElement>('[aria-label="Backups on"]')!;
  expect(configure).not.toHaveBeenCalled();
  await act(async () => { control.click(); });
  expect(configure).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ enabled: true, allowIdleRestart: true, time: "02:00", preUpgrade: false }));
  expect(host.querySelector('[aria-labelledby="backup-setup-title"] input[type=checkbox]')).toBeNull();
});

it("Undo on the background job keeps the daily switch on", async () => {
  await show({ ...base, schedule: { ...schedule, closedApp: true } }, { closed: { supported: true, state: "installed", closedApp: true } });
  const bridge = window.muragebox!.backupClosed!;
  const undo = vi.fn(async () => ({ supported: true, state: "disabled" as const, closedApp: false }));
  bridge.undoDefault = undo;
  await act(async () => { root!.render(createElement(StoreProvider, null, createElement(SettingsDestination), createElement(BackupSettings as FunctionComponent<{ mode?: "simple" | "advanced" }>, { mode: "simple" }))); });
  await press("Undo");
  expect(undo).toHaveBeenCalledExactlyOnceWith(1);
  expect(host.querySelector('button[aria-label="Backups on"]')?.getAttribute("aria-checked")).toBe("true");
});

it("after reopen the key reminder shows its folder",async()=>{
  await show({...base,recoveryFolder:"Documents"},{mode:"simple"});
  expect(host.textContent).toContain("Documents");
});
it("an existing owner gets the closed backup offer without a registration",async()=>{
  await show(base,{mode:"simple",closed:{supported:true,state:"unconfigured",closedApp:false}});
  expect(host.textContent).toContain("Back up while Murage is closed");
});
it("failed job removal stays visible after reopening Simple",async()=>{
  await show({...base,schedule:{...schedule,closedApp:false}},{mode:"simple",closed:{supported:true,state:"disabled-removal-pending",closedApp:false}});
  expect(host.textContent).toContain("remove the background job");
});
it("closing Settings refreshes the mounted setup card without starting a backup",async()=>{
  const {useFirstRunBackupRun}=await import("./first-run-backup-run");
  const status=vi.fn(async()=>({...base,phase:"needs-review",lastVerified:undefined,firstRun:{completed:null,eligible:false}}));
  const runNow=vi.fn();
  (window as {muragebox?:unknown}).muragebox={backupSchedule:{status,runNow}};
  const Card=({open}:{open:boolean})=>createElement("p",null,useFirstRunBackupRun(open).result);
  host=document.createElement("div");root=createRoot(host);
  const render=async(open:boolean)=>act(async()=>{root!.render(createElement(Card,{open}));});
  await render(false);await render(true);
  status.mockImplementation(async()=>({...base,phase:"idle",lastVerified:undefined,firstRun:{completed:null,eligible:false}}));
  await render(false);
  expect(status).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("scheduled");
  expect(runNow).not.toHaveBeenCalled();
});

it("the first backup message offers Not now and shows the actual backup time",async()=>{
  const {FirstBackupMessage}=await import("./FirstBackupMessage");
  let notify!:(message:FirstBackupNotice)=>void;
  const deferFirst=vi.fn(async()=>{});
  (window as {muragebox?:unknown}).muragebox={backupSchedule:{onFirstNotice:(cb:typeof notify)=>{notify=cb;},deferFirst}};
  host=document.createElement("div");root=createRoot(host);
  await act(async()=>root!.render(createElement(StoreProvider,null,createElement(FirstBackupMessage))));
  act(()=>notify({kind:"warning",id:"first"}));
  expect(host.textContent).toContain("Your first backup starts in a minute.");
  await press("Not now");
  expect(deferFirst).toHaveBeenCalledExactlyOnceWith("first");
  expect(host.textContent).toBe("");
  act(()=>notify({kind:"done",time:"03:10",count:0,recovered:false}));
  expect(host.textContent).toContain("Your first backup is done. The next one runs at 03:10.");
  await press("Show");
  expect(host.textContent).toBe("");
});

it("a drive wait names a missing recovery key instead of the backup folder",async()=>{
 await show({...base,phase:"waiting",binding:"key-missing",waiting:{cause:"drive",code:"BACKUP_RECOVERY_KEY_MISSING",drive:"backup",since:now,nextAt:now+60000}});
 expect(card().textContent).toMatch(/recovery key.*by itself/i);
 expect(card().textContent).not.toContain("can't find the backup folder");
});

it("R2 automatic retry keeps Clear without saying paused",async()=>{
  await show({...base,phase:"needs-review",lastAttempt:"failed",retryAt:now+900000});
  expect(text()).toContain("tries again by itself");
  expect(text()).not.toContain("paused");
  expect(button("Clear and try again")).toBeDefined();
});

it("Backup buttons unknown idle time offers Show without a countdown",async()=>{
  const {FirstBackupMessage}=await import("./FirstBackupMessage");
  let notify!:(message:FirstBackupNotice)=>void;
  (window as {muragebox?:unknown}).muragebox={backupSchedule:{onFirstNotice:(cb:typeof notify)=>{notify=cb;}}};
  host=document.createElement("div");root=createRoot(host);
  await act(async()=>root!.render(createElement(StoreProvider,null,createElement(FirstBackupMessage))));
  act(()=>notify({kind:"waiting"}));
  expect(host.textContent).toBe("When idle, Murage will close and reopen its own window to take the backup.Show");
  await press("Show");
  expect(host.textContent).toBe("");
});

it("explains an automatic retry in the chosen language", async () => {
  const { setLocale } = await import("@/lib/i18n");
  try {
    await setLocale("es");
    await show({...base,phase:"needs-review",lastAttempt:"failed",retryAt:now+900000});
    expect(card().textContent).toContain("La última copia de seguridad no terminó.");
    expect(card().textContent).toContain("Murage lo volverá a intentar automáticamente a las");
  } finally { await setLocale("en"); }
});

it("reports exclusions after an automatic retry in the chosen language", async () => {
  const { setLocale } = await import("@/lib/i18n");
  const { FirstBackupMessage } = await import("./FirstBackupMessage");
  let notify!:(message:FirstBackupNotice)=>void;
  (window as {muragebox?:unknown}).muragebox={backupSchedule:{onFirstNotice:(cb:typeof notify)=>{notify=cb;}}};
  host=document.createElement("div");root=createRoot(host);
  try {
    await setLocale("es");
    await act(async()=>root!.render(createElement(StoreProvider,null,createElement(FirstBackupMessage))));
    const done = {kind:"done",time:"03:10",count:2,recovered:true} as const;
    act(()=>notify(done));
    expect(host.textContent).toContain("Se omitieron 2 elementos.");
    expect(host.textContent).toContain("Los fragmentos recuperados de la base de datos");
    expect(host.textContent).not.toContain("items were left out");
  } finally { await setLocale("en"); }
});

describe("Backups and Storage pages", () => {
  const review = { status: "needs-review", at: now, revision: 1 };
  it.each([
    ["48 hours", { lastVerified: { ...receipt, verifiedAt: now - 48 * 3600000 } }, undefined],
    ["closed review", { lastClosedResult: review }, undefined],
    ["background review", {}, { supported: true, state: "installed", lastClosedResult: review }],
    ["checking", { checking: true }, undefined],
    ["unavailable", { unavailable: "closing" }, undefined],
  ] as const)("withholds green for %s despite a successful attempt", async (_, over, closed) => {
    await show({ ...base, ...over }, { mode: "advanced", closed });
    expect(green()).toBe(false);
  });

  it("opens the schedule from its row and returns to it without changing settings", async () => {
    await show(base, { mode: "advanced" });
    expect(host.querySelector("#backup-catchup")).toBeNull();
    const row = host.querySelector<HTMLButtonElement>('button[aria-label="Schedule and limits"]');
    expect(row).toBeTruthy();
    await act(async () => row!.click());
    expect(host.querySelector<HTMLInputElement>("#backup-catchup")?.disabled).toBe(true);
    await press("Backups and storage");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Schedule and limits");
    expect(setUp).not.toHaveBeenCalled();
  });

  it("chooses where before showing off-site credentials", async () => {
    await show(base, { mode: "advanced", remote: { supported: true, pending: false, configured: false, state: "unconfigured" } });
    await press("Set up a copy", card());
    expect(host.querySelector('input[type="password"]')).toBeNull();
    await press("Continue");
    expect(host.querySelector('input[type="password"]')).toBeTruthy();
    expect(restart).not.toHaveBeenCalled();
  });

  it("speaks the selected language on the receipt and restore row", async () => {
    await setLocale("de");
    try {
      await show(base, { mode: "simple" });
      expect(title()).toContain("Heute");
      expect(host.textContent).toContain("Gesamte Sicherung wiederherstellen");
    } finally { await setLocale("en"); }
  });

  it.each([true, false])("repeats file and draft risk before removal (from overview %s)", async (overview) => {
    const list = vi.fn(() => ({
      state: "ok", snapshot: "s", order: "size", coverageComplete: true, nextCursor: null,
      totals: { count: 1, bytes: 42, other: { unreadable: 0 } },
      items: [{ name: "notes.txt", bytes: 42, modifiedAt: now, kind: "document", usedIn: { state: "unused" } }],
    }));
    const removed = vi.fn();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("attachments/remove")) removed(init?.body);
      return Response.json(url.includes("attachments?") ? list() : url.endsWith("/storage")
        ? { freeBytes: 12345, floorBytes: 10, attachments: { bytes: 42, inProgressBytes: 0 }, files: { bytes: 0 } } : {});
    });
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(createElement(overview ? StorageSettings : StorageList)));
    if (overview) {
      expect(list).not.toHaveBeenCalled();
      await press("Look through them");
    }
    await press("Remove");
    const confirm = host.querySelector("[data-storage-remove-confirm]")!.closest('[role="group"]')!;
    expect(confirm.textContent).toContain("notes.txt");
    expect(confirm.textContent).toContain("draft");
    await press("Keep it", confirm);
    expect(removed).not.toHaveBeenCalled();
    await press("Remove");
    await press("Remove for good");
    expect(removed.mock.calls).toEqual([[JSON.stringify({ names: ["notes.txt"] })]]);
  });
});

it("warns before moving to Windows and names the folders to bring separately", async () => {
  await show(base, { mode: "advanced" });
  await press("Restore");
  expect(host.textContent).toContain("20 GB");
  expect(host.textContent).toContain("working folders");
  expect(host.textContent).toContain("off-site password file");
  expect(restart).not.toHaveBeenCalled();
});

const connected = { supported: true, pending: false, configured: true, state: "connected", passwordSelected: true, revision: 1, remoteRef: "one" };
const openPanel = async (panel: string) => {
  const row = host.querySelector<HTMLButtonElement>("#backup-open-" + panel)!;
  await act(async () => row.click());
};
const busy = async () => { throw Error("BACKUP_BUSY"); };
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map(node => node.textContent);

it("shows a refused schedule change in Schedule", async () => {
  await show(base, { mode: "advanced" });
  Object.assign(window.muragebox!.backupSchedule!, { configure: busy });
  await openPanel("schedule");
  await press("Turn off");
  expect(alerts()).toContain(scheduleError("BACKUP_BUSY"));
});

it.each(["restore", "copy", "advanced"])("shows both synced key refusals in %s", async panel => {
  const backup = { recoveryKeyCloudNotice: async () => ({ provider: "Sync", label: refs.recoveryLabel }), moveRecoveryKey: busy, keepRecoveryKeyHere: busy };
  await show(base, { mode: "advanced", backup });
  await openPanel(panel);
  await press("Move");
  expect.soft(alerts()).toContain("A backup is running. Try again when it finishes.");
  await press("Keep here");
  expect(alerts()).toContain(scheduleError("BACKUP_BUSY"));
});

it("warns before opening a downloaded backup from Manage this place", async () => {
  await show(base, { mode: "advanced", remote: connected });
  Object.assign(window.muragebox!.backupRemote!, {
    listBackups: async () => ({ ignored: 0, backups: [{ snapshotId: JOB, createdAt: now, verified: false }] }),
    downloadBackup: async () => ({ saved: true, archivePath: "backup.age" }),
  });
  await openPanel("copy");
  await press("Manage this place");
  await press("Find off-site backups");
  const select = host.querySelector("select")!;
  await act(async () => { select.value = JOB; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await press("Download verified copy");
  const start = button("Open Backup mode to restore")!;
  expect(start.disabled).toBe(false);
  const before = document.createRange();
  before.selectNodeContents(host);
  before.setEndBefore(start);
  expect(before.toString()).toContain("20 GB");
  expect(before.toString()).toContain("working folders");
  expect(before.toString()).toContain("off-site password file");
  expect(restart).not.toHaveBeenCalled();
  await press("Open Backup mode to restore");
  expect(restart).toHaveBeenCalledOnce();
});

it.each([
  ["schedule", "#backup-catchup"],
  ["copy", "#backup-offsite-details input"],
  ["advanced", "h4"],
])("opens %s without changing saved mode and keeps its controls in Simple", async (panel, selector) => {
  setSettingsMode("simple");
  await show(base, { mode: "simple", remote: { supported: true, pending: false, configured: false, state: "unconfigured" } });
  await openPanel(panel);
  expect.soft([settingsMode(), localStorage.getItem(SETTINGS_MODE_KEY)]).toEqual(["simple", "simple"]);
  const switchTo = async (mode: "simple" | "advanced") => {
    setSettingsMode(mode);
    await act(async () => root!.render(createElement(StoreProvider, null, createElement(SettingsDestination), createElement(Roster), createElement(BackupSettings as FunctionComponent<{ mode?: "simple" | "advanced" }>, { mode }))));
  };
  await switchTo("advanced");
  expect(host.querySelector(selector)).toBeTruthy();
  await switchTo("simple");
  expect(!!host.querySelector(selector)).toBe(true);
});

it("Cancel on Where clears the off-site keys immediately", async () => {
  vi.stubGlobal("muragebox", { backupRemote: { status: async () => connected } });
  // Reopening Change destination resets the form itself. Observe what the mounted controller retains before reopening.
  let current: RemoteController;
  function Destination() {
    current = useBackupRemote();
    return createElement(OffsiteDetails, { r: current, guided: true });
  }
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(Destination)));
  await press("Manage this place");
  await press("Change destination");
  await press("Continue");
  for (const input of host.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const retained = () => {
    const { accessKeyId, secretAccessKey, sessionToken } = current.draft;
    return [accessKeyId, secretAccessKey, sessionToken].map(Boolean);
  };
  await press("Where");
  expect(retained()).toEqual([true, true, true]);
  await press("Cancel");
  expect(retained()).toEqual([false, false, false]);
});

it.each([["gone", "nicht mehr im Sicherungsordner"], ["changed", "Größe"]])("explains a %s backup in German", async (file, reason) => {
  await setLocale("de");
  try {
    await show({ ...base, file }, { mode: "simple" });
    expect(title()).toContain(reason);
    expect(text()).not.toMatch(/It was made|Back up now/);
    expect(green()).toBe(false);
    await openPanel("restore");
    expect(host.textContent).toContain("verschoben");
  } finally { await setLocale("en"); }
});

it.each(["disabled", "enabled", "needs-review"])("explains upload consent and automatic uploads in German when %s", async state => {
  await setLocale("de");
  try {
    await show(base, { mode: "advanced", remote: { ...connected, automaticUpload: { enabled: state !== "disabled", state } } });
    await openPanel("copy");
    const consent = host.querySelector<HTMLInputElement>('#backup-offsite-details input[type="checkbox"]')!;
    expect.soft(consent.closest("label")!.textContent).toContain("verschlüsselte Sicherung");
    expect(host.textContent).toContain(state === "disabled" ? "Automatische Uploads sind aus" : state === "enabled" ? "Automatische Uploads sind aktiv" : "Automatische Uploads pausieren");
    expect(host.textContent).not.toMatch(/Changing the destination|Review the uncertain upload|Automatic uploads require/);
    const upload = button(state === "needs-review" ? "Jetzt versuchen" : "Letzte geprüfte Sicherung hochladen")!;
    expect(upload.disabled).toBe(true);
    await act(async () => consent.click());
    expect(upload.disabled).toBe(false);
  } finally { await setLocale("en"); }
});

it("addresses the owner informally in French", async () => {
  await setLocale("fr");
  try {
    await show(base, { mode: "simple" });
    expect(host.textContent).toContain("Tes sauvegardes");
    await openPanel("restore");
    expect(host.textContent).toContain("tes données");
    expect(host.textContent).not.toMatch(/\b(vos|votre|vous)\b/i);
  } finally { await setLocale("en"); }
});

it("V52 a failed integrity check opens Diagnostics without restarting", async () => {
  await show({ ...base, phase: "needs-review", captureFailure: { stage: "capture", code: "DATABASE_INTEGRITY_FAILED" } }, { mode: "simple" });
  await press("Open diagnostics", card());
  expect(host.querySelector("output")?.textContent).toBe("diagnostics-heading");
  expect(restart).not.toHaveBeenCalled();
});

it.each([["a room", "r-now", {}], ["an earlier room conversation", "r-old", {}], ["a direct chat", "m-now", { queueIds: [] }]])("End that run reaches %s", async (_where, threadId, extra) => {
  const calls: [string, unknown][] = [];
  vi.stubGlobal("EventSource", class { close() {} addEventListener() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/interrupt")) calls.push([path, JSON.parse(String(init?.body))]);
    if (path.endsWith("/api/config")) return Response.json({ surface: "desktop", composio: {} });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    return Response.json(path.includes("/api/bots?view=sidebar") ? {
      bots: [{ id: "m", name: "Moss", threadId: "m-now", messages: [], tasks: [] }],
      groups: [{ id: "g", name: "Garden", threadId: "r-now", memberIds: ["m"], messages: [], tasks: [{ id: "t", threadId: "r-old", title: "Earlier" }] }],
    } : {});
  }));
  await show({ ...base, heldBy: { occasion: "manual", since: 1, bots: [{ botId: "m", name: "Moss", threadId }] } });
  await vi.waitFor(async () => { await act(async () => { await new Promise((done) => setTimeout(done, 20)); }); expect(host.querySelector("output")!.dataset.bots).toBe("1"); }, { timeout: 5000 });
  await press("End that run"); await press("End the run");
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  expect(calls).toEqual([[expect.stringMatching(/\/api\/bots\/m\/interrupt$/), { threadId, ...extra }]]);
});

it("End that run names the run it was asked about, and asks again when the next run waits in that chat", async () => {
  const calls: unknown[] = [];
  vi.stubGlobal("EventSource", class { close() {} addEventListener() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/interrupt")) calls.push(JSON.parse(String(init?.body)));
    if (path.endsWith("/api/config")) return Response.json({ surface: "desktop", composio: {} });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    return Response.json(path.includes("/api/bots?view=sidebar") ? { bots: [{ id: "m", name: "Moss", threadId: "m-now", messages: [], tasks: [] }], groups: [] } : {});
  }));
  const waits = (turnStartedAt: number) => ({ occasion: "manual", since: 1, bots: [{ botId: "m", name: "Moss", threadId: "m-now", turnStartedAt }] });
  const pause = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  const state = { ...base, heldBy: waits(11) };
  await show(state);
  await vi.waitFor(async () => { await pause(); expect(host.querySelector("output")!.dataset.bots).toBe("1"); }, { timeout: 5000 });
  await press("End that run"); await press("End the run"); await pause();
  await press("End that run");
  expect(button("End the run")).toBeDefined();
  state.heldBy = waits(22); // the page asks every two seconds
  await vi.waitFor(async () => { await pause(); expect(button("End the run")).toBeUndefined(); }, { timeout: 5000 });
  await press("End that run"); await press("End the run"); await pause();
  expect(calls).toEqual([11, 22].map((turnStartedAt) => ({ threadId: "m-now", queueIds: [], turnStartedAt })));
}, 15_000);

async function showBackupsPage(state: Record<string, unknown> = base, request?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response | undefined>) {
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const response = await request?.(input, init);
    if (response) return response;
    const body = String(input).endsWith("/api/storage")
      ? { freeBytes: 10e9, floorBytes: 2e9, attachments: { bytes: 0, inProgressBytes: 0 }, files: { bytes: 0 } }
      : {};
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  await show(state);
  await act(async () => { root!.render(createElement(StoreProvider, null, createElement(BackupsPage, { page: "backups", desktop: true, cloud: false, mode: "simple", anchor: null }))); });
}

it("puts the existing restore review under Restore on the Backups page", async () => {
  await showBackupsPage();
  const restore = [...host.querySelectorAll("section")].find((section) => section.querySelector("h2")?.textContent === "Restore");
  expect(restore).toBeDefined();
  await press("Restore", restore!);
  expect(host.querySelector("#backup-panel h2")?.textContent).toBe("Restore a whole backup");
  expect(restart).not.toHaveBeenCalled();
  const storage = host.querySelector("#storage-heading")!;
  const details = storage.querySelector<HTMLDivElement>("#backup-storage-details")!;
  expect(details.hidden).toBe(true);
  await press("Show", storage);
  expect(details.hidden).toBe(false);
  expect(details.textContent).toContain("9.3 GB free");
});

it("shows the recorded backup destination as its own row", async () => {
  await showBackupsPage();
  const destination = host.querySelector("#backup-location");
  expect(destination?.textContent).toEqual(expect.stringContaining(refs.destinationLabel));
  expect(destination?.querySelector("button")).toBeNull();
});

it("offers the existing Data folder action under Storage when a linked folder changed", async () => {
  const confirm = vi.fn(async (_init?: RequestInit) => Response.json({ state: "current" }));
  await showBackupsPage(base, async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/data-dir/roots")) return Response.json(confirm.mock.calls.length ? [] : [
      { name: "workspaces", state: "changed", candidate: "/fixture/relocated-workspaces" },
    ]);
    if (url.endsWith("/api/data-dir/confirm-root")) return confirm(init);
  });
  const storage = host.querySelector("#storage-heading")?.closest("section")!;
  const row = storage.querySelector('[data-testid="data-folder-settings"]');
  expect(row?.textContent).toContain("/fixture/relocated-workspaces");
  await press("Use this folder", row!);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "workspaces" }) }));
  expect(storage.querySelector('[data-testid="data-folder-settings"]')).toBeNull();
});

it("offers one Back up now button and keeps the existing confirmation", async () => {
  await showBackupsPage();
  const schedule = window.muragebox!.backupSchedule!;
  const run = vi.spyOn(schedule, "runNow");
  const starts = [...host.querySelectorAll("button")].filter(button => button.textContent === "Back up now");
  expect(starts).toHaveLength(1);
  await press("Back up now");
  expect(run).not.toHaveBeenCalled();
  expect(button("Continue")).toBeDefined();
  await press("Continue");
  expect(run).toHaveBeenCalledExactlyOnceWith(base.revision);
});

it("picks a backup time as a draft and saves it only with the existing action", async () => {
  await showBackupsPage({ ...base, enabled: false, schedule: { ...schedule, enabled: false } });
  const configure = vi.spyOn(window.muragebox!.backupSchedule!, "configure");
  const times = host.querySelector<HTMLSelectElement>('select[aria-label="Every day at"]');
  expect(times?.value).toBe("");
  await act(async () => {
    times!.value = "05:00";
    times!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector<HTMLInputElement>('input[type="time"]')?.value).toBe("05:00");
  expect(configure).not.toHaveBeenCalled();
  await press("Turn on daily backups");
  expect(configure).toHaveBeenCalledExactlyOnceWith(base.revision, expect.objectContaining({ enabled: true, time: "05:00", allowIdleRestart: true }));
});

it("keeps a 05:00 choice made before the first backup setup", async () => {
  const initial = { supported: true, pending: false, enabled: false, revision: 0, phase: "idle", preUpgradeSupported: true, schedule: { enabled: false, preUpgrade: false } };
  await showBackupsPage(initial);
  const bridge = window.muragebox!.backupSchedule!;
  setUp.mockResolvedValue({ ...initial, refs });
  const configure = vi.spyOn(bridge, "configure");
  const times = host.querySelector<HTMLSelectElement>('select[aria-label="Every day at"]')!;
  await act(async () => {
    times.value = "05:00";
    times.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(configure).not.toHaveBeenCalled();
  await press("Turn on backups", host.querySelector("#backup-panel")!.parentElement!);
  expect(setUp).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(configure).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({ enabled: true, time: "05:00", preUpgrade: true }));
});

it("keeps a saved backup time until the existing turn-off action is pressed", async () => {
  await showBackupsPage();
  const configure = vi.spyOn(window.muragebox!.backupSchedule!, "configure");
  const times = host.querySelector<HTMLSelectElement>('select[aria-label="Every day at"]');
  expect(times?.value).toBe(schedule.time);
  await act(async () => {
    times!.value = "";
    times!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector("#backup-panel")).not.toBeNull();
  expect(configure).not.toHaveBeenCalled();
  await press("Turn off");
  expect(configure).toHaveBeenCalledExactlyOnceWith(base.revision, { ...schedule, enabled: false });
});

it("shows the day and minute for an older checked backup in the computer's format", async () => {
  const checkedAt = new Date(at(20, 3, 12));
  await showBackupsPage({ ...base, lastVerified: { ...receipt, verifiedAt: checkedAt.getTime() } });
  const day = checkedAt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const time = checkedAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  expect(host.querySelector("#backup-open-schedule")?.closest("section")?.textContent).toContain(`Last checked ${day}, ${time}.`);
});
