// H67 "Meet Concierge" design row W14 (_small/DESIGN-CONCIERGE-OFFER-1026.md section 8): roll back to 1.0.25. This build makes the
// offer (W1, card open) or answers it with Add (W6); the owner steps back (memory-downgrade --to 15) and the same data folder is opened by the REAL 1.0.25 server (a v1.0.25 tree
// named by RELEASE_ROOT_1025, the same two-build fixture as m21-upgrade-w7 and s2rest-upgrade-1026), and 1.0.25's own backup
// command (scripts/installation-recovery.ts backup, the desktop's backup worker) takes the stopped folder. A new card kind would
// fail 1.0.25's stored-card check (installation-message-validation.ts INSTALLATION_CARD_KINDS): 1.0.25 then sets the row aside and
// its backup reports it as skipped (installation-database-snapshot.ts setAsideUnreadableRows); an unknown top-level file is left out.
// Owners: this file = q1026-features; the 1.0.25 tree pin = q1026-downgrade (refs/archive/q1026-downgrade2/public-v1.0.25).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { SETUP_STEPS } from "../shared/setup.ts";

const OLD = process.env.RELEASE_ROOT_1025;
const PROOF = "ab".repeat(32);
const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF, "content-type": "application/json" };
type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;
let fixture: Fixture | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: desktop, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}
async function bots(): Promise<Array<Record<string, any>>> {
  const listed = await api("GET", "/api/bots");
  expect(listed.status).toBe(200);
  return listed.body.bots as Array<Record<string, any>>;
}
/** The offer message in the Chief's thread, whichever build serves it (the fixed id concierge-offer). */
async function offer(): Promise<Record<string, any> | undefined> {
  const chief = (await bots()).find(bot => bot.chiefOfStaff === true);
  expect(chief?.threadId, "setup: the Chief is seated").toBeTruthy();
  let before: string | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const page = await api("GET", `/api/threads/${chief!.threadId}/messages?limit=200${before ? `&before=${before}` : ""}`);
    expect(page.status).toBe(200);
    const messages = (page.body.messages ?? []) as Array<Record<string, any>>;
    const found = messages.find(message => message.id === "concierge-offer");
    if (found || !messages.length || page.body.hasMore === false) return found;
    before = messages[0]!.id as string;
  }
  return undefined;
}
const concierges = async () => (await bots()).filter(bot => !bot.hidden && bot.installedPackage?.id === "concierge").length;
/** Every Inbox row (Approvals and Decisions) that links the offer, as 1.0.25 lists them. */
async function inboxRows(): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (const view of ["approvals", "decisions"]) {
    const inbox = await api("GET", `/api/inbox?${new URLSearchParams({ view, query: "", pageSize: "100" })}`);
    expect(inbox.status, `1.0.25 Inbox ${view}`).toBe(200);
    rows.push(...(inbox.body.items ?? []).filter((row: any) => [row?.link?.messageId, row?.messageId, row?.requestId].includes("concierge-offer")));
  }
  return rows;
}
/** What the test harness itself writes at the top of a fixture data folder (scripts/control-murage.ts): never an owner's file,
 *  so the copy 1.0.25's backup takes leaves them out. Everything the server wrote stays. */
