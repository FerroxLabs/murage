// SPDX-License-Identifier: AGPL-3.0-or-later
// H97/H100: both routine rows survive a downgrade to released 1.0.25 and the subsequent update.
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

import { removeTempDir } from "./testing/cleanup.ts";

const TREE = fileURLToPath(new URL("../", import.meta.url));
const R25 = "685e4130ed30dbd083ecdd9b7d0dfe34b896a7e2";
const R25_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];
let extracted: string | undefined;
function r25Tree(): string {
  if (process.env.MURAGE_R25_ROOT) return resolve(process.env.MURAGE_R25_ROOT);
  if (existsSync(join(TREE, ".r25", "server", "index.ts"))) return join(TREE, ".r25");
  const dir = extracted = mkdtempSync(join(tmpdir(), "murage-ownerwords-r25-"));
  const archive = spawnSync("git", ["archive", R25, ...R25_PATHS.filter(path =>
    spawnSync("git", ["cat-file", "-e", `${R25}:${path}`], { cwd: TREE }).status === 0)],
  { cwd: TREE, maxBuffer: 1 << 30 });
  if (archive.status !== 0 || spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout }).status !== 0) {
    throw new Error(`setup: provide released 1.0.25 (${R25}) at .r25 or set MURAGE_R25_ROOT`);
  }
  symlinkSync(join(TREE, "node_modules"), join(dir, "node_modules"), "junction");
  return dir;
}
const MARK = "DOWNGRADE_ROUTINE_FIXTURE";
const REDACTED = "«redacted»";
let fixture: VerificationServer | undefined;
let desktop: Record<string, string> = {};
afterAll(async () => { try { await fixture?.close(); } finally { if (extracted) await removeTempDir(extracted); } });

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const response = await fetch(fixture!.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveDesktop() {
  desktop = {};
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}
const db = <T,>(work: (database: DatabaseSync) => T) => { const database = new DatabaseSync(join(fixture!.info.dataDir, "messages.db")); try { return work(database); } finally { database.close(); } };
type Line = { id: string; threadId: string; text?: string; origin?: string; automated?: boolean; routineRunPrompt?: boolean; automation?: { kind?: string; routineId?: string }; role: string; kind: string };
const routineLines = (): Line[] => db(database => (database.prepare("SELECT thread_id AS threadId, json FROM messages WHERE role='user' AND kind='text' ORDER BY at, rowid").all() as { threadId: string; json: string }[])
  .map(row => ({ threadId: row.threadId, ...JSON.parse(row.json) })).filter(line => String(line.text).includes(MARK)));
const roomRequests = (groupId: string) => db(database => (database.prepare("SELECT verb, from_kind AS fromKind, origin FROM room_requests WHERE group_id=? ORDER BY created_at, rowid").all(groupId)) as { verb: string; fromKind: string; origin: string | null }[])
  .map(row => ({ ...row }));
const shape = (line: Line) => ({ origin: line.origin ?? null, automated: line.automated ?? null, routine: line.automation?.kind ?? null });
const idle = async (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, { timeout: 60_000 }).not.toBe(true);
const shownTexts = async (threadIds: string[]) => (await Promise.all(threadIds.map(async threadId => {
  const { status, body } = await api("GET", `/api/threads/${encodeURIComponent(threadId)}/messages?limit=200`);
  expect(status, "the owner can read each routine conversation").toBe(200);
  expect(Array.isArray(body?.messages)).toBe(true);
  return (body.messages as Array<{ text?: string }>).map(message => String(message.text ?? ""));
}))).flat();

const checkFailures = () => readFileSync(fixture!.info.logPath, "utf8").split("\n").filter(line => /CHECK constraint failed/i.test(line)).length;

it("1.0.26 routine lines survive a real 1.0.25 start and the next update", async () => {
  const old = r25Tree();
  fixture = await launchVerificationServer(process.env, undefined, {});
  await proveDesktop();
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };
  const desk = await bot("Desk routine fixture");
  const deskRoutine = await api("POST", "/api/routines", { botId: desk.id, name: "Desk", prompt: `Read the notes ${MARK} desk`, schedule: { type: "once", at: Date.now() + 3_600_000 } });
  expect(deskRoutine.status, JSON.stringify(deskRoutine.body)).toBe(201);
  const deskRun = await api("POST", `/api/routines/${deskRoutine.body.routine.id}/run`, {});
  expect(deskRun.status).toBe(201);
  await expect.poll(() => routineLines().length, { timeout: 60_000 }).toBe(1);
  await idle(desk.id);
  const lead = await bot("Room lead fixture"), helper = await bot("Room routine fixture");
  const project = await api("POST", "/api/projects", { clientId: "downgrade-project", purpose: "Downgrade fixture", mode: "bots", members: [lead.id, helper.id], leadBotId: lead.id });
  expect(project.status, JSON.stringify(project.body)).toBe(200);
  const room = project.body.group as { id: string; threadId: string };
  const roomRoutine = await api("POST", "/api/routines", { botId: helper.id, name: "Room", prompt: `Room notes ${MARK} room`, target: "room-goal", groupId: room.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(roomRoutine.status, JSON.stringify(roomRoutine.body)).toBe(201);
  expect((await api("POST", `/api/routines/${roomRoutine.body.routine.id}/run`, {})).status).toBe(201);
  await expect.poll(() => routineLines().length, { timeout: 60_000 }).toBe(2);
  await expect.poll(() => roomRequests(room.id).some(row => row.verb === "routine"), { timeout: 60_000 }).toBe(true);
  await idle(lead.id); await idle(helper.id);
  const written = routineLines();
  const threads = [...new Set(written.map(line => line.threadId))];
  const deskRunThread = (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === deskRun.body.run.id)?.threadId;
  expect(new Set(threads)).toEqual(new Set([deskRunThread, room.threadId]));
  expect(written.map(shape)).toEqual([
    { origin: null, automated: true, routine: "manual" },
    { origin: null, automated: true, routine: "manual" },
  ]);
  expect(roomRequests(room.id)).toEqual([{ verb: "routine", fromKind: "routine", origin: "server" }]);
  expect(checkFailures()).toBe(0);
  await fixture.stop();
  const step = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"),
    "memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "15"], { cwd: TREE, encoding: "utf8", timeout: 240_000 });
  const failure = /"error":"([A-Z_]+)"/.exec(step.stderr ?? "")?.[1] ?? step.error?.name ?? step.signal;
  expect(step.status, `the recovery command steps the fixture back to the 1.0.25 format (${failure ?? "no error code"})`).toBe(0);
  expect(JSON.parse(step.stdout)).toMatchObject({ ok: true, memoryFormat: { to: 15 } });
  await fixture.restart(old);
  await proveDesktop();
  const shown = await shownTexts(threads);
  const owner = await api("POST", `/api/groups/${room.id}/messages`, { text: "Owner room turn after going back" });
  await expect.poll(() => roomRequests(room.id).length, { timeout: 60_000 }).toBeGreaterThan(1);
  await idle(lead.id);
  expect((await api("POST", `/api/routines/${deskRoutine.body.routine.id}/run`, {})).status).toBe(201);
  await expect.poll(() => routineLines().length, { timeout: 60_000 }).toBe(3);
  await idle(desk.id);
  expect((await api("POST", `/api/routines/${roomRoutine.body.routine.id}/run`, {})).status).toBe(201);
  await expect.poll(() => routineLines().length, { timeout: 60_000 }).toBe(4);
  await expect.poll(() => roomRequests(room.id).filter(row => row.verb === "routine").length, { timeout: 60_000 }).toBe(2);
  await idle(lead.id); await idle(helper.id);
  const on25 = { routineShown: shown.filter(text => text.includes(MARK)).length, redacted: shown.filter(text => text.includes(REDACTED)).length, ownerTurn: owner.status,
    lines: routineLines().map(shape), requests: roomRequests(room.id), checkFailures: checkFailures(),
    // 1.0.25's browser reader (server/index.ts:4528 at 685e4130ed) counts a user line whose origin is absent or the owner's: every routine line,
    // the two written here included, still names its run's site after going back
    counted25: routineLines().map(line => line.origin === undefined || line.origin === "desktop" || line.origin === "companion") };
  expect(on25).toMatchObject({ routineShown: 2, redacted: 0, ownerTurn: 202, checkFailures: 0, counted25: [true, true, true, true],
    lines: [{ origin: null, automated: true }, { origin: null, automated: true }, { origin: null, automated: null }, { origin: null, automated: null }] });
  expect(on25.requests.filter(row => row.verb === "routine")).toEqual([{ verb: "routine", fromKind: "routine", origin: "server" }, { verb: "routine", fromKind: "routine", origin: "server" }]);
  await fixture.restart(TREE);
  await proveDesktop();
  const { namesOwnerInstruction } = await import("./browser-extension-service.ts");
  const { rowOrigin } = await import("./send-store.ts");
  const { messageActorKind } = await import("../shared/message-actor.ts");
  const shownAgain = await shownTexts(threads);
  const lines = routineLines();
  // the reader the browser checks use (index.ts ownerInstruction, browser-extension-setup.ts): the owner's words or a run's own prompt line
  const ownerWords = (line: Line) => namesOwnerInstruction(line as never, (origin: string) => origin === "desktop" || origin === "companion");
  const legacy: Line = { id: "legacy", threadId: desk.threadId, role: "user", kind: "text", text: "a line from before origins" };
  const read = (line: Line) => ({ ownerWords: ownerWords(line), runsAs: rowOrigin({ via: null, origin: line.origin ?? null } as never), actor: messageActorKind(line as never, true) });
  const observed = { routineShown: shownAgain.filter(text => text.includes(MARK)).length, redacted: shownAgain.filter(text => text.includes(REDACTED)).length,
    lines: lines.map(shape), writtenHere: lines.slice(0, 2).map(read), written25: lines.slice(2).map(read), legacy: read(legacy), checkFailures: checkFailures() };
  expect(observed).toMatchObject({ redacted: 0, checkFailures: 0,
    lines: [{ automated: true }, { automated: true }, { origin: null, automated: null }, { origin: null, automated: null }] });
  expect(observed.routineShown).toBe(4);
  // CHECK LIST (b): a line 1.0.25 wrote runs as old data does (unproven, never the owner); as a run's own prompt line it still names its
  // run's site, as a line written here does (arev-pinholdA3 3: a run waiting across the update keeps its website); a plain line names none
  for (const line of [...observed.writtenHere, ...observed.written25]) expect({ ownerWords: line.ownerWords, runsAs: line.runsAs }).toEqual({ ownerWords: true, runsAs: observed.legacy.runsAs });
  expect(observed.legacy).toMatchObject({ ownerWords: false, runsAs: "unproven" });
  expect(observed.written25.map(line => line.actor)).toEqual(["routine", "routine"]);
  expect(lines.slice(0, 2).map(line => line.id)).toEqual(written.map(line => line.id));
}, 300_000);
