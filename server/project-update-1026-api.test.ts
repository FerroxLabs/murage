// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 project update D1 (design r4 5 rule 5, 7.3 steps 1 to 3, 7.5 D1 rows). Owners: boot step + record = q1026-proj-core; the line's buttons =
// q1026-proj-ui; rulings = MAIN. A 1.0.25 project arrives at work_profile 'ask' with no project-updates.json entry and no projectModel key; the legacy
// PATCH {channelProject} route still writes exactly that shape (project-migration.ts migrateChannelProjectGroup), so it is the fixture. Every row then
// enters through a real boot of the server (restart) and the owner's routes; the card rows go through the real Claude permission ask.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { spawn } from "node:child_process";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { waitForExit } from "./testing/cleanup.ts";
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
    process.env.FAKE_CLAUDE_HOLD_MARKER = "Wait for the project budget";
    process.env.FAKE_CLAUDE_HOLD_GATE = path.join(process.env.MURAGE_DATA_DIR, "budget-gate");
    process.env.FAKE_CLAUDE_HOLD_SEEN = path.join(process.env.MURAGE_DATA_DIR, "budget-started");
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p04-input', 'tool.txt');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p04-input', 'input.json');
    const fs = await import('node:fs');
    const pending = name => path.join(process.env.MURAGE_DATA_DIR, 'pending-' + name); ${p04FaultInstrumentation()}
    if (fs.existsSync(pending('core'))) process.env.MURAGE_MEMCORE = '1';
    if (fs.existsSync(pending('hold'))) {
      process.env.FAKE_CLAUDE_HOLD_GATE = pending('engine');
      process.env.FAKE_CLAUDE_HOLD_SEEN = pending('started');
      const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
      const create = ClaudeDriver.create;
      ClaudeDriver.create = async function(input) {
        const instance = await create.call(this, input);
        if (input.instanceId !== 'verification') return instance;
        const adapter = instance.adapter, send = adapter.sendTurn.bind(adapter), stop = adapter.interruptTurn.bind(adapter);
        adapter.sendTurn = async turn => {
          const result = await send(turn);
          if (!fs.existsSync(pending('accept'))) {
            fs.writeFileSync(pending('id'), result.turnId);
            while (!fs.existsSync(pending('accept'))) await new Promise(resolve => setTimeout(resolve, 10));
          }
          return result;
        };
        adapter.interruptTurn = async (threadId, turnId) => {
          const receipt = await stop(threadId, turnId);
          fs.writeFileSync(pending('closed'), JSON.stringify({ threadId, turnId, closed: receipt?.closeConfirmed }));
          return receipt;
        };
        return instance;
      };
    }
    const cli = path.join(process.cwd(), 'server/testing/fake-acp-cli.ts'); fs.chmodSync(cli, 0o755);
    fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (process.platform === "win32") cfg.features = { ...cfg.features, warmS2r: false };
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
  // q1026-projtrust (MAIN 12-19, :20993 narrowed): a pinned folder replaced at the same path is no longer left to the in-folder rule; it asks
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
  const full = "This project now uses the new layout. Your files are in one folder, and the bots now work in the project folder without asking.";
  const short = "This project now uses the new layout. Your files are in one folder.";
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
    "swapped, second start: same pin, write in folder": [true, "asks (no-grant)"],
    "swapped, desktop pick: same pin, write in folder": [true, "asks (no-grant)"],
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

