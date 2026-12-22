// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-releasebusy (MAIN-RULING :14516 sweep, ASTRA precheck r4 High), on a booted server with fake engines (the AFTER-GOALDONE
// fixture of project-goal-context-api.test.ts): a card's review starts while the card run's desk is still saving its file, so it waits for
// that publication (index.ts startCardRun, REVIEW_PUBLICATION_WAIT_MS) in a promise continuation nobody awaits. Another writer takes the
// messages.db write lock right after the publication registers the file (testing/lock-after-commit.ts, a REAL BEGIN IMMEDIATE on a second
// connection, held by a worker until this test lets it go), so the continuation's start meets it.
// Base: the continuation's start threw out of the .then (index.ts startCardRun -> roomMurageLine appendMessage): an unhandled rejection, and
// the server exited. Fixed: the failed start ends as the executor's own pump ends one (project-card-executor.ts:320, "Could not start this
// card"), and that finish waits out the lock in the owner write line: the server keeps answering during the hold, and after the release the
// review request is failed (its claim released) while the card stays in review for the lead, never a stuck run and never a crash.
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "testing");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");
let fixture: VerificationServer, proof: string, fixtureRoot: string, leadDump: string, workerHistory: string, reviewDump: string;

// A failed run prints the end of its fixture server's log, so a failure on a
// CI runner can be read from the job log alone.
beforeEach(() => onTestFailed(() => {
  try { if (fixture?.info.logPath) console.error(`[fixture server log, last 12000 bytes]\n${readFileSync(fixture.info.logPath, "utf8").slice(-12000)}`); } catch { /* no log yet */ }
}));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const withDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
};

const GOAL_DESCRIPTION = "Ship a launch plan for Tallyroo (an app that lets small teams split and track shared expenses).";

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "goal-context-fixtures-"));
  leadDump = join(fixtureRoot, "lead-prompt.json");
  workerHistory = join(fixtureRoot, "worker-prompts.jsonl");
  reviewDump = join(fixtureRoot, "review-prompt.json");
  vi.stubEnv("TMPDIR", fixtureRoot);
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${CARD_1025_INSTRUMENTATION}${POWER_BLOCK_UNWRAP_SOURCE}
${LOCK_AFTER_COMMIT_SOURCE}
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const acp=${JSON.stringify(FAKE_ACP)};
    cfg.instances.verification.environment={...cfg.instances.verification.environment,FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:${JSON.stringify(workerHistory)}};
    cfg.instances.cardlead={driver:'grokAgent',displayName:'Lead fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'project-card-lead'},config:{cli:acp,fullAuto:true}};
    cfg.instances.leaddump={driver:'grokAgent',displayName:'Lead dump',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_PROMPT_DUMP:${JSON.stringify(leadDump)}},config:{cli:acp,fullAuto:true}};
    cfg.instances['rev-grok']={driver:'grokAgent',displayName:'Grok reviewer',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_REVIEW_VERDICT:'pass',FAKE_ACP_PROMPT_DUMP:${JSON.stringify(reviewDump)}},config:{cli:acp,fullAuto:true}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  proof = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
}, 60000);
afterAll(async () => { await fixture?.close(); if (fixtureRoot) removeTempDirSync(fixtureRoot); vi.unstubAllEnvs(); });

let made = 0;
async function makeBot(name: string, instanceId: string) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === instanceId);
  expect(instance, instanceId).toBeTruthy();
  const model = instance.models.options[0]?.id || instance.models.default || "fixture-model";
  const result = await api("POST", "/api/bots", { name: `${name}${++made}`, modelSelection: { instanceId, model } });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  await api("PATCH", `/api/bots/${result.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return result.body.bot as { id: string; name: string; threadId: string };
}
const cardOf = async (groupId: string, cardId: string) => (await api("GET", `/api/groups/${groupId}/board`)).body.cards.find((entry: any) => entry.id === cardId);

describe.skipIf(process.platform === "win32")("RP a write lock when a review's wait for its card's saved file ends", () => {
  it("RP1 the review's continuation meets the lock: the server keeps running and the review ends failed, not stuck, once the lock goes", async () => {
    const id = "RP1";
    const review = () => withDb(db => (db.prepare("SELECT state FROM room_requests WHERE work_item_id=? AND verb='review' ORDER BY rowid DESC LIMIT 1").get(card.id) as { state?: string } | undefined)?.state ?? "none");
    const health = () => fetch(`${fixture.info.url}/api/health`).then(response => response.status, () => "gone" as const);
    const lead = await makeBot("Nova", "cardlead"), worker = await makeBot("Wren", "verification"), reviewer = await makeBot("Reed", "rev-grok");
    const group = (await api("POST", "/api/groups", { name: `Goal ${made}`, memberIds: [lead.id, worker.id, reviewer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const goalId = `goal-${group.id}`;
    const criteria = [{ id: "k1", text: "LAUNCH-PLAN.md exists in the project folder", setBy: "owner", met: false }];
    withDb(db => {
      db.prepare("INSERT INTO project_goals(id,group_id,title,description,criteria,state,review,created_at,started_at) VALUES(?,?,'Tallyroo launch plan',?,?,'working',1,1,1)").run(goalId, group.id, GOAL_DESCRIPTION, JSON.stringify(criteria));
      db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(lead.id, group.id);
    });
    const card = (await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `goal-${made}`, title: "Write the plan", description: "Write the plan. __fixture_write_output__:outputs/LAUNCH-PLAN.md", assigneeBotId: worker.id, writes: false })).body.card;
    expect(card).toBeTruthy();
    withDb(db => db.prepare("UPDATE project_work_items SET goal_id=? WHERE id=?").run(goalId, card.id));
    // the lock lands right after the card run's saved file is registered (the publication the review waits for), and stays until released below
    armLockAfterCommit(fixture.info.dataDir, "INSERT OR IGNORE INTO artifacts", 0, id);
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    const fresh = await cardOf(group.id, card.id);
    expect((await api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" })).status).toBe(200);
    for (const until = Date.now() + 60_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    // held well past the serving thread's one synchronous wait (DEFAULT_BUSY_MS 1 s)
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (!["none", "queued", "running"].includes(review())) break; // the review request has ended
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health();
    const state = healthAfter === "gone" ? "unknown" : (await cardOf(group.id, card.id))?.state;
    expect({ taken, healthDuringHold, crash, healthAfter, state, review: review() }).toEqual({ taken: true, healthDuringHold: 200, crash: "none", healthAfter: 200, state: "review", review: "failed" });
  }, 150_000);
});
