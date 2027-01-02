// @vitest-environment jsdom
import { act, createElement } from "react";
import { installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale } from "@/lib/i18n";
import { localeChoices } from "@/locales";
import { useFirstRunBackupRun } from "./first-run-backup-run";
import { FirstRunBackupsRow } from "./FirstRunBackupsRow";
import { describe, expect, it, vi } from "vitest";
import { backupHeadline, backupSetupVerified, ensureFirstRunBackup, FIRST_RUN_BACKUP_COPY, type BackupScheduleBridge } from "./backups-section-ui";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Status = BackupScheduleStatus;
// A data folder that has never had backups, as the desktop reports one.
const fresh = { eligible: true, completed: null };
const base = (over: Partial<Status> = {}): Status => ({
  supported: true, pending: false, enabled: false, revision: 1, phase: "idle", firstRun: fresh,
  schedule: { enabled: false, preUpgrade: false } as Status["schedule"], ...over,
});
// A receipt names the folder it was checked against (Settings L5).
const receipt = { verifiedAt: 1_000, bytes: 10, installationRef: "i", destinationRef: "d" } as unknown as NonNullable<Status["lastVerified"]>;
const refs = { installationRef: "i", destinationRef: "d", recoveryRef: "r", destinationLabel: "Backups", recoveryLabel: "key.txt" };
const onSchedule = { enabled: true, preUpgrade: false, installationRef: "i", destinationRef: "d", recoveryRef: "r" } as Status["schedule"];

/** A fake desktop host: setUp chooses refs, configure turns on, runNow starts a
 *  capture whose receipt lands on the `afterReads`-th status read. */
function host(afterReads: number, extra: { firstBackup?: boolean } = {}) {
  let state = base();
  let reads = 0, capturing = false;
  const calls: string[] = [];
  const bridge = {
    status: async () => {
      calls.push("status");
      if (capturing && ++reads >= afterReads) state = { ...state, pending: false, lastVerified: receipt };
      return state;
    },
    setUp: async () => { calls.push("setUp"); state = base({ refs, revision: 2, firstRun: { eligible: false, completed: null } }); return { ...state, created: { label: "key.txt", publicKey: null, folder: "Documents" } }; },
    configure: async (_rev: number, choices: Status["schedule"]) => { calls.push("configure"); state = { ...state, enabled: true, schedule: { ...choices, enabled: true }, revision: 3 }; return state; },
    ...(extra.firstBackup === false ? {} : { runNow: async () => { calls.push("runNow"); capturing = true; state = { ...state, pending: true }; return state; } }),
  } as unknown as BackupScheduleBridge;
  return { bridge, calls, get state() { return state; } };
}
const steps = { applyStatus: () => {}, createdKey: () => {}, notice: () => {} };
const fast = { pollMs: 1, sleep: async () => {} };

// MAIN 2026-12-07 11:15Z (1), q1025-firstrunbackup: the first run turns
// backups on but takes no backup itself (every in-app backup closes and
// reopens the window); the first one runs at its scheduled time. These rows
// used to expect runNow and "verified" from setup.
describe("first-run backups: setup turns backups on and takes no backup", () => {
  it("a fresh install turns a local backup on, takes no backup, and is not verified yet", async () => {
    const h = host(3);
    expect(await ensureFirstRunBackup(h.bridge, steps, fast)).toBe("scheduled");
    expect(h.calls.filter((c) => c !== "status")).toEqual(["setUp", "configure"]);
    expect(h.state.enabled).toBe(true);
    expect(backupSetupVerified(h.state)).toBe(false);
  });
  it("never answers verified while no receipt exists", async () => {
    const h = host(10_000);
    expect(await ensureFirstRunBackup(h.bridge, steps, { ...fast, waitMs: 20 })).toBe("scheduled");
    expect(backupSetupVerified(h.state)).toBe(false);
  });
  it("an app that cannot take a backup on request still turns backups on, and is not called verified", async () => {
    const h = host(1, { firstBackup: false });
    expect(await ensureFirstRunBackup(h.bridge, steps, fast)).toBe("scheduled");
    expect(h.state.enabled).toBe(true);
  });
  it("a cancelled folder choice turns nothing on", async () => {
    const h = host(1);
    (h.bridge as unknown as { setUp: () => Promise<unknown> }).setUp = async () => ({ cancelled: true });
    expect(await ensureFirstRunBackup(h.bridge, steps, fast)).toBe("cancelled");
    expect(h.calls).not.toContain("configure");
  });
  it("a window that reopened after the backup picks up, and never sets up twice", async () => {
    const done = base({ enabled: true, refs, lastVerified: receipt, schedule: onSchedule });
    const bridge = { status: async () => done, setUp: async () => { throw Error("again"); } } as unknown as BackupScheduleBridge;
    expect(await ensureFirstRunBackup(bridge, steps, fast)).toBe("verified");
  });
  it("a window reopened mid-backup waits for that backup's receipt and takes none itself", async () => {
    const running = base({ enabled: true, pending: true, refs, schedule: onSchedule, firstRun: { eligible: false, completed: null } });
    const calls: string[] = [];
    let reads = 0;
    const bridge = {
      status: async () => (++reads >= 3 ? { ...running, pending: false, lastVerified: receipt } : running),
      setUp: async () => { calls.push("setUp"); return running; },
      runNow: async () => { calls.push("runNow"); return running; },
    } as unknown as BackupScheduleBridge;
    expect(await ensureFirstRunBackup(bridge, steps, fast)).toBe("verified");
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(calls).toEqual([]);
  });
  it("on without any backup behind it takes none and does not call it done", async () => {
    const h = host(2);
    await h.bridge.setUp!(); await h.bridge.configure(2, onSchedule as never);
    h.calls.length = 0;
    expect(await ensureFirstRunBackup(h.bridge, steps, fast)).toBe("scheduled");
    expect(h.calls).not.toContain("runNow");
    expect(h.calls).not.toContain("setUp");
  });
});

