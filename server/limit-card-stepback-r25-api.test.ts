// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-forgetroll r6 (owner: q1026-forgetroll; the card epochs = owner-limit-continuation.ts, owner: nl-backup; the step back's refusal =
// installation-app-schema-downgrade.ts assertEmptyOwnerLimitStorageForDowngrade; OPEN NO-OWNER none).
// Every limit card leaves an owner_limit_card_epochs row for good (the approval insert trigger), and nothing deletes it. Only an open card can act
// on its epoch (cardCurrent's callers in server/index.ts all need the open approval), so once the owner settles the card the step back to 1.0.25
// must go through; while the card is open it must still refuse. Real server, real routes: the owner's line meets the engine's limit and the
// real limit card opens (verification CLI 429 after submission); the recovery command steps the folder back; the REAL 1.0.25 server (685e4130ed) starts on it.
// R25 CARD SETTLED is RED when any card epoch refuses (as before r6: REVERT) or the open-card check ignores the card's state (CARDSTATE).
// R25 CARD OPEN: an open card is held twice on this path, by its own decision continuation (installation-decision-downgrade.ts) and by its epoch;
// with the continuation check taken out it still refuses (NOCONT), and is RED when the epoch's check goes too (NOCONT_OPENCARD, NOCONT_NOOP).
// The epoch's check alone is RED in installation-downgrade-restore-tables.test.ts (OPENCARD, NOOP).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 1.0.25's tree (685e4130ed) with its own node_modules: MURAGE_R25_ROOT, else .r25 in this checkout; none = a setup failure, never a skip. */
function r25Tree(): string {
  const root = process.env.MURAGE_R25_ROOT ? resolve(process.env.MURAGE_R25_ROOT) : join(TREE, ".r25");
  if (!existsSync(join(root, "server", "index.ts")) || !existsSync(join(root, "node_modules"))) throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${root})`);
  return root;
}

let fixture: VerificationServer, headers: Record<string, string>;
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const recovery = (...args: string[]) => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"), ...args], { cwd: TREE, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 240_000 });
  return { status: run.status, out: `${run.signal ?? ""} ${run.error ?? ""}\n${run.stdout}\n${run.stderr}`.slice(-3000) };
};
/** The step back the owner runs before installing 1.0.25: the memory core to 1.0.24 first (if there is one), then the folder to 13. */
const stepBack = () => {
  if (existsSync(join(fixture.info.dataDir, "memcore.db"))) { const core = recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "14"); expect(core.status, `setup: memory step back to 1.0.24 ${core.out}`).toBe(0); }
  return recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "13");
};
const read = <T>(fn: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return fn(db); } finally { db.close(); } };
const cardRows = (threadId: string) => read(db => db.prepare("SELECT a.state FROM owner_limit_card_epochs c JOIN approval_records a ON a.id=c.approval_id WHERE c.thread_id=?").all(threadId) as { state: string }[]).map(row => row.state);

describe.skipIf(process.platform === "win32")("a limit card's epoch holds the step back to 1.0.25 only while the card is open", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      // A limit reported after submission isolates the card. An unsent line independently blocks downgrade.
      if (process.cwd() === ${JSON.stringify(TREE)}) {
        process.env.MURAGE_MEMCORE = "1";
        process.env.FAKE_CLAUDE_SCRIPT = JSON.stringify([[["limit429", String(Math.floor(Date.now() / 1000) + 3600)]]]);
      } else process.env.MURAGE_MEMCORE = "";
    ` });
    await reconnect();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("R25 CARD: an open limit card refuses the step back; once the owner settles it the step back goes through and 1.0.25 starts", { timeout: 900_000 }, async () => {
    const old = r25Tree();
    const created = await api("POST", "/api/bots", { name: "Limit card owner", modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } });
    expect(created.status, `setup: ${JSON.stringify(created.body)}`).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    // the owner's line meets the engine's limit: the real limit card opens (its approval's insert trigger writes the card epoch)
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "plan the harbour fair" })).status).toBe(202);
    const card = async () => (await messages(bot.threadId)).find(m => m.card?.tool === "murage_limit_offer")?.card;
    await expect.poll(async () => Boolean(await card()), { timeout: 60_000, message: "setup: the limit card opened" }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
    expect(cardRows(bot.threadId), "setup: the open card has its epoch").toEqual(["open"]);

    // (b) the card is still open: the step back refuses and leaves the folder as it was
    await fixture.stop();
    expect(read(db => db.prepare("SELECT delivery FROM send_attempts WHERE thread_id=?").all(bot.threadId))).toEqual([{ delivery: "submitted" }]);
    const refused = stepBack();
    expect(refused.out).not.toContain("send-unsent");
    expect({ status: refused.status === 0 ? 0 : "refused", pending: refused.out.includes("DOWNGRADE_WORK_PENDING") }, `R25 CARD OPEN the step back with the limit card open ${refused.out}`).toEqual({ status: "refused", pending: true });

    // the owner answers the card: Wait (no backup chosen, so no limit application is left)
    await fixture.restart(TREE); await reconnect();
    const offer = await card();
    const wait = (offer.options as string[]).indexOf("Wait");
    expect(wait, `setup: the card offers Wait ${JSON.stringify(offer.options)}`).toBeGreaterThanOrEqual(0);
    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: offer.requestHandle, limitOptionIndex: wait });
    expect(answered, `setup: ${JSON.stringify(answered.body)}`).toMatchObject({ status: 200, body: { outcome: "wait" } });
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
    expect(cardRows(bot.threadId), "setup: the settled card keeps its epoch").toEqual(["answered"]);

    // (a) the card is settled: the step back goes through, takes the owner-limit tables, and the REAL 1.0.25 starts on the folder
    await fixture.stop();
    const back = stepBack();
    expect(back.status, `R25 CARD SETTLED the step back after the owner settled the limit card ${back.out}`).toBe(0);
    expect(read(db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'owner_limit%'").all()), "R25 CARD SETTLED the owner-limit tables 1.0.25 cannot read are gone").toEqual([]);
    await fixture.restart(old);
    await fixture.stop();
  });
});
