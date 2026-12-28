// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The green sign is one function that needs a positive answer to every question. This runs EVERY combination of the
// answers (yes, no, and not known) and allows green in exactly one.
import { describe, expect, it } from "vitest";
import { backupDoubt, backupHeadline } from "./backups-section-ui";

const NOW = Date.UTC(2026, 11, 26, 9);
type Status = Record<string, unknown> & { schedule: Record<string, unknown>; lastVerified?: Record<string, unknown> };
const fine = (): Status => ({
  supported: true, pending: false, enabled: true, revision: 1, phase: "returned", binding: "current", file: "there", lastAttempt: "succeeded", dueBy: NOW + 3_600_000, lastSkipped: { count: 0, items: [], bots: {} },
  refs: { installationRef: "i", destinationRef: "d", recoveryRef: "r", destinationLabel: "x", recoveryLabel: "y" },
  schedule: { enabled: true, preUpgrade: false, time: "02:00", installationRef: "i", destinationRef: "d", recoveryRef: "r" },
  lastVerified: { verifiedAt: NOW - 3_600_000, bytes: 1, installationRef: "i", destinationRef: "d" },
});
/** Per question: what the desktop app can answer. The first answer is the only positive one. */
const receipt = (key: string, value: unknown) => (s: Status) => { if (s.lastVerified) s.lastVerified[key] = value; };
const QUESTIONS: Record<string, ((s: Status) => void)[]> = {
  receipt: [() => {}, (s) => { delete s.lastVerified; }],
  installation: [() => {}, receipt("installationRef", "other"), receipt("installationRef", undefined)],
  folder: [() => {}, receipt("destinationRef", "other"), receipt("destinationRef", undefined)],
  key: [() => {}, (s) => { s.schedule.recoveryRef = "other"; }, (s) => { delete s.schedule.recoveryRef; }],
  binding: [() => {}, (s) => { s.binding = "changed"; }, (s) => { s.binding = "folder-missing"; }, (s) => { s.binding = "key-missing"; }, (s) => { s.binding = "unknown"; }, (s) => { delete s.binding; }],
  file: [() => {}, (s) => { s.file = "gone"; }, (s) => { s.file = "changed"; }, (s) => { s.file = "unknown"; }, (s) => { delete s.file; }],
  after: [() => {}, ...["failed", "refused", "closed", "none", "unknown", undefined].map((state) => (s: Status) => { s.lastAttempt = state; })],
  time: [() => {}, receipt("verifiedAt", NOW + 60_000), receipt("verifiedAt", undefined), (s) => { s.dueBy = NOW - 1; }, (s) => { delete s.dueBy; }],
  list: [() => {}, (s) => { s.lastSkipped = { count: 1, items: [{ path: "a", reason: "unreadable" }], bots: {} }; }, (s) => { delete s.lastSkipped; }, (s) => { s.lastSkipped = { count: "?" }; }],
};
const names = Object.keys(QUESTIONS);
function* combinations(): Generator<number[]> {
  const sizes = names.map((name) => QUESTIONS[name]!.length), pick = sizes.map(() => 0);
  for (;;) {
    yield [...pick];
    let at = 0;
    while (at < pick.length && ++pick[at]! === sizes[at]) pick[at++] = 0;
    if (at === pick.length) return;
  }
}
const build = (pick: number[]) => { const s = fine(); pick.forEach((answer, at) => QUESTIONS[names[at]!]![answer]!(s)); return s as never; };