describe("first-run backups: the desktop owns the first run (Settings L5)", () => {
  /** A bridge that records every call that could change backups. */
  const watched = (status: Status) => {
    const calls: string[] = [];
    const bridge = {
      status: async () => status,
      setUp: async () => { calls.push("setUp"); return status; },
      configure: async () => { calls.push("configure"); return status; },
      runNow: async () => { calls.push("runNow"); return status; },
      finishFirstRun: async (choice: string) => { calls.push(`finish:${choice}`); return status; },
    } as unknown as BackupScheduleBridge;
    return { bridge, calls };
  };

  it("reopening the card after Keep backups off turns nothing on and starts nothing", async () => {
    const w = watched(base({ firstRun: { eligible: false, completed: "off" } }));
    expect(await ensureFirstRunBackup(w.bridge, steps, fast)).toBe("off");
    expect(w.calls).toEqual([]);
  });

  it("a data folder that has had backups before keeps them as they are", async () => {
    // Backups once configured, then turned off in Settings: never a fresh setup.
    const w = watched(base({ refs, revision: 7, firstRun: { eligible: false, completed: null } }));
    expect(await ensureFirstRunBackup(w.bridge, steps, fast)).toBe("not-first-run");
    expect(w.calls).toEqual([]);
  });

  it("a finished first run is never repeated, even with backups since turned off", async () => {
    // Off now, so not verified now; still never set up again.
    const w = watched(base({ refs, firstRun: { eligible: false, completed: "verified" } }));
    expect(await ensureFirstRunBackup(w.bridge, steps, fast)).toBe("not-first-run");
    expect(w.calls).toEqual([]);
  });

  // Astra r2 R1-5: "verified" is checked against the bindings in use now.
  it("a stale verified answer for a folder and key that changed is not verified", async () => {
    const moved = { ...onSchedule, destinationRef: "d2", recoveryRef: "r2" } as Status["schedule"];
    const status = base({ enabled: true, refs: { ...refs, destinationRef: "d2", recoveryRef: "r2" }, lastVerified: receipt, schedule: moved, phase: "needs-review", firstRun: { eligible: false, completed: "verified" } });
    const w = watched(status);
    expect(await ensureFirstRunBackup(w.bridge, steps, { ...fast, waitMs: 2 })).not.toBe("verified");
    expect(w.calls).not.toContain("setUp");
  });

  // Astra r2 High: a computer where backups cannot run yet keeps the way out.
  it("an unsupported computer that still owes the step keeps the card, with Keep backups off", async () => {
    const w = watched(base({ supported: false, firstRun: { eligible: true, completed: null, owed: true } }));
    expect(await ensureFirstRunBackup(w.bridge, steps, fast)).toBe("unsupported");
    expect(w.calls).toEqual([]);
    const legacy = watched(base({ supported: false, firstRun: { eligible: false, completed: null, owed: false } }));
    expect(await ensureFirstRunBackup(legacy.bridge, steps, fast)).toBe("unavailable");
    const file = "./FirstRunBackupsRow.tsx";
    const row = readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
    expect(row).toMatch(/result === "unsupported" && <><FirstRunFailure message=\{t\("settings\.l5\.firstRun\.unsupported"\)\} \/>\{tryAgain\}/);
  });

  it("records the ending with the desktop once the checked backup is there", async () => {
    const w = watched(base({ enabled: true, refs, lastVerified: receipt, schedule: onSchedule, firstRun: { eligible: false, completed: null } }));
    expect(await ensureFirstRunBackup(w.bridge, steps, fast)).toBe("verified");
    expect(w.calls).toEqual(["finish:verified"]);
  });

  it("a receipt from before the folder or key changed does not verify the new setup", async () => {
    const moved = { ...onSchedule, destinationRef: "d2", recoveryRef: "r2" } as Status["schedule"];
    const status = base({ enabled: true, refs: { ...refs, destinationRef: "d2", recoveryRef: "r2" }, lastVerified: receipt, schedule: moved, firstRun: { eligible: false, completed: null } });
    expect(backupSetupVerified(status)).toBe(false);
    const w = watched(status);
    expect(await ensureFirstRunBackup(w.bridge, steps, { ...fast, waitMs: 2 })).toBe("scheduled");
    // The old one is not called done; the new folder waits for its scheduled
    // backup (no backup is taken from the first-run card).
    expect(w.calls).toEqual([]);
  });
});

