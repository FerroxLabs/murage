// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 project update D1 (design r4 5 rule 5, 7.3 steps 1 to 3, 7.5 D1 rows). Owners: boot step + record = q1026-proj-core; the line's buttons =
// q1026-proj-ui; rulings = MAIN. A 1.0.25 project arrives at work_profile 'ask' with no project-updates.json entry and no projectModel key; the legacy
// PATCH {channelProject} route still writes exactly that shape (project-migration.ts migrateChannelProjectGroup), so it is the fixture. Every row then
// enters through a real boot of the server (restart) and the owner's routes; the card rows go through the real Claude permission ask.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { budgetPeriodStart } from "./project-budget-period.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";

let lastSource: string | undefined;
let fixture: VerificationServer, headers: Record<string, string>, botId: string, base: string, modelId: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const setup = async (method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const input = (name: string) => join(fixture.info.dataDir, "p04-input", name);
const updatesFile = () => join(fixture.info.dataDir, "project-updates.json");
const recordText = () => existsSync(updatesFile()) ? readFileSync(updatesFile(), "utf8") : null;
const entries = () => JSON.parse(recordText() ?? "{}");
const settings = async (groupId: string) => (await setup("GET", `/api/groups/${groupId}/project`)).settings;
const lines = async (threadId: string) => ((await setup("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).filter(m => m.murageLine && /new layout/.test(m.text ?? ""));
const model = (groupId: string) => (JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[]).find(g => g.id === groupId)?.projectModel;
const restart = async () => { await fixture.restart(); headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path = await import('node:path');
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p04-input', 'tool.txt');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p04-input', 'input.json');
    // a Fuigo install: the engine whose folder trust POST /api/folder-trust and the trust card record (index.ts engineGates)
    const fs = await import('node:fs');
    const cli = path.join(process.cwd(), 'server/testing/fake-acp-cli.ts'); fs.chmodSync(cli, 0o755);
    fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.fuigo = { driver: 'fuigoAgent', config: { cli, fullAuto: false }, environment: { FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_MCP_READY: '1' } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  mkdirSync(join(fixture.info.dataDir, "p04-input"), { recursive: true });
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "p04-")));
  modelId = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  botId = (await setup("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  await setup("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
}, 60_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

/** One owner message whose turn asks about one tool call; the decision the server recorded for it. */
async function decide(groupId: string, threadId: string, call: Record<string, unknown>, n: number): Promise<string> {
  writeFileSync(input("tool.txt"), "Write"); writeFileSync(input("input.json"), JSON.stringify(call));
  const decisions = async () => (await setup("GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.threadId === threadId);
  const before = new Set((await decisions()).map((r: any) => r.requestId));
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: `__fixture_permission_tool__ p04 ${n}`, threadId });
  if (sent.status > 299) throw new Error(`setup: owner send ${n} refused ${sent.status} ${JSON.stringify(sent.body)}`);
  let row: any;
  const ranUnasked = () => existsSync(String(call.file_path)) && readFileSync(String(call.file_path), "utf8") === call.content;
  await expect.poll(async () => { row = (await decisions()).find((r: any) => !before.has(r.requestId) && (r.decision === "card-shown" || r.decision === "auto-approved")) ?? (ranUnasked() ? { decision: "ran without asking" } : undefined); return Boolean(row); },
    { timeout: 30_000, interval: 100 }).toBe(true);
  if (row.decision === "card-shown") await setup("POST", `/api/bots/${botId}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await setup("GET", "/api/bots")).bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 15_000 }).toBe(false);
  lastSource = row.source; // which approval answered: the Claude driver's in-folder rule logs "own-workspace", the project folder "project-work-roots"
  return row.decision === "card-shown" ? "asks" : "no card";
}
/** A project as 1.0.25 left it: the legacy route, 'ask', its folder set; `roots` listed work folders. */
async function oldProject(name: string, roots: number) {
  const room = (await setup("POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
  await setup("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: name } });
  const folder = join(base, name); mkdirSync(folder);
  await setup("PATCH", `/api/groups/${room.id}`, { cwd: folder });
  for (let i = 0; i < roots; i++) {
    const root = join(base, `${name}-root-${i}`); mkdirSync(root);
    await setup("PUT", `/api/groups/${room.id}/project/work-roots`, { expectedRevision: (await settings(room.id)).revision, roots: [{ path: root, label: "Work folder" }] });
  }
  return { id: room.id as string, threadId: room.threadId as string, folder };
}

it("W-P04-D1: the update switches a 1.0.25 project at Ask once, tells Main once, keeps Keep asking across boots and never re-switches", async () => {
  const plain = await oldProject("Plain", 0);
  // the owner was last in a second thread of the project: the line still goes to Main (ASTRA r11 pass 2), not to the thread the room shows
  const side = (await setup("POST", `/api/groups/${plain.id}/tasks`, { title: "Side" })).task.threadId as string;
  const listed = await oldProject("Listed", 1);
  const restored = await oldProject("Restored", 0);
  const restoredOff = await oldProject("Restored then off", 0); // restored on 1.0.25, then the owner turned asking off there
  // the data folder as 1.0.25 leaves it: both rows at its default 'ask', no project-updates.json, no projectModel key; then the first 1.0.26 boot
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id IN (?,?,?)").run(plain.id, listed.id, restored.id);
  // a restore from a backup leaves one 'restore' activity row per project (restore-fence.ts via project-tables.ts prepareProjectTablesForRestore)
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,detail) VALUES ('p04-restore',?,?,'restore','server','{}')").run(restored.id, Date.now());
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,detail) VALUES ('p04-restore-off',?,?,'restore','server','{}')").run(restoredOff.id, Date.now()); db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel: _model, ...group }) => group), null, 2));
  rmSync(updatesFile(), { force: true });
  await restart();
  const seen: Record<string, unknown> = {};
  seen["first boot: profiles"] = [(await settings(plain.id)).workProfile, (await settings(listed.id)).workProfile];
  seen["first boot: line on the side thread"] = (await lines(side)).length;
  seen["first boot: lines on Main"] = [(await lines(plain.threadId)).length, (await lines(listed.threadId)).map(m => /1 other folder/.test(m.text))];
  seen["first boot: entries"] = [entries()[plain.id]?.keepAsking, entries()[listed.id]?.keepAsking, model(plain.id), model(listed.id)];
  seen["restored: profile, entry"] = [(await settings(restored.id)).workProfile, entries()[restored.id]?.keepAsking];
  seen["switched: write in folder"] = await decide(plain.id, side, { file_path: join(plain.folder, "a.md"), content: "a" }, 1);
  // the entry is written before the row: when the record cannot be written, Keep asking changes nothing
  const saved = recordText(); rmSync(updatesFile(), { force: true }); mkdirSync(updatesFile());
  const refused = await api("PATCH", `/api/groups/${plain.id}/project/work-profile`, { expectedRevision: (await settings(plain.id)).revision, workProfile: "ask" });
  seen["record not writable: Keep asking"] = [refused.status, (await settings(plain.id)).workProfile];
  rmSync(updatesFile(), { recursive: true }); if (saved !== null) writeFileSync(updatesFile(), saved);
  // Keep asking = the Advanced switch on: the entry first, then the row
  await setup("PATCH", `/api/groups/${plain.id}/project/work-profile`, { expectedRevision: (await settings(plain.id)).revision, workProfile: "ask" });
  seen["Keep asking: entry, profile"] = [entries()[plain.id]?.keepAsking, (await settings(plain.id)).workProfile];
  seen["Keep asking: write in folder"] = await decide(plain.id, side, { file_path: join(plain.folder, "b.md"), content: "b" }, 2);
  // a second boot changes nothing: no switch, no second line, the record byte-equal
  const record = recordText();
  await restart();
  seen["second boot"] = [(await settings(plain.id)).workProfile, (await lines(plain.threadId)).length, record !== null && recordText() === record];
  // killed between Keep asking's entry and its transaction: the entry says keep asking while the row does not; boot repair writes 'ask'
  await setup("PATCH", `/api/groups/${plain.id}/project/work-profile`, { expectedRevision: (await settings(plain.id)).revision, workProfile: "auto-in-roots" });
  seen["Off: entry"] = entries()[plain.id]?.keepAsking;
  writeFileSync(updatesFile(), JSON.stringify({ ...entries(), [plain.id]: { ...entries()[plain.id], keepAsking: true } }));
  await restart();
  seen["boot repair: profile"] = (await settings(plain.id)).workProfile;
  // the owner deletes a project: its entry (there since the first boot) goes at the next boot
  seen["before delete: entry"] = Object.hasOwn(entries(), listed.id);
  await setup("DELETE", `/api/groups/${listed.id}`);
  await restart();
  seen["deleted: entry"] = Object.hasOwn(entries(), listed.id);
  // project-updates.json deleted by hand on an updated project (projectModel is there): not switched again, no second line
  rmSync(updatesFile(), { force: true });
  await restart();
  seen["record lost: profile, lines"] = [(await settings(plain.id)).workProfile, (await lines(plain.threadId)).length];
  seen["restored then off: profile after every boot"] = (await settings(restoredOff.id)).workProfile;
  // a damaged record never stops the app from starting, and nothing is switched on that start
  writeFileSync(updatesFile(), "{");
  seen["damaged record: boots"] = await restart().then(() => true, () => false);
  seen["damaged record: profile"] = seen["damaged record: boots"] ? (await settings(plain.id)).workProfile : null;
  expect(seen).toEqual({
    "first boot: profiles": ["auto-in-roots", "ask"],
    "first boot: lines on Main": [1, [true]],
    "first boot: line on the side thread": 0,
    "first boot: entries": [false, false, 2, 2],
    "switched: write in folder": "no card",
    "Keep asking: entry, profile": [true, "ask"],
    "Keep asking: write in folder": "asks",
    "second boot": ["ask", 1, true],
    "Off: entry": false,
    "boot repair: profile": "ask",
    "record lost: profile, lines": ["ask", 1],
    "record not writable: Keep asking": [500, "auto-in-roots"],
    "restored then off: profile after every boot": "auto-in-roots",
    "damaged record: boots": true,
    "damaged record: profile": "ask",
    "restored: profile, entry": ["ask", true],
    "before delete: entry": true,
    "deleted: entry": false,
  });
}, 300_000);

// MAIN-RULING :20813 on :20757: 1.0.25 never wrote group.folderId (only 1.0.26 patchGroup does), so the fixture strips it from groups.json; the
// approval also needs the folder's desktop trust (index.ts projectWorkApproval), so the untrusted row's record is removed from folder-trust.json.
// 1.0.26 -> 1.0.25 -> 1.0.26: 1.0.25 keeps folderId (86ed1c00b7 persisted-state.ts:69-81 reads whole records, store.ts:2594 writes every field but
// busyBotId/turnStartedAt, its patchGroup :2895 never touches folderId), and a cwd changed on 1.0.25 leaves the old pin, which then asks.
it("W-P04-PIN: on 1.0.25 data the update pins a desktop-trusted project folder once; an untrusted one gets the short line and a pin at a later desktop Trust; a swapped one keeps its old pin (its asks are proven by the EFFECT witness below)", async () => {
  const trusted = await oldProject("Pin trusted", 0);
  const untrusted = await oldProject("Pin untrusted", 0);
  const swapped = await oldProject("Pin swapped", 0);
  // the file asks come from a second thread of each project. Its Claude turn runs in the project folder, so the driver's in-folder rule
  // (drivers/claude.ts claudeInProjectAllow, source own-workspace) answers them on dc9c760841 too; the source is recorded so no row claims the pin
  const side = async (groupId: string) => (await setup("POST", `/api/groups/${groupId}/tasks`, { title: "Side" })).task.threadId as string;
  const sides = { trusted: await side(trusted.id), untrusted: await side(untrusted.id), swapped: await side(swapped.id) };
  const picker = (await setup("POST", "/api/bots", { name: "Picker", modelSelection: { instanceId: "verification", model: modelId } })).bot.id as string;
  const decided = async (groupId: string, threadId: string, call: Record<string, unknown>, n: number) => `${await decide(groupId, threadId, call, n)}${lastSource ? ` (${lastSource})` : ""}`;
  const groups = join(fixture.info.dataDir, "groups.json"), trustFile = join(fixture.info.dataDir, "folder-trust.json");
  const pin = (groupId: string) => (JSON.parse(readFileSync(groups, "utf8")) as any[]).find(g => g.id === groupId)?.folderId as string | undefined;
  const line = async (threadId: string) => (await lines(threadId)).map(m => m.text);
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id IN (?,?,?)").run(trusted.id, untrusted.id, swapped.id); db.close();
  const mine = new Set([trusted.id, untrusted.id, swapped.id]);
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ folderId: _pin, projectModel, ...group }) => mine.has(group.id) ? group : { ...group, ...(projectModel === undefined ? {} : { projectModel }) }), null, 2));
  const trust = JSON.parse(readFileSync(trustFile, "utf8"));
  if (!trust.folders[trusted.folder] || !trust.folders[untrusted.folder]) throw new Error("setup: the desktop pick did not trust the project folders");
  delete trust.folders[untrusted.folder]; writeFileSync(trustFile, JSON.stringify(trust, null, 2));
  rmSync(updatesFile(), { force: true });
  await restart();
  const seen: Record<string, unknown> = {};
  const full = "This project now uses the new layout. Your old board is listed under Threads, your files are in one folder, and the bots now work in the project folder without asking.";
  const short = "This project now uses the new layout. Your old board is listed under Threads and your files are in one folder.";
  seen["trusted: pinned, line, write in folder"] = [Boolean(pin(trusted.id)), await line(trusted.threadId), await decided(trusted.id, sides.trusted, { file_path: join(trusted.folder, "a.md"), content: "a" }, 11)];
  seen["untrusted: pinned, line, write in folder"] = [Boolean(pin(untrusted.id)), await line(untrusted.threadId), await decided(untrusted.id, sides.untrusted, { file_path: join(untrusted.folder, "a.md"), content: "a" }, 12)];
  // the owner trusts the folder later on the desktop (a desktop pick writes folder trust, index.ts rememberPickedFolder), not through Saves here
  await setup("PATCH", `/api/bots/${picker}`, { cwd: untrusted.folder });
  seen["untrusted, then desktop Trust: pinned, write in folder"] = [Boolean(pin(untrusted.id)), await decided(untrusted.id, sides.untrusted, { file_path: join(untrusted.folder, "b.md"), content: "b" }, 13)];
  // a folder swapped in at the same path after the pin: the next start pins nothing new, and neither does a desktop pick of that path
  const pinned = pin(swapped.id);
  await fixture.stop();
  renameSync(swapped.folder, `${swapped.folder}-moved`); mkdirSync(swapped.folder);
  await restart();
  seen["swapped, second start: same pin, write in folder"] = [pinned !== undefined && pin(swapped.id) === pinned, await decided(swapped.id, sides.swapped, { file_path: join(swapped.folder, "a.md"), content: "a" }, 14)];
  await setup("PATCH", `/api/bots/${picker}`, { cwd: swapped.folder });
  seen["swapped, desktop pick: same pin, write in folder"] = [pin(swapped.id) === pinned, await decided(swapped.id, sides.swapped, { file_path: join(swapped.folder, "b.md"), content: "b" }, 15)];
  expect(seen).toEqual({
    "trusted: pinned, line, write in folder": [true, [full], "no card (own-workspace)"],
    "untrusted: pinned, line, write in folder": [false, [short], "no card (own-workspace)"],
    "untrusted, then desktop Trust: pinned, write in folder": [true, "no card (own-workspace)"],
    "swapped, second start: same pin, write in folder": [true, "no card (own-workspace)"],
    "swapped, desktop pick: same pin, write in folder": [true, "no card (own-workspace)"],
  });
}, 300_000);

// ASTRA r14 pre-check H1 / FABLE :20876: the pin's approval effect. A project that lists a source folder runs its turn outside the project folder,
// so the Claude driver's in-folder rule (drivers/claude.ts claudeInProjectAllow) does not answer and the ask reaches the project-folder approval
// (index.ts projectWorkApproval), which needs folder trust 'trust' AND the pin (project-work-profile.ts projectFolderRoot). Sources are added after
// the update's boot, because a project that lists one at the update is offered the switch, not switched. Pin sites 3 (card Trust) and 4 (POST) too.
it("W-P04-PIN-EFFECT: on 1.0.25 data a pinned trusted folder never asks; an unpinned or swapped one asks; a desktop Trust in Settings or on the card pins it", async () => {
  const trusted = await oldProject("Effect trusted", 0), untrusted = await oldProject("Effect untrusted", 0);
  const swapped = await oldProject("Effect swapped", 0), posted = await oldProject("Effect posted", 0), carded = await oldProject("Effect carded", 0);
  const unsaved = await oldProject("Effect unsaved", 0);
  const mine = [trusted, untrusted, swapped, posted, carded, unsaved];
  const groups = join(fixture.info.dataDir, "groups.json"), trustFile = join(fixture.info.dataDir, "folder-trust.json");
  const pin = (groupId: string) => (JSON.parse(readFileSync(groups, "utf8")) as any[]).find(g => g.id === groupId)?.folderId as string | undefined;
  // a Fuigo conversation working in the posted project's folder: Settings trusts the folder that conversation runs in (POST needs bot + thread)
  const fuigo = (await setup("POST", "/api/bots", { name: "Fuigo member", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } })).bot as { id: string; threadId: string };
  await setup("PATCH", `/api/bots/${fuigo.id}`, { cwd: posted.folder, computer: "off", browser: false, composio: false, autoReview: "off" });
  // and one whose routine works in the carded project's folder: a run by hand at Ask raises the trust card for a folder with instructions
  const runner = (await setup("POST", "/api/bots", { name: "Fuigo runner", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } })).bot as { id: string; threadId: string };
  await setup("PATCH", `/api/bots/${runner.id}`, { cwd: carded.folder, computer: "off", browser: false, composio: false, autoReview: "off" });
  writeFileSync(join(carded.folder, "AGENTS.md"), "# Effect carded\n");
  const keeper = (await setup("POST", "/api/bots", { name: "Fuigo keeper", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } })).bot as { id: string; threadId: string };
  await setup("PATCH", `/api/bots/${keeper.id}`, { cwd: unsaved.folder, computer: "off", browser: false, composio: false, autoReview: "off" });
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  for (const p of mine) db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id=?").run(p.id); db.close();
  const ids = new Set(mine.map(p => p.id));
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ folderId: _pin, projectModel, ...group }) => ids.has(group.id) ? group : { ...group, ...(projectModel === undefined ? {} : { projectModel }) }), null, 2));
  const trust = JSON.parse(readFileSync(trustFile, "utf8"));
  if (mine.some(p => !trust.folders[p.folder])) throw new Error("setup: the desktop pick did not trust the project folders");
  delete trust.folders[untrusted.folder]; delete trust.folders[posted.folder]; delete trust.folders[carded.folder]; delete trust.folders[unsaved.folder]; writeFileSync(trustFile, JSON.stringify(trust, null, 2));
  rmSync(updatesFile(), { force: true });
  await restart();
  for (const p of mine) {
    const source = join(base, `${p.id}-source`); mkdirSync(source);
    await setup("PUT", `/api/groups/${p.id}/project/work-roots`, { expectedRevision: (await settings(p.id)).revision, roots: [{ path: source, label: "Source" }] });
  }
  const write = async (p: typeof trusted, n: number) => { const said = await decide(p.id, p.threadId, { file_path: join(p.folder, `w${n}.md`), content: `w${n}` }, n); return said === "asks" ? said : `${said} (${lastSource})`; };
  const seen: Record<string, unknown> = {};
  seen["update: profiles"] = await Promise.all(mine.map(async p => (await settings(p.id)).workProfile));
  seen["trusted: pinned, write in folder"] = [Boolean(pin(trusted.id)), await write(trusted, 21)];
  seen["untrusted: pinned, write in folder"] = [Boolean(pin(untrusted.id)), await write(untrusted, 22)];
  seen["swapped, before the swap: write in folder"] = await write(swapped, 23);
  const pinned = pin(swapped.id);
  await fixture.stop();
  renameSync(swapped.folder, `${swapped.folder}-moved`); mkdirSync(swapped.folder);
  await restart();
  seen["swapped, after the swap: same pin, write in folder"] = [pinned !== undefined && pin(swapped.id) === pinned, await write(swapped, 24)];
  seen["posted, before Trust: write in folder"] = await write(posted, 25);
  const answer = await api("POST", "/api/folder-trust", { bot: fuigo.id, thread: fuigo.threadId });
  seen["posted, Trust in Settings: status, pinned, write in folder"] = [answer.status, Boolean(pin(posted.id)), await write(posted, 26)];
  // pin site 3: the Trust answer on a folder-trust card (index.ts rememberFolderTrustAnswer), from a routine run by hand at Ask
  seen["carded, before Trust: write in folder"] = await write(carded, 27);
  const routine = (await setup("POST", "/api/routines", { name: "Effect carded", prompt: "go", botId: runner.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" })).routine;
  const run = (await setup("POST", `/api/routines/${routine.id}/run`)).run;
  let runThread = "", card: any; const messagesDb = join(fixture.info.dataDir, "messages.db");
  await expect.poll(async () => {
    runThread ||= ((await setup("GET", "/api/routines")).runs ?? []).find((r: any) => r.id === run.id)?.threadId ?? "";
    // the card as the desktop shows it (opaque handles), read back to its request through the shared display fixture
    card = runThread ? (fixtureDisplayedResponse(messagesDb, await setup("GET", `/api/threads/${runThread}/messages?limit=200`)).messages as any[]).find(m => m.card?.folderTrust && !m.card.answered) : undefined;
    return Boolean(card);
  }, { timeout: 30_000, interval: 200 }).toBe(true);
  const respond = `/api/threads/${runThread}/respond`;
  const trusted3 = await api("POST", respond, fixtureDisplayRequest(messagesDb, respond, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] }));
  seen["carded, Trust on the card: status, pinned, write in folder"] = [trusted3.status, Boolean(pin(carded.id)), await write(carded, 28)];
  // ASTRA r15 pre-check: a Trust whose pin cannot be saved (groups.json is not writable for that moment) answers, and the folder keeps asking
  const kept = readFileSync(groups, "utf8"); rmSync(groups); mkdirSync(groups);
  const unsavedAnswer = await api("POST", "/api/folder-trust", { bot: keeper.id, thread: keeper.threadId });
  rmSync(groups, { recursive: true }); writeFileSync(groups, kept);
  seen["unsaved, Trust whose pin cannot be saved: status, write in folder"] = [unsavedAnswer.status, await write(unsaved, 29)];
  expect(seen).toEqual({
    "update: profiles": ["auto-in-roots", "auto-in-roots", "auto-in-roots", "auto-in-roots", "auto-in-roots", "auto-in-roots"],
    "unsaved, Trust whose pin cannot be saved: status, write in folder": [200, "asks"],
    "carded, before Trust: write in folder": "asks",
    "carded, Trust on the card: status, pinned, write in folder": [200, true, "no card (project-work-roots)"],
    "trusted: pinned, write in folder": [true, "no card (project-work-roots)"],
    "untrusted: pinned, write in folder": [false, "asks"],
    "swapped, before the swap: write in folder": "no card (project-work-roots)",
    "swapped, after the swap: same pin, write in folder": [true, "asks"],
    "posted, before Trust: write in folder": "asks",
    "posted, Trust in Settings: status, pinned, write in folder": [200, true, "no card (project-work-roots)"],
  });
}, 300_000);

// MAIN-RULING :20993 on :20960 (A): the in-folder rule (Rule 63, drivers/claude.ts claudeInProjectAllow) stays; it is not the project grant, so a
// Claude side thread in an unpinned 1.0.25 folder writes with no card there, and "Ask before every change" still binds on that path. Guard rows only.
it("W-P04-GUARD: on an unpinned 1.0.25 folder a Claude side-thread write is the in-folder rule's (own-workspace); Ask before every change still asks", async () => {
  const guarded = await oldProject("Guard unpinned", 0);
  const side = (await setup("POST", `/api/groups/${guarded.id}/tasks`, { title: "Side" })).task.threadId as string;
  const groups = join(fixture.info.dataDir, "groups.json");
  await fixture.stop();
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ folderId, ...group }) => group.id === guarded.id ? group : { ...group, ...(folderId === undefined ? {} : { folderId }) }), null, 2));
  // never trusted on the desktop, so the update pins nothing (MAIN-RULING :20813 (3))
  const trustFile = join(fixture.info.dataDir, "folder-trust.json"), trust = JSON.parse(readFileSync(trustFile, "utf8"));
  delete trust.folders[guarded.folder]; writeFileSync(trustFile, JSON.stringify(trust, null, 2));
  await restart();
  const pinned = (JSON.parse(readFileSync(groups, "utf8")) as any[]).find(g => g.id === guarded.id)?.folderId;
  if ((await settings(guarded.id)).workProfile !== "auto-in-roots") await setup("PATCH", `/api/groups/${guarded.id}/project/work-profile`, { expectedRevision: (await settings(guarded.id)).revision, workProfile: "auto-in-roots" });
  const off = await decide(guarded.id, side, { file_path: join(guarded.folder, "g1.md"), content: "g1" }, 41);
  expect([pinned === undefined, `${off} (${lastSource})`]).toEqual([true, "no card (own-workspace)"]);
  await setup("PATCH", `/api/groups/${guarded.id}/project/work-profile`, { expectedRevision: (await settings(guarded.id)).revision, workProfile: "ask" });
  const on = await decide(guarded.id, side, { file_path: join(guarded.folder, "g2.md"), content: "g2" }, 42);
  expect(on).toBe("asks");
}, 300_000);

// ASTRA :21050 on b6fd2441fb: every desktop folder pick (index.ts rememberPickedFolder callers, SITES.md) of a 1.0.25 project's folder pins it.
// One row per route that sets a bot or thread folder; the group routes and the team import set cwd through store.ts patchGroup, which pins itself.
it("W-P04-PICK-SITES: a desktop pick of an unpinned 1.0.25 project folder pins it, through each bot and thread folder route", async () => {
  const rows = ["PATCH /api/bots/:id", "POST /api/bots/:id/tasks", "PATCH /api/bots/:id/tasks/:threadId"] as const;
  const p: Record<string, { id: string; folder: string }> = {};
  for (const [i, row] of rows.entries()) p[row] = await oldProject(`Pick site ${i}`, 0);
  const picker = (await setup("POST", "/api/bots", { name: "Picker sites", modelSelection: { instanceId: "verification", model: modelId } })).bot as { id: string };
  const thread = (await setup("POST", `/api/bots/${picker.id}/tasks`, { title: "Later pick" })).task.threadId as string;
  await fixture.stop();
  const groups = join(fixture.info.dataDir, "groups.json"), mine = new Set(rows.map(r => p[r]!.id));
  // as 1.0.25 left them: no folderId, no projectModel; nothing is trusted, so the update's boot pins nothing
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ folderId: _pin, projectModel: _model, ...group }) => mine.has(group.id) ? group : { ...group, ...(_pin ? { folderId: _pin } : {}), ...(_model ? { projectModel: _model } : {}) })));
  // the group route's own pick trusted each folder (index.ts rememberPickedFolder); 1.0.25 data whose folder the owner never trusted has no entry
  const trustFile = join(fixture.info.dataDir, "folder-trust.json"), trust = JSON.parse(readFileSync(trustFile, "utf8"));
  for (const row of rows) { if (!trust.folders[p[row]!.folder]) throw new Error(`setup: no trust entry for ${row}`); delete trust.folders[p[row]!.folder]; }
  writeFileSync(trustFile, JSON.stringify(trust, null, 2));
  await restart();
  const pin = (groupId: string) => Boolean((JSON.parse(readFileSync(groups, "utf8")) as any[]).find(g => g.id === groupId)?.folderId);
  const before = Object.fromEntries(rows.map(r => [r, pin(p[r]!.id)]));
  await setup("PATCH", `/api/bots/${picker.id}`, { cwd: p[rows[0]]!.folder });
  await setup("POST", `/api/bots/${picker.id}/tasks`, { title: "Picked", cwd: p[rows[1]]!.folder });
  await setup("PATCH", `/api/bots/${picker.id}/tasks/${thread}`, { cwd: p[rows[2]]!.folder });
  expect(rows.map(r => [r, before[r], pin(p[r]!.id)])).toEqual(rows.map(r => [r, false, true]));
}, 120_000);

it("W-P04-LIMIT: on 1.0.25 data the one update line names a limit the project already has, with the minutes used in its period; a project not switched still gets that line once", async () => {
  const limited = await oldProject("Limited", 0);
  const limitedOn = await oldProject("Limited not at Ask", 0);
  const free = await oldProject("No limit", 0);
  // the data folder as 1.0.25 leaves it: a week limit of 120 min whose stored period start is two weeks old (the app was closed since),
  // 50 min of work in this week and 30 min in an earlier one
  await fixture.stop();
  const now = Date.now(), week = budgetPeriodStart("week", "UTC", now), start = week - 14 * 86_400_000;
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id IN (?,?)").run(limited.id, free.id);
  db.prepare("UPDATE project_settings SET work_profile='auto-in-roots' WHERE group_id=?").run(limitedOn.id);
  for (const [i, group] of [limited, limitedOn].entries()) {
    db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,created_at) VALUES (?,?,NULL,'week','UTC',?,120,300000000,?)").run(`p04-budget-${i}`, group.id, start, start - 86_400_000);
    const use = db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,'claude',0,'none',?,1,?)");
    use.run(`turn:p04-${i}-now`, group.id, botId, group.threadId, 50 * 60_000 + 20_000, Math.min(week + 1000, now));
    use.run(`turn:p04-${i}-old`, group.id, botId, group.threadId, 30 * 60_000, week - 3 * 86_400_000);
  }
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  const old = new Set([limited.id, limitedOn.id, free.id]);
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => old.has(group.id) ? group : { projectModel, ...group }), null, 2));
  await restart();
  const limitLine = async (threadId: string) => (await lines(threadId)).map(m => (String(m.text).match(/ This project has a limit of .*$/) ?? ["none"])[0]);
  const seen: Record<string, unknown> = {};
  seen["first boot"] = [await limitLine(limited.threadId), await limitLine(limitedOn.threadId), await limitLine(free.threadId)];
  seen["profiles"] = [(await settings(limited.id)).workProfile, (await settings(limitedOn.id)).workProfile];
  await restart();
  seen["second boot"] = [(await lines(limited.threadId)).length, (await lines(limitedOn.threadId)).length, (await lines(free.threadId)).length];
  expect(seen).toEqual({
    "first boot": [[" This project has a limit of 120 min (50 used)."], [" This project has a limit of 120 min (50 used)."], ["none"]],
    "profiles": ["auto-in-roots", "auto-in-roots"],
    "second boot": [1, 1, 1],
  });
}, 300_000);

it("W-P04-MISSED: on 1.0.25 data a routine whose card run is still queued is cancelled by the update and its thread says the run was missed, once", async () => {
  const project = await oldProject("Routine due", 0);
  // ASTRA r23 pass 2: a routine bound to a thread the owner later deletes
  const doomed = (await setup("POST", `/api/groups/${project.id}/tasks`, { title: "Weekly digest" })).task.threadId as string;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  const insert = db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at)
    VALUES (?,?,?,?,?,?,?,'server',?,?,'owner',0,1,?,?,?)`);
  // 6.7 state ii, as 1.0.25 leaves it: the routine request made its card and is done, its assign child is the queued thing
  insert.run("mr-routine", "mr-routine", null, project.id, "routine", "routine", botId, project.threadId, project.threadId, "routine:mr-run", "done", at);
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('mr-activity',?,?,'routine_run','server','mr-routine',?)").run(project.id, at, JSON.stringify({ runId: "mr-run", threadId: project.threadId, routineId: "mr-routine-id", routineName: "Morning digest" }));
  insert.run("mr-child", "mr-routine", "mr-routine", project.id, "assign", "bot", botId, project.threadId, null, "mr-child-key", "queued", at);
  // a card run with no routine behind it: cancelled too, no line
  insert.run("mr-plain", "mr-plain", null, project.id, "assign", "bot", botId, project.threadId, null, "mr-plain-key", "queued", at);
  // ASTRA r23: a start that stopped after the cancel committed and before the line was written (the child is cancelled by the update, no line)
  insert.run("mr-routine2", "mr-routine2", null, project.id, "routine", "routine", botId, project.threadId, project.threadId, "routine:mr-run2", "done", at);
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('mr-activity2',?,?,'routine_run','server','mr-routine2',?)").run(project.id, at, JSON.stringify({ runId: "mr-run2", threadId: project.threadId, routineId: "mr-routine-id2", routineName: "Evening digest" }));
  insert.run("mr-crashed", "mr-routine2", "mr-routine2", project.id, "assign", "bot", botId, project.threadId, null, "mr-crashed-key", "cancelled", at);
  db.prepare("UPDATE room_requests SET outcome_note='project-update-1026',finished_at=? WHERE id='mr-crashed'").run(at);
  // OPUS r23: a routine_run row that is not an object (valid JSON, so the table takes it) never stops the start; the line names no routine
  insert.run("mr-routine3", "mr-routine3", null, project.id, "routine", "routine", botId, project.threadId, project.threadId, "routine:mr-run3", "done", at);
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('mr-activity3',?,?,'routine_run','server','mr-routine3','null')").run(project.id, at);
  insert.run("mr-damaged", "mr-routine3", "mr-routine3", project.id, "assign", "bot", botId, project.threadId, null, "mr-damaged-key", "queued", at);
  insert.run("mr-routine4", "mr-routine4", null, project.id, "routine", "routine", botId, doomed, doomed, "routine:mr-run4", "done", at);
  insert.run("mr-gone", "mr-routine4", "mr-routine4", project.id, "assign", "bot", botId, doomed, null, "mr-gone-key", "queued", at);
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === project.id ? group : { projectModel, ...group }), null, 2));
  const missed = async () => ((await setup("GET", `/api/threads/${project.threadId}/messages?limit=200`)).messages as any[]).filter(m => m.murageLine && /was due during the update/.test(m.text ?? "")).map(m => m.text);
  const states = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("SELECT id,state,outcome_note FROM room_requests WHERE id LIKE 'mr-%' ORDER BY id").all() as any[]).map(r => `${r.id} ${r.state} ${r.outcome_note ?? ""}`.trim()); } finally { ro.close(); } };
  const start = () => restart().then(() => "started", () => "refused");
  const seen: Record<string, unknown> = { start: await start() };
  if (seen.start === "started") {
    seen["first start"] = (await missed()).sort(); seen.states = states();
    seen["next start"] = [await start(), ...(await missed()).sort()];
    const line = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return Boolean(ro.prepare("SELECT 1 FROM messages WHERE thread_id=? AND id='routine-missed-update-mr-gone'").get(doomed)); } finally { ro.close(); } };
    const before = line();
    let gone = await api("DELETE", `/api/groups/${project.id}/tasks/${doomed}`);
    await expect.poll(async () => gone.status === 409 ? (gone = await api("DELETE", `/api/groups/${project.id}/tasks/${doomed}`)).status : gone.status, { timeout: 30_000 }).not.toBe(409);
    seen["deleted thread"] = [before, gone.status, await start(), line()];
  }
  expect(seen).toEqual({
    start: "started",
    "first start": ["A routine was due during the update and did not run.", "Evening digest was due during the update and did not run.", "Morning digest was due during the update and did not run."],
    states: ["mr-child cancelled project-update-1026", "mr-crashed cancelled project-update-1026", "mr-damaged cancelled project-update-1026", "mr-gone cancelled project-update-1026", "mr-plain cancelled project-update-1026", "mr-routine done", "mr-routine2 done", "mr-routine3 done", "mr-routine4 done"],
    "next start": ["started", "A routine was due during the update and did not run.", "Evening digest was due during the update and did not run.", "Morning digest was due during the update and did not run."],
    "deleted thread": [true, 200, "started", false],
  });
}, 300_000);

