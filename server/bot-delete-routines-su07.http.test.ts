// SU07 (SWEEP-1210 uideadend): deleting a bot removes its routines, on a booted server. Before the fix DELETE /api/bots/:id only
// paused them, so they sat under Paused routines with a Resume that always answered "The assigned bot no longer exists".
// Two bots and their routines are seeded as a 1.0.25 install keeps them (bots.json, routines.json).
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
const later = now + 30 * 24 * 60 * 60 * 1000;
const routine = (id: string, botId: string, name: string, enabled: boolean) => ({ id, botId, name, prompt: "Check the mail.", target: "bot", runOn: "ember", enabled,
  schedule: { type: "once", at: later }, durationMinutes: 30, nextRunAt: enabled ? later : null, createdAt: now - 7200_000, updatedAt: now - 7200_000 });
const bot = (id: string, name: string) => ({ id, name, threadId: `thread-${id}`, createdAt: now - 86_400_000, modelSelection: { instanceId: "verification", model: "verification" } });
const routineNames = async () => ((await api("GET", "/api/routines")).body.routines as { name: string }[]).map((r) => r.name).sort();

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { seedFiles: {
    "bots.json": JSON.stringify([bot("leaving-bot", "Mail bot"), bot("staying-bot", "Calendar bot"),
      // a bot another bot made, still waiting for the owner's review (server/bot-staging-types.ts StagedBot)
      { ...bot("draft-bot", "Draft bot"), staged: { rev: 1, at: now, generation: "gen-draft", reason: "review", byThreadId: "thread-staying-bot", byBotId: "staying-bot",
        intended: { autoApprove: false, fullAccess: false, noLimits: false, lead: false }, heldWork: [] } }]),
    "routines.json": JSON.stringify({ version: 1, runs: [], routines: [
      routine("mail-digest", "leaving-bot", "Mail digest", true), routine("invoice-sweep", "leaving-bot", "Invoice sweep", false),
      routine("calendar-check", "staying-bot", "Calendar check", true), routine("draft-report", "draft-bot", "Draft report", true)] }) } });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then((response) => response.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("SU07 deleting a bot", () => {
  it("removes its routines, running or paused, and leaves another bot's routines as they were", async () => {
    expect(await routineNames()).toEqual(["Calendar check", "Draft report", "Invoice sweep", "Mail digest"]);
    const deleted = await api("DELETE", "/api/bots/leaving-bot");
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await routineNames(), "SU07 a deleted bot's routines go with it").toEqual(["Calendar check", "Draft report"]);
    const kept = ((await api("GET", "/api/routines")).body.routines as { id: string; enabled: boolean }[]).find((r) => r.id === "calendar-check");
    expect(kept?.enabled, "SU07 another bot's routine keeps running").toBe(true);
  }, 60_000);
  it("discarding a bot that is waiting for review removes its routines too", async () => {
    const discarded = await api("POST", "/api/bots/draft-bot/review", { action: "discard" });
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    expect(await routineNames(), "SU07 a discarded staged bot's routines go with it").toEqual(["Calendar check"]);
  }, 60_000);
  it("a restart reads the same routines back (the removal reached disk)", async () => {
    await fixture.restart();
    const proof = await fetch(fixture.info.url + "/api/desktop-secret").then((response) => response.json()) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect(await routineNames(), "SU07 after a restart the deleted bots' routines are still gone").toEqual(["Calendar check"]);
  }, 120_000);
});