describe("Backups page headline", () => {
  it("says when the last backup was made, and that it was checked then", () => {
    const head = backupHeadline(base({ enabled: true, refs, binding: "current", file: "there", lastAttempt: "succeeded", dueBy: 24 * 3_600_000, lastSkipped: { count: 0, items: [], bots: {} }, lastVerified: { ...receipt, verifiedAt: 0, bytes: 1 }, schedule: { ...onSchedule, time: "03:00" } as never }), 12 * 60_000);
    expect(head.title).toMatch(/^Backed up today at /);
    expect(head.lines[0]).toBe("Checked when it was made · 1 bytes");
    expect(head.verified).toBe(true);
  });
  it("does not claim a checked backup that does not exist", () => {
    const head = backupHeadline(base({ enabled: true, refs }));
    expect(head.verified).toBe(false);
    expect(head.lines.join(" ")).not.toMatch(/Checked when it was made|Backed up/);
  });
  it("keeps the recovery key warning and Save a copy on the first screen, and no <details> remains", () => {
    const read = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
    const page = read("./BackupSettings.tsx");
    expect(page).not.toContain("<details");
    expect(read("./BackupRemoteSettings.tsx")).not.toContain("<details");
    const body = page.slice(page.indexOf("export function BackupSettings("));
    expect(body.indexOf("RecoveryKeyKeepsafe")).toBeGreaterThan(-1);
    expect(body.indexOf("RecoveryKeyKeepsafe")).toBeLessThan(body.indexOf("<AdvancedSection"));
    expect(body).toContain("Off-site copy");
    expect(body).toContain('section="backups"');
    // Settings search scrolls to the headline by this anchor.
    // 1.0.19: the page mount (settings/pages/BackupsPage.tsx) carries the anchor as the card's id.
    expect(read("./settings/pages/BackupsPage.tsx")).toContain('anchor: "backups-heading"');
  });
  it("copy has no em dashes and never says safe or unsafe", () => {
    for (const text of Object.values(FIRST_RUN_BACKUP_COPY)) expect(text).not.toMatch(/—|\bsafe|\bunsafe/i);
  });
});

function BackupStep() {
  return createElement(FirstRunBackupsRow, { backup: useFirstRunBackupRun() });
}