it("W-P04-STEP0: on 1.0.25 data the update cancels queued card runs and reviews with one code and pauses an unfinished goal, on every update; a goal waiting for sign-off stays signable; a queued routine and the owner's send are not touched", async () => {
  const drained = await oldProject("Drained", 0); const planned = await oldProject("Planned", 0); const signing = await oldProject("Signing", 0);
  // the data folder as 1.0.25 leaves it: card work still queued under a working goal, a routine due, an owner send waiting; no projectModel key
  const queue = (db: DatabaseSync, id: string, groupId: string, threadId: string, verb: string, fromKind: string) => db.prepare(`INSERT INTO room_requests (id,root_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at)
    VALUES (?,?,?,?,?,?,?,'server',?,'owner',0,?,?,'queued',?)`).run(id, id, groupId, verb, fromKind, fromKind === "bot" ? botId : null, botId, threadId, fromKind === "owner" ? 0 : 1, `p04-step0:${id}`, Date.now() - 60_000);
  const goal = (db: DatabaseSync, id: string, groupId: string, state: string) => db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES (?,?,'Ship',?,1,?,'[]')").run(id, groupId, state, Date.now() - 60_000);
  // a card the owner started whose run 1.0.25 queued but never dispatched (its request carries the next generation)
  const todo = (await setup("POST", `/api/groups/${drained.id}/board/cards`, { clientId: "s0-todo-card", title: "Queued card", description: "never dispatched", assigneeBotId: botId, writes: false })).card;
  // and a card in review whose review 1.0.25 queued
  const reviewed = (await setup("POST", `/api/groups/${drained.id}/board/cards`, { clientId: "s0-review-card", title: "Reviewed card", description: "in review", assigneeBotId: botId, writes: false })).card;
  const oldShape = () => { const groups = join(fixture.info.dataDir, "groups.json"); writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === drained.id || group.id === planned.id || group.id === signing.id ? group : { projectModel, ...group }), null, 2)); };
  await fixture.stop();
  let db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  queue(db, "s0-assign", drained.id, drained.threadId, "assign", "bot");
  queue(db, "s0-review", drained.id, drained.threadId, "review", "bot");
  queue(db, "s0-routine", drained.id, drained.threadId, "routine", "routine");
  queue(db, "s0-owner", drained.id, drained.threadId, "owner_send", "owner");
  goal(db, "s0-goal", drained.id, "working"); goal(db, "s0-plan", planned.id, "awaiting_plan_ok"); goal(db, "s0-done", drained.id, "done");
  // FABLE :22181: a goal 1.0.25 left waiting for sign-off queues no card work (design r4 :303 item 4 pauses a goal still working)
  goal(db, "s0-sign", signing.id, "awaiting_signoff");
  for (const id of [drained.id, signing.id]) db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(botId, id); // a goal runs under a lead
  queue(db, "s0-todo", drained.id, drained.threadId, "assign", "bot");
  db.prepare("UPDATE room_requests SET work_item_id=?,card_generation=?,attempt=?,admission_key=? WHERE id='s0-todo'").run(todo.id, todo.generation + 1, todo.attempt, `assign:card:${todo.id}:${todo.attempt}:${todo.generation + 1}`);
  queue(db, "s0-rcard", drained.id, drained.threadId, "review", "bot");
  db.prepare("UPDATE room_requests SET work_item_id=?,card_generation=1 WHERE id='s0-rcard'").run(reviewed.id);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='s0-rcard' WHERE id=?").run(reviewed.id);
  db.close(); oldShape();
  await restart();
  const read = () => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const requests = Object.fromEntries((ro.prepare("SELECT id,state,outcome_note FROM room_requests WHERE id LIKE 's0-%' ORDER BY id").all() as any[]).map(r => [r.id, r.outcome_note === "project-update-1026" ? `${r.state} by the update` : "not by the update"]));
      const goals = Object.fromEntries((ro.prepare("SELECT id,state,state_reason FROM project_goals WHERE id LIKE 's0-%' ORDER BY id").all() as any[]).map(g => [g.id, `${g.state}${g.state_reason ? `: ${g.state_reason}` : ""}`]));
      return { requests, goals };
    } finally { ro.close(); }
  };
  const seen: Record<string, unknown> = { "first update": read() };
  // the owner signs it off on 1.0.26 through the goal route
  const sign = (() => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return ro.prepare("SELECT revision FROM project_goals WHERE id='s0-sign'").get() as { revision: number }; } finally { ro.close(); } })();
  const signed = await api("PATCH", `/api/groups/${signing.id}/project/goals/s0-sign`, { expectedRevision: sign.revision, action: "sign_off" });
  seen["signed off after the update"] = `${signed.status} ${signed.body?.goal?.state ?? signed.body?.reason}`;
  // the owner went back to 1.0.25, queued a card and resumed the goal there, then updated again: the record says updated, step 0 runs again
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  queue(db, "s0-again", drained.id, drained.threadId, "assign", "bot");
  db.prepare("UPDATE project_goals SET state='working',state_reason=NULL WHERE id='s0-goal'").run();
  db.close(); oldShape();
  await restart();
  seen["after going back"] = read();
  // SITES.md: the never-dispatched card is in To do, and the owner's Start runs it again
  const card = (await setup("GET", `/api/groups/${drained.id}/board`)).cards.find((c: any) => c.id === todo.id);
  const started = await api("PATCH", `/api/groups/${drained.id}/board/cards/${todo.id}`, { expectedRevision: card.revision, action: "start" });
  const fresh = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("SELECT count(*) AS n FROM room_requests WHERE work_item_id=? AND verb='assign' AND id<>'s0-todo'").get(todo.id) as { n: number }).n; } finally { ro.close(); } };
  seen["never dispatched"] = `${card.state} ${started.status} ${fresh()} new run`;
  const parked = (await setup("GET", `/api/groups/${drained.id}/board`)).cards.find((c: any) => c.id === reviewed.id);
  seen["review card"] = `${parked.state} ${parked.waitingOn?.kind}`;
  // FABLE r21: the owner resumes the goal on 1.0.26 through the goal route; the next start leaves it running
  const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  const { revision } = ro.prepare("SELECT revision FROM project_goals WHERE id='s0-goal'").get() as { revision: number }; ro.close();
  const resumed = await api("PATCH", `/api/groups/${drained.id}/project/goals/s0-goal`, { expectedRevision: revision, action: "resume" });
  // ASTRA/OPUS r22: then the goal moves on (the lead's plan lands, project-goals.ts:221 writes this row), and the next start still leaves it
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_goals SET state='working',revision=revision+1 WHERE id='s0-goal'").run();
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,goal_id,detail) VALUES ('s0-progress',?,?,'goal_state','server','s0-goal',?)").run(drained.id, Date.now(), JSON.stringify({ from: "planning", to: "working" }));
  db.close();
  await restart();
  seen["resumed on 1.0.26"] = `${resumed.status} ${read().goals["s0-goal"]}`;
  // a goal the owner starts on 1.0.26 (after stopping the old one) keeps running across a start too
  const old = (() => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return ro.prepare("SELECT revision FROM project_goals WHERE id='s0-plan'").get() as { revision: number }; } finally { ro.close(); } })();
  await setup("PATCH", `/api/groups/${planned.id}/project/goals/s0-plan`, { expectedRevision: old.revision, action: "stop" });
  const made = (await setup("POST", `/api/groups/${planned.id}/project/goals`, { title: "New goal" })).goal;
  const begun = await api("PATCH", `/api/groups/${planned.id}/project/goals/${made.id}`, { expectedRevision: made.revision, action: "start" });
  await restart();
  const newGoal = (() => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("SELECT state FROM project_goals WHERE id=?").get(made.id) as { state: string }).state; } finally { ro.close(); } })();
  seen["started on 1.0.26"] = `${begun.status} ${newGoal}`;
  // ASTRA r21 pass 2: a start whose project-updates.json cannot be read updates nothing else, and still drains
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  queue(db, "s0-unread", drained.id, drained.threadId, "review", "bot");
  db.close(); writeFileSync(updatesFile(), "{ not json");
  await restart();
  seen["unreadable record"] = read().requests["s0-unread"];
  expect(seen).toEqual({
    "first update": {
      requests: { "s0-assign": "cancelled by the update", "s0-owner": "not by the update", "s0-rcard": "cancelled by the update", "s0-review": "cancelled by the update", "s0-routine": "not by the update", "s0-todo": "cancelled by the update" },
      goals: { "s0-done": "done", "s0-goal": "paused: Paused by the update", "s0-plan": "paused: Paused by the update", "s0-sign": "awaiting_signoff" },
    },
    "signed off after the update": "200 done",
    "after going back": {
      requests: { "s0-again": "cancelled by the update", "s0-assign": "cancelled by the update", "s0-owner": "not by the update", "s0-rcard": "cancelled by the update", "s0-review": "cancelled by the update", "s0-routine": "not by the update", "s0-todo": "cancelled by the update" },
      goals: { "s0-done": "done", "s0-goal": "paused: Paused by the update", "s0-plan": "paused: Paused by the update", "s0-sign": "done" },
    },
    "never dispatched": "todo 200 1 new run",
    "review card": "waiting restart",
    "resumed on 1.0.26": "200 working",
    "started on 1.0.26": "200 planning",
    "unreadable record": "cancelled by the update",
  });
}, 300_000);