// q1026-projtrust (SPOTCHECK-1219 P03, :20993 narrowed): a project with no source folder keeps the in-folder rule while its pinned folder is still
// trusted and still the pinned folder; once the owner forgets its trust, or a new folder is made at the same path, a write there asks again.
it("W-PROJTRUST-NOSOURCE: a pinned project folder with no source writes by the in-folder rule; after Forget, or a replacement at the same path, it asks", async () => {
  const forgot = await oldProject("Trust forgot", 0), swapped = await oldProject("Trust swapped", 0);
  const groups = join(fixture.info.dataDir, "groups.json");
  const pin = (groupId: string) => (JSON.parse(readFileSync(groups, "utf8")) as any[]).find(g => g.id === groupId)?.folderId as string | undefined;
  for (const p of [forgot, swapped]) await setup("PATCH", `/api/groups/${p.id}/project/work-profile`, { expectedRevision: (await settings(p.id)).revision, workProfile: "auto-in-roots" });
  const write = async (p: typeof forgot, n: number) => { const said = await decide(p.id, p.threadId, { file_path: join(p.folder, `t${n}.md`), content: `t${n}` }, n); return said === "asks" ? said : `${said} (${lastSource})`; };
  const seen: Record<string, unknown> = {};
  seen["forgot, pinned and trusted: write in folder"] = [Boolean(pin(forgot.id)), await write(forgot, 51)];
  await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(forgot.folder)}`);
  seen["forgot, after Forget: write in folder"] = await write(forgot, 52);
  const server = fixture.child, pinned = pin(swapped.id);
  seen["swapped, pinned and trusted: write in folder"] = [Boolean(pinned), await write(swapped, 53)];
  const move = () => renameSync(swapped.folder, `${swapped.folder}-moved`);
  if (process.platform === "win32") {
    // The single-use engine releases its cwd when its process closes.
    await expect.poll(move, { timeout: 5_000 }).toBeUndefined();
  } else move();
  mkdirSync(swapped.folder);
  seen["swapped, replaced at the same path: write in folder"] = await write(swapped, 54);
  expect(fixture.child.pid).toBe(server.pid);
  expect(pin(swapped.id)).toBe(pinned);
  expect(seen).toEqual({
    "forgot, pinned and trusted: write in folder": [true, "no card (own-workspace)"],
    "forgot, after Forget: write in folder": "asks",
    "swapped, pinned and trusted: write in folder": [true, "no card (own-workspace)"],
    "swapped, replaced at the same path: write in folder": "asks",
  });
  if (process.platform === "win32") {
    await restart();
    expect(await write(swapped, 55)).toBe("asks");
  }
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
  const goalOnly = await oldProject("Goal limited", 0);
  // the data folder as 1.0.25 leaves it: a week limit of 120 min whose stored period start is two weeks old (the app was closed since),
  // 50 min of work in this week and 30 min in an earlier one
  await fixture.stop();
  const now = Date.now(), week = budgetPeriodStart("week", "UTC", now), start = week - 14 * 86_400_000;
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id IN (?,?,?)").run(limited.id, free.id, goalOnly.id);
  db.prepare("UPDATE project_settings SET work_profile='auto-in-roots' WHERE group_id=?").run(limitedOn.id);
  for (const [i, group] of [limited, limitedOn].entries()) {
    db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,created_at) VALUES (?,?,NULL,'week','UTC',?,120,300000000,?)").run(`p04-budget-${i}`, group.id, start, start - 86_400_000);
    const use = db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,'claude',0,'none',?,1,?)");
    use.run(`turn:p04-${i}-now`, group.id, botId, group.threadId, 50 * 60_000 + 20_000, Math.min(week + 1000, now));
    use.run(`turn:p04-${i}-old`, group.id, botId, group.threadId, 30 * 60_000, week - 3 * 86_400_000);
  }
  // P10d (ASTRA :24269 (1)): a project whose only limit is its open goal's: 100 min; the goal's 30 min + 20 min with no goal since the budget's
  // start count, as the gate counts them (MAIN-RULING :23911 (2)); 10 min with no goal before its start do not
  const goalStart = now - 3 * 86_400_000;
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES ('p04-goal',?,'Ship','working',1,?,'[]')").run(goalOnly.id, goalStart);
  db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,created_at) VALUES ('p04-goal-budget',?,'p04-goal','goal','UTC',?,100,NULL,?)").run(goalOnly.id, goalStart, goalStart);
  const useGoal = db.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,?,'claude',0,'none',?,1,?)");
  useGoal.run("turn:p04-goal-own", goalOnly.id, "p04-goal", botId, goalOnly.threadId, 30 * 60_000, goalStart + 1000);
  useGoal.run("turn:p04-goal-none", goalOnly.id, null, botId, goalOnly.threadId, 20 * 60_000, now - 60_000);
  useGoal.run("turn:p04-goal-before", goalOnly.id, null, botId, goalOnly.threadId, 10 * 60_000, goalStart - 1000);
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  const old = new Set([limited.id, limitedOn.id, free.id, goalOnly.id]);
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => old.has(group.id) ? group : { projectModel, ...group }), null, 2));
  await restart();
  const limitLine = async (threadId: string) => (await lines(threadId)).map(m => (String(m.text).match(/ This project has a limit of .*$/) ?? ["none"])[0]);
  const seen: Record<string, unknown> = {};
  seen["first boot"] = [await limitLine(limited.threadId), await limitLine(limitedOn.threadId), await limitLine(free.threadId), await limitLine(goalOnly.threadId)];
  seen["profiles"] = [(await settings(limited.id)).workProfile, (await settings(limitedOn.id)).workProfile];
  await restart();
  seen["second boot"] = [(await lines(limited.threadId)).length, (await lines(limitedOn.threadId)).length, (await lines(free.threadId)).length];
  expect(seen).toEqual({
    "first boot": [[" This project has a limit of 120 min (50 used)."], [" This project has a limit of 120 min (50 used)."], ["none"], [" This project has a limit of 100 min (50 used)."]],
    "profiles": ["auto-in-roots", "auto-in-roots"],
    "second boot": [1, 1, 1],
  });
}, 300_000);

// MAIN-RULING 18:35Z (P04d on upgrade): a queued card run is kept, never cancelled by the update; these assign rows name no card, so they cannot be
// read in the new shape and fail with the card executor's note instead, and no routine line is written for them. A start that already cancelled
// one (mr-crashed, an earlier 1.0.26 start) still gets its line once. The routine whose own request still names a card is W-P10B.
it("W-P04-MISSED: on 1.0.25 data a routine's queued run that names no card is failed with the card executor's note, not cancelled; one an earlier start cancelled says the run was missed, once", async () => {
  const project = await oldProject("Routine due", 0);
  // ASTRA r23 pass 2: a routine bound to a thread the owner later deletes
  const doomed = (await setup("POST", `/api/groups/${project.id}/tasks`, { title: "Weekly digest" })).task.threadId as string;
  const digest = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "mr-digest-card", title: "Weekly digest", description: "the routine's card", assigneeBotId: botId, writes: false })).card;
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
  // OPUS r6: that routine already made its card (P10B), so the update cancels it and its line is due in the thread the owner then deletes
  insert.run("mr-routine4", "mr-routine4", null, project.id, "routine", "routine", botId, doomed, doomed, "routine:mr-run4", "queued", at);
  db.prepare("UPDATE room_requests SET work_item_id=? WHERE id='mr-routine4'").run(digest.id);
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('mr-activity4',?,?,'routine_run','server','mr-routine4',?)").run(project.id, at, JSON.stringify({ runId: "mr-run4", threadId: doomed, routineId: "mr-routine-id4", routineName: "Weekly digest" }));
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
    const line = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return Boolean(ro.prepare("SELECT 1 FROM messages WHERE thread_id=? AND id='routine-missed-update-mr-routine4'").get(doomed)); } finally { ro.close(); } };
    const before = line();
    let gone = await api("DELETE", `/api/groups/${project.id}/tasks/${doomed}`);
    await expect.poll(async () => gone.status === 409 ? (gone = await api("DELETE", `/api/groups/${project.id}/tasks/${doomed}`)).status : gone.status, { timeout: 30_000 }).not.toBe(409);
    seen["deleted thread"] = [before, gone.status, await start(), line()];
  }
  expect(seen).toEqual({
    start: "started",
    "first start": ["Evening digest was due during the update and did not run."],
    states: ["mr-child failed This card run is no longer available.", "mr-crashed cancelled project-update-1026", "mr-damaged failed This card run is no longer available.", "mr-plain failed This card run is no longer available.", "mr-routine done", "mr-routine2 done", "mr-routine3 done", "mr-routine4 cancelled project-update-1026"],
    "next start": ["started", "Evening digest was due during the update and did not run."],
    "deleted thread": [true, 200, "started", false],
  });
}, 300_000);

// MAIN-RULING :31675 (2026-12-15T20:04:37Z): "The Projects r4 contract ... replaces the goal form with Instructions, the board with Threads,
// and retires goal/board writes."
// MAIN-RULING :31739 (2026-12-15T21:34:58Z): "Keep the old goal and Board surfaces retired per :31675. The replacement must keep old goal rows
// read-only, preserve existing project and work checks".
// MAIN-RULING :31925 (2026-12-16T00:09:58Z): "Assert 409 and unchanged stored goal state and revision for the old resume, stop, create, start
// and sign-off writes." The goal route's 200s below (FABLE r21 resume, ASTRA/OPUS r22, the 1.0.26 start, FABLE :22181 sign-off) flip to that.
// MAIN-RULING 18:35Z (P04d on upgrade): the update keeps a queued card run and review (s0-todo, s0-rcard) instead of cancelling them; a queued
// assign or review that names no card (s0-assign, s0-review, s0-again, s0-unread) fails with the card executor's note.
it("W-P04-STEP0: on 1.0.25 data the update keeps queued card runs and reviews, fails one that names no card with the executor's note, and pauses an unfinished goal, on every update; the retired goal route refuses resume, stop, create, start and sign-off and changes no goal; a queued routine and the owner's send are not touched", async () => {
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
  // OPUS r4: 1.0.25 tags the owner's send and a routine with the project's working goal (activeRoomGoal, project-routines.ts)
  db.prepare("UPDATE room_requests SET project_goal_id='s0-goal' WHERE id IN ('s0-owner','s0-routine')").run();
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
      const requests = Object.fromEntries((ro.prepare("SELECT id,state,outcome_note,project_goal_id FROM room_requests WHERE id LIKE 's0-%' ORDER BY id").all() as any[]).map(r => [r.id, r.outcome_note === "project-update-1026" ? `${r.state} by the update`
        : r.outcome_note === "This card run is no longer available." ? `${r.state}: no card` : ["s0-todo", "s0-rcard"].includes(r.id) ? (["cancelled", "failed"].includes(r.state) ? `${r.state}: ${r.outcome_note}` : "kept") : `not by the update${r.project_goal_id ? `, still on ${r.project_goal_id}` : ""}`]));
      const goals = Object.fromEntries((ro.prepare("SELECT id,state,state_reason FROM project_goals WHERE id LIKE 's0-%' ORDER BY id").all() as any[]).map(g => [g.id, `${g.state}${g.state_reason ? `: ${g.state_reason}` : ""}`]));
      return { requests, goals };
    } finally { ro.close(); }
  };
  const seen: Record<string, unknown> = { "first update": read() };
  // every stored goal row, state and revision, to show a refused write changed none
  const goalRows = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return Object.fromEntries((ro.prepare("SELECT id,state,revision FROM project_goals WHERE group_id IN (?,?,?) ORDER BY id").all(drained.id, planned.id, signing.id) as any[]).map(g => [g.id, `${g.state} r${g.revision}`])); } finally { ro.close(); } };
  const refusedWrite = async (groupId: string, path: string, method: string, body: Record<string, unknown>) => {
    const was = goalRows(); const answer = await api(method, `/api/groups/${groupId}/project/goals${path}`, body);
    return `${answer.status} ${answer.body?.reason ?? answer.body?.goal?.state} ${JSON.stringify(goalRows()) === JSON.stringify(was) ? "no goal changed" : `changed ${JSON.stringify(goalRows())}`}`;
  };
  const rev = (id: string) => Number(goalRows()[id]!.split(" r")[1]);
  // the owner tries to sign the waiting goal off through the old goal route (its waiting row's Continue / Leave it is the approved path)
  seen["sign-off after the update"] = await refusedWrite(signing.id, "/s0-sign", "PATCH", { expectedRevision: rev("s0-sign"), action: "sign_off" });
  // the owner went back to 1.0.25, queued a card and resumed the goal there, then updated again: the record says updated, step 0 runs again
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  queue(db, "s0-again", drained.id, drained.threadId, "assign", "bot");
  db.prepare("UPDATE project_goals SET state='working',state_reason=NULL WHERE id='s0-goal'").run();
  db.close(); oldShape();
  await restart();
  seen["after going back"] = read();
  // A never-dispatched legacy card stays in To do. A stale Board start does not queue new work.
  const card = (await setup("GET", `/api/groups/${drained.id}/board`)).cards.find((c: any) => c.id === todo.id);
  const started = await api("PATCH", `/api/groups/${drained.id}/board/cards/${todo.id}`, { expectedRevision: card.revision, action: "start" });
  const fresh = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("SELECT count(*) AS n FROM room_requests WHERE work_item_id=? AND verb='assign' AND id<>'s0-todo'").get(todo.id) as { n: number }).n; } finally { ro.close(); } };
  seen["never dispatched"] = `${["todo", "waiting"].includes(card.state) ? "kept" : card.state} ${started.status} ${started.body?.reason} ${fresh()} new run`;
  const parked = (await setup("GET", `/api/groups/${drained.id}/board`)).cards.find((c: any) => c.id === reviewed.id);
  seen["review card"] = ["review", "waiting"].includes(parked.state) ? "kept" : `${parked.state} ${parked.waitingOn?.kind}`;
  // the owner tries the old goal route on 1.0.26: resume the paused goal, stop the other, make a new goal, start the old one
  seen["old goal writes on 1.0.26"] = {
    resume: await refusedWrite(drained.id, "/s0-goal", "PATCH", { expectedRevision: rev("s0-goal"), action: "resume" }),
    stop: await refusedWrite(planned.id, "/s0-plan", "PATCH", { expectedRevision: rev("s0-plan"), action: "stop" }),
    create: await refusedWrite(planned.id, "", "POST", { title: "New goal" }),
    start: await refusedWrite(planned.id, "/s0-plan", "PATCH", { expectedRevision: rev("s0-plan"), action: "start" }),
  };
  await restart();
  seen["after a start"] = read().goals;
  // ASTRA r21 pass 2: a start whose project-updates.json cannot be read updates nothing else, and still drains
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  queue(db, "s0-unread", drained.id, drained.threadId, "review", "bot");
  db.close(); writeFileSync(updatesFile(), "{ not json");
  await restart();
  seen["unreadable record"] = read().requests["s0-unread"];
  expect(seen).toEqual({
    "first update": {
      requests: { "s0-assign": "failed: no card", "s0-owner": "not by the update", "s0-rcard": "kept", "s0-review": "failed: no card", "s0-routine": "not by the update", "s0-todo": "kept" },
      goals: { "s0-done": "done", "s0-goal": "paused: Paused by the update", "s0-plan": "paused: Paused by the update", "s0-sign": "awaiting_signoff" },
    },
    "sign-off after the update": "409 Boards were replaced by threads in this version no goal changed",
    "after going back": {
      requests: { "s0-again": "failed: no card", "s0-assign": "failed: no card", "s0-owner": "not by the update", "s0-rcard": "kept", "s0-review": "failed: no card", "s0-routine": "not by the update", "s0-todo": "kept" },
      goals: { "s0-done": "done", "s0-goal": "paused: Paused by the update", "s0-plan": "paused: Paused by the update", "s0-sign": "awaiting_signoff" },
    },
    "never dispatched": "kept 409 Boards were replaced by threads in this version 0 new run",
    "review card": "kept",
    "old goal writes on 1.0.26": {
      resume: "409 Boards were replaced by threads in this version no goal changed",
      stop: "409 Boards were replaced by threads in this version no goal changed",
      create: "409 Boards were replaced by threads in this version no goal changed",
      start: "409 Boards were replaced by threads in this version no goal changed",
    },
    "after a start": { "s0-done": "done", "s0-goal": "paused: Paused by the update", "s0-plan": "paused: Paused by the update", "s0-sign": "awaiting_signoff" },
    "unreadable record": "failed: no card",
  });
}, 300_000);
// MAIN-RULING 18:35Z (P04d on upgrade): the queued card wake is kept (its card still waits on the answer); the routine is retired as before.
it("W-P10B: on 1.0.25 data the update keeps a queued card wake and cancels a queued routine that already made its card; the asked card still waits on its answer, no card run is queued, and the routine's thread says the run was missed, once", async () => {
  // LEDGER P10b (ASTRA :19489 H1): the executor runs a wake with a card id as card work (project-card-executor.ts isCardRequest), and an ongoing
  // project's routine makes its card before its run is queued (project-routines.ts recordProjectRoutine, index.ts queueRoutineCardRun)
  const project = await oldProject("Retired work", 0);
  const asked = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "pb-asked-card", title: "Asked card", description: "waiting on an answer", assigneeBotId: botId, writes: false })).card;
  const routineCard = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "pb-routine-card", title: "Night digest", description: "routine card", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  const insert = db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation)
    VALUES (?,?,?,?,?,?,?,'server',?,?,'owner',0,1,?,?,?,?,?)`);
  // the card's run asked a question and waits on it; the answer queued the wake that resumes the run
  insert.run("pb-assign", "pb-assign", null, project.id, "assign", "bot", botId, project.threadId, null, "pb-assign-key", "done", at, asked.id, 1);
  insert.run("pb-wake", "pb-assign", "pb-assign", project.id, "wake", "bot", botId, project.threadId, null, "pb-wake-key", "queued", at, asked.id, 1);
  db.prepare("UPDATE project_work_items SET state='waiting',generation=1,request_id='pb-assign',waiting_on=? WHERE id=?").run(JSON.stringify({ kind: "ask", requestId: "pb-assign" }), asked.id);
  // the routine made its card and its run is not queued yet
  insert.run("pb-routine", "pb-routine", null, project.id, "routine", "routine", botId, project.threadId, project.threadId, "routine:pb-run", "queued", at, routineCard.id, null);
  db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,work_item_id,detail) VALUES ('pb-activity',?,?,'routine_run','server','pb-routine',?,?)").run(project.id, at, routineCard.id, JSON.stringify({ runId: "pb-run", threadId: project.threadId, routineId: "pb-routine-id", routineName: "Night digest" }));
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === project.id ? group : { projectModel, ...group }), null, 2));
  const read = () => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const requests = Object.fromEntries((ro.prepare("SELECT id,state,outcome_note FROM room_requests WHERE id LIKE 'pb-%' ORDER BY id").all() as any[]).map(r => [r.id, r.outcome_note === "project-update-1026" ? `${r.state} by the update` : `${r.state}, not by the update`]));
      const runs = (ro.prepare("SELECT count(*) AS n FROM room_requests WHERE work_item_id IN (?,?) AND id NOT LIKE 'pb-%'").get(asked.id, routineCard.id) as { n: number }).n;
      return { requests, "new card requests": runs };
    } finally { ro.close(); }
  };
  const missed = async () => ((await setup("GET", `/api/threads/${project.threadId}/messages?limit=200`)).messages as any[]).filter(m => m.murageLine && /was due during the update/.test(m.text ?? "")).map(m => m.text);
  await restart();
  const seen: Record<string, unknown> = { "first start": read(), line: await missed() };
  const card = (await setup("GET", `/api/groups/${project.id}/board`)).cards.find((c: any) => c.id === asked.id);
  seen["asked card"] = `${card.state} ${card.waitingOn?.kind}`;
  await restart();
  seen["next start"] = [read(), await missed()];
  expect(seen).toEqual({
    "first start": { requests: { "pb-assign": "done, not by the update", "pb-routine": "cancelled by the update", "pb-wake": "queued, not by the update" }, "new card requests": 0 },
    line: ["Night digest was due during the update and did not run."],
    "asked card": "waiting ask",
    "next start": [{ requests: { "pb-assign": "done, not by the update", "pb-routine": "cancelled by the update", "pb-wake": "queued, not by the update" }, "new card requests": 0 }, ["Night digest was due during the update and did not run."]],
  });
}, 300_000);
// MAIN-RULING 2026-12-16 18:35Z (q1026-fpfixD1 QUESTION, project-updates.ts:145,174): "P04d applies to upgrade too. Legacy queued card work is
// KEPT queued (behind project_paused where the new state needs it), never silently cancelled. A row that can't be read in the new shape is
// marked failed with the existing visible failure note, not dropped."
it("W-P04D-UPGRADE: on 1.0.25 data a queued card run under a working goal, a queued review and a queued card wake stay queued behind project_paused, on every start, also a card run in a retired goal's tree; one whose card cannot be read is failed with the card executor's note; the owner's Resume cancels none of them", async () => {
  const project = await oldProject("Kept card work", 0);
  const todo = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "ug-todo-card", title: "Queued card", description: "never dispatched", assigneeBotId: botId, writes: false })).card;
  const reviewed = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "ug-review-card", title: "Reviewed card", description: "in review", assigneeBotId: botId, writes: false })).card;
  const asked = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "ug-asked-card", title: "Asked card", description: "waiting on an answer", assigneeBotId: botId, writes: false })).card;
  const child = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "ug-child-card", title: "Child card", description: "the lead's wake queued it", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  const insert = db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation,attempt,project_goal_id)
    VALUES (?,?,?,?,?,'bot',?,?,'server',?,'owner',0,1,?,?,?,?,?,?,?)`);
  // 1.0.25 as it leaves the folder: the lead's working goal queued a card run it never dispatched (the request carries the next generation)
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES ('ug-goal',?,'Ship','working',1,?,'[]')").run(project.id, at);
  db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(botId, project.id);
  insert.run("ug-assign", "ug-assign", null, project.id, "assign", botId, botId, project.threadId, `assign:card:${todo.id}:${todo.attempt}:${todo.generation + 1}`, "queued", at, todo.id, todo.generation + 1, todo.attempt, "ug-goal");
  // a review 1.0.25 queued for a card in review
  insert.run("ug-review", "ug-review", null, project.id, "review", botId, botId, project.threadId, "ug-review-key", "queued", at, reviewed.id, 1, reviewed.attempt, null);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='ug-review' WHERE id=?").run(reviewed.id);
  // a card run that asked a question: the answer queued the wake that resumes it
  insert.run("ug-asked", "ug-asked", null, project.id, "assign", botId, botId, project.threadId, "ug-asked-key", "done", at, asked.id, 1, asked.attempt, null);
  insert.run("ug-wake", "ug-asked", "ug-asked", project.id, "wake", botId, botId, project.threadId, "ug-wake-key", "queued", at, asked.id, 1, asked.attempt, null);
  db.prepare("UPDATE project_work_items SET state='waiting',generation=1,request_id='ug-asked',waiting_on=? WHERE id=?").run(JSON.stringify({ kind: "ask", requestId: "ug-asked" }), asked.id);
  // a queued card run whose card is gone: it cannot be read in the new shape
  insert.run("ug-nocard", "ug-nocard", null, project.id, "assign", botId, botId, project.threadId, "ug-nocard-key", "queued", at, "ug-missing-card", 1, 1, null);
  // OPUS r6 (:136-139): the old goal's lead wake, its ask and the card run it queued; the retired goal's tree cancel must not take the card run
  insert.run("ug-lead", "ug-lead", null, project.id, "wake", botId, botId, project.threadId, "ug-lead-key", "queued", at, null, null, 1, "ug-goal");
  insert.run("ug-ask", "ug-lead", "ug-lead", project.id, "ask", botId, botId, project.threadId, "ug-ask-key", "queued", at + 1, null, null, 1, "ug-goal");
  insert.run("ug-child", "ug-lead", "ug-lead", project.id, "assign", botId, botId, project.threadId, `assign:card:${child.id}:${child.attempt}:${child.generation + 1}`, "queued", at + 2, child.id, child.generation + 1, child.attempt, "ug-goal");
  // as 1.0.25 leaves them: card work targets the member's project desk, and the asked run names its return bot (the wake's binding)
  db.prepare("UPDATE room_requests SET target_thread_id='0e2f6a1c-0000-4000-8000-00000000d001' WHERE id IN ('ug-assign','ug-review','ug-wake','ug-child','ug-nocard')").run();
  db.prepare("UPDATE room_requests SET return_bot_id=? WHERE id='ug-asked'").run(botId);
  // 1.0.25 made the project: its making carries no 1.0.26 stamp (project-settings.ts channelToProjectRows writes app '1.0.26')
  db.prepare("UPDATE project_activity SET detail=json_remove(detail,'$.app') WHERE group_id=? AND kind='settings'").run(project.id);
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === project.id ? group : { projectModel, ...group }), null, 2));
  const card = ["ug-assign", "ug-child", "ug-review", "ug-wake"];
  const read = () => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    // MAIN-RULING 18:45Z: kept = still queued, held by the executor's admission (project_paused), never started
    try { return Object.fromEntries<string>((ro.prepare("SELECT id,state,refusal,outcome_note FROM room_requests WHERE id LIKE 'ug-%' AND id<>'ug-asked' ORDER BY id").all() as any[]).map(r => [r.id, `${r.state}: ${card.includes(r.id) && r.state === "queued" ? r.refusal : r.outcome_note}`])); }
    finally { ro.close(); }
  };
  // every kept card row has been through the executor's admission (or left the queue) before it is read
  const admitted = () => expect.poll(() => Object.entries(read()).filter(([id, row]) => card.includes(id) && row === "queued: null").length, { timeout: 30_000 }).toBe(0);
  const held = "queued: project_paused";
  const kept = { "ug-ask": "queued: null", "ug-assign": held, "ug-child": held, "ug-lead": "queued: null", "ug-nocard": "failed: This card run is no longer available.", "ug-review": held, "ug-wake": held };
  await restart();
  await admitted();
  const seen: Record<string, unknown> = { "first start": read(), "run state": (await settings(project.id)).runState };
  await restart();
  await admitted();
  seen["next start"] = read();
  expect(seen).toEqual({ "first start": kept, "run state": "paused", "next start": kept });
  // the owner's Resume lets the work with no goal run; the old goal's card runs stay held by it; the Resume cancels none of them
  const resumed = await api("POST", `/api/groups/${project.id}/project/control/resume`, {});
  await expect.poll(() => [read()["ug-review"], read()["ug-wake"]].some(row => row === held), { timeout: 30_000 }).toBe(false);
  const after = read();
  expect({ status: resumed.status, "ug-assign": after["ug-assign"], "ug-child": after["ug-child"], cancelled: Object.entries(after).filter(([, row]) => row.includes("project-update-1026")).map(([id]) => id) })
    .toEqual({ status: 200, "ug-assign": held, "ug-child": held, cancelled: [] });
}, 300_000);
// MAIN-RULING r8 19:45Z (OPUS r7 H1): the update pauses only a project 1.0.25 made. A project made by 1.0.26 has no projectModel until its first
// restart, and that restart never pauses it for goal-less card work. ASTRA r7: on a 1.0.25 project the pause is decided after the retired-goal
// pass, which takes the old goal off an owner-started tree's card run; that run then has no goal and is held by the pause, never started.
it("W-P04D-NATIVE: a project made by 1.0.26 with goal-less queued card work is not paused on its first restart; on a 1.0.25 project an owner-started tree's card run under the old goal is held behind project_paused", async () => {
  const native = (await setup("POST", "/api/projects", { clientId: "un-native", purpose: "Made by 1.0.26", mode: "bots", members: [botId], leadBotId: botId })).group;
  const nativeCard = (await setup("POST", `/api/groups/${native.id}/board/cards`, { clientId: "un-native-card", title: "Native review", description: "in review", assigneeBotId: botId, writes: false })).card;
  const legacy = await oldProject("Owner tree card", 0);
  const ownerCard = (await setup("POST", `/api/groups/${legacy.id}/board/cards`, { clientId: "uo-card", title: "Owner tree card", description: "the owner's send queued it", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  const insert = db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation,attempt,project_goal_id)
    VALUES (?,?,?,?,?,?,?,?,'server',?,'owner',0,1,?,?,?,?,?,?,?)`);
  // the native project: a review queued for a card in review, no goal
  insert.run("un-review", "un-review", null, native.id, "review", "bot", botId, botId, native.threadId, "un-review-key", "queued", at, nativeCard.id, 1, nativeCard.attempt, null);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='un-review' WHERE id=?").run(nativeCard.id);
  // the 1.0.25 project: its working goal tagged the owner's send and the card run that send queued (room-requests.ts:478 inheritance); no other card work
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES ('uo-goal',?,'Ship','working',1,?,'[]')").run(legacy.id, at);
  insert.run("uo-send", "uo-send", null, legacy.id, "owner_send", "owner", null, botId, legacy.threadId, "uo-send-key", "waiting_bot", at, null, null, 1, "uo-goal");
  insert.run("uo-child", "uo-send", "uo-send", legacy.id, "assign", "bot", botId, botId, legacy.threadId, `assign:card:${ownerCard.id}:${ownerCard.attempt}:${ownerCard.generation + 1}`, "queued", at + 1, ownerCard.id, ownerCard.generation + 1, ownerCard.attempt, "uo-goal");
  db.prepare("UPDATE room_requests SET target_thread_id='0e2f6a1c-0000-4000-8000-00000000d002' WHERE id IN ('un-review','uo-child')").run();
  db.prepare("UPDATE project_activity SET detail=json_remove(detail,'$.app') WHERE group_id=? AND kind='settings'").run(legacy.id);
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === legacy.id ? group : { projectModel, ...group }), null, 2));
  const before = { native: model(native.id), legacy: model(legacy.id) };
  const read = (id: string) => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { const r = ro.prepare("SELECT state,refusal,project_goal_id FROM room_requests WHERE id=?").get(id) as any; return `${r.state}: ${r.refusal}`; } finally { ro.close(); }
  };
  // ran = dispatched to the bot and delivered its result message: what a no-op, a cancel or a state flip without a turn never leaves
  const ran = (id: string) => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { const r = ro.prepare("SELECT dispatched_at,result_message_id FROM room_requests WHERE id=?").get(id) as any; return [r.dispatched_at !== null, r.result_message_id !== null]; } finally { ro.close(); }
  };
  await restart();
  // each card row has been through the executor's admission (or left the queue) before it is read
  await expect.poll(() => [read("un-review"), read("uo-child")].filter(row => row === "queued: null").length, { timeout: 30_000 }).toBe(0);
  // not held is not enough: the review leaves the queue and runs to its end (a no-op or a dropped dispatch stays queued)
  await expect.poll(() => /^(queued|running):/.test(read("un-review")), { timeout: 60_000 }).toBe(false);
  const nativeSeen = { "projectModel before": before.native, "run state": (await settings(native.id)).runState, review: read("un-review"), ran: ran("un-review") };
  expect(nativeSeen).toEqual({ "projectModel before": undefined, "run state": "running", review: "done: null", ran: [true, true] });
  const legacySeen = { "projectModel before": before.legacy, "run state": (await settings(legacy.id)).runState, "uo-child": read("uo-child") };
  expect(legacySeen).toEqual({ "projectModel before": undefined, "run state": "paused", "uo-child": "queued: project_paused" });
}, 300_000);

