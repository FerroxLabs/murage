// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-forgetroll r3 (owner: q1026-forgetroll; the Forget clock = project-forget.ts; the words Forget = memory/forget-one.ts via memory/routes.ts;
// the engine layers = project-layers.ts; ruling MAIN :32095 option A; OPEN NO-OWNER none).
// The round trip of project-forget-cut-r25-api.test.ts, but with the REAL words Forget and the engine's own input read at the end:
// the owner writes the project brief's rules (PATCH .../project/brief) and the lead has a rolling summary, both holding words; the owner asks
// the lead in its own chat to forget them, and that turn's engine calls POST /api/internal/memory/forget {words} with the turn's memory
// credential (routes.ts -> forget-one.ts forgetOne -> message-db.ts forgetSpansInMessages -> noteProjectForget). Then the recovery command
// steps the folder back, the real 1.0.25 server (685e4130ed) starts on it, and this build starts again (the update). The lead's next turn in
// the project room is dispatched and the engine records exactly what it got (system, memory frame, text: fake-late-terminal-driver.ts
// FAKE_LATE_DUMP_PREPARED). No forgotten word is in it: the brief layer (project-records.ts currentReadableProjectBrief, read by
// project-layers.ts projectBriefLayer) and the summary layer (project-layers.ts projectSummaryLayer) both gate on the restored cut.
// The same turn before the Forget carries both words (the capture is live). Synthetic words, loopback only.
// Control (Opus M1): a second project of the same lead whose brief and summary are written after the Forget carries two words nobody forgot;
// after the round trip its turn still has both, so losing a whole brief or summary section cannot pass as "nothing forgotten is shown".
// RED with the cut-file save/read removed (6659ee38a44: REVERT/NOOP/DROP) and with either layer's cut gate dropped (BRIEFGATE, SUMMARYGATE);
// R25 STEPBACK is RED when a Stop's epoch alone refuses the step back to 13 (STOPEPOCH, as before r4).
// R25 CONTROL is RED with the brief or the summary section left out of the engine input after the step back (BRIEFSECTION, SUMMARYSECTION).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const BRIEF_WORD = "quillmarsh", SUMMARY_WORD = "tarnhollow";
const KEPT_BRIEF_WORD = "lindenmoor", KEPT_SUMMARY_WORD = "brackenvale";
const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 1.0.25's tree (685e4130ed) with its own node_modules: MURAGE_R25_ROOT, else .r25 in this checkout; none = a setup failure, never a skip. */
function r25Tree(): string {
  const root = process.env.MURAGE_R25_ROOT ? resolve(process.env.MURAGE_R25_ROOT) : join(TREE, ".r25");
  if (!existsSync(join(root, "server", "index.ts")) || !existsSync(join(root, "node_modules"))) throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${root})`);
  return root;
}

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const dataFile = (name: string) => join(fixture.info.dataDir, name);
/** What the engine got, one row per dispatched turn: its thread and the frame (system, memory frame, text). */
const frames = (threadId: string) => existsSync(dataFile("pfe-dump.jsonl"))
  ? readFileSync(dataFile("pfe-dump.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { threadId: string; preparedFrame?: string }).filter(row => row.threadId === threadId && typeof row.preparedFrame === "string").map(row => row.preparedFrame!)
  : [];
const results = (): Array<{ status: number; result: any }> => existsSync(dataFile("pfe-results.jsonl")) ? readFileSync(dataFile("pfe-results.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy === true, { timeout: 60_000 }).toBe(false);
/** The owner says `text` in the project room; the lead's turn is dispatched; its frame is returned. */
const leadFrame = async (group: { id: string; threadId: string }, leadId: string, text: string) => {
  const before = frames(group.threadId).length;
  await api("POST", `/api/groups/${group.id}/messages`, { text });
  await expect.poll(() => frames(group.threadId).length, { timeout: 60_000, message: "setup: the lead's turn in the project room reached the engine" }).toBeGreaterThan(before);
  await idle(leadId);
  return frames(group.threadId).slice(before).join("\n");
};
const recovery = (...args: string[]) => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"), ...args], { cwd: TREE, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 240_000 });
  return { status: run.status, out: `${run.signal ?? ""} ${run.error ?? ""}\n${run.stdout}\n${run.stderr}`.slice(-3000) };
};

posixOnly("the real words Forget keeps its words out of the lead's engine input after going back to 1.0.25 and updating again", () => {
  beforeAll(async () => {
    const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
    // an ordered turn makes its memory calls with its own memory credential and records what the door answered (forgetheadings-doors pattern)
    const replacement = `{
      const orderFile = pfePath.join(process.env.MURAGE_DATA_DIR, 'pfe-order.json');
      if (pfeFs.existsSync(orderFile)) {
        const order = JSON.parse(pfeFs.readFileSync(orderFile, 'utf8')); pfeFs.rmSync(orderFile);
        void (async () => {
          const env = turn.integrations?.memory?.env;
          if (!env) throw Error('fixture memory mount missing');
          for (const step of order.steps) {
            const response = await fetch(new URL(step.path, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + pfeSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body) });
            const text = await response.text(); let result; try { result = JSON.parse(text); } catch { result = { text }; }
            pfeFs.appendFileSync(pfePath.join(process.env.MURAGE_DATA_DIR, 'pfe-results.jsonl'), JSON.stringify({status: response.status, result}) + '\\n');
          }
        })().catch(error => pfeFs.appendFileSync(pfePath.join(process.env.MURAGE_DATA_DIR, 'pfe-results.jsonl'), JSON.stringify({status: -1, result: {error: String(error)}}) + '\\n')).finally(() => {
          emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory call sent',threadId:turn.threadId,turnId});
          active.delete(turn.threadId);
          emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
        });
        return;
      }
    }
    ${anchor}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import('node:fs'); const path = await import('node:path'); const url = await import('node:url');
      // this build: the memory core on (the words Forget needs it, forget-one.ts); 1.0.25 starts as the owner would run it, the switch unset
      const thisBuild = process.cwd() === ${JSON.stringify(TREE)};
      process.env.MURAGE_MEMCORE = thisBuild ? '1' : '';
      const patch = (at, pairs) => { let source = fs.readFileSync(new URL(at),'utf8'); for (const [from, to] of pairs) { if (!source.includes(from)) throw Error('pfe fixture anchor changed: ' + from.slice(0, 60)); source = source.replaceAll(from, to); } return {format:'module-typescript',shortCircuit:true,source}; };
      const {registerHooks} = await import('node:module');
      if (thisBuild) registerHooks({load(at, context, next) {
        // the fake engine stands in for an engine whose tool items Murage sees in full (forgettool-1024-api.test.ts): its turns are not outside-marked
        if (at.endsWith('/email/external-marks.ts')) return patch(at, [['export function engineSeenInFull(driverKind: string | undefined): boolean { return ', "export function engineSeenInFull(driverKind: string | undefined): boolean { return driverKind === 'fakeLateTerminal' || "]]);
        if (!at.endsWith('/fake-late-terminal-driver.ts')) return next(at, context);
        const loaded = patch(at, [[${JSON.stringify(anchor)}, ${JSON.stringify(replacement)}]]);
        return {...loaded, source: "import * as pfeFs from 'node:fs'; import * as pfePath from 'node:path'; import {turnSecret as pfeSecret} from '../turn-credential.ts';\\n" + loaded.source};
      }});
      const {BUILT_IN_DRIVERS} = await import(url.pathToFileURL(path.join(process.cwd(), 'server/drivers/builtIn.ts')).href);
      const {makeLateTerminalDriver} = await import(url.pathToFileURL(path.join(process.cwd(), 'server/testing/fake-late-terminal-driver.ts')).href);
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
      const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
      // the engine records each turn's whole input (FAKE_LATE_DUMP_PREPARED) and proves its close on Stop (the words Forget stops first)
      cfg.instances.pfe = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'pfe-dump.jsonl'),FAKE_LATE_DUMP_PREPARED:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await reconnect();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("R25 ENGINE: after the real words Forget, the step back, 1.0.25 and the update, the lead's engine input holds none of the words", { timeout: 900_000 }, async () => {
    const old = r25Tree();
    const lead = (await api("POST", "/api/bots", { name: "Fixture lead", modelSelection: { instanceId: "pfe", model: "late-1" } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
    expect((await raiseLevel((method, path, body) => call(method, path, body), lead.id, { fullAccess: true, acknowledgeFullAccess: true })).status, "setup: the lead's level").toBe(200);
    const group = (await api("POST", "/api/projects", { clientId: "fixture-forget-engine-r25", purpose: "Plan the harbour fair", mode: "chat", members: [lead.id], leadBotId: lead.id })).group as { id: string; threadId: string };
    // the owner's rules (the real brief route) and the lead's rolling summary (its stored row: fixture state), each holding one word
    const read = <T>(work: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(dataFile("messages.db")); try { db.exec("PRAGMA busy_timeout=10000"); return work(db); } finally { db.close(); } };
    const version = read(db => Number((db.prepare("SELECT max(version) AS v FROM project_briefs WHERE group_id=?").get(group.id) as { v: number | null }).v ?? 0));
    await api("PATCH", `/api/groups/${group.id}/project/brief`, { expectedVersion: version, rules: `Meet the stall holders at the ${BRIEF_WORD} pier.` });
    read(db => db.prepare("INSERT INTO project_summaries(group_id, version, text, source_message_ids, made_by, at, stale) VALUES(?,?,?,?,?,?,0)").run(group.id, 1, `The fair is planned around the ${SUMMARY_WORD} lanterns.`, "[]", lead.id, Date.now()));
    const before = await leadFrame(group, lead.id, "What is next for the fair?");
    expect({ brief: before.includes(BRIEF_WORD), summary: before.includes(SUMMARY_WORD) }, "setup: before the Forget the lead's engine input carries the brief and the summary").toEqual({ brief: true, summary: true });

    // the real words Forget: the owner asks the lead in its own chat; that turn's engine calls the route with its memory credential
    const asked = results().length;
    writeFileSync(dataFile("pfe-order.json"), JSON.stringify({ steps: [{ path: "/api/internal/memory/forget", body: { words: [BRIEF_WORD, SUMMARY_WORD] } }] }));
    await api("POST", `/api/bots/${lead.id}/messages`, { threadId: lead.threadId, text: `Forget ${BRIEF_WORD} and ${SUMMARY_WORD} everywhere.` });
    await expect.poll(() => results().length, { timeout: 60_000 }).toBe(asked + 1);
    await idle(lead.id);
    // the asking turn is stopped before its own answer reaches it (forget-one.ts step 1), so the forget is read by its effect
    const owner = (await api("GET", `/api/groups/${group.id}/project`)).brief;
    expect(JSON.stringify(owner ?? null).includes(BRIEF_WORD), `setup: the words Forget ran (answer ${JSON.stringify(results()[asked]).slice(0, 300)})`).toBe(false);
    const after = await leadFrame(group, lead.id, "And after that?");
    expect({ brief: after.includes(BRIEF_WORD), summary: after.includes(SUMMARY_WORD) }, "setup: after the Forget the lead's engine input carries neither").toEqual({ brief: false, summary: false });
    // the control project: its brief and summary are newer than the Forget's cut, so they stay readable through the round trip
    const kept = (await api("POST", "/api/projects", { clientId: "fixture-forget-engine-r25-kept", purpose: "Plan the boat parade", mode: "chat", members: [lead.id], leadBotId: lead.id })).group as { id: string; threadId: string };
    const keptVersion = read(db => Number((db.prepare("SELECT max(version) AS v FROM project_briefs WHERE group_id=?").get(kept.id) as { v: number | null }).v ?? 0));
    await api("PATCH", `/api/groups/${kept.id}/project/brief`, { expectedVersion: keptVersion, rules: `The boats line up at the ${KEPT_BRIEF_WORD} quay.` });
    read(db => db.prepare("INSERT INTO project_summaries(group_id, version, text, source_message_ids, made_by, at, stale) VALUES(?,?,?,?,?,?,0)").run(kept.id, 1, `The parade passes the ${KEPT_SUMMARY_WORD} bridge.`, "[]", lead.id, Date.now()));
    const keptBefore = await leadFrame(kept, lead.id, "What is next for the parade?");
    expect({ brief: keptBefore.includes(KEPT_BRIEF_WORD), summary: keptBefore.includes(KEPT_SUMMARY_WORD) }, "setup: the control project's engine input carries its brief and summary").toEqual({ brief: true, summary: true });

    // the Forget stopped its own asking turn, so the owner's line waits as a chip; the step back refuses while a message waits to send, and
    // the owner cancels it first (DELETE .../queue/:queueId, as its refusal says). The Stop also left the thread its owner-limit epoch for good
    // (owner-limit-continuation.ts cancel): R25 STEPBACK, that epoch alone never holds the step back (installation-decision-downgrade.ts)
    await fixture.restart(TREE); await reconnect(); await idle(lead.id);
    for (const chip of ((await api("GET", "/api/bots?messages=0")).pendingSends?.[lead.threadId] ?? []) as Array<{ queueId: string }>) await api("DELETE", `/api/bots/${lead.id}/queue/${chip.queueId}`);
    await fixture.restart(TREE); await reconnect(); await idle(lead.id);
    // the step back the owner runs before installing an older release (the recovery command), then the REAL 1.0.25 server on the folder
    await fixture.stop();
    if (existsSync(dataFile("memcore.db"))) { const core = recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "14"); expect(core.status, `setup: memory step back to 1.0.24 ${core.out}`).toBe(0); }
    const back = recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "13");
    const held = () => read(db => (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE 'send%' OR name LIKE 'owner_%' OR name LIKE 'turn_%' OR name LIKE '%pending%' OR name LIKE '%owed%')").all() as { name: string }[])
      .map(row => `${row.name}:${(db.prepare(`SELECT count(*) AS n FROM "${row.name}"`).get() as { n: number }).n}`).filter(entry => !entry.endsWith(":0")).join(" "));
    expect(back.status, `R25 STEPBACK the step back after the words Forget stopped a turn ${back.out} rows: ${back.status === 0 ? "" : held()}`).toBe(0);
    await fixture.restart(old).catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`1.0.25 did not start with the cut file present: ${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    await fixture.stop();
    rmSync(dataFile("pfe-order.json"), { force: true });

    // updating again: this build opens the folder (named: the fixture keeps the last server root, control-murage.ts restart)
    await fixture.restart(TREE); await reconnect();
    const trip = await leadFrame(group, lead.id, "Where do we meet for the fair?");
    expect(trip.includes(BRIEF_WORD), "R25 ENGINE the lead's engine input after the round trip carries the forgotten brief words").toBe(false);
    expect(trip.includes(SUMMARY_WORD), "R25 ENGINE the lead's engine input after the round trip carries the forgotten summary words").toBe(false);
    const keptTrip = await leadFrame(kept, lead.id, "Where do the boats line up?");
    expect(keptTrip.includes(KEPT_BRIEF_WORD), "R25 CONTROL the lead's engine input after the round trip lost the brief section").toBe(true);
    expect(keptTrip.includes(KEPT_SUMMARY_WORD), "R25 CONTROL the lead's engine input after the round trip lost the summary section").toBe(true);
  });
});
