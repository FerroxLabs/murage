// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST (real server, real HTTP): a hand-off that is queued (the ask's busy fallback, and every delegate) to a shared bot whose queue is
// full. queueDelegation's prepareDelegation -> beginRoomAsk throws the cap refusal inside the queueing transaction, after the charge. The
// refusal answers with its code, gives the charge back and leaves no queue row and no request, as the idle ask's refused enqueue does
// (event-handoff-shared.api.test.ts). One row per route that charges and then queues (handoff-boundary.ts queueBusyFallback, delegateBotRoute).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const dumpToken = (name: string): { token: string; botId: string; threadId: string } | null => {
  try {
    const dump = withTurnSecrets(JSON.parse(readFileSync(dataFile(name), "utf8")));
    const env = dump.mcpConfig.mcpServers.agents.env;
    return { token: env.MURAGE_COMMS_TOKEN, botId: env.MURAGE_BOT_ID, threadId: env.MURAGE_THREAD_ID };
  } catch { return null; }
};
async function until<T>(read: () => T | null | undefined | false, ms = 40_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(150);
  }
}
const withDb = <T>(write: boolean, use: (db: DatabaseSync) => T): T | undefined => {
  const db = new DatabaseSync(dataFile("messages.db"), write ? {} : { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=5000"); return use(db); } catch { return undefined; } finally { db.close(); }
};
const count = (sql: string, ...args: string[]) => withDb(false, db => Number((db.prepare(sql).get(...args) as { n: number }).n));
const rowFor = (fromBotId: string, toBotId: string) => withDb(false, db => db.prepare("SELECT id, state, group_id, execution_audience, target_thread_id FROM room_requests WHERE from_bot_id=? AND to_bot_id=? AND verb='ask' ORDER BY created_at DESC LIMIT 1").get(fromBotId, toBotId) as any);
const handoffAdmissions = (runId: string) => (readRoutinesWithRuns(dataFile("routines.json")).runs.find((item: { id: string }) => item.id === runId)?.eventBudget?.admissions ?? [])
  .filter((item: { kind: string }) => item.kind === "handoff") as Array<{ id: string; receipt?: string }>;
const TAGS = ["A", "B", "C", "D"];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 48_500, span: 90 }, readyTimeoutMs: 90_000, instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const holdEnv=(tag)=>({FAKE_CLAUDE_DUMP:path.join(data,'dump'+tag+'.json'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_HOLD_MARKER:'HOLD'+tag,FAKE_CLAUDE_HOLD_GATE:path.join(data,'gate'+tag),FAKE_CLAUDE_HOLD_SEEN:path.join(data,'seen'+tag)});
    for(const tag of ${JSON.stringify(TAGS)})cfg.instances['hold'+tag]={...cfg.instances.verification,displayName:'Hold '+tag,environment:holdEnv(tag)};
    fs.writeFileSync(file,JSON.stringify(cfg));` });
  const proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => {
  for (const tag of TAGS) { try { writeFileSync(dataFile("gate" + tag), "go"); } catch { /* closing */ } }
  await fixture?.close();
});

/** An asker (team Sales, a Chief) and a target in Design shared with the whole workspace. */
async function world(askerTag: string, targetTag: string, label: string) {
  const make = async (name: string, instanceId: string, section: string) => {
    const wanted = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === instanceId);
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: wanted.models.options[0].id } });
    expect(made.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { section, computer: "off", browser: false, composio: false, approvePeerComms: false })).status).toBe(200);
    return made.body.bot as { id: string; threadId: string; name: string };
  };
  const asker = await make(`Asker ${label}`, "hold" + askerTag, "Sales");
  const target = await make(`Target ${label}`, "hold" + targetTag, "Design");
  await fixture.stop();
  const file = dataFile("bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(bots.find((b: any) => b.id === target.id), { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() });
  Object.assign(bots.find((b: any) => b.id === asker.id), { chiefOfStaff: true });
  writeFileSync(file, JSON.stringify(bots));
  await fixture.restart();
  const proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string };
  headers["x-murage-surface-secret"] = proof.secret;
  return { asker, target };
}

async function startRun(asker: { id: string }, askerTag: string, label: string) {
  const created = await api("POST", "/api/routines", { name: `Sweep ${label}`, prompt: `HOLD${askerTag} sweep`, botId: asker.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const started = await api("POST", `/api/routines/${created.body.routine.id}/run`);
  expect(started.status).toBe(201);
  const turn = await until(() => dumpToken(`dump${askerTag}.json`));
  const call = (path: string, body: Record<string, unknown>) => fetch(fixture.info.url + path, { method: "POST", headers: { authorization: `Bearer ${turn.token}`, "content-type": "application/json" }, body: JSON.stringify({ fromBotId: asker.id, fromThreadId: turn.threadId, depth: 0, ...body }) });
  return { runId: started.body.run.id as string, turn, call };
}

// SITES.md: every route that charges and then queues a hand-off through queueDelegation.
const SITES = [
  { site: "ask-bot busy fallback (handoff-boundary.ts queueBusyFallback)", path: "/api/internal/ask-bot", askerTag: "A", targetTag: "B" },
  { site: "delegate-bot (handoff-boundary.ts delegateBotRoute)", path: "/api/internal/delegate-bot", askerTag: "C", targetTag: "D" },
];

describe("a queued hand-off to a shared bot whose queue is full", () => {
  it.each(SITES)("$site: refused with shared_queue_cap, not charged, nothing queued", async ({ path, askerTag, targetTag }) => {
    const label = path.endsWith("ask-bot") ? "askcap" : "delegatecap";
    const { asker, target } = await world(askerTag, targetTag, label);
    const run = await startRun(asker, askerTag, label);
    // One answered shared ask opens the target's shared work thread (its group and thread, which the fillers below join).
    const first = await run.call("/api/internal/ask-bot", { toBotId: target.id, message: "First shared thing __fixture_finish_turn__" });
    expect(first.status).toBe(200);
    const row = await until(() => { const r = rowFor(asker.id, target.id); return r?.target_thread_id && ["done", "failed"].includes(r.state) ? r : null; });
    // The target busy in its own chat: the ask takes the busy fallback (a delegate queues either way).
    const held = run.call("/api/internal/ask-bot", { toBotId: target.id, message: `HOLD${targetTag} keep the shared bot busy` });
    await until(() => { try { readFileSync(dataFile("seen" + targetTag)); return true; } catch { return false; } }).catch(async (error: Error) => {
      const rows = withDb(false, db => db.prepare("SELECT id, verb, state, substr(payload_text,1,30) AS words, target_thread_id AS t, created_at AS at FROM room_requests WHERE to_bot_id=? ORDER BY created_at").all(target.id));
      const answer = await Promise.race([held.then(async r => r.status + " " + (await r.text()).slice(0, 300), (e: Error) => "failed " + e.message), sleep(500).then(() => "no answer yet")]);
      const bots = ((await api("GET", "/api/bots")).body?.bots as any[]).map(b => ({ name: b.name, busy: b.busy }));
      console.log("STUCK " + JSON.stringify({ site: path, now: Date.now(), rows, answer, bots }));
      console.log("STUCKLOG " + JSON.stringify(readFileSync(fixture.info.logPath, "utf8").split("\n").slice(-25)));
      throw error;
    });
    const busy = async () => ((await api("GET", "/api/bots")).body?.bots as Array<{ id: string; busy?: boolean }> | undefined)?.find(bot => bot.id === target.id)?.busy === true;
    for (let i = 0; i < 100 && !(await busy()); i++) await sleep(100);
    expect(await busy()).toBe(true);
    // The shared queue at its cap (shared-work.ts enqueueSharedWork: 20 queued in the target's thread).
    withDb(true, db => {
      const now = Date.now();
      for (let index = 0; index < 20; index++) {
        db.prepare(`INSERT INTO room_requests (id, root_id, group_id, target_thread_id, verb, from_kind, from_bot_id, to_bot_id, payload_text, origin, root_thread_id, audience_fingerprint, not_owner_audience, unattended, execution_audience, admission_key, state, created_at, dispatched_at, deadline_at)
          VALUES (?,?,?,?, 'ask','bot',?,?,?, 'desktop',?, 'owner',0,0, ?, ?, ?, ?, ?, ?)`).run(`${label}-filler-${index}`, `${label}-filler-${index}`, row.group_id, row.target_thread_id, asker.id, target.id, "waiting", run.turn.threadId,
          row.execution_audience, `${label}-filler-key-${index}`, "queued", now + index, null, now + 86_400_000);
      }
    });
    const charged = handoffAdmissions(run.runId).length;
    const message = `Over the cap ${label}`;
    const refused = await run.call(path, { toBotId: target.id, message });
    const body = await refused.json() as { code?: string; error?: string };
    expect(refused.status, JSON.stringify(body)).toBe(409);
    expect(body.code, JSON.stringify(body)).toBe("shared_queue_cap");
    expect(handoffAdmissions(run.runId), "the refused hand-off is not charged").toHaveLength(charged);
    expect(count("SELECT COUNT(*) AS n FROM pending_delegations WHERE to_bot_id=? AND item LIKE ?", target.id, `%${message}%`), "no queue row").toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM room_requests WHERE to_bot_id=? AND payload_text=?", target.id, message), "no request").toBe(0);
    for (const tag of [askerTag, targetTag]) writeFileSync(dataFile("gate" + tag), "go");
    await held.catch(() => undefined);
  }, 240_000);
});