it("reports the settled backup tool result on first run", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(installDOMHarness());
  const prior = window.muragebox;
  onTestFinished(() => { window.muragebox = prior; vi.useRealTimers(); });
  const setup = { supported: false, firstRun: { eligible: false, completed: null, owed: true } } as const;
  const status = vi.fn(async () => base({ ...setup, unavailable: "tool" }))
    .mockResolvedValueOnce(base({ ...setup, checking: true }));
  window.muragebox = { backupSchedule: { status, finishFirstRun: vi.fn() } } as unknown as typeof window.muragebox;
  const { container } = mount(createElement(BackupStep));
  await settle();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Backups can't run on this computer yet");
  expect(container.textContent).toContain("Keep backups off");
  status.mockResolvedValue(base({ ...setup, checking: true }));
  act(() => [...container.querySelectorAll("button")].find(button => button.textContent === "Try again")!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(container.querySelector('[role="alert"]')?.parentElement?.textContent ?? "").toMatch(/Backups can't run on this computer yet.*Try again.*Keep backups off/s);
  const pending = mount(createElement(BackupStep));
  await settle().then(pending.unmount);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["fresh", "reopened"])("shows the scheduled first backup time on a %s setup", async (path) => {
  const restore = installDOMHarness();
  const h = host(1);
  const reopened = path === "reopened";
  const foreign = Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo" ? "UTC" : "Asia/Tokyo";
  if (reopened) await h.bridge.configure(1, { ...onSchedule, time: "15:45", timezone: foreign } as never);
  const prior = window.muragebox;
  window.muragebox = { backupSchedule: h.bridge } as unknown as typeof window.muragebox;
  try {
    mount(createElement(BackupStep));
    await settle();
    expect(h.calls).not.toContain("runNow");
    expect(document.body.textContent).toContain(reopened ? `Murage makes the first backup at 15:45 (${foreign}).` : "Murage makes the first backup at 02:00.");
    expect(document.body.textContent).not.toContain("ran and was checked");
  } finally { restore(); window.muragebox = prior; }
});

it("describes setup without claiming an immediate backup in every language", async () => {
  const restore = installDOMHarness();
  const prior = window.muragebox;
  const h = host(1);
  await h.bridge.configure(1, { ...onSchedule, time: "07:35" } as never);
  window.muragebox = { backupSchedule: h.bridge } as unknown as typeof window.muragebox;
  const row = (result: "working" | "scheduled") => createElement(FirstRunBackupsRow, { backup: { result, keyName: "", why: "", run: vi.fn(), keepOff: null } });
  try {
    const app = mount(row("working"));
    expect(document.body.textContent).toBe("Setting up your backups");
    const working = new Set<string | null>(), planned = new Set<string | null>();
    for (const { code } of localeChoices) {
      await act(async () => { await setLocale(code); app.rerender(row("working")); });
      working.add(document.body.textContent);
      await act(async () => app.rerender(row("scheduled")));
      expect(document.body.textContent, code).toContain("07:35");
      planned.add(document.body.textContent);
    }
    expect(working.size).toBe(localeChoices.length);
    expect(planned.size).toBe(localeChoices.length);
  } finally { restore(); window.muragebox = prior; await setLocale("en"); }
});

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ useStore: () => ({ dispatch }) }));

it.each(["reopened", "after setup", "while loading", "older receipt"])("opens Backups instead of promising a paused backup: %s", async path => {
  const restore = installDOMHarness();
  const prior = window.muragebox;
  const h = host(1);
  if (path !== "after setup") await h.bridge.configure(1, { ...onSchedule, time: "02:00" } as never);
  const read = h.bridge.status;
  let reads = 0;
  h.bridge.status = async () => {
    const status = await read();
    if (!status.enabled || (++reads === 1 && path === "while loading")) return status;
    return { ...status, refs, phase: "needs-review", reviewReason: "interrupted", lastVerified: path === "older receipt" ? receipt : undefined };
  };
  window.muragebox = { backupSchedule: h.bridge } as unknown as typeof window.muragebox;
  try {
    dispatch.mockClear();
    mount(createElement(BackupStep));
    await settle();
    expect(document.body.textContent).not.toMatch(/02:00|ran and was checked|run every day/);
    expect(document.body.textContent).toContain("paused");
    expect(document.body.textContent).toContain("Clear and try again");
    const open = [...document.querySelectorAll("button")].find(button => button.textContent === "Open Backups");
    expect(open).toBeDefined();
    act(() => open!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "backups" });
    expect(h.calls).not.toContain("runNow");
  } finally { restore(); window.muragebox = prior; }
});

it("an enabled schedule wins over an older off answer on the setup card",async()=>{
  const status=base({enabled:true,refs,schedule:onSchedule,firstRun:{eligible:false,completed:"off"}});
  expect(await ensureFirstRunBackup({status:async()=>status} as BackupScheduleBridge,{applyStatus:()=>{},createdKey:()=>{}})).toBe("scheduled");
});

it("shows the first idle backup time separately from the daily time", async () => {
  const restore = installDOMHarness();
  const prior = window.muragebox;
  const h = host(1);
  await h.bridge.configure(1, { ...onSchedule, time: "07:35" } as never);
  const read = h.bridge.status;
  h.bridge.status = async () => ({ ...await read(), firstIdle: true });
  window.muragebox = { backupSchedule: h.bridge } as unknown as typeof window.muragebox;
  try {
    mount(createElement(BackupStep));
    await settle();
    expect(document.body.textContent).toContain("When you take a break");
    expect(document.body.textContent).toContain("07:35");
    expect(document.body.textContent).not.toContain("first backup at 07:35");
    expect(h.calls).not.toContain("runNow");
  } finally { restore(); window.muragebox = prior; }
});