// MAIN r9: the stamp of a project made by 1.0.26 outlives the 90-day activity prune (project-tables.ts pruneProjectActivity). An app that ran
// past 90 days without a restart has no projectModel for a project it made, and its daily prune (index.ts setInterval project-prune) runs the
// same pruneProjectRows as the boot step; the fixture ages the making row past 90 days, lets a real boot prune run, and gives groups.json back
// the shape the running app had (no projectModel). The next start must still know the project as native: not paused, its review runs.
it("W-P04D-NATIVE-PRUNE: a project made by 1.0.26 whose making is older than the 90-day activity prune is still not paused at the next start, and its queued review runs", async () => {
  const native = (await setup("POST", "/api/projects", { clientId: "up-native", purpose: "Made by 1.0.26, long ago", mode: "bots", members: [botId], leadBotId: botId })).group;
  const card = (await setup("POST", `/api/groups/${native.id}/board/cards`, { clientId: "up-native-card", title: "Old native review", description: "in review", assigneeBotId: botId, writes: false })).card;
  const strip = () => { const groups = join(fixture.info.dataDir, "groups.json"); writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => group.id === native.id ? group : { projectModel, ...group }), null, 2)); };
  await fixture.stop();
  let db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_activity SET at=? WHERE group_id=?").run(Date.now() - 91 * 24 * 60 * 60 * 1000, native.id);
  db.close();
  await restart(); // the boot prune (index.ts bootStep projects.prune) runs on the aged rows
  await fixture.stop();
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation,attempt,project_goal_id,target_thread_id)
    VALUES ('up-review','up-review',NULL,?,'review','bot',?,?,'server',?,'owner',0,1,'up-review-key','queued',?,?,1,?,NULL,'0e2f6a1c-0000-4000-8000-00000000d003')`).run(native.id, botId, botId, native.threadId, at, card.id, card.attempt);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='up-review' WHERE id=?").run(card.id);
  db.close();
  strip();
  const before = model(native.id);
  const read = () => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { const r = ro.prepare("SELECT state,refusal FROM room_requests WHERE id='up-review'").get() as any; return `${r.state}: ${r.refusal}`; } finally { ro.close(); }
  };
  const ran = () => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { const r = ro.prepare("SELECT dispatched_at,result_message_id FROM room_requests WHERE id='up-review'").get() as any; return [r.dispatched_at !== null, r.result_message_id !== null]; } finally { ro.close(); }
  };
  await restart();
  await expect.poll(() => /^(queued: null|running:)/.test(read()), { timeout: 60_000 }).toBe(false);
  const seen = { "projectModel before": before, "run state": (await settings(native.id)).runState, review: read(), ran: ran() };
  expect(seen).toEqual({ "projectModel before": undefined, "run state": "running", review: "done: null", ran: [true, true] });
}, 300_000);

it("W-P10C: the legacy work-roots PUT never re-aims a kept card: a card whose folder slot now holds another folder loses its slot (it asks again, as after a restore); a card whose slot keeps its folder keeps it", async () => {
  // LEDGER P10c (ASTRA :19489 H2): 1.0.25 resolves a card's work_root_index against the current array (index.ts executor writerRoot), and the
  // PUT (project-routes.ts work-roots) replaces the whole array; restore already clears every slot (project-tables.ts restore)
  const project = await oldProject("Slots", 0);
  const [a, b, c] = ["a", "b", "c"].map(n => { const root = join(base, `Slots-${n}`); mkdirSync(root); return root; });
  const put = async (paths: string[]) => api("PUT", `/api/groups/${project.id}/project/work-roots`, { expectedRevision: (await settings(project.id)).revision, roots: paths.map(path => ({ path, label: "Work folder" })) });
  expect((await put([a!, b!])).status).toBe(200);
  const first = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "pc-first", title: "In folder a", description: "slot 0", assigneeBotId: botId, writes: false })).card;
  const second = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "pc-second", title: "In folder b", description: "slot 1", assigneeBotId: botId, writes: false })).card;
  // OPUS r36 Medium: another project's card on its own slot 0 is never touched by this project's PUT
  const other = await oldProject("Slots other", 0);
  const otherRoot = join(base, "Slots-other-a"); mkdirSync(otherRoot);
  await setup("PUT", `/api/groups/${other.id}/project/work-roots`, { expectedRevision: (await settings(other.id)).revision, roots: [{ path: otherRoot, label: "Work folder" }] });
  const third = (await setup("POST", `/api/groups/${other.id}/board/cards`, { clientId: "pc-third", title: "Other project", description: "slot 0", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_work_items SET work_root_index=? WHERE id=?").run(0, first.id);
  db.prepare("UPDATE project_work_items SET work_root_index=? WHERE id=?").run(1, second.id);
  db.prepare("UPDATE project_work_items SET work_root_index=? WHERE id=?").run(0, third.id);
  db.close();
  await restart();
  const slots = () => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("SELECT id,work_root_index FROM project_work_items WHERE id IN (?,?,?)").all(first.id, second.id, third.id) as any[]).map(r => `${r.id === first.id ? "first" : r.id === second.id ? "second" : "other project"} ${r.work_root_index}`).sort(); } finally { ro.close(); } };
  const seen: Record<string, unknown> = {};
  // a stale client puts another folder where a was and keeps b where it was
  seen.replaced = [(await put([c!, b!])).status, ...slots()];
  // and one that only adds a folder at the end moves nothing
  seen.appended = [(await put([c!, b!, a!])).status, ...slots()];
  expect(seen).toEqual({ replaced: [200, "first null", "other project 0", "second 1"], appended: [200, "first null", "other project 0", "second 1"] });
}, 300_000);
it("W-P10C-REPAIR: a start that clears a project's malformed work-roots list also clears its cards' folder slots, so no later list re-aims them", async () => {
  // LEDGER P10c (ASTRA r36 pass 2): the boot repair (project-tables.ts validateProjectRows) is a work_roots writer too
  const project = await oldProject("Slots repair", 0);
  const root = join(base, "Slots-repair-a"); mkdirSync(root);
  await setup("PUT", `/api/groups/${project.id}/project/work-roots`, { expectedRevision: (await settings(project.id)).revision, roots: [{ path: root, label: "Work folder" }] });
  const card = (await setup("POST", `/api/groups/${project.id}/board/cards`, { clientId: "pr-card", title: "In folder a", description: "slot 0", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("UPDATE project_work_items SET work_root_index=0 WHERE id=?").run(card.id);
  db.prepare("UPDATE project_settings SET work_roots=? WHERE group_id=?").run(JSON.stringify([{ path: 7 }]), project.id);
  db.close();
  await restart();
  const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  const seen = { roots: (ro.prepare("SELECT work_roots FROM project_settings WHERE group_id=?").get(project.id) as { work_roots: string }).work_roots, slot: (ro.prepare("SELECT work_root_index FROM project_work_items WHERE id=?").get(card.id) as { work_root_index: number | null }).work_root_index };
  ro.close();
  expect(seen).toEqual({ roots: "[]", slot: null });
}, 300_000);

it("W-P10D: after the update a goal budget still stops bot-started work with no goal: the project's work with no goal since the budget's start counts, settled and running, and is the minutes its line shows; its stop reaches a running wake with no goal; the owner's own message still runs; a finished goal's budget stops nothing", async () => {
  // MAIN-RULING :23911 (REC A). Plain saved wakes exercise the surviving dispatcher with no goal on the request.
  // The goal waits for sign-off, so step 0 leaves it running and the budget can make the admission decision.
  const worker = (await setup("POST", "/api/bots", { name: "Worker", modelSelection: { instanceId: "verification", model: modelId } })).bot.id as string;
  await setup("PATCH", `/api/bots/${worker}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const room = async (name: string) => {
    const made = (await setup("POST", "/api/groups", { name, memberIds: [botId, worker], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    await setup("PATCH", `/api/groups/${made.id}`, { channelProject: { goal: name } });
    return { id: made.id as string, threadId: made.threadId as string };
  };
  const settledP = await room("Goal limit"), done = await room("Goal finished"), shared = await room("Goal and week"), running = await room("Goal running");
  const nextTask = (await setup("POST", `/api/groups/${running.id}/tasks`, { title: "Second budget thread" })).task.threadId as string;
  const doneTask = (await setup("POST", `/api/groups/${done.id}/tasks`, { title: "Finished goal second thread" })).task.threadId as string;
  const wakes = { settled: settledP, done, shared, held: running, next: { ...running, threadId: nextTask }, doneTagged: { ...done, threadId: doneTask } };
  await fixture.stop();
  const now = Date.now(), week = budgetPeriodStart("week", "UTC", now), start = now - 86_400_000;
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const goal = db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES (?,?,'Ship',?,1,?,'[]')");
  const budget = db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,warn_at,created_at) VALUES (?,?,?,?,'UTC',?,?,NULL,?,?)");
  const use = db.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,?,'claude',0,'none',?,1,?)");
  // settled: 100 min goal budget, 90 min of the goal's own work, 10 min with no goal since its start, 30 min with no goal before it
  goal.run("p10d-g1", settledP.id, "awaiting_signoff", start); budget.run("p10d-b1", settledP.id, "p10d-g1", "goal", start, 100, 0.95, start);
  use.run("turn:p10d-1-goal", settledP.id, "p10d-g1", botId, settledP.threadId, 90 * 60_000, start + 1000);
  use.run("turn:p10d-1-none", settledP.id, null, worker, settledP.threadId, 10 * 60_000, now - 60_000);
  use.run("turn:p10d-1-before", settledP.id, null, worker, settledP.threadId, 30 * 60_000, start - 1000);
  // a finished goal: the same rows; its budget stops nothing
  goal.run("p10d-g2", done.id, "done", start); budget.run("p10d-b2", done.id, "p10d-g2", "goal", start, 100, 0.95, start);
  // an older wake still tagged with the finished goal, whose budget had paused: it runs too (another bot and two slots, so nothing else holds it)
  db.prepare("UPDATE project_budgets SET state='paused' WHERE id='p10d-b2'").run();
  db.prepare("UPDATE project_settings SET parallel_cards=2 WHERE group_id=?").run(done.id);
  use.run("turn:p10d-2-goal", done.id, "p10d-g2", botId, done.threadId, 90 * 60_000, start + 1000);
  use.run("turn:p10d-2-none", done.id, null, worker, done.threadId, 10 * 60_000, now - 60_000);
  // a week budget made first and a goal budget from the same start: 40 min of the goal's work and 20 min with no goal = 60 of 100 min
  budget.run("p10d-b3w", shared.id, null, "week", week, 1000, 0.95, week - 2000);
  goal.run("p10d-g3", shared.id, "awaiting_signoff", week); budget.run("p10d-b3", shared.id, "p10d-g3", "goal", week, 100, 0.5, week - 1000);
  use.run("turn:p10d-3-goal", shared.id, "p10d-g3", botId, shared.threadId, 40 * 60_000, Math.min(week + 1000, now));
  use.run("turn:p10d-3-none", shared.id, null, worker, shared.threadId, 20 * 60_000, Math.min(week + 2000, now));
  // running: the goal's own work is 2 s short of its 100 min, so only the held wake's running time takes it over
  goal.run("p10d-g4", running.id, "awaiting_signoff", start); budget.run("p10d-b4", running.id, "p10d-g4", "goal", start, 100, 0.999, start);
  use.run("turn:p10d-4-goal", running.id, "p10d-g4", botId, running.threadId, 100 * 60_000 - 2_000, start + 1000);
  // two slots and another bot for the next wake, so only the budget can hold it while the held wake runs (ev diag1: one slot queues it)
  db.prepare("UPDATE project_settings SET parallel_cards=2 WHERE group_id=?").run(running.id);
  for (const project of [settledP, done, shared, running]) {
    db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(botId, project.id);
  }
  db.close();
  await restart();
  const requestIds = new Map<string,string>();
  const runRow = (key: string) => {
    const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return ro.prepare("SELECT state,outcome_note AS note,refusal FROM room_requests WHERE id=? AND verb='wake'").get(requestIds.get(key)!) as { state: string; note: string | null; refusal: string | null } | undefined; }
    finally { ro.close(); }
  };
  const runOf = (key: string) => runRow(key)?.state ?? "none";
  const outcome = (key: string) => { const row = runRow(key); return !row || row.state === "queued" ? `not started: ${row?.refusal ?? "no refusal"}` : "started"; };
  const startWake = async (key: keyof typeof wakes) => {
    const { id, threadId } = wakes[key], clientId = `p10d-wake-${key}`;
    if (key !== "next" && key !== "doneTagged") {
      const result = await setup("POST", `/api/groups/${id}/project/control/redirect`, {
        clientId, threadId, text: key === "held" ? "Wait for the project budget" : "Continue the inventory",
      });
      requestIds.set(key, result.requestId);
      return;
    }
    // A saved wake to a second member competes with the lead, outside its busy slot.
    const writer = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      writer.exec("PRAGMA busy_timeout=5000");
      writer.prepare(`INSERT INTO room_requests(id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
        admission_key,state,created_at,target_thread_id,project_goal_id,payload_text) VALUES(?,?,?,'wake','murage',?,'server',?,'owner',0,0,?,'queued',?,?,?,?)`)
        .run(clientId, clientId, id, worker, threadId, clientId, Date.now(), threadId, key === "doneTagged" ? "p10d-g2" : null, JSON.stringify({ redirect: "Check totals" }));
    } finally { writer.close(); }
    requestIds.set(key, clientId);
  };
  const ran = (state: string) => ["none", "queued"].includes(state) ? "not started" : "started";
  const messages = async (threadId: string) => (await setup("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
  // the budget lines are Murage activity rows (roomMurageLine): their words are in the row, not in its text
  const budgetLines = async (threadId: string) => (await messages(threadId)).flatMap(m => JSON.stringify(m).match(/Budget reached: [^"]*/g) ?? []);
  const seen: Record<string, unknown> = {};
  await startWake("held");
  await expect.poll(() => runOf("held"), { timeout: 60_000 }).toBe("running");
  await expect.poll(() => existsSync(join(fixture.info.dataDir, "budget-started")), { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => (await setup("GET", `/api/groups/${running.id}/project`)).budgets.find((entry: any) => entry.id === "p10d-b4")?.state, { timeout: 5_000 }).toBe("paused");
  await startWake("next");
  // The next wake must reach admission before the same worker starts the finished goal's wake in another room.
  await expect.poll(() => outcome("next"), { timeout: 60_000 }).toMatch(/^not started: (budget_reached|project_paused)$/);
  seen.next = outcome("next");
  for (const name of ["doneTagged", "settled", "done", "shared"] as const) await startWake(name);
  // A missing stop must fail on the durable request, not time out waiting for the busy lead.
  await expect.poll(() => ["done", "doneTagged", "shared"].every(key => ran(runOf(key)) === "started"), { timeout: 60_000 }).toBe(true).catch(() => undefined);
  for (const name of ["settled", "done", "shared", "doneTagged"]) seen[name] = outcome(name);
  // the stop is deferred out of the admission check (project-budgets.ts evaluate), and the project timer evaluates every 30 s too
  const heldNow = () => { const row = runRow("held"); return row?.state === "running" ? "still running" : `${row?.state}: ${row?.note}`; };
  await expect.poll(heldNow, { timeout: 45_000, interval: 500 }).not.toBe("still running").catch(() => undefined);
  seen.held = heldNow();
  writeFileSync(join(fixture.info.dataDir, "budget-gate"), "");
  seen.lines = { settled: await budgetLines(settledP.threadId), running: (await budgetLines(running.threadId)).length };
  // the owner's own message in the project at its limit still gets its reply (P5, work-admission.ts step 14 owner exemption)
  const replies = async () => (await messages(settledP.threadId)).filter(m => m.role === "bot" && m.kind === "text" && m.turnId).length;
  const before = await replies();
  const sent = await api("POST", `/api/groups/${settledP.id}/messages`, { text: "How far did the plan get?", threadId: settledP.threadId });
  await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before).catch(() => undefined);
  seen.owner = sent.status < 300 && (await replies()) > before ? "replied" : `not replied (${sent.status})`;
  expect(seen).toEqual({
    // refused by the budget: budget_reached, or project_paused once the budget has paused the goal (project-budgets.ts evaluate)
    "settled": expect.stringMatching(/^not started: (budget_reached|project_paused)$/),
    "done": "started",
    "doneTagged": "started",
    "shared": "started",
    "next": expect.stringMatching(/^not started: (budget_reached|project_paused)$/),
    "held": expect.stringMatching(/: Budget reached/),
    "lines": { settled: ["Budget reached: 1 h 40 of 1 h 40. Raise it or stop."], running: 1 },
    "owner": "replied",
  });
}, 300_000);

it("W-P10D-ROLLUP: the boot rollup of usage older than 90 days keeps an open goal's rows with no goal since its period_start, so a goal budget that started 100 days ago still counts them", async () => {
  // MAIN-RULING :23911 term 2. A rollup bucket is one day and takes the day's first time, so rows with no goal from before and after the goal's
  // start on that day would become one row dated before the start, and the goal's budget would stop counting the later ones.
  const worker = (await setup("POST", "/api/bots", { name: "Old worker", modelSelection: { instanceId: "verification", model: modelId } })).bot.id as string;
  await setup("PATCH", `/api/bots/${worker}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const made = (await setup("POST", "/api/groups", { name: "Old goal", memberIds: [botId, worker], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
  await setup("PATCH", `/api/groups/${made.id}`, { channelProject: { goal: "Old goal" } });
  await fixture.stop();
  const day = Math.floor((Date.now() - 100 * 86_400_000) / 86_400_000) * 86_400_000, start = day + 12 * 3_600_000;
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES ('p10d-g5',?,'Ship','awaiting_signoff',1,?,'[]')").run(made.id, start);
  db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,warn_at,created_at) VALUES ('p10d-b5',?,'p10d-g5','goal','UTC',?,60,NULL,0.95,?)").run(made.id, start, start);
  const use = db.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,NULL,?,?,'claude',0,'none',?,1,?)");
  use.run("turn:p10d-5-before", made.id, worker, made.threadId, 30 * 60_000, start - 3_600_000); // the same day, before the goal started
  use.run("turn:p10d-5-after", made.id, worker, made.threadId, 60 * 60_000, start + 3_600_000);  // 60 of 60 min since it started
  db.close();
  await restart(); // boot rolls up the usage older than 90 days
  const wake = await setup("POST", `/api/groups/${made.id}/project/control/redirect`, { clientId: "p10d-previous-usage", threadId: made.threadId, text: "Continue the inventory" });
  await new Promise(resolve => setTimeout(resolve, 5_000)); // as long as W-P10D's finished goal needed to start
  const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  const run = ro.prepare("SELECT state,refusal FROM room_requests WHERE id=? AND verb='wake' AND project_goal_id IS NULL").get(wake.requestId) as { state: string; refusal: string | null } | undefined;
  const kept = (ro.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE settle_key='turn:p10d-5-after'").get() as { n: number }).n;
  ro.close();
  expect({ card: !run || run.state === "queued" ? `not started: ${run?.refusal ?? "no refusal"}` : "started", kept }).toEqual({ card: expect.stringMatching(/^not started: (budget_reached|project_paused)$/), kept: 1 });
}, 300_000);

it("W-P10D-PENDING: a goal budget stops the exact wake still awaiting provider acceptance and releases the room for the owner", async () => {
  const { id, threadId } = await oldProject("Pending wake", 0);
  const marker = (name: string) => join(fixture.info.dataDir, "pending-" + name);
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const start = Date.now() - 86_400_000;
  db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(botId, id);
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES ('pending-goal',?,'Ship','awaiting_signoff',1,?,'[]')").run(id, start);
  db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,warn_at,created_at) VALUES ('pending-limit',?,'pending-goal','goal','UTC',?,120,0.95,?)").run(id, start, start);
  db.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES ('turn:pending',?,'pending-goal',?,?,'claude',0,'none',?,1,?)").run(id, botId, threadId, 90 * 60_000, start + 1000);
  db.close();
  writeFileSync(marker("hold"), "");
  await restart();
  const route = `/api/groups/${id}`;
  try {
    const { requestId } = await setup("POST", route + "/project/control/redirect", { clientId: "pending-wake", threadId, text: "Wait for the project budget" });
    await expect.poll(() => existsSync(marker("id")) && existsSync(marker("started")), { timeout: 30_000 }).toBe(true);
    const turnId = readFileSync(marker("id"), "utf8");
    const { budgets } = await setup("GET", route + "/project");
    const pending = budgets.find((b: any) => b.id === "pending-limit");
    const { budget } = await setup("PATCH", route + "/project/budget", {
      budgetId: "pending-limit", periodStart: pending.periodStart, expectedRevision: pending.revision, maxWorkMinutes: 90,
    });
    expect(budget.state).toBe("paused");
    expect(existsSync(marker("closed"))).toBe(false);
    writeFileSync(marker("accept"), "");
    const request = async () => (await setup("GET", route + "/requests")).requests.find((r: any) => r.id === requestId);
    const until = Date.now() + 10_000;
    while ((!existsSync(marker("closed")) || (await request()).state === "running") && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
    const receipt = existsSync(marker("closed")) ? JSON.parse(readFileSync(marker("closed"), "utf8")) : null;
    expect({ receipt, wake: await request() }).toMatchObject({
      receipt: { threadId, turnId, closed: true }, wake: { state: "failed", outcomeNote: "Budget reached" },
    });
    writeFileSync(marker("engine"), "");
    await setup("POST", route + "/messages", { threadId, text: "What is left to do?" });
    await expect.poll(async () => (await setup("GET", `/api/threads/${threadId}/messages`)).messages.some((m: any) =>
      m.role === "bot" && m.kind === "text" && m.turnId && m.turnId !== turnId), { timeout: 30_000 }).toBe(true);
  } finally {
    writeFileSync(marker("accept"), "");
    writeFileSync(marker("engine"), "");
  }
}, 90_000);

it.each([false, true])("W-P10D-LIMIT: Remove limit acts only on the goal named at upgrade, later period limit %s", async later => {
  const { id, threadId } = await oldProject(`Goal offer ${later}`, 0);
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const at = Date.now() - 60_000;
  db.prepare("UPDATE project_settings SET work_profile=? WHERE group_id=?").run(later ? "ask" : "auto-in-roots", id);
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES (?,?,'Ship','awaiting_signoff',1,?,'[]')").run("offer-" + id, id, at);
  db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,created_at) VALUES (?,?,?,'goal','UTC',?,100,?)").run("limit-" + id, id, "offer-" + id, at, at);
  if (later) db.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,NULL,?,?,'claude',0,'none',?,1,?)").run("turn:" + id, id, botId, threadId, 50 * 60_000, Date.now());
  db.close();
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...g }) => g.id === id ? g : { projectModel, ...g })));
  rmSync(updatesFile(), { force: true }); // W-P04-STEP0 leaves an unreadable upgrade record.
  await restart();
  const route = `/api/groups/${id}/project`;
  const offered = (await lines(threadId)).some(m => m.text.includes("limit of 100 min"));
  const period = later ? (await setup("POST", route + "/budget", { period: "week", tz: "UTC", maxWorkMinutes: 45 })).budget : null;
  const target = (await setup("GET", route)).budgets.find((b: { id: string }) => b.id === "limit-" + id);
  const remove = () => api("POST", route + "/limit", { choice: "remove", budgetId: target.id, periodStart: target.periodStart, expectedRevision: target.revision });
  const first = await remove(), repeat = await remove();
  const { budgets, settings } = await setup("GET", route);
  expect({ offered, runState: settings.runState, first: first.body?.choice, repeat: repeat.body?.choice, kept: budgets.map((b: any) => b.id) }).toEqual({
    offered: true, runState: later ? "paused" : "running", first: "removed", repeat: "removed", kept: period ? [period.id] : [],
  });
}, 60_000);

// P04b (MAIN :41413 (3), MAIN-RULING :41623): before projects.update1026 changes a row it writes a project-only copy (projects.db with the prior
// values of the columns the start-up pass writes, the id/projectModel/folder pin of groups.json, project-updates.json as it was) to
// backups/projects-before-1.0.26; a copy that fails changes no row, and a copy already there is kept as it is.
// MAIN-RULING :41623 (6)(f): the whole-file expectations of a2506c76b5 (messages.db copied byte for byte) are rewritten for the project-only copy.
it("W-P04B-COPY: on 1.0.25 data the update copies the project files before it changes a row; a failed copy changes no row and holds the project's queued work; the copy is byte-equal and kept", async () => {
  const p = await oldProject("Copy first", 0);
  const reviewed = (await setup("POST", `/api/groups/${p.id}/board/cards`, { clientId: "cp-review-card", title: "Reviewed card", description: "in review", assigneeBotId: botId, writes: false })).card;
  const data = fixture.info.dataDir, copy = join(data, "backups", "projects-before-1.0.26"), groups = join(data, "groups.json");
  const read = (path: string) => existsSync(path) ? readFileSync(path) : null;
  await fixture.stop();
  const db = new DatabaseSync(join(data, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id=?").run(p.id);
  // ASTRA p04backup r1: a review 1.0.25 queued, with no goal; only the update's pause (or the hold when it cannot run) keeps it from starting
  db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation,attempt,project_goal_id,target_thread_id)
    VALUES ('cp-review','cp-review',NULL,?,'review','bot',?,?,'server',?,'owner',0,1,'cp-review-key','queued',?,?,1,?,NULL,'0e2f6a1c-0000-4000-8000-00000000d002')`).run(p.id, botId, botId, p.threadId, Date.now() - 60_000, reviewed.id, reviewed.attempt);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='cp-review' WHERE id=?").run(reviewed.id);
  db.prepare("UPDATE project_activity SET detail=json_remove(detail,'$.app') WHERE group_id=? AND kind='settings'").run(p.id); db.close();
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...g }) => g.id === p.id ? g : { projectModel, ...g }), null, 2));
  const review = () => {
    const ro = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try { const row = ro.prepare("SELECT state,refusal FROM room_requests WHERE id='cp-review'").get() as { state: string; refusal: string | null }; return `${row.state}: ${row.refusal}`; } finally { ro.close(); }
  };
  writeFileSync(updatesFile(), "{}\n");
  rmSync(join(data, "backups"), { recursive: true, force: true });
  writeFileSync(join(data, "backups"), "not a folder"); // the copy cannot be made
  await restart();
  const seen: Record<string, unknown> = {};
  seen["copy failed: profile, lines, model, entry"] = [(await settings(p.id)).workProfile, (await lines(p.threadId)).length, model(p.id) ?? null, Object.hasOwn(entries(), p.id)];
  // the executor's admission has seen the review once it leaves "queued: null"
  await expect.poll(review, { timeout: 30_000 }).not.toBe("queued: null");
  seen["copy failed: queued review, run state"] = [review(), (await settings(p.id)).runState];
  await fixture.stop();
  rmSync(join(data, "backups"));
  const before = { updates: read(updatesFile()), group: priorGroup(p.id) };
  await restart();
  const backupRow = () => (copyRows("project_settings", p.id)?.[0] as { work_profile?: string } | undefined)?.work_profile ?? null;
  // groups.json: only the id and the fields the update sets; the record as it was
  seen["copied: groups.json entry, record byte-equal"] = [existsSync(join(copy, "groups.json")) ? (JSON.parse(readFileSync(join(copy, "groups.json"), "utf8")) as any[]).find(g => g.id === p.id) ?? null : null,
    Boolean(before.updates?.equals(read(join(copy, "project-updates.json")) ?? Buffer.alloc(0)))];
  seen["copied before the change: copy, live"] = existsSync(copy) ? [backupRow(), (await settings(p.id)).workProfile] : null;
  seen["copied before the change: model in copy, live"] = existsSync(copy) ? [(JSON.parse(readFileSync(join(copy, "groups.json"), "utf8")) as any[]).find(g => g.id === p.id)?.projectModel ?? null, model(p.id)] : null;
  const first = ["groups.json", "project-updates.json", "projects.db"].map(name => read(join(copy, name)));
  await restart();
  seen["next start: copy kept"] = ["groups.json", "project-updates.json", "projects.db"].map((name, i) => Boolean(first[i]?.equals(read(join(copy, name)) ?? Buffer.alloc(0))));
  expect(seen).toEqual({
    "copy failed: profile, lines, model, entry": ["ask", 0, null, false],
    "copy failed: queued review, run state": ["queued: project_paused", "running"],
    "copied: groups.json entry, record byte-equal": [before.group, true],
    "copied before the change: copy, live": ["ask", "auto-in-roots"],
    "copied before the change: model in copy, live": [null, 2],
    "next start: copy kept": [true, true, true],
  });
}, 180_000);