/** Notes other 1.0.26 features write that 1.0.25's backup skips as unrecognised (not this feature's). */
const OTHER_1026_NOTES = ["day-watch.json", "last-boot.json"];
const SKILL_LINK = /^workspaces\/[^/]+\/\.(agents|claude|grok)\/skills\/[^/]+$/;
const HARNESS = /^(\.verification-instrumentation.*|fake-claude-.*|finish-fake|tmp|bx-run|evidence)$/;
/** 1.0.25's own backup command on a copy of the stopped folder, and its own checks of the archive it made. */
function backupOn1025(dataDir: string): { ok: boolean; out: string; result?: Record<string, any> } {
  const scratch = mkdtempSync(join(tmpdir(), "h67-w14-"));
  try {
    const copy = join(scratch, "data");
    cpSync(dataDir, copy, { recursive: true });
    for (const name of readdirSync(copy)) if (HARNESS.test(name)) rmSync(join(copy, name), { recursive: true, force: true });
    // backup, then the archive checks 1.0.25 runs before any restore (inspect, plan-restore): they read every stored message and card
    let result: Record<string, any> | undefined;
    const steps = [["backup", "--data-dir", copy, "--output", join(scratch, "backup.zip")], ["inspect", "--archive", join(scratch, "backup.zip")], ["plan-restore", "--archive", join(scratch, "backup.zip")]];
    for (const step of steps) {
      const run = spawnSync(process.execPath, ["--experimental-strip-types", join(OLD!, "scripts/installation-recovery.ts"), ...step],
        { cwd: OLD, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch, NODE_ENV: "test" }, timeout: 120_000 });
      if (run.status !== 0 || !/"ok":\s*true/.test(run.stdout)) return { ok: false, out: `${step[0]}: ${run.stdout}${run.stderr}`.slice(-1500) };
      if (step[0] === "backup") result = JSON.parse(run.stdout) as Record<string, any>;
    }
    return { ok: true, out: "", result };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

describe.skipIf(!OLD || process.platform === "win32")("H67 W14 roll back to 1.0.25", () => {
  for (const row of [{ name: "W1 card open", add: false, phase: "open" }, { name: "W6 after Add", add: true, phase: "added" }]) {
    it(`W14 ${row.name}: 1.0.25 boots, the card is not a question there, and 1.0.25's backup takes the folder`, async () => {
      fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};\n` });
      expect((await api("GET", "/api/setup")).status).toBe(200);
      for (const step of SETUP_STEPS) await api("POST", "/api/setup/skip", { step });
      expect((await api("POST", "/api/setup/backup", { choice: "off" })).status).toBe(200);
      expect((await api("GET", "/api/setup")).body.complete, "setup: the first run is finished").toBe(true);
      expect((await api("GET", "/api/owner-prefs/today-view")).status).toBe(200);
      if (row.add) expect(await api("POST", "/api/concierge-offer", { choice: "add" })).toEqual({ status: 200, body: { phase: "added" } });
      // this build: the offer card is in the Chief's thread (W1 / W6)
      expect((await offer())?.card?.conciergeOffer, "this build shows the offer").toEqual({ phase: row.phase });
      const dataDir = fixture.info.dataDir;

      // the owner's step back to 1.0.25 (this build's own command, memory format 16 -> 15), then the same folder opened by the
      // 1.0.25 server: restart() waits until it answers /api/health
      await fixture.stop();
      const stepBack = spawnSync(process.execPath, ["--experimental-strip-types", join(process.cwd(), "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", dataDir, "--to", "15"],
        { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 60_000 });
      expect(stepBack.status, `setup: step back to 1.0.25\n${stepBack.stdout}\n${stepBack.stderr}`.slice(-1500)).toBe(0);
      await fixture.restart(OLD).catch(error => { throw new Error(`1.0.25 did not boot: ${String(error)}\n${readFileSync(fixture!.info.logPath, "utf8").slice(-3000)}`); });
      const old = await offer();
      const asked = await inboxRows();
      const conciergesOn1025 = await concierges();
      await fixture.stop();
      const backup = backupOn1025(dataDir);
      expect(backup.ok, `1.0.25's backup of the rolled-back folder: ${backup.out}`).toBe(true);
      // nothing of the offer set aside or left out: an unknown card or message kind is a skipped row there, an unknown file a skipped
      // name. Two 1.0.26 notes of other features are skipped on every rolled-back folder (installation-memory-downgrade.ts: day-watch,
      // last-boot, "never restored"); they are named here and nothing else may be.
      // A packaged bot's skill folders are links to the shipped skills (any Library add makes them); 1.0.25 always leaves links out.
      const skipped = ((backup.result?.skipped?.items ?? []) as Array<{ path: string; reason: string }>)
        .filter(item => !OTHER_1026_NOTES.includes(item.path) && !(item.reason === "linked-folder" && SKILL_LINK.test(item.path))).map(item => item.path);
      expect({ skipped, leftOut: JSON.stringify(backup.result?.omitted ?? []).includes("concierge") }, JSON.stringify(backup.result?.skipped)).toEqual({ skipped: [], leftOut: false });
      // 1.0.25 draws a text row with an answered card as its plain words: no question, no approval box (ChatView kind "text";
      // OptionCard.tsx answered), and its Inbox does not list it
      expect({ kind: old?.kind, cardKind: old?.card?.kind, requestId: old?.card?.requestId, tool: old?.card?.tool, answered: old?.card?.answered, options: old?.card?.options },
        "the card on 1.0.25").toEqual({ kind: "text", cardKind: undefined, requestId: undefined, tool: undefined, answered: "offer", options: [] });
      expect(asked, "1.0.25 Inbox").toEqual([]);
      expect(conciergesOn1025, "a Concierge already added stays an ordinary bot on 1.0.25").toBe(row.add ? 1 : 0);
      expect(JSON.parse(readFileSync(join(dataDir, "owner-prefs.json"), "utf8")).conciergeOffer, "1.0.25 keeps the record untouched").toBe(row.phase);
    }, 300_000);
  }
});
