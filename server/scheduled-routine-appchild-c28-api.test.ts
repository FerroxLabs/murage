// SPDX-License-Identifier: AGPL-3.0-or-later
// c28 S3 (ASTRA :17964 H2, ASTRA 7fb84403fc precheck): the app child guard's No limits fallback (index.ts wireAppChildGuard noLimits:
// no generation on the credited run, no live policy -> noLimitsAppliesTo('routine', the bot's settings)) judged through the real
// refuseAppChild (app-trigger-zero.ts) on its real caller: the recovered start of a queued hand-off after a restart
// (handoff-dispatch.ts startDelegation -> recoveredHandoffRefused). The source thread is the owner's own conversation with a No limits
// bot and a pre-L5H app run row naming it (no origin row, generation never bound: the upgrade shape lineageOf credits). An unmarked
// No limits record (no permissionExplicit, revision 0: a pre-1.0.19 bot) is judged at its level, so the hand-off starts once; the
// c28 cut deleted the routine refusal (no-limits-origin.ts) that refused it there.
// Owners: this witness = q1025-c28; the app child guard = app-trigger-zero.ts / index.ts wiring (MAIN); hand-off recovery = handoff-dispatch.ts.
// Real path: a booted server, a real owner turn asking a busy peer (POST /api/internal/delegate-bot, queued), a real restart and the
// real recovery. Fixture state only: the legacy app run row (sqlite, after the hand-off was queued) and, at the fallback's settings
// read, the bot's record without its level marker. A probe at that read proves the fallback was reached.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, desktop: Record<string, string>;
const instrumentation = `
const fs=await import('node:fs'),path=await import('node:path'),{registerHooks}=await import('node:module');
const root=process.env.MURAGE_DATA_DIR,planFile=path.join(root,'c28-plan.json'),events=path.join(root,'c28-events.jsonl');
const plan=()=>{try{return JSON.parse(fs.readFileSync(planFile,'utf8'));}catch{return {};}};
globalThis.__c28S3=(threadId,bot)=>{if(plan().threadId!==threadId||!bot)return bot;fs.appendFileSync(events,JSON.stringify({kind:'s3',threadId})+'\\n');const {permissionExplicit,permissionRev,...rest}=bot;return rest;};
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 let source=fs.readFileSync(new URL(url),'utf8');
 const anchor='  const settings = peerContactSettings(run.botId, run.threadId);';
 const found=source.split(anchor).length-1;if(found!==1)throw Error('c28 fixture anchor moved: s3 ('+found+')');
 source=source.replace(anchor,'  const settings = globalThis.__c28S3(run.threadId, peerContactSettings(run.botId, run.threadId));');
 return {format:'module-typescript',shortCircuit:true,source};
}});
`;
const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
};
const turnFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30000; await new Promise(resolve => setTimeout(resolve, 100))) {
    try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
const tokenOf = (turn: Awaited<ReturnType<typeof turnFor>>) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
function database<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return use(db); }
  finally { db.close(); }
}
const events = () => existsSync(join(fixture.info.dataDir, "c28-events.jsonl")) ? readFileSync(join(fixture.info.dataDir, "c28-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

describe.skipIf(process.platform === "win32")("c28 S3 app child guard fallback on the recovered hand-off", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
    await signIn();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("c28 S3 (index.ts wireAppChildGuard noLimits -> refuseAppChild): a queued hand-off from an unmarked No limits bot's own thread with a legacy app run starts after a restart", async () => {
    const asker = (await api("POST", "/api/bots", { name: "Asker" })).body.bot as { id: string; threadId: string };
    const peer = (await api("POST", "/api/bots", { name: "Peer" })).body.bot as { id: string; threadId: string };
    expect((await raiseLevel(api, asker.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    await api("POST", `/api/bots/${peer.id}/messages`, { text: "Hold on. __fixture_hold_authority__ PEER_HOLD" });
    await turnFor("PEER_HOLD");
    await api("POST", `/api/bots/${asker.id}/messages`, { text: "Hold on. __fixture_hold_authority__ ASKER_HOLD" });
    const askerToken = tokenOf(await turnFor("ASKER_HOLD"));
    const asked = await api("POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: peer.id, message: "Pass this on. C28_DRAINED __fixture_hold_authority__" }, { authorization: `Bearer ${askerToken}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.queued).toBe(true);
    const [row] = database(db => db.prepare("SELECT id, turn_key FROM pending_delegations").all() as Array<{ id: string; turn_key: string }>);
    // The upgrade shape: a pre-L5H app run row names the asker's own thread (no origin row, generation never bound).
    const now = Date.now();
    database(db => db.prepare(`INSERT INTO app_event_runs (run_id, batch_id, trigger_id, routine_id, bot_id, owner_account_id, subscription_id, policy_digest,
      state, thread_id, generation, created_at, updated_at) VALUES ('c28-legacy-run','c28-legacy-batch','c28-trigger','c28-routine',?, 'owner','c28-sub','c28-digest','completed',?,NULL,?,?)`)
      .run(asker.id, asker.threadId, now, now));
    writeFileSync(join(fixture.info.dataDir, "c28-plan.json"), JSON.stringify({ threadId: asker.threadId }));
    // The restart recovers the queued hand-off: startDelegation -> recoveredHandoffRefused -> refuseAppChild -> the fallback.
    await fixture.restart();
    await signIn();
    const started = () => database(db => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id=?").get(row!.turn_key) as { n: number }).n;
    const held = () => database(db => db.prepare("SELECT item FROM pending_delegations WHERE id=?").get(row!.id) as { item: string | null } | undefined)?.item?.includes('"heldReason"') === true;
    const reached = () => events().some(e => e.kind === "s3" && e.threadId === asker.threadId);
    // Settle: the hand-off started, or the recovery judged the fallback and held the hand-off as not started.
    await expect.poll(() => started() > 0 || reached() && held(), { timeout: 60_000, interval: 200 }).toBe(true);
    expect(reached(), JSON.stringify(events())).toBe(true);
    expect(started(), "the recovered hand-off started (its prompt row dlg-<id>)").toBe(1);
  }, 180_000);
});