// P04b witnesses (a) to (g) of MAIN-RULING :41623 (6). Every one enters through the real start (restart -> index.ts bootStep updateProjectsTo1026).
const copyDir = () => join(fixture.info.dataDir, "backups", "projects-before-1.0.26");
async function withBlockedCopy<T>(block: "parent" | "unreadable" | "copy", run: () => Promise<T>): Promise<T> {
  const folder = block === "copy" ? copyDir() : join(fixture.info.dataDir, "backups");
  if (process.platform !== "win32") {
    chmodSync(folder, block === "unreadable" ? 0o000 : 0o555);
    try { return await run(); }
    finally {
      const current = existsSync(folder) ? folder : `${folder}.removing`;
      if (existsSync(current)) chmodSync(current, 0o755);
    }
  }
  // Deny rename on the copy, and deny write sharing only on the directory under test.
  const lock = spawn(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -Name Fixture -Namespace Copy -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string path, uint access, uint share, System.IntPtr security, uint disposition, uint flags, System.IntPtr template);
'@
    function Hold($path, $share) {
      $h = [Copy.Fixture]::CreateFile($path, 1, $share, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
      if ($h.IsInvalid) { throw 'Cannot lock fixture' }
      $h
    }
    $copy = Hold $env:FIXTURE_COPY ${block === "copy" ? 1 : 3}
    ${block === "copy" ? "" : `$parent = Hold $env:FIXTURE_PARENT ${block === "unreadable" ? 0 : 1}`}
    [Console]::WriteLine('ready')
    [Console]::ReadLine() | Out-Null
  `], { windowsHide: true, env: { ...fixturePlatformEnv(), FIXTURE_COPY: copyDir(), FIXTURE_PARENT: folder } });
  try {
    let output = "";
    for await (const chunk of lock.stdout) {
      output += chunk;
      if (output.includes("\n")) break;
    }
    expect(output.trim(), "directory handles acquired").toBe("ready");
    expect(() => renameSync(copyDir(), `${copyDir()}.removing`)).toThrow(expect.objectContaining({ code: expect.stringMatching(/^E(BUSY|ACCES|PERM)$/) }));
    if (block === "unreadable") expect(() => readdirSync(folder)).toThrow(expect.objectContaining({ code: expect.stringMatching(/^E(BUSY|ACCES|PERM)$/) }));
    return await run();
  } finally {
    lock.stdin.end();
    await waitForExit(lock);
  }
}
/** With the server stopped: the fields of the project's groups.json entry the update sets, as they are before it runs. */
function priorGroup(groupId: string) {
  const group = (JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[]).find(g => g.id === groupId);
  return { id: groupId, ...(group?.projectModel === undefined ? {} : { projectModel: group.projectModel }), ...(group?.folderId === undefined ? {} : { folderId: group.folderId }) };
}
/** The rows of the copy's projects.db for one project; null when the copy has no such database. */
function copyRows(table: string, groupId: string): Array<Record<string, unknown>> | null {
  const file = join(copyDir(), "projects.db");
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(`SELECT * FROM ${table} WHERE group_id=? ORDER BY 1`).all(groupId) as Array<Record<string, unknown>>; } catch { return null; } finally { db.close(); }
}
const filesUnder = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)) : [];
/** restic exclude semantics, read from the shipped Cloud list as it is (server/cloud-home/backup-excludes.test.ts uses the same reading). */
const cloudPatterns = readFileSync(new URL("../deploy/cloud-home/backup-excludes.txt", import.meta.url), "utf8").split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
const cloudExcluded = (path: string) => cloudPatterns.some(pattern => {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return (pattern.startsWith("/") ? new RegExp(`^${body}(/.*)?$`) : new RegExp(`(^|/)${body}(/.*)?$`)).test(path);
});
/** The copy's files the Cloud backup takes: the data folder is /data/home on a Cloud home (murage-backup SOURCE /data). */
const cloudSelected = () => filesUnder(copyDir()).filter(file => !cloudExcluded(`/data/home/${relative(fixture.info.dataDir, file)}`));
const holding = (files: string[], word: string) => files.filter(file => readFileSync(file).includes(word)).map(file => relative(copyDir(), file));
/** With the server stopped: the project as 1.0.25 left it (no projectModel, no entry, no 1.0.26 mark), and no copy yet. */
function as1025(groupId: string) {
  const data = fixture.info.dataDir, groups = join(data, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...g }) => g.id === groupId ? g : { projectModel, ...g }), null, 2));
  const all = existsSync(updatesFile()) ? entries() : {}; delete all[groupId]; writeFileSync(updatesFile(), `${JSON.stringify(all, null, 2)}\n`);
  const db = new DatabaseSync(join(data, "messages.db"));
  try { db.prepare("UPDATE project_activity SET detail=json_remove(detail,'$.app') WHERE group_id=? AND kind='settings'").run(groupId); } finally { db.close(); }
  rmSync(join(data, "backups"), { recursive: true, force: true });
}
const remember = async (actionId: string, text: string) => {
  const reply = await api("POST", "/api/memory/action", { action: "remember", actionId, text });
  if (reply.status !== 200) throw new Error(`setup: remember refused ${reply.status} ${JSON.stringify(reply.body)}`);
  return String(reply.body.record.id);
};
const forgetRecord = (id: string) => api("POST", "/api/memory/action", { action: "forget", kind: "record", id });
const roomIdle = (groupId: string, threadId: string) => expect.poll(async () => {
  const { groups } = await setup("GET", "/api/bots?messages=0");
  const group = groups.find((row: { id: string }) => row.id === groupId);
  return group && !group.workingThreads[threadId];
}, { timeout: 30_000 }).toBe(true);

it("W-P04B-ROWS (a): the copy holds the updated project's prior goal state, queued request, settings and groups.json fields, and no free text", async () => {
  const p = await oldProject("Rows copy", 0);
  const card = (await setup("POST", `/api/groups/${p.id}/board/cards`, { clientId: "rows-card", title: "Rows card", description: "in review", assigneeBotId: botId, writes: false })).card;
  await fixture.stop();
  const data = fixture.info.dataDir, db = new DatabaseSync(join(data, "messages.db"));
  db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id=?").run(p.id);
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,state_reason,created_at) VALUES ('rows-goal',?,'Rows goal','working','Owner plan note Quillmarsh',?)").run(p.id, Date.now() - 120_000);
  db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,work_item_id,card_generation,attempt,project_goal_id,target_thread_id)
    VALUES ('rows-review','rows-review',NULL,?,'review','bot',?,?,'server',?,'owner',0,1,'rows-review-key','queued',?,?,1,?,NULL,'0e2f6a1c-0000-4000-8000-00000000d003')`).run(p.id, botId, botId, p.threadId, Date.now() - 60_000, card.id, card.attempt);
  db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id='rows-review' WHERE id=?").run(card.id);
  const prior = {
    settings: db.prepare("SELECT work_profile,run_state,revision FROM project_settings WHERE group_id=?").get(p.id),
    goal: db.prepare("SELECT id,state,revision FROM project_goals WHERE id='rows-goal'").get(),
    request: db.prepare("SELECT id,state,finished_at,project_goal_id FROM room_requests WHERE id='rows-review'").get(),
  };
  db.close();
  as1025(p.id);
  const group = priorGroup(p.id);
  await restart();
  const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
  const after = { goal: (live.prepare("SELECT state FROM project_goals WHERE id='rows-goal'").get() as { state: string }).state, profile: (live.prepare("SELECT work_profile FROM project_settings WHERE group_id=?").get(p.id) as { work_profile: string }).work_profile };
  live.close();
  const pick = (row: Record<string, unknown> | undefined, keys: string[]) => row ? Object.fromEntries(keys.map(key => [key, row[key]])) : null;
  expect({
    changed: after,
    settings: pick(copyRows("project_settings", p.id)?.[0], ["work_profile", "run_state", "revision"]),
    goal: pick(copyRows("project_goals", p.id)?.find(row => row.id === "rows-goal"), ["id", "state", "revision", "had_state_reason"]),
    request: pick(copyRows("room_requests", p.id)?.find(row => row.id === "rows-review"), ["id", "state", "finished_at", "project_goal_id"]),
    groups: existsSync(join(copyDir(), "groups.json")) ? (JSON.parse(readFileSync(join(copyDir(), "groups.json"), "utf8")) as any[]).find(g => g.id === p.id) ?? null : null,
    note: holding(filesUnder(copyDir()), "Quillmarsh"),
  }).toEqual({
    changed: { goal: "paused", profile: "auto-in-roots" },
    settings: prior.settings, goal: { ...prior.goal as object, had_state_reason: 1 }, request: prior.request,
    groups: group, note: [],
  });
}, 180_000);

