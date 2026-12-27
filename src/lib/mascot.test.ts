import { describe, expect, it } from "vitest";
import { hostStoppedActivityName } from "../../shared/host-stop";
import { activityFailed, stateForBot } from "./mascot";

// A host stop (shared/host-stop.ts) is one activity with ok:false and a
// "stopped:" name. It is a neutral stop — the transcript shows a StoppedRow,
// not a red card — so the avatar must not switch to the alert glyph for it
// the way it does for a failed tool run (STOP2 verifier follow-up).
describe("stateForBot and a host-stop notice", () => {
  const bot = (last: { kind: string; tool?: { name?: string; ok?: boolean } }) => ({
    name: "Bruce",
    messages: [{ kind: "text" }, last],
  });

  it("alerts on a failed tool run", () => {
    expect(stateForBot(bot({ kind: "activity", tool: { name: "Bash", ok: false } }))).toBe("alerting");
    expect(stateForBot(bot({ kind: "activity", tool: { name: "error: claude exited null before result", ok: false } }))).toBe("alerting");
  });

  it("does not flinch at a step the engine never ran", () => {
    const cut = { kind: "activity", tool: { name: "write", ok: false, notRun: true as const } };
    expect(activityFailed(cut)).toBe(false);
    expect(activityFailed({ kind: "activity", tool: { name: "write", ok: false } })).toBe(true);
  });

  it("reads a host-stop notice as a neutral stop, not an alert", () => {
    const stopped = { kind: "activity", tool: { name: hostStoppedActivityName("this computer was switched off for the bot"), ok: false } };
    expect(stateForBot(bot(stopped))).toBe("idle");
    expect(stateForBot({ ...bot(stopped), unread: true })).toBe("notifying");
    expect(stateForBot({ ...bot(stopped), busy: true })).toBe("working");
  });

  it("still honours a pinned expression over everything", () => {
    expect(stateForBot({ ...bot({ kind: "activity", tool: { name: "Bash", ok: false } }), mascotExpression: "happy" })).toBe("happy");
  });
});

import { isMascotAnimated } from "./mascot";
describe("isMascotAnimated", () => {
  it("holds still when idle", () => {
    expect(isMascotAnimated({}, undefined)).toBe(false);
    expect(isMascotAnimated({ busy: false }, "none")).toBe(false);
  });
  it("moves while busy, unread, or in a motion beat", () => {
    expect(isMascotAnimated({ busy: true }, "none")).toBe(true);
    expect(isMascotAnimated({ unread: true }, undefined)).toBe(true);
    expect(isMascotAnimated({}, "hop")).toBe(true);
  });
});