describe("the green sign", () => {
  it("is allowed in exactly one of all combinations, and the doubt named is one that is really open", () => {
    let total = 0; const green: string[] = [], wrong: string[] = [];
    for (const pick of combinations()) {
      total++;
      const doubt = backupDoubt(build(pick), NOW), open = names.filter((_name, at) => pick[at] !== 0);
      if (doubt === null) green.push(pick.join(""));
      else if (!open.includes(doubt)) wrong.push(`${pick.join("")} ${doubt}`);
    }
    expect(total).toBe(names.reduce((product, name) => product * QUESTIONS[name]!.length, 1));
    expect(wrong).toEqual([]);
    expect(green).toEqual(["0".repeat(names.length)]);
  });
  it("the page's sentence is green in the same one, for every pair of answers", () => {
    const green: string[] = [];
    for (const pick of combinations()) if (pick.filter(Boolean).length <= 2) {
      const head = backupHeadline(build(pick), NOW);
      expect(head.verified).toBe(head.tone === "ok");
      expect(head.title.length, pick.join("")).toBeGreaterThan(0);
      if (head.tone === "ok") green.push(pick.join(""));
    }
    expect(green).toEqual(["0".repeat(names.length)]);
  });
  it("each open question has its own sentence", () => {
    const said = new Map<string, string>();
    names.forEach((name, at) => QUESTIONS[name]!.slice(1).forEach((_answer, index) => {
      const pick = names.map((_other, position) => position === at ? index + 1 : 0), title = backupHeadline(build(pick), NOW).title;
      const before = said.get(title); expect(before === undefined || before === name, `${name} and ${before}: ${title}`).toBe(true); said.set(title, name);
    }));
    expect(said.size).toBeGreaterThanOrEqual(names.length);
  });
  it("everything else that is open keeps it off too, also a state this page has never heard of", () => {
    const bad: Record<string, unknown>[] = [{ supported: false }, { supported: undefined }, { enabled: false }, { enabled: undefined }, { relaunchBlocked: "BACKUP_ELEVATED" }, { restoreDeferred: true }, { error: "X" },
      { captureFailure: { stage: "capture", code: "X" } }, { waiting: { cause: "space" } }, { heldBy: { occasion: "daily", since: 1, bots: [] } },
      ...["due", "waiting-idle", "waiting-backup-mode", "waiting", "skipped", "needs-review", "capturing", "new-phase", undefined].map((phase) => ({ phase }))];
    for (const over of bad) {
      const s = { ...fine(), ...over } as never;
      expect(backupDoubt(s, NOW), JSON.stringify(over)).not.toBeNull();
      expect(backupHeadline(s, NOW).tone, JSON.stringify(over)).not.toBe("ok");
    }
    expect(backupDoubt(null, NOW)).not.toBeNull();
    for (const page of [{ stale: true }, { unavailable: true }]) { expect(backupDoubt(fine() as never, NOW, page)).not.toBeNull(); expect(backupHeadline(fine() as never, NOW, page).tone).not.toBe("ok"); }
  });
  it("a closed-app result alone decides nothing: the record of the newest attempt does, whatever the clock said", () => {
    for (const status of ["needs-review", "unavailable"]) for (const at of [NOW, NOW - 9 * 3_600_000]) {
      const told = (lastAttempt: string) => ({ ...fine(), lastAttempt, lastClosedResult: { status, at, revision: 1 } }) as never;
      expect(backupDoubt(told("succeeded"), NOW)).toBeNull(); expect(backupDoubt(told("closed"), NOW)).toBe("after"); expect(backupHeadline(told("closed"), NOW).tone).toBe("warning");
    }
  });
  it("a list that was read and holds only what can be installed again is harmless", () => {
    expect(backupDoubt({ ...fine(), lastSkipped: { count: 1, items: [{ path: "workspaces/m/node_modules", reason: "rebuildable" }], bots: {} } } as never, NOW)).toBeNull();
    for (const list of [null, [], {}, { count: 0 }, { count: -1, items: [] }, { count: 0, items: [{ path: "a", reason: "unreadable" }] }, { count: 2, items: [{ path: "workspaces/m/node_modules", reason: "rebuildable" }] }])
      expect(backupDoubt({ ...fine(), lastSkipped: list } as never, NOW), JSON.stringify(list)).toBe("list");
  });
});