it("W-P04B-RETRY (ASTRA 6d5ee27d67): a parked queued request the update cancels keeps its next-look time and attempts in the copy", async () => {
  const p = await oldProject("Retry copy", 0);
  await fixture.stop();
  const data = fixture.info.dataDir, db = new DatabaseSync(join(data, "messages.db"));
  // an old goal paused under 1.0.25 (retired) whose own bot work waits parked: the start-up pass cancels it (cancelRetiredGoalWork)
  db.prepare("INSERT INTO project_goals (id,group_id,title,state,created_at) VALUES ('retry-goal',?,'Retry goal','paused',?)").run(p.id, Date.now() - 120_000);
  db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,project_goal_id,refusal)
    VALUES ('retry-ask','retry-ask',NULL,?,'ask','bot',?,?,'server',?,'owner',0,1,'retry-ask-key','queued',?,'retry-goal','retained_unresolved')`).run(p.id, botId, botId, p.threadId, Date.now() - 60_000);
  const retryAt = Date.now() + 3_600_000;
  db.prepare("INSERT INTO room_request_retry (request_id,retry_at,attempts) VALUES ('retry-ask',?,4)").run(retryAt);
  db.close();
  as1025(p.id);
  await restart();
  const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
  const after = { state: (live.prepare("SELECT state FROM room_requests WHERE id='retry-ask'").get() as { state: string }).state, retry: live.prepare("SELECT 1 FROM room_request_retry WHERE request_id='retry-ask'").get() ?? null };
  live.close();
  const request = copyRows("room_requests", p.id)?.find(row => row.id === "retry-ask");
  expect({
    after,
    request: request ? { state: request.state, refusal: request.refusal } : null,
    retry: copyRows("room_request_retry", p.id)?.map(row => ({ request_id: row.request_id, retry_at: row.retry_at, attempts: row.attempts })) ?? null,
  }).toEqual({
    after: { state: "cancelled", retry: null },
    request: { state: "queued", refusal: "retained_unresolved" },
    retry: [{ request_id: "retry-ask", retry_at: retryAt, attempts: 4 }],
  });
}, 180_000);

it("W-P04B-NOWORDS (b)+(g): no chat line, memory row, forgotten line or deleted conversation's owner send is in any byte of the copy or of what the Cloud backup selects from it", async () => {
  const p = await oldProject("No words", 0);
  await setup("POST", `/api/groups/${p.id}/messages`, { text: "Chat marker Brindlewick stays in the chat.", threadId: p.threadId }); await roomIdle(p.id, p.threadId);
  const side = (await setup("POST", `/api/groups/${p.id}/tasks`, { title: "Side" })).task.threadId as string;
  await setup("POST", `/api/groups/${p.id}/messages`, { text: "Deleted send Corvellane goes with its chat.", threadId: side }); await roomIdle(p.id, side);
  const kept = await remember("p04b-kept", "The kept line says Dunmarrow.");
  const forgotten = await remember("p04b-forgotten", "The forgotten line says Ashkettle.");
  expect((await forgetRecord(forgotten)).status, "setup: the owner forgets a line before the update").toBe(200);
  expect((await api("DELETE", `/api/groups/${p.id}/tasks/${side}`)).status, "setup: the owner deletes the conversation before the update").toBe(200);
  await fixture.stop();
  // a 1.0.25 delete that left the send's words for the start to erase (boot-recoveries.ts runs after the update's step)
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const sends = db.prepare("UPDATE room_requests SET payload_text='Deleted send Corvellane goes with its chat.' WHERE verb='owner_send' AND COALESCE(target_thread_id,root_thread_id)=?").run(side).changes;
  db.close();
  expect(sends, "setup: the deleted conversation's owner send holds its words").toBeGreaterThan(0);
  as1025(p.id);
  await restart();
  const words = ["Brindlewick", "Corvellane", "Dunmarrow", "Ashkettle"];
  const selected = cloudSelected();
  const before = {
    made: existsSync(join(copyDir(), "projects.db")),
    folder: Object.fromEntries(words.map(word => [word, holding(filesUnder(copyDir()), word)])),
    cloud: Object.fromEntries(words.map(word => [word, holding(selected, word)])),
    selectedProjects: selected.includes(join(copyDir(), "projects.db")),
  };
  const later = await forgetRecord(kept);
  expect({ before, later: [later.status, existsSync(copyDir())] }).toEqual({
    before: { made: true, folder: Object.fromEntries(words.map(word => [word, []])), cloud: Object.fromEntries(words.map(word => [word, []])), selectedProjects: true },
    later: [200, false],
  });
}, 180_000);

// Erasure witnesses use an existing copy on both pins, even if the boot under test did not make one.
const ensureEraseCopy = () => {
  const snapshot = join(copyDir(), "projects.db");
  if (existsSync(snapshot)) return;
  mkdirSync(copyDir(), { recursive: true, mode: 0o700 });
  writeFileSync(snapshot, "Project recovery fixture.");
};

it("W-P04B-WHEN (c): a start with only a project made by 1.0.26, and a start with every project at projectModel 2, make no copy", async () => {
  const made = await oldProject("Made new", 0);
  await fixture.stop();
  // its first restart: no projectModel yet, but made by 1.0.26 (its settings row carries the mark)
  const groups = join(fixture.info.dataDir, "groups.json");
  writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...g }) => g.id === made.id ? g : { projectModel, ...g }), null, 2));
  rmSync(join(fixture.info.dataDir, "backups"), { recursive: true, force: true });
  await restart();
  const seen: Record<string, unknown> = { "made by 1.0.26": existsSync(copyDir()) };
  await fixture.stop();
  // every project at projectModel 2, one with no entry in the record
  const all = entries(); delete all[made.id]; writeFileSync(updatesFile(), `${JSON.stringify(all, null, 2)}\n`);
  rmSync(join(fixture.info.dataDir, "backups"), { recursive: true, force: true });
  await restart();
  seen["all at projectModel 2"] = [existsSync(copyDir()), model(made.id)];
  // a 1.0.25 project (no 1.0.26 mark): projectModel 2 alone, and the record's entry alone, each say it was updated
  const old = await oldProject("Old updated", 0);
  await fixture.stop();
  as1025(old.id);
  const withModel = JSON.parse(readFileSync(groups, "utf8")) as any[];
  writeFileSync(groups, JSON.stringify(withModel.map(g => g.id === old.id ? { ...g, projectModel: 2 } : g), null, 2));
  await restart();
  seen["1.0.25 project at projectModel 2, no entry"] = existsSync(copyDir());
  await fixture.stop();
  as1025(old.id);
  writeFileSync(updatesFile(), `${JSON.stringify({ ...entries(), [old.id]: { updatedAt: Date.now(), keepAsking: false } }, null, 2)}\n`);
  await restart();
  seen["1.0.25 project with an entry, no projectModel"] = existsSync(copyDir());
  await fixture.stop(); as1025(old.id);
  const saved = readFileSync(updatesFile());
  writeFileSync(updatesFile(), "{");
  try {
    await restart();
    seen["1.0.25 project with an unreadable record"] = existsSync(join(copyDir(), "projects.db"));
  } finally { writeFileSync(updatesFile(), saved); }
  expect(seen).toEqual({
    "made by 1.0.26": false,
    "all at projectModel 2": [false, 2],
    "1.0.25 project at projectModel 2, no entry": false,
    "1.0.25 project with an entry, no projectModel": false,
    "1.0.25 project with an unreadable record": true,
  });
}, 180_000);

it("W-P04B-FORGET (d): an owner Forget after the update removes the copy and answers done; a copy it cannot remove makes it Not finished: rescue-copy naming it", async () => {
  const p = await oldProject("Forget copy", 0);
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  const answer = (reply: { status: number; body: any }) => ({ status: reply.status, pending: (reply.body?.pending ?? []).includes("rescue-copy"), places: (reply.body?.rescueCopies ?? []).map((copy: { place: string }) => copy.place).filter((place: string) => place.includes("projects-before-1.0.26")) });
  const seen: Record<string, unknown> = {};
  seen.removed = [answer(await forgetRecord(await remember("p04b-forget-1", "A line to forget, Elmscroft."))), existsSync(copyDir())];
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  seen.unremovable = await withBlockedCopy("parent", async () => [answer(await forgetRecord(await remember("p04b-forget-2", "Another line to forget, Fallowmere."))), existsSync(join(copyDir(), "projects.db"))]);
  seen.unreadable = await withBlockedCopy("unreadable", async () => answer(await forgetRecord(await remember("p04b-forget-4", "A line forgotten past a closed folder, Harrowby."))).pending);
  // with the copy removable again the next Forget takes it and the rescue-copy debt clears
  seen.after = [answer(await forgetRecord(await remember("p04b-forget-3", "A third line, Greywater."))), existsSync(copyDir())];
  expect(seen).toEqual({
    removed: [{ status: 200, pending: false, places: [] }, false],
    unremovable: [{ status: 200, pending: true, places: [join(dataDirLeasePaths(fixture.info.dataDir).canonicalDataDir, "backups", "projects-before-1.0.26")] }, true],
    unreadable: true,
    after: [{ status: 200, pending: false, places: [] }, false],
  });
}, 180_000);

it("W-P04B-FORGET-REFUSED: an owner Forget refused before its stamp is written removes nothing, the copy included; the next Forget takes it", async () => {
  // If the H211 stamp cannot be written, the request never reaches erasure and leaves the copy in place.
  const p = await oldProject("Refused Forget copy", 0);
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  const id = await remember("p04b-refused-1", "A line kept through a refused Forget, Thornwick.");
  const stampTrigger = (sql: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID"); db.exec(sql); } finally { db.close(); }
  };
  await fixture.stop();
  stampTrigger("CREATE TRIGGER p04b_refuse_stamp BEFORE INSERT ON transcript_index_state WHEN NEW.name LIKE 'forget_stamp_1026:%' BEGIN SELECT RAISE(ABORT,'fixture: no stamp'); END");
  await restart();
  const refused = await forgetRecord(id);
  const seen: Record<string, unknown> = { refused: [refused.status, JSON.stringify(refused.body ?? {}).includes("MEMORY_FORGET_NOT_STARTED"), existsSync(join(copyDir(), "projects.db"))] };
  await fixture.stop();
  stampTrigger("DROP TRIGGER p04b_refuse_stamp");
  await restart();
  const done = await forgetRecord(id);
  seen.after = [done.status, (done.body?.pending ?? []).includes("rescue-copy"), existsSync(copyDir())];
  expect(seen).toEqual({ refused: [500, true, true], after: [200, false, false] });
}, 180_000);

it("W-P04B-DELETE (e): the owner deleting a conversation or a project removes the copy; a copy that cannot go stops the delete before it changes anything", async () => {
  const p = await oldProject("Delete copy", 0);
  const side = (await setup("POST", `/api/groups/${p.id}/tasks`, { title: "Side" })).task.threadId as string;
  const kept = (await setup("POST", `/api/groups/${p.id}/tasks`, { title: "Kept" })).task.threadId as string;
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  const seen: Record<string, unknown> = {};
  const refused = await withBlockedCopy("parent", async () => (await api("DELETE", `/api/groups/${p.id}/tasks/${kept}`)).status);
  const listed = (threadId: string) => ((JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[]).find(g => g.id === p.id)?.tasks ?? []).some((task: any) => task.threadId === threadId);
  seen["unremovable: conversation delete"] = [refused! >= 400, listed(kept), existsSync(join(copyDir(), "projects.db"))];
  seen["conversation delete"] = [(await api("DELETE", `/api/groups/${p.id}/tasks/${side}`)).status, existsSync(copyDir())];
  const routineId = String((await setup("POST", "/api/routines", { botId, name: "Delete copy routine", prompt: "Write the weekly notes.", target: "room-goal", groupId: p.id, enabled: true,
    schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } })).routine.id);
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  const refusedProject = await withBlockedCopy("parent", async () => (await api("DELETE", `/api/groups/${p.id}`)).status);
  const routine = (await setup("GET", "/api/routines")).routines.find((r: any) => r.id === routineId);
  seen["unremovable: project delete"] = [refusedProject! >= 400, (JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[]).some(g => g.id === p.id), routine?.enabled ?? null, existsSync(join(copyDir(), "projects.db"))];
  // a bot delete (its conversations go): refused whole while the copy cannot go, then removes it
  const doomed = (await setup("POST", "/api/bots", { name: "Copy bot", modelSelection: { instanceId: "verification", model: modelId } })).bot.id as string;
  const chat = (await setup("POST", `/api/bots/${doomed}/tasks`, { title: "Copy direct chat" })).task.threadId as string;
  const direct = `/api/bots/${doomed}/tasks/${chat}`;
  seen["unremovable: direct chat delete"] = await withBlockedCopy("parent", async () => [(await api("DELETE", direct)).status >= 400, existsSync(copyDir())]);
  seen["direct chat delete"] = [(await api("DELETE", direct)).status, existsSync(copyDir())];
  ensureEraseCopy();
  const refusedBot = await withBlockedCopy("parent", async () => (await api("DELETE", `/api/bots/${doomed}`)).status);
  const botListed = async () => ((await setup("GET", "/api/bots")).bots as any[]).some(b => b.id === doomed);
  seen["unremovable: bot delete"] = [refusedBot! >= 400, await botListed(), existsSync(join(copyDir(), "projects.db"))];
  seen["bot delete"] = [(await api("DELETE", `/api/bots/${doomed}`)).status, await botListed(), existsSync(copyDir())];
  await fixture.stop(); as1025(p.id); await restart();
  ensureEraseCopy();
  seen["project delete"] = [existsSync(copyDir()), (await api("DELETE", `/api/groups/${p.id}`)).status, existsSync(copyDir())];
  expect(seen).toEqual({
    "unremovable: conversation delete": [true, true, true],
    "conversation delete": [200, false],
    "unremovable: project delete": [true, true, true, true],
    "unremovable: direct chat delete": [true, true],
    "direct chat delete": [200, false],
    "unremovable: bot delete": [true, true, true],
    "bot delete": [200, false, false],
    "project delete": [true, 200, false],
  });
}, 180_000);


it("W-P04B-BOOT-CLEANUP: boot discards an empty handoff chat and keeps the pre-update recovery copy", async () => {
  const p = await oldProject("Boot cleanup copy", 0);
  const stagedId = (await setup("POST", "/api/bots", { name: "Discard copy fixture", modelSelection: { instanceId: "verification", model: modelId } })).bot.id as string;
  await fixture.stop(); as1025(p.id);
  const orphan = "ho-0123456789abcdef01234567";
  const rosterFile = [join(fixture.info.dataDir, ".murage", "bots.json"), join(fixture.info.dataDir, "bots.json")].find(existsSync)!;
  const roster = JSON.parse(readFileSync(rosterFile, "utf8")) as any[];
  const bot = roster.find(row => row.id === botId);
  const main = bot.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId);
  bot.tasks.push({ ...main, threadId: orphan, title: "Empty handoff fixture" });
  roster.find(row => row.id === stagedId).staged = {
    rev: 1, at: Date.now(), generation: "fixture-stage", reason: "outside", byThreadId: bot.threadId, byBotId: botId,
    intended: { autoApprove: false, fullAccess: false, noLimits: false, lead: false }, heldWork: [],
  };
  writeFileSync(rosterFile, JSON.stringify(roster));
  await restart();
  await expect.poll(async () => ((await setup("GET", "/api/bots?messages=0")).bots as any[])
    .find(row => row.id === botId)?.tasks.some((task: { threadId: string }) => task.threadId === orphan), { timeout: 15_000 }).toBe(false);
  const before = { profile: (await settings(p.id)).workProfile, copy: existsSync(join(copyDir(), "projects.db")) };
  const discard = await api("POST", `/api/bots/${stagedId}/review`, { action: "discard" });
  const stillListed = (JSON.parse(readFileSync(rosterFile, "utf8")) as any[]).some(row => row.id === stagedId);
  expect({ before, discard: [discard.status, stillListed, existsSync(copyDir())] })
    .toEqual({ before: { profile: "auto-in-roots", copy: true }, discard: [200, false, false] });
}, 90_000);


const p04Fault = (name: string) => join(fixture.info.dataDir, `pending-${name}`);
const copyBytes = () => filesUnder(copyDir()).sort().map(file => [relative(copyDir(), file), readFileSync(file).toString("base64")]);
const botsOnDisk = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")) as any[];
const botsLive = async () => (await setup("GET", "/api/bots")).bots as any[];
const newCopyBot = async (name: string) => (await setup("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: modelId } })).bot as { id: string; threadId: string };
const ownerMemory = (body: unknown) => api("POST", "/api/memory/action", body);
function p04Sql(file: string, sql: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, file));
  // the live server writes this file too: wait for its lock as every other writer does (db-busy.ts DEFAULT_BUSY_MS)
  try { db.exec("PRAGMA busy_timeout=5000"); db.exec(sql); } finally { db.close(); }
}

it("W-P04B-RUNNING: a turn starting before the DELETE commit keeps the copy", () => withP04RunningFixture(async () => {
  const bot = await newCopyBot("Pending delete");
  const path = `/api/bots/${bot.id}`;
  ensureEraseCopy();
  const before = copyBytes();
  for (const name of ["budget-started", "budget-gate"]) rmSync(join(fixture.info.dataDir, name), { force: true });
  writeFileSync(p04Fault("delete-gate"), "");
  const deleting = api("DELETE", path);
  try {
    await expect.poll(() => existsSync(p04Fault("delete-paused")), { timeout: 15_000 }).toBe(true);
    await setup("POST", `${path}/messages`, { text: "Wait for the project budget", threadId: bot.threadId });
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "budget-started")), { timeout: 20_000 }).toBe(true);
  } finally {
    rmSync(p04Fault("delete-gate"), { force: true });
    rmSync(p04Fault("delete-paused"), { force: true });
  }
  const reply = await deleting;
  await setup("POST", `${path}/interrupt`, { threadId: bot.threadId });
  expect(reply).toMatchObject({ status: 409, body: { error: "Stop this bot's threads before deleting it" } });
  expect((await botsLive()).some(row => row.id === bot.id)).toBe(true);
  expect(copyBytes(), "running commit recheck preserves the copy bytes").toEqual(before);
}), 90_000);

it("W-P04B-CLOUD: a Cloud launcher refusing state release keeps the copy", async () => {
  const bot = await newCopyBot("Cloud refusal");
  ensureEraseCopy();
  const before = copyBytes();
  const flag = p04Fault("cloud-release");
  writeFileSync(flag, "");
  try {
    const reply = await api("DELETE", `/api/bots/${bot.id}`);
    expect(reply.status).toBe(409);
    expect(reply.body.error).toMatch(/Cloud turn running/);
    expect((await botsLive()).some(row => row.id === bot.id)).toBe(true);
    expect(copyBytes(), "Cloud state refusal preserves the copy bytes").toEqual(before);
  } finally { rmSync(flag, { force: true }); }
}, 90_000);

it.each(["bot", "room"] as const)("W-P04B-PROBE %s: a read-only copy folder refuses deletion whole", async target => {
  const id = target === "bot" ? (await newCopyBot("Copy probe bot")).id : (await oldProject("Copy probe room", 0)).id;
  const file = target === "bot" ? "bots.json" : "groups.json";
  ensureEraseCopy();
  const before = copyBytes();
  await withBlockedCopy("copy", async () => {
    const reply = await api("DELETE", `/api/${target === "bot" ? "bots" : "groups"}/${id}`);
    const listed = (JSON.parse(readFileSync(join(fixture.info.dataDir, file), "utf8")) as any[]).some(row => row.id === id);
    expect({ status: reply.status, error: reply.body?.error, listed, copy: copyBytes() }, "the probe refused before deleting the target or moving the copy").toEqual({
      status: 500, error: "Murage could not remove its copy of the project data from before the 1.0.26 update. Nothing was deleted.", listed: true, copy: before,
    });
  });
}, 90_000);

it("W-ROSTER: a post-commit roster error keeps durable deletion proof and completes DELETE", async () => {
  const bot = await newCopyBot("Roster post-commit");
  const path = `/api/bots/${bot.id}`;
  ensureEraseCopy();
  const fault = p04Fault("roster-fault");
  writeFileSync(fault, bot.id);
  try {
    const reply = await api("DELETE", path);
    expect(existsSync(fault), "the file write reached the injected post-commit step").toBe(false);
    const live = (await botsLive()).some(row => row.id === bot.id);
    const disk = botsOnDisk().some(row => row.id === bot.id);
    const listed = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let recorded: boolean;
    try {
      const has = listed.prepare("SELECT 1 FROM owner_deleted_threads WHERE thread_id=?");
      recorded = Boolean(has.get(`bot:${bot.id}`) && has.get(bot.threadId));
    } finally { listed.close(); }
    const checkpoint = p04Fault("roster-published");
    const atPublication = existsSync(checkpoint) ? readFileSync(checkpoint, "utf8") : null;
    expect({ status: reply.status, live, disk, recorded, atPublication, copy: copyBytes() },
      "the committed roster deletion keeps its records and already removed the copy at publication")
      .toEqual({ status: 200, live: false, disk: false, recorded: true, atPublication: "gone", copy: [] });
    await restart();
    expect(await api("DELETE", path)).toMatchObject({ status: 200, body: { alreadyDeleted: true } });
  } finally { rmSync(fault, { force: true }); }
}, 90_000);

it("W-P04B-FULL: disk full before replacing the bot roster retains the bot and copy", async () => {
  const bot = await newCopyBot("Roster disk full");
  ensureEraseCopy();
  const before = copyBytes();
  const fault = p04Fault("roster-full");
  writeFileSync(fault, "");
  try {
    const reply = await api("DELETE", `/api/bots/${bot.id}`);
    expect([reply.status, existsSync(fault)]).toEqual([500, false]);
    expect(botsOnDisk().some(row => row.id === bot.id)).toBe(true);
    expect((await botsLive()).some(row => row.id === bot.id)).toBe(true);
    expect(copyBytes(), "uncommitted roster replacement preserves the copy bytes").toEqual(before);
  } finally { rmSync(fault, { force: true }); }
}, 90_000);

it("W-P04B-CAPTURE: a captureBotDeletion error after replacing the roster still erases the copy", async () => {
  const bot = await newCopyBot("Capture fault bot");
  ensureEraseCopy();
  p04Sql("messages.db", "CREATE TRIGGER p04_capture BEFORE INSERT ON memory_deny WHEN NEW.kind='scope' BEGIN SELECT RAISE(ABORT,'fixture: captureBotDeletion'); END");
  try {
    const reply = await api("DELETE", `/api/bots/${bot.id}`);
    expect(reply).toMatchObject({ status: 200, body: { warning: "fixture: captureBotDeletion" } });
    expect(botsOnDisk().some(row => row.id === bot.id)).toBe(false);
    expect(copyBytes(), "a capture error after the roster commit cannot leave the copy").toEqual([]);
  } finally { p04Sql("messages.db", "DROP TRIGGER p04_capture"); }
}, 90_000);

it("W-P04B-OWED: removal failure after DELETE is reported and the next erase retries", () => withP04RunningFixture(async () => {
  const bot = await newCopyBot("Copy owed bot");
  const first = await remember("p04-owed-first", "Linden guide.");
  const retry = await remember("p04-owed-retry", "Alder guide.");
  ensureEraseCopy();
  const before = copyBytes();
  const fault = p04Fault("copy-fault");
  writeFileSync(fault, "");
  try {
    const deleted = await api("DELETE", `/api/bots/${bot.id}`);
    const forgot = await forgetRecord(first);
    expect({ deleted: deleted.status, warning: deleted.body?.warning?.includes("recovery copy"), listed: botsOnDisk().some(row => row.id === bot.id),
      forgot: forgot.status, pending: forgot.body?.pending?.includes("rescue-copy"), copy: copyBytes() },
      "delete stands and Forget reports the copy still owed").toEqual({ deleted: 200, warning: true, listed: false, forgot: 200, pending: true, copy: before });
  } finally { rmSync(fault, { force: true }); }
  const after = await forgetRecord(retry);
  expect({ status: after.status, copy: copyBytes() }, "later erase clears the recovery copy").toEqual({ status: 200, copy: [] });
  // The erase commits before the background revocation walk finishes.
  expect([[], ["derived"]], "only asynchronous derived cleanup may remain at the erase reply").toContainEqual(after.body?.pending ?? []);
  await expect.poll(async () => (await setup("GET", "/api/memory/status")).forget, { timeout: 15_000 })
    .toMatchObject({ finished: true, pending: [] });
  expect(copyBytes()).toEqual([]);
}), 90_000);

it("W-P04B-KEPT-LINK: matching only a retained place link then rolling back keeps the copy", async () => {
  const id = await remember("p04-retained-link", "The fir lane.");
  p04Sql("memory-set-aside.db", `CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT);
    INSERT INTO set_aside(code,tbl,row_id,body) VALUES('fixture','memory_evidence',9100,'${JSON.stringify({ record_id: id, record_version: 1 })}');`);
  p04Sql("messages.db", "CREATE TRIGGER p04_record BEFORE INSERT ON memory_tombstones WHEN NEW.reason='owner-forget' BEGIN SELECT RAISE(ABORT,'fixture: record rollback'); END");
  ensureEraseCopy();
  const before = copyBytes();
  try {
    const reply = await forgetRecord(id);
    expect(reply).toMatchObject({ status: 400, body: { error: expect.stringContaining("record rollback") } });
    const db = new DatabaseSync(join(fixture.info.dataDir, "memory-set-aside.db"), { readOnly: true });
    try { expect(db.prepare("SELECT 1 FROM set_aside WHERE row_id=9100").get()).toBeDefined(); } finally { db.close(); }
    expect(copyBytes(), "kept place links do not signal copy removal").toEqual(before);
  } finally {
    p04Sql("messages.db", "DROP TRIGGER p04_record");
    p04Sql("memory-set-aside.db", "DELETE FROM set_aside WHERE row_id=9100");
  }
}, 90_000);

it("W-P04B-CORE: accepted Settings phrase, note and line Forget erase the recovery copy", async () => {
  const p = await oldProject("Core Forget copy", 0);
  await fixture.stop(); as1025(p.id);
  writeFileSync(join(fixture.info.dataDir, "pending-core"), "");
  await restart();
  try {
    const attempts = [
      { action: "notes-forget", phrase: "Elm hedges", idempotencyKey: `${Date.now()}-p04b-phrase` },
      { action: "notes-forget", noteIds: ["retired-fixture-note"] },
      { action: "lines-forget", lines: [{ id: "retired-fixture-line", threadId: p.threadId }] },
    ];
    const seen = [];
    for (const body of attempts) {
      ensureEraseCopy();
      const reply = await api("POST", "/api/memory/action", body);
      seen.push([reply.status, existsSync(copyDir())]);
    }
    expect(seen).toEqual([[200, false], [200, false], [200, false]]);
  } finally { rmSync(join(fixture.info.dataDir, "pending-core"), { force: true }); }
}, 180_000);

it("P04b base probe: malformed notes Forget 400 preserves the copy bytes", async () => {
  await fixture.stop();
  const flag = join(fixture.info.dataDir, "pending-core");
  writeFileSync(flag, "");
  try {
    await restart();
    expect((await api("POST", "/api/memory/action", { action: "notes-list" })).status).toBe(200);
    const snapshot = () => filesUnder(copyDir()).sort().map(file => [relative(copyDir(), file), readFileSync(file).toString("base64")]);
    ensureEraseCopy();
    const before = snapshot();
    const refused = await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("INVALID_MEMORY_ARGUMENTS");
    expect(snapshot(), "the refused notes Forget keeps the recovery copy bytes").toEqual(before);
  } finally { rmSync(flag, { force: true }); }
}, 90_000);

describe("P04b Settings core Forget", () => {
  beforeAll(async () => {
    await fixture.stop();
    const flag = p04Fault("core");
    writeFileSync(flag, "");
    await restart();
    await setup("POST", "/api/memory/action", { action: "notes-list" });
    return () => rmSync(flag, { force: true });
  }, 90_000);

  it.each(["lines", "notes"] as const)("W-P04B-CORE503 %s: a failed chat-window cut keeps the copy", async kind => {
    p04Sql("memcore.db", "INSERT OR IGNORE INTO notes(id,bot,place,text,at) VALUES('fixture-core-note','','workspace','Paper garden',1)");
    const lock = new DatabaseSync(join(fixture.info.dataDir, "memcore.db"));
    ensureEraseCopy();
    const before = copyBytes();
    try {
      lock.exec("BEGIN IMMEDIATE");
      const action = kind === "lines"
        ? { action: "lines-forget", lines: [{ id: "absent-fixture-line", threadId: "absent-fixture-thread" }] }
        : { action: "notes-forget", noteIds: ["fixture-core-note"] };
      const refused = await ownerMemory(action);
      expect(refused).toMatchObject({ status: 503, body: { error: expect.stringContaining("MEMORY_FORGET_RETRY") } });
      expect(copyBytes(), "refused chat-window cut keeps the recovery copy bytes").toEqual(before);
    } finally { lock.close(); }
  }, 90_000);

  it("W-P04B-EMPTY: an answered Forget with no matching rows clears the copy without rescue debt", async () => {
    ensureEraseCopy();
    const answer = await ownerMemory({ action: "notes-forget", noteIds: ["absent-fixture-note"] });
    expect({ status: answer.status, notes: answer.body?.notes, rescue: (answer.body?.pending ?? []).includes("rescue-copy"), copy: copyBytes() },
      "a zero-row answer still erases the copy and owes no rescue-copy").toEqual({ status: 200, notes: 0, rescue: false, copy: [] });
  }, 90_000);
  it("W-P04B-W2: a held-save cut commits even when the subsequent note transaction refuses", async () => {
    p04Sql("memcore.db", "INSERT INTO held(id,bot,place,text,at,record) VALUES('fixture-held','','workspace','Rowan ferry',1,'fixture-entry')");
    ensureEraseCopy();
    await p04CoreFault({ action: "notes-forget", phrase: "Rowan ferry", idempotencyKey: `${Date.now()}-p04-w2` }, "before-forget");
    expect(p04CoreCount("held", "fixture-held")).toBe(0);
    expect(copyBytes(), "committed held-save removal takes the copy before the later fault").toEqual([]);
  }, 90_000);

  it.each([false, true])("W-P04B-W3 notes prehidden=%s: only a newly hidden line signals the copy", async prehidden => {
    const id = prehidden ? "fixture-prehidden" : "fixture-new-hide";
    p04Sql("memcore.db", `INSERT INTO notes(id,bot,place,text,at,record) VALUES('${id}','','workspace','Pine gate',1,'${id}');
      INSERT INTO win_source(record,id,thread) VALUES('${id}','${id}','fixture-thread');
      ${prehidden ? `INSERT INTO win_hidden(id) VALUES('${id}');` : ""}`);
    ensureEraseCopy();
    const before = copyBytes();
    await p04CoreFault({ action: "notes-forget", noteIds: [id] }, "before-forget");
    expect(p04CoreCount("win_hidden", id)).toBe(1);
    expect(p04CoreCount("notes", id)).toBe(1);
    expect(copyBytes(), "the note stayed, so copy removal follows the actual chat-window cut").toEqual(prehidden ? before : []);
  }, 90_000);

  it("W-P04B-W3 lines: a committed line hide takes the copy before a checkpoint throws", async () => {
    const bot = await newCopyBot("Window line");
    await setup("POST", `/api/bots/${bot.id}/messages`, { text: "Oak crossing", threadId: bot.threadId });
    const conversation = await setup("GET", `/api/threads/${bot.threadId}/messages?limit=20`);
    const line = conversation.messages.find((row: { text: string }) => row.text === "Oak crossing");
    expect(line?.id, "setup: the owner’s line is stored").toBeDefined();
    ensureEraseCopy();
    await p04CoreFault({ action: "lines-forget", lines: [{ id: line.id, threadId: bot.threadId }] }, "after-window", 503);
    expect(p04CoreCount("win_hidden", line.id)).toBe(1);
    expect(copyBytes(), "the committed line hide already removed the copy").toEqual([]);
  }, 90_000);

  it("W-P04B-W4: note erasure takes the copy before a checkpoint throws", async () => {
    const id = "fixture-w4-note";
    p04Sql("memcore.db", `INSERT INTO notes(id,bot,place,text,at) VALUES('${id}','','workspace','Birch ferry',1)`);
    ensureEraseCopy();
    await p04CoreFault({ action: "notes-forget", noteIds: [id] }, "after-forget");
    expect(p04CoreCount("notes", id)).toBe(0);
    expect(copyBytes(), "the committed note erasure already removed the copy").toEqual([]);
  }, 90_000);

  it("W-P04B-W5: chat redaction takes the copy before a later note-epoch failure", async ({ onTestFinished }) => {
    // Phrase Forget checks all chats, so it needs a profile without the other cases' pending work.
    const previous = { fixture, headers };
    const isolated = await launchVerificationServer(process.env, undefined, { instrumentationSource: 'process.env.MURAGE_MEMCORE = "1";' });
    fixture = isolated;
    onTestFinished(async () => {
      ({ fixture, headers } = previous);
      await isolated.close();
    });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    const bot = await newCopyBot("Chat phrase");
    const text = "Hazel crossing";
    await setup("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
    const storedLine = async () => {
      const conversation = await setup("GET", `/api/threads/${bot.threadId}/messages?limit=20`);
      return conversation.messages.find((row: { role: string; text: string }) => row.role === "user" && row.text === text);
    };
    await expect.poll(async () => (await storedLine())?.id, { timeout: 15_000, message: "setup: the owner's line is stored" }).toBeDefined();
    // Phrase Forget requires every turn to be closed before it can change stored words.
    await restart();
    const line = await storedLine();
    expect(line?.id, "setup: the owner’s line survived restart").toBeDefined();
    await setup("POST", "/api/memory/action", { action: "notes-list" });
    p04Sql("memcore.db", "CREATE TRIGGER p04_epoch BEFORE INSERT ON note_epoch BEGIN SELECT RAISE(ABORT,'fixture: note epoch publication'); END");
    ensureEraseCopy();
    const action = { action: "notes-forget", phrase: text, idempotencyKey: `${Date.now()}-p04-w5` };
    try {
      const forgotten = await ownerMemory(action);
      expect(forgotten, JSON.stringify(forgotten)).toMatchObject({ status: 400, body: { error: expect.stringContaining("note epoch publication") } });
      const ref = `forget_ref:${bot.threadId}\u0001message\u0001${line.id}`;
      expect(p04Count("messages.db", "SELECT count(*) AS n FROM transcript_index_state WHERE name=?", ref)).toBe(1);
      expect(copyBytes(), "a committed chat redaction takes the copy even when the epoch write fails").toEqual([]);
      ensureEraseCopy();
      const before = copyBytes();
      expect(await ownerMemory(action)).toMatchObject({ status: 400, body: { error: expect.stringContaining("note epoch publication") } });
      expect(copyBytes(), "a replay that redacted no new line preserves the copy when it fails").toEqual(before);
    } finally { p04Sql("memcore.db", "DROP TRIGGER p04_epoch"); }
  }, 90_000);

});

it("W-P04B-CRASH: a crash before removing the copy preserves it on boot and the next erase takes it", async () => {
  const previous = { fixture, headers };
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path = await import('node:path');
    const fs = await import('node:fs');
    const pending = name => path.join(process.env.MURAGE_DATA_DIR, 'pending-' + name);
    ${p04FaultInstrumentation()}
  ` });
  try {
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    const bot = await newCopyBot("Copy crash bot");
    const next = await newCopyBot("Copy next bot");
    ensureEraseCopy();
    const before = copyBytes();
    const fault = p04Fault("copy-crash");
    writeFileSync(fault, "");
    try {
      await expect(api("DELETE", `/api/bots/${bot.id}`)).rejects.toThrow();
      await expect.poll(() => fixture.child.exitCode, { timeout: 15_000 }).toBe(79);
    } finally { rmSync(fault, { force: true }); }
    expect({ listed: botsOnDisk().some(row => row.id === bot.id), copy: copyBytes() }, "the roster committed before the removal crash")
      .toEqual({ listed: false, copy: before });
    await restart();
    const afterBoot = { listed: (await botsLive()).some(row => row.id === bot.id), copy: copyBytes() };
    const last = await api("DELETE", `/api/bots/${next.id}`);
    expect({ afterBoot, next: last.status, afterErase: copyBytes() }, "boot keeps the copy beside the committed delete until the next erase")
      .toEqual({ afterBoot: { listed: false, copy: before }, next: 200, afterErase: [] });
  } finally {
    await fixture.close();
    ({ fixture, headers } = previous);
  }
}, 90_000);

