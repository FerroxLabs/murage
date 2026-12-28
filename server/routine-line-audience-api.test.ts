// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 pinholdA2 item 3 and arev-pinholdA3 4, both orders: (1) the owner's paired-phone request waits for a project lead busy in its
// own chat, and another member's project routine is run now; (2) the routine runs first and the owner's request waits for its turn. The routine line must not change whom the waiting request answers, nor the
// routine turn's own audience and request lineage (where the routine line is the room's newest user line and the request's source). On
// the real server the routine waits while the room holds the owner's request (goalState "busy"), so its line never lands ahead of it. The audience is read from the started turn itself (the internal browser connection route answers 410 to an owner audience and
// 403 to any other) and from the room request rows. Expected: what 1.0.25 (685e4130ed) does with the same steps.
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const launchProof = randomBytes(32).toString("hex");
const phone = { "x-murage-companion-token": launchProof };
const gates = mkdtempSync(join(tmpdir(), "routine-line-audience-"));
const gate = join(gates, "open"), seen = join(gates, "seen");
const MARK = "HOLDROOMFIXTURE";
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const db = <T,>(work: (database: DatabaseSync) => T) => { const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { return work(database); } finally { database.close(); } };
const seenCount = () => existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n").filter(Boolean).length : 0;
const dumped = (marker: string) => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(item => item.includes(marker)); } catch { return undefined; } };
async function tokenFor(marker: string) {
  let dump: any;
  const seenPrompts = () => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(Boolean).map(line => String(JSON.stringify(JSON.parse(line).prompt)).slice(0, 160)); } catch { return []; } };
  await expect.poll(() => {
    try {
      const line = dumped(marker);
      if (!line) return undefined;
      dump = withTurnSecrets(JSON.parse(line));
      return dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    } catch { return undefined; }
  }, { timeout: 60_000, message: `no turn token for ${marker}; turns: ${JSON.stringify(seenPrompts())}` }).toBeTruthy();
  return dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string;
}
async function audienceOf(token: string) {
  const response = await fetch(fixture.info.url + "/api/internal/request-browser-connection", { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ reason: "fixture" }) });
  return response.status === 410 ? "owner" : response.status === 403 ? "not-owner" : `status ${response.status}`;
}

beforeAll(async () => {
  writeFileSync(gate, "");
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_HOLD_MARKER: MARK, FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: seen } as any,
    instrumentationSource: `process.env.MURAGE_COMPANION_TOKEN=${JSON.stringify(launchProof)};\nprocess.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n` });
  const proof = await api("GET", "/api/desktop-secret");
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 120_000);
afterAll(async () => { writeFileSync(gate, ""); await fixture?.close(); rmSync(gates, { recursive: true, force: true }); });

it("a routine line posted before a waiting phone request: the request still answers the owner, as in 1.0.25", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    return made;
  };
  const lead = await bot("Room lead fixture"), helper = await bot("Room routine fixture");
  const project = await api("POST", "/api/projects", { clientId: "audience-project", purpose: "Routine line audience", mode: "bots", members: [lead.id, helper.id], leadBotId: lead.id });
  expect(project.status, JSON.stringify(project.body)).toBe(200);
  const room = project.body.group as { id: string; threadId: string };
  const userLines = () => ((db(database => database.prepare("SELECT text, json FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid").all(room.threadId)) as { text: string | null; json: string | null }[])
    .map(row => ({ ...JSON.parse(row.json || "{}"), text: row.text ?? JSON.parse(row.json || "{}").text }) as { text?: string; origin?: string }))
    .map(m => ({ who: String(m.text).includes("ROUTINE_LINE_FIXTURE") ? "routine" : String(m.text).includes("queued-ask") ? "ask" : "first", origin: m.origin ?? null }));
  // the lead the owner asks is busy elsewhere: its own conversation's turn is held inside the engine, the room itself is idle
  rmSync(gate);
  expect((await api("POST", `/api/bots/${lead.id}/messages`, { threadId: lead.threadId, text: `Start the draft ${MARK}` })).status).toBe(202);
  await expect.poll(() => seenCount(), { timeout: 60_000 }).toBe(1);
  // the owner's paired-phone request waits for the room
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "__fixture_hold_authority__ queued-ask use the connected app" }, phone)).status).toBe(202);
  // another member's project routine is run now: it waits while the room has the owner's request, so its line never lands ahead of it
  const made = await api("POST", "/api/routines", { botId: helper.id, name: "Nightly", prompt: "__fixture_hold_authority__ ROUTINE_LINE_FIXTURE nightly notes", target: "room-goal", groupId: room.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await api("POST", `/api/routines/${made.body.routine.id}/run`, {})).status).toBe(201);
  await new Promise(resolve => setTimeout(resolve, 3_000));
  const runStatus = async () => ((await api("GET", "/api/routines")).body.runs as any[]).find(run => run.routineId === made.body.routine.id)?.status;
  const waiting = { routineStatus: await runStatus(), lines: userLines().map(line => line.who) };
  // the lead's own turn ends: the owner's request runs and answers the owner
  writeFileSync(gate, "");
  const askAudience = await audienceOf(await tokenFor("__fixture_hold_authority__ queued-ask"));
  // the owner's request ends: the routine posts its line and its own room turn starts; that line is the room's newest user line and the
  // routine request's source, read by the audience check, the session audience and the request lineage
  await api("POST", `/api/groups/${room.id}/interrupt`, {});
  const routineAudience = await audienceOf(await tokenFor("ROUTINE_LINE_FIXTURE nightly notes"));
  const requests = (db(database => database.prepare("SELECT verb, from_kind AS fromKind, origin, not_owner_audience AS notOwner, unattended, payload_text AS text FROM room_requests WHERE group_id=? ORDER BY created_at, rowid").all(room.id)) as any[])
    .map(row => ({ verb: row.verb, fromKind: row.fromKind, origin: row.origin, notOwner: Number(row.notOwner), unattended: Number(row.unattended), routine: String(row.text ?? "").includes("ROUTINE_LINE_FIXTURE") }));
  const observed = { waiting, askAudience, routineAudience, routineLine: userLines().find(line => line.who === "routine")?.origin !== "unproven", requests };
  console.log("ROUTINE-LINE-AUDIENCE-OBSERVED", JSON.stringify(observed));
  expect(observed).toEqual(EXPECTED);
  await api("POST", `/api/groups/${room.id}/interrupt`, {});
}, 180_000);
// 1.0.25 (685e4130ed), observed with this file: the routine waits, the owner's request answers the owner, the routine's own turn is
// unattended and not the owner's audience; its line is never stored as unproven door words.
const EXPECTED = { waiting: { routineStatus: "queued", lines: ["ask"] }, askAudience: "owner", routineAudience: "not-owner", routineLine: true, requests: [
  { verb: "owner_send", fromKind: "owner", origin: "companion", notOwner: 0, unattended: 0, routine: false },
  { verb: "room_turn", fromKind: "owner", origin: "companion", notOwner: 0, unattended: 0, routine: false },
  { verb: "routine", fromKind: "routine", origin: "server", notOwner: 0, unattended: 1, routine: true }] };

