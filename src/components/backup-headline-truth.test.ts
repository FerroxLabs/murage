// The Backups headline never shows a green "all good" for backups that are off
// or old. 1.0.20 owner walk: "Backups off" sat next to a green dot and "Last
// backup 11/4/2026, checked and complete." fifteen days later.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { backupHeadline } from "./backups-section-ui";

const DAY = 24 * 60 * 60_000;
const NOW = 30 * DAY;
const refs = { installationRef: "i", destinationRef: "d", recoveryRef: "r" };
const status = (over: Record<string, unknown>) => ({
  supported: true, pending: false, enabled: true, revision: 1, phase: "returned", refs, binding: "current", file: "there", lastAttempt: "succeeded", dueBy: NOW, lastSkipped: { count: 0, items: [], bots: {} },
  schedule: { enabled: true, preUpgrade: false, time: "02:00", ...refs }, ...over,
  ...(over.lastVerified ? { lastVerified: { installationRef: "i", destinationRef: "d", ...over.lastVerified } } : {}),
}) as never;

describe("Backups headline tells the truth", () => {
  it("on, and no daily one missed since: green, no action", () => {
    const head = backupHeadline(status({ lastVerified: { verifiedAt: NOW - 3 * 3_600_000, bytes: 1 } }), NOW);
    expect(head.tone).toBe("ok");
    expect(head.verified).toBe(true);
  });
  it("off with an old checked backup: warning, never green", () => {
    const head = backupHeadline(status({ enabled: false, schedule: { enabled: false, preUpgrade: false }, lastVerified: { verifiedAt: NOW - 15 * DAY, bytes: 1 } }), NOW);
    expect(head.title).toBe("Daily backups are off. Nothing new is being backed up.");
    expect(head.tone).toBe("need");
    expect(head.verified).toBe(false);
    expect(head.lines.join(" ")).toMatch(/^Last checked on \d+ January 1970 at .* Murage can't tell whether that copy is still there\.$/);
  });
  it("off with a fresh backup is still a warning: the schedule is what keeps you covered", () => {
    const head = backupHeadline(status({ enabled: false, schedule: { enabled: false, preUpgrade: false }, lastVerified: { verifiedAt: NOW - 60_000, bytes: 1 } }), NOW);
    expect(head.tone).toBe("need");
    expect(head.verified).toBe(false);
  });
  it("on, but daily ones were missed for more than two days: warning", () => {
    const head = backupHeadline(status({ dueBy: NOW - DAY, lastVerified: { verifiedAt: NOW - 2 * DAY - 60_000, bytes: 1 } }), NOW);
    expect(head.tone).toBe("need");
    expect(head.verified).toBe(false);
    expect(head.title).toBe("No checked backup for 2 days.");
    expect(head.lines).toContain("Check that this computer is on at 02:00.");
  });
  it("on, but the last backup is older than two days: warning, also with days left to catch up", () => {
    const head = backupHeadline(status({ dueBy: NOW + 5 * DAY, lastVerified: { verifiedAt: NOW - 2 * DAY - 60_000, bytes: 1 } }), NOW);
    expect(head.tone).toBe("need");
    expect(head.verified).toBe(false);
    expect(head.title).toBe("No checked backup for 2 days.");
    expect(head.lines).toContain("Check that this computer is on at 02:00.");
  });
  it("exactly two days old is still fine; the boundary is strict", () => {
    const tone = (age: number) => backupHeadline(status({ dueBy: NOW + 5 * DAY, lastVerified: { verifiedAt: NOW - age, bytes: 1 } }), NOW).tone;
    expect(tone(2 * DAY)).toBe("ok"); expect(tone(2 * DAY + 1)).toBe("need");
  });
  it("until the end of the catch-up time is still fine, a moment later it is not; the boundary is strict", () => {
    const tone = (dueBy: number) => backupHeadline(status({ dueBy, lastVerified: { verifiedAt: NOW - DAY, bytes: 1 } }), NOW).tone;
    expect(tone(NOW)).toBe("ok"); expect(tone(NOW - 1)).toBe("warning");
  });
  it("the card paints the sign from tone, and the page offers exactly one Turn on daily backups", () => {
    const page = readFileSync(fileURLToPath(new URL("./BackupSettings.tsx", import.meta.url)), "utf8");
    const body = page.slice(page.indexOf("export function BackupHeadline("), page.indexOf("export function LocalRestore("));
    expect(body).toContain("const look=headLook[head.tone]");
    expect(page.match(/sign: "text-success"/g)?.length).toBe(1);
    expect(page).toMatch(/ok: \{[^}]*sign: "text-success"/);
    expect(body).not.toMatch(/head\.verified&&<span[^>]*text-success/);
    // The headline adds no second button; the Set up card (shown while off) holds the one.
    expect(body).not.toContain("Turn on daily backups");
    const setup = page.slice(page.indexOf("export function ScheduleSetup("), page.indexOf("export function BackupHeadline("));
    expect(setup.match(/>Turn on daily backups</g)?.length).toBe(1);
    expect(page).toMatch(/\{!s\.status\?\.enabled&&<ScheduleSetup /);
  });
});
