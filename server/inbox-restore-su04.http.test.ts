// SU04 (SWEEP-1210 uideadend): Needs you "Connections to restore" on a booted server. Before the fix the row stayed while
// its routine was deleted or switched off (no later run could clear it, for up to 14 days) and had no Got it.
// Three routines whose last run failed with a 401 are seeded as a 1.0.25 install keeps them (routines.json runs, migrated),
// with the bot and its chat in bots.json: a run counts in the Inbox only inside a chat the Inbox can see (server/inbox.ts routineRecordFacts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const now = Date.now();
const routine = (id: string, name: string) => ({ id, botId: "fixture-bot", name, prompt: "Check the mail.", target: "bot", runOn: "ember", enabled: true,
  schedule: { type: "once", at: now + 30 * 24 * 60 * 60 * 1000 }, durationMinutes: 30, nextRunAt: now + 30 * 24 * 60 * 60 * 1000, createdAt: now - 7200_000, updatedAt: now - 7200_000 });
const bot = { id: "fixture-bot", name: "Mail bot", threadId: "thread-fixture-bot", createdAt: now - 86_400_000 };
const failedRun = (routineId: string, name: string, at: number) => ({ id: `run-${routineId}`, routineId, routineName: name, target: "bot", botId: "fixture-bot", threadId: bot.threadId, runOn: "ember",
  scheduledFor: at, startedAt: at, finishedAt: at + 1000, status: "failed", manual: false, error: "401 Unauthorized: the token has expired" });
const restoreRow = async () => (await api("GET", "/api/inbox?view=decisions")).body.restore?.[0] as { id: string; routines: string[] } | undefined;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { seedFiles: { "bots.json": JSON.stringify([bot]), "routines.json": JSON.stringify({ version: 1,
    // "Mail digest" is a daily routine (the general switched-off path); a one-time routine switches itself off after its occurrence: its failure still asks (it was not paused by the owner).
    routines: [{ ...routine("paused-one", "Mail digest"), schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } }, routine("deleted-one", "Invoice sweep"), routine("kept-one", "Calendar check"),
      { ...routine("once-one", "One-off report"), enabled: false, nextRunAt: null, schedule: { type: "once", at: now - 3300_000 } },
      // M2: a one-time routine that failed at an earlier time, was moved later and then paused by the owner before its new time:
      // the scheduler never ran its occurrence, so this is the owner's pause.
      { ...routine("paused-once", "Weekly export"), enabled: false, nextRunAt: null, schedule: { type: "once", at: now - 3200_000 } },
      // a watch that ran out (past its end) switched itself off: its failure still asks, like a one-time routine past its time
      { ...routine("ended-watch", "Folder watch"), enabled: false, nextRunAt: null, schedule: { type: "interval", everyMinutes: 60, anchorAt: now - 7200_000 },
        watch: { ownerBotId: "fixture-bot", state: { version: 1, definition: { id: "ended-watch", source: { adapterId: "file", sourceId: "notes.md", scopeId: "a".repeat(64) }, expiresAt: now - 3000_000, maxChecks: 5 },
          paused: false, updatedAt: now - 3100_000, checks: [] } } },
      { ...routine("paused-watch", "Paused folder watch"), enabled: false, nextRunAt: null, schedule: { type: "interval", everyMinutes: 60, anchorAt: now - 7200_000 },
        watch: { ownerBotId: "fixture-bot", state: { version: 1, definition: { id: "paused-watch", source: { adapterId: "file", sourceId: "notes.md", scopeId: "a".repeat(64) }, expiresAt: now - 3000_000, maxChecks: 5 },
          paused: true, updatedAt: now - 3100_000, checks: [] } } }],
    runs: [failedRun("paused-one", "Mail digest", now - 3600_000), failedRun("deleted-one", "Invoice sweep", now - 3500_000), failedRun("kept-one", "Calendar check", now - 3400_000), failedRun("once-one", "One-off report", now - 3300_000), failedRun("paused-once", "Weekly export", now - 7300_000), { ...failedRun("ended-watch", "Folder watch", now - 3100_000), watch: { watchId: "ended-watch", ownerBotId: "fixture-bot", source: { adapterId: "file", sourceId: "notes.md", scopeId: "a".repeat(64) }, outcome: "failed" } }, { ...failedRun("paused-watch", "Paused folder watch", now - 3200_000), watch: { watchId: "paused-watch", ownerBotId: "fixture-bot", source: { adapterId: "file", sourceId: "notes.md", scopeId: "a".repeat(64) }, outcome: "failed" } }] }) } });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then((response) => response.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("SU04 Connections to restore", () => {
  // each case acts on its own routine, so each one reaches its own check on a build without the fix
  const asking = async () => (await restoreRow())?.routines ?? [];
  it("a routine the owner switched off (daily) stops asking for a reconnect", async () => {
    expect(await asking(), "a failing routine asks for a reconnect").toContain("Mail digest");
    expect((await api("PATCH", "/api/routines/paused-one", { enabled: false })).status).toBe(200);
    expect(await asking(), "SU04 a switched-off routine no longer asks for a reconnect").not.toContain("Mail digest");
  }, 60_000);
  it("a deleted routine stops asking for a reconnect", async () => {
    expect(await asking(), "a failing routine asks for a reconnect").toContain("Invoice sweep");
    expect((await api("DELETE", "/api/routines/deleted-one")).status).toBe(200);
    expect(await asking(), "SU04 a deleted routine no longer asks for a reconnect").not.toContain("Invoice sweep");
  }, 60_000);
  it("a one-time routine the owner paused before its time does not ask", async () => {
    expect(await asking(), "SU04 a one-time routine the owner paused before its time does not ask").not.toContain("Weekly export");
  }, 60_000);
  it("editing an owner-paused one-time routine does not bring its ask back", async () => {
    // an edit after the occurrence moves updatedAt but is still not a run: the owner's pause stays a pause
    expect((await api("PATCH", "/api/routines/paused-once", { prompt: "Export the week." })).status).toBe(200);
    expect(await asking(), "SU04 editing an owner-paused one-time routine does not bring its ask back").not.toContain("Weekly export");
  }, 60_000);
  it("routines that switched themselves off still ask: a one-time routine past its time (also after an edit) and a watch that ran out", async () => {
    expect((await api("PATCH", "/api/routines/once-one", { prompt: "Report once." })).status).toBe(200);
    expect(await asking(), "a one-time routine past its time still asks").toContain("One-off report");
    expect(await asking(), "a watch that ran out still asks").toContain("Folder watch");
    expect(await asking(), "a running routine still asks").toContain("Calendar check");
  }, 60_000);
  it("a watch paused by the owner stays out after its former expiry", async () => {
    expect(await asking(), "an expired but owner-paused watch does not ask").not.toContain("Paused folder watch");
  }, 60_000);
  it("Got it puts the row away", async () => {
    const row = await restoreRow();
    expect(row, "the row is there to put away").toBeDefined();
    const gotIt = await api("POST", "/api/inbox/state", { id: row!.id, cleared: true });
    expect(gotIt.status, "SU04 Got it is accepted").toBe(200);
    const after = await api("GET", "/api/inbox?view=decisions");
    expect(after.body.restore ?? [], "SU04 Got it puts the row away").toEqual([]);
  }, 60_000);
});