// Order 2: the routine's line is posted first and its room turn runs (held inside the engine); the owner's paired-phone request arrives
// while it runs and waits for it. The owner's request still answers the owner, and the routine's own turn and rows are those of 1.0.25.
it("a routine line posted before the owner's phone request, which waits for the routine's turn: the request answers the owner, as in 1.0.25", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    return made;
  };
  const lead = await bot("Second lead fixture"), helper = await bot("Second routine fixture");
  const project = await api("POST", "/api/projects", { clientId: "audience-project-2", purpose: "Routine line first", mode: "bots", members: [lead.id, helper.id], leadBotId: lead.id });
  expect(project.status, JSON.stringify(project.body)).toBe(200);
  const room = project.body.group as { id: string; threadId: string };
  const userLines = () => ((db(database => database.prepare("SELECT text, json FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid").all(room.threadId)) as { text: string | null; json: string | null }[])
    .map(row => ({ ...JSON.parse(row.json || "{}"), text: row.text ?? JSON.parse(row.json || "{}").text }) as { text?: string; origin?: string }))
    .map(m => ({ who: String(m.text).includes("ROUTINE_FIRST_FIXTURE") ? "routine" : String(m.text).includes("second-ask") ? "ask" : "first", origin: m.origin ?? null }));
  // the routine runs first: its line is written and its room turn stays open
  const made = await api("POST", "/api/routines", { botId: helper.id, name: "Early", prompt: "__fixture_hold_authority__ ROUTINE_FIRST_FIXTURE early notes", target: "room-goal", groupId: room.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await api("POST", `/api/routines/${made.body.routine.id}/run`, {})).status).toBe(201);
  const routineToken = await tokenFor("ROUTINE_FIRST_FIXTURE early notes");
  // the owner's paired-phone request arrives while the routine's turn runs
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "__fixture_hold_authority__ second-ask use the connected app" }, phone)).status).toBe(202);
  await new Promise(resolve => setTimeout(resolve, 3_000));
  const waiting = userLines().map(line => line.who);
  const routineAudience = await audienceOf(routineToken);
  // the routine's turn ends by itself: the owner's request runs and answers the owner (a Stop of the room would end the waiting request too,
  // owner-room-queue-busy-1025-api.test.ts "room Stop keeps waiting words unsent across restart")
  writeFileSync(join(fixture.fixtureFinishGateDir, String(JSON.parse(dumped("ROUTINE_FIRST_FIXTURE early notes")!).pid)), "finish");
  const askAudience = await audienceOf(await tokenFor("__fixture_hold_authority__ second-ask"));
  const requests = (db(database => database.prepare("SELECT verb, from_kind AS fromKind, origin, not_owner_audience AS notOwner, unattended, payload_text AS text FROM room_requests WHERE group_id=? ORDER BY created_at, rowid").all(room.id)) as any[])
    .map(row => ({ verb: row.verb, fromKind: row.fromKind, origin: row.origin, notOwner: Number(row.notOwner), unattended: Number(row.unattended), routine: String(row.text ?? "").includes("ROUTINE_FIRST_FIXTURE") }));
  const observed = { waiting, routineAudience, askAudience, routineLine: userLines().find(line => line.who === "routine")?.origin !== "unproven", requests };
  console.log("ROUTINE-LINE-FIRST-OBSERVED", JSON.stringify(observed));
  expect(observed).toEqual(EXPECTED_FIRST);
  await api("POST", `/api/groups/${room.id}/interrupt`, {});
}, 180_000);
// 1.0.25 (685e4130ed), observed with this file: the routine's line is written and its turn is not the owner's audience; the owner's request
// waits unwritten behind it (its rows unattended, as 1.0.25 records a request queued behind a routine turn) and, once run, answers the owner.
const EXPECTED_FIRST = { waiting: ["routine"], routineAudience: "not-owner", askAudience: "owner", routineLine: true, requests: [
  { verb: "routine", fromKind: "routine", origin: "server", notOwner: 0, unattended: 1, routine: true },
  { verb: "owner_send", fromKind: "owner", origin: "companion", notOwner: 0, unattended: 1, routine: false },
  { verb: "room_turn", fromKind: "owner", origin: "companion", notOwner: 0, unattended: 1, routine: false }] };
