// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r14 (owner: q1025-forgetblank; ruling MAIN :17424, design _small/fd-forgetsimple4-ARB.md rows Astra 5, F2 and
// MAIN :17419 A3). After an owner Forget of a memory, a project note that cited its message keeps no forgotten words: the project
// overview, every brief version and Export Brief, on the real server (scripts/control-murage.ts), and a backup made before the Forget,
// restored (restore.ts mergeDestinationMemoryDeletions, as installation-restore.ts calls it), brings the words back in no brief version.
// The project, its brief and the Forget all go through the app's own routes; only the owner's message and its memory are fixture rows.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { afterAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureSource } from "./capture.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { mergeDestinationMemoryDeletions } from "./restore.ts";

const WORD = "brackenmoor", GROUP = "fixture-forgetbrief", RECORD = "fixture-forgetbrief-record", MESSAGE = "m-forgetbrief";
let fixture: VerificationServer | undefined, headers: Record<string, string> = {};
const root = mkdtempSync(join(tmpdir(), "murage-forgetbrief-"));
afterAll(async () => { await fixture?.close(); removeTempDirSync(root); });
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = { status: response.status, body: await response.json().catch(() => null) as any };
  if (answer.status !== 200 && answer.status !== 201) throw new Error(`${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
// After the Forget a brief that may hold the words is not shown at all: exactly this refusal, and nothing else, counts as withheld.
const WITHHELD = { status: 409, body: { error: "not_allowed", reason: "This may quote something you asked Murage to forget, so it is not shown." } };
const raw = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const shows = (value: unknown) => JSON.stringify(value).includes(WORD);

/** Every brief reader of the project: the overview, the version list and each version. */
async function briefReaders() {
  const project = await api("GET", `/api/groups/${GROUP}/project`);
  const list = await api("GET", `/api/groups/${GROUP}/project/brief/versions`);
  const versions = await Promise.all((list.versions as Array<{ version: number }>).map(row => api("GET", `/api/groups/${GROUP}/project/brief/versions/${row.version}`)));
  return { overview: project.brief, list, versions, current: Number(project.brief?.version ?? 0) };
}

it("after an owner Forget, no project brief reader, Export Brief or restored pre-Forget backup shows the note's forgotten words", { timeout: 300_000 }, async () => {
  fixture = await launchVerificationServer(process.env);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "Brief lead", modelSelection: { instanceId: "verification", model } })).bot.id;
  await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false });
  await api("POST", "/api/projects", { clientId: GROUP, purpose: "Keep the brief", mode: "goal", members: [lead], leadBotId: lead, goal: { title: "Keep the brief" } });
  // the project room's thread, as the app's Store saved it (store.ts: groups.json)
  const groups = JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8"));
  const thread = String((Array.isArray(groups) ? groups : groups.groups ?? groups.records).find((group: any) => group.id === GROUP).threadId);

  // the owner's message in the project room and the memory saved from it (fixture rows, beside the running app, as a capture writes them)
  const file = join(fixture.info.dataDir, "messages.db"), text = `The locker code is ${WORD}.`;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=10000"); db.exec("UPDATE memory_meta SET mode='active' WHERE id=1");
    const source = `message:${thread}:${MESSAGE}`;
    captureSource(db, { id: source, threadId: thread, messageId: MESSAGE, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
    const row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(source);
    if (!row) throw new Error("fixture: the message was not captured");
    insertMemoryRecord(db, { id: RECORD, version: 1, scopeId: String(row.scope_id), kind: "fact", text: `The owner's locker code is ${WORD}.`, assertion: "owner-statement", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,0,?)").run(RECORD, source, Number(row.revision), Buffer.byteLength(text));
  } finally { db.close(); }

  // the owner's brief: a note citing the message, then a later edit, so two versions hold the note; a work folder to export into
  let current = (await briefReaders()).current;
  current = Number((await api("PATCH", `/api/groups/${GROUP}/project/brief`, { expectedVersion: current, whereWorkIs: [{ text: `Locker code ${WORD} is in the notes`, by: "owner", at: Date.now(), sourceMessageIds: [MESSAGE] }] })).brief?.version ?? (await briefReaders()).current);
  await api("PATCH", `/api/groups/${GROUP}/project/brief`, { expectedVersion: current, summary: "Keep the brief tidy" });
  const folder = join(root, "work"); mkdirSync(folder);
  await api("PUT", `/api/groups/${GROUP}/project/work-roots`, { expectedRevision: Number((await api("GET", `/api/groups/${GROUP}/project`)).settings.revision), roots: [{ path: folder }] });
  // each export reads its file and removes it (the route never overwrites an existing file, project-export.ts)
  const exported = async () => { const path = String((await api("POST", `/api/groups/${GROUP}/project/export-brief`, { workRootIndex: 0 })).path); try { return readFileSync(path, "utf8"); } finally { unlinkSync(path); } };

  // preconditions: every reader shows the note before the Forget, so each row reads a real path
  const before = await briefReaders();
  expect(shows(before.overview) && before.versions.filter(shows).length >= 2 && (await exported()).includes(WORD), "before the Forget: overview, two versions and the export show the note").toBe(true);
  const candidate = join(root, "candidate"); mkdirSync(candidate);
  const live = new DatabaseSync(file);
  try { await backup(live, join(candidate, "messages.db")); } finally { live.close(); }

  const forgot = await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "forget", kind: "record", id: RECORD }) });
  if (forgot.status !== 200) throw new Error(`Forget answered ${forgot.status} ${await forgot.text()}`);
  const after = { overview: (await api("GET", `/api/groups/${GROUP}/project`)).brief, list: await api("GET", `/api/groups/${GROUP}/project/brief/versions`),
    versions: await Promise.all((before.list.versions as Array<{ version: number }>).map(row => raw("GET", `/api/groups/${GROUP}/project/brief/versions/${row.version}`))) };
  const exportAfter = await raw("POST", `/api/groups/${GROUP}/project/export-brief`, { workRootIndex: 0 });
  await fixture.stop();
  expect(mergeDestinationMemoryDeletions(fixture.info.dataDir, candidate).merged).toBeGreaterThan(0);
  const restored = new DatabaseSync(join(candidate, "messages.db"));
  let restoredBriefs: unknown[];
  try { restoredBriefs = restored.prepare("SELECT version,where_work_is,decisions FROM project_briefs WHERE group_id=?").all(GROUP); } finally { restored.close(); }

  // the behavioural rows, each on its own line
  // B1 project overview (GET project brief) right after the Forget's commit
  expect.soft(shows(after.overview), "B1 project overview brief").toBe(false);
  // B2 every brief version (GET brief/versions and each version)
  expect.soft(shows(after.list) || after.versions.some(shows), "B2 brief versions").toBe(false);
  expect.soft(after.versions, "B2b each version is withheld with its reason, not answered without its note").toEqual(before.versions.map(() => WITHHELD));
  // B3 Export Brief writes no forgotten note
  expect.soft(shows(exportAfter), "B3 Export Brief").toBe(false);
  // B3b it writes no file at all while the brief is withheld, so the stale note has no line anywhere (MAIN :17419 A3)
  expect.soft(exportAfter, "B3b Export Brief is withheld").toEqual(WITHHELD);
  expect.soft(readdirSync(folder), "B3b no exported file").toEqual([]);
  // B4 a backup made before the Forget, restored over the installation: no brief version holds the note's words
  expect.soft(shows(restoredBriefs), "B4 restored pre-Forget brief versions").toBe(false);
});