const p04Count = (file: string, sql: string, value: string): number => {
  const db = new DatabaseSync(join(fixture.info.dataDir, file), { readOnly: true });
  try { return Number(db.prepare(sql).get(value)?.n); } finally { db.close(); }
};
const p04CoreCount = (table: "held" | "notes" | "win_hidden", id: string) => p04Count("memcore.db", `SELECT count(*) AS n FROM ${table} WHERE id=?`, id);

async function p04CoreFault(body: unknown, fault: string, status = 400) {
  const marker = p04Fault("core-writer");
  writeFileSync(marker, fault);
  try {
    expect(await ownerMemory(body)).toMatchObject({ status, body: { error: expect.stringContaining(status === 503 ? "MEMORY_FORGET_RETRY" : fault) } });
    expect(existsSync(marker), "the request passed through the injected writer fault").toBe(false);
  } finally { rmSync(marker, { force: true }); }
}

function p04FaultInstrumentation() {
  return `
    const { registerHooks, syncBuiltinESMExports } = await import('node:module');
    globalThis.p04CloudRelease = () => fs.existsSync(pending('cloud-release'));
    globalThis.p04CoreFault = phase => {
      const file = pending('core-writer');
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== phase) return;
      fs.unlinkSync(file);
      throw new Error('fixture: core fault at ' + phase);
    };
    globalThis.p04PauseDelete = async () => {
      if (!fs.existsSync(pending('delete-gate'))) return;
      fs.writeFileSync(pending('delete-paused'), '');
      while (fs.existsSync(pending('delete-gate'))) await new Promise(resolve => setTimeout(resolve, 10));
    };
    registerHooks({load(url, context, next) {
      const loaded = next(url, context);
      const replace = (anchor, replacement) => {
        const source = String(loaded.source);
        if (source.split(anchor).length !== 2) throw Error('P04b fault anchor changed: ' + anchor);
        return {...loaded, source: source.replace(anchor, replacement)};
      };
      if (url.endsWith('/server/index.ts')) {
        const anchor = 'if (cloudHome) {\\n          await retireEngineSessions(botThreads);';
        const pause = 'const forgetForProject = projectThreadDeletion(database(), { roster: { bots: store.bots, groups: store.groups }, firstAt: (thread) => store.firstRow(thread)?.at, hasMessage: (thread, id) => store.hasRow(thread, id), threadIds: botThreads });';
        const patched = replace(anchor, anchor.replace('cloudHome', 'cloudHome || (globalThis as any).p04CloudRelease()'));
        if (String(patched.source).split(pause).length !== 2) throw Error('P04b commit pause anchor changed');
        return {...patched, source: String(patched.source).replace(pause, 'await (globalThis as any).p04PauseDelete(); ' + pause)};
      }

      if (url.endsWith('/server/memcore/index.ts')) {
        const source = String(loaded.source);
        const start = source.indexOf('  forget(recordIds:');
        const end = source.indexOf('  forgotBefore(', start);
        if (start < 0 || end < 0) throw Error('P04b core forget fixture anchor changed');
        const body = source.slice(start, end);
        const before = '    this.purgeCopy();', after = '    const flushed=';
        if (body.split(before).length !== 2 || body.split(after).length !== 2) throw Error('P04b core forget fault anchor changed');
        return {...loaded, source: source.slice(0, start) + body
          .replace(before, "(globalThis as any).p04CoreFault('before-forget'); " + before)
          .replace(after, "(globalThis as any).p04CoreFault('after-forget'); " + after) + source.slice(end)};
      }
      if (url.endsWith('/server/memcore/chat-windows.ts')) {
        const anchor = '  const flushed = Number((core.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined)?.busy ?? 1) === 0;';
        return replace(anchor, "(globalThis as any).p04CoreFault('after-window'); " + anchor);
      }
      if (url.endsWith('/server/cloud-home/bot-state.ts')) {
        const anchor = 'if (!onHome()) return;\\n  if (!BOT_ID.test(bot))';
        return replace(anchor, 'if ((globalThis as any).p04CloudRelease()) launch = () => spawn(process.execPath, ["-e", "process.stderr.write(\\'Cloud bot state is in use\\'); process.exitCode = 1"]); else ' + anchor);
      }
      return loaded;
    }});
    const rename = fs.default.renameSync;
    fs.default.renameSync = function(from, to) {
      if (path.basename(to) === 'bots.json' && fs.existsSync(pending('roster-full'))) {
        fs.unlinkSync(pending('roster-full'));
        throw Object.assign(new Error('fixture: disk full during roster replace'), { code: 'ENOSPC' });
      }
      if (path.basename(from) === 'projects-before-1.0.26') {
        if (fs.existsSync(pending('copy-fault'))) throw Object.assign(new Error('fixture: recovery copy cannot be removed'), { code: 'EACCES' });
        if (fs.existsSync(pending('copy-crash'))) process.exit(79);
      }
      return rename.call(this, from, to);
    };
    syncBuiltinESMExports();
    const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    let publishedBot;
    const refresh = Store.prototype.refreshPendingThreads;
    Store.prototype.refreshPendingThreads = function(...args) {
      if (publishedBot && !this.bot(publishedBot)) {
        const exists = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'backups', 'projects-before-1.0.26'));
        fs.writeFileSync(pending('roster-published'), exists ? 'present' : 'gone');
        publishedBot = undefined;
      }
      return refresh.apply(this, args);
    };
    const afterRosterSave = Store.prototype.afterRosterSave;
    Store.prototype.afterRosterSave = function(bots, ...rest) {
      const fault = pending('roster-fault');
      if (fs.existsSync(fault)) {
        const id = fs.readFileSync(fault, 'utf8');
        if (this.bot(id) && !bots.some(bot => bot.id === id)) {
          fs.unlinkSync(fault);
          publishedBot = id;
          throw new Error('fixture: throw after roster file write');
        }
      }
      return afterRosterSave.call(this, bots, ...rest);
    };
  `;
}


async function withP04RunningFixture(work: () => Promise<void>) {
  const previous = { fixture, headers };
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path = await import('node:path');
    const fs = await import('node:fs');
    const pending = name => path.join(process.env.MURAGE_DATA_DIR, 'pending-' + name);
    process.env.FAKE_CLAUDE_HOLD_MARKER = "Wait for the project budget";
    process.env.FAKE_CLAUDE_HOLD_GATE = path.join(process.env.MURAGE_DATA_DIR, "budget-gate");
    process.env.FAKE_CLAUDE_HOLD_SEEN = path.join(process.env.MURAGE_DATA_DIR, "budget-started");
    ${p04FaultInstrumentation()}
  ` });
  try {
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    await work();
  } finally {
    try { await fixture.close(); } finally { ({ fixture, headers } = previous); }
  }
}
