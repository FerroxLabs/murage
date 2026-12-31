// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-forgetheadings (MAIN-RULING n4:21287 on QUESTION :21241, ledger M05); the Forget of a line and its notebook
// copy pass = memory/forget.ts + restore.ts (M05); the words forget and its start pass = memory/forget-one.ts and the tool's forget of one
// memory = memory/routes.ts (the dev/1026-next memory lineage); rulings = MAIN; OPEN NO-OWNER none.
// INVARIANT (n4:21287 (2)): through every Forget door 1.0.26 ships, the forgotten words are gone from a heading and a fence line, in the
// stored notebook copies (the chunks an older build imported, and their stored revisions) AND in the notebook file, and the other lines stay.
// One row per door, each through its production entry point on a booted server (the Settings door is forgetheadings-c-1026-api.test.ts W1-W3):
//  D2 TOOL-ONE   an owner turn's memory_forget {id} (POST /api/internal/memory/forget with the turn's memory credential, routes.ts:365-367).
//  D4 runs before D3 (D3's forget owes the purge of the old copy at the next start). D3 PHRASE     an owner turn's memory_forget {words} with the core switched on (routes.ts -> forget-one.ts forgetOne, step 5).
//  D4 FINISH     the same, the server killed by its pid after the call rows commit (before step 3), then a real restart: the start's
//                finish pass (index.ts finishOwedForgets, forget-one.ts) finishes it before any turn.
// ASTRA :21377 High 1 (MAIN-RULING :21381: reach = the asking bot's copies only): D3 and D4 each have ANOTHER bot holding the same heading,
// fence and edited words; its copies and file stay. ASTRA :21377 High 2: after D3's forget, messages.db and its log hold no byte of the
// words the copies pass took (the log scrub runs after the copies pass).
// Synthetic words, loopback only; the copies are written by the base importer in the server process (testing/legacy-import-seed.ts).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { LEGACY_IMPORT_SEED_HOOK, seedLegacyImport } from "../testing/legacy-import-seed.ts";
import { raiseLevel } from "../testing/raise-level.ts";
import { forgetRows, holdsForgottenPhrase } from "./forgotten-phrases.ts";
import { forgottenForEngine } from "../forget-refs.ts";
import { forgottenLineKey } from "./line-keys.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const SWITCH = "fh-doors-core-on", KILL = "fh-doors-kill-after-rows", KILL_PHRASE = "fh-doors-kill-after-door", KILL_BEFORE_DOOR = "fh-doors-kill-before-door";
/** W-PC1 (Astra f6d6c6acad High): while it exists, a phrase forget kills its server inside the core door, after the core delete committed and
 *  before the door's chat sweep (memcore/door.ts forgetInChats): the owner's Settings door and the tool door, each at its own comment line. */
const KILL_CHATS = "fh-doors-kill-before-chats";
const DOOR_CHAT_ATS = ['    // the phrase in every chat becomes "[forgotten]" (the owner\'s own action reaches every chat)\n', '      // the phrase in this bot\'s own chats becomes "[forgotten]" (the owner-alone audience reads only this bot\'s own place)\n'];
/** D5rk: the line of forget-one.ts forgetPhraseStopped after the owed rows committed, right before the door runs (present since d153c5235aa). */
const KILL_BEFORE_DOOR_AT = '  const requester = reach === "owner" ? null : reach.botId;\n';
/** D5k: the line of forget-one.ts forgetPhraseStopped right after the door's work committed, before the notebook passes (absent on a base build). */
const BASE_KILL_PHRASE_AT = 'stopFirst(reach, () => work());', BASE_KILL_PHRASE_TO = "stopFirst(reach, () => { const answer = work(); if (globalThis.__fhDoorsKillPhrase()) process.kill(process.pid, 'SIGKILL'); return answer; });";
// (q1026-portmem r8 c51415153a1) the same point in today's forgetPhraseStopped: the joint forgetkill port's log reservation (46568437954) made it
// "  const answer = work();"; the first one the file holds is used
const KILL_PHRASE_ATS = ["  if (phrase === undefined) return answer;\n", "  const answer = work();\n"], SNAP_AT = '  const owed = [...pass.copies || pass.files ? ["notebook"] : [], ...scrubbed ? [] : ["disk-log"]];\n';
/** The whole note the tool door gives the engine after a forget by id (MAIN-RULING :32378): fixed text, never the record's words. */
const toolAnswers = (id: string) => [["engine-sessions"], ["engine-sessions", "derived-cleanup"]].map(pending => ({
  forgotten: false, finished: false, stored: true, done: false, pending, record: { id, version: 1 },
  note: "Not finished. This saved record was removed. It is not fully forgotten yet. Do not repeat what it said. Tell the owner they can choose Forget in Settings > Memory.",
}));
const FINISH_WORD = "Rookhallow", FINISH_KEPT: [string, string, string] = ["glimmerton", "harrowdene", "ivelbrook"];
const PHRASE_WORD = "Quillmarsh", PHRASE_KEPT: [string, string, string] = ["dunmarrow", "eskerholt", "faywick"];
/** Words only an owner's edit of a notebook chunk holds (never in a stored revision): D3 and D4 forget them too (ASTRA r20 pass 2). */
const PHRASE_EDIT = "Lowenthorpe", FINISH_EDIT = "Mardensby";
/** A word only the phrase bot's edited line holds (beside PHRASE_EDIT), so no other bot's kept copy puts it on disk (ASTRA :21377 High 2). */
const PHRASE_TRACE = "Brackenshaw";
let fixture: VerificationServer, headers: Record<string, string>, phraser: Bot | undefined, phraseOther: Bot | undefined;
/** D5 (MAIN-RULING :21366 (b)): a bot with NO chats; D6 (c): the asking bot and another bot holding the same phrase. Seeded with D4's. */
let quiet: Bot | undefined, asker: Bot | undefined, askerOther: Bot | undefined;
const QUIET_WORD = "Gorsemere", ASK_WORD = "Hollinsgate";
/** D7 (MAIN-RULING :21381 d-tool) and D8 (d-settings): a core forget by id of the note the bring-over made of a bot's notebook chunk. */
let idTool: Bot | undefined, idToolOther: Bot | undefined, idSettings: Bot | undefined, killed: Bot | undefined;
/** W-ID1 (MAIN-RULING :44050): a bot whose notebook's numbered line the owner forgets by id. */
let idRenumber: Bot | undefined;
const ID_RENUMBER_LINE = "7. Gate pin Sorrelby 2264", ID_RENUMBER_AGAIN = "8. Gate pin Sorrelby 2264";
const KILLED_WORD = "Mossbeck";
const ID_TOOL_WORD = "Kelderwyn", ID_SETTINGS_WORD = "Larchholme";
/** The phrase as the core door matches it (as given, anywhere in a line): the heading's and the fence's words, and a topic-file line's. */
const phraseOf = (word: string) => `${word} orchard gate`;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const results = (): Array<{ status: number; result: any }> =>
  existsSync(dataFile("fh-doors-results.jsonl")) ? readFileSync(dataFile("fh-doors-results.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const peek = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(dataFile("messages.db"), { readOnly: true, timeout: 15_000 });
  try { return read(db); } finally { db.close(); }
};

type Bot = { id: string; threadId: string };
const bot = async (name: string): Promise<Bot> => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fhdoors", model: "late-1" } });
  expect(created.status).toBe(201);
  expect((await raiseLevel(api, created.body.bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
  return created.body.bot;
};
const idleBot = (b: Bot) => expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30_000 }).toBe(false);
/** The owner types `line` in the bot's own chat; that turn's engine makes the ordered memory calls with the turn's own memory credential. */
const ordered = async (b: Bot, line: string, steps: Array<Record<string, unknown>>) => {
  const before = results().length;
  writeFileSync(dataFile("fh-doors-order.json"), JSON.stringify({ steps }));
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  return before;
};
const answer = async (b: Bot, line: string, path: string, body: Record<string, unknown>) => {
  const before = await ordered(b, line, [{ path, body }]);
  await expect.poll(() => results().length, { timeout: 60_000 }).toBe(before + 1);
  await idleBot(b);
  return results()[before]!;
};

/** The bot's notebook: the forgotten words in a heading and in a fence's opening line, between kept lines. */
const notebookText = (word: string, n: [string, string, string]) =>
  `- ${n[0]}: water the fern every third day.\n# ${word} orchard gate 4827\n- ${n[1]}: keep it out of direct sun.\n~~~${word} orchard gate 4827\nthe fence body keeps ${n[2]}.\n~~~\n`;
const notebookFile = (b: Bot) => join(fixture.info.dataDir, "workspaces", b.id, "MEMORY.md");
/** Writes the bot's notebook and stores it as an older build did (the importer in the server process): its chunks and source revisions. */
const seedNotebook = async (b: Bot, word: string, n: [string, string, string]) => {
  mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
  writeFileSync(notebookFile(b), notebookText(word, n));
  expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length).toBeGreaterThanOrEqual(1);
};
/** Where `word` still is for bot `b` (its own bot scope): live notebook chunk versions holding it, stored notebook revisions holding it, and the notebook file. */
const holds = (b: Bot, word: string) => ({
  chunks: peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records r JOIN memory_scopes c ON c.id=r.scope_id AND c.kind='bot' AND c.owner_key=? WHERE r.id>='legacy:' AND r.id<'legacy;' AND r.state<>'deleted' AND instr(lower(r.text),lower(?))>0").get(b.id, word) as { n: number }).n)),
  revisions: peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id JOIN memory_scopes c ON c.id=s.scope_id AND c.kind='bot' AND c.owner_key=? WHERE v.source_id>='legacy:' AND v.source_id<'legacy;' AND instr(lower(v.payload),lower(?))>0").get(b.id, word) as { n: number }).n)),
  file: readFileSync(notebookFile(b), "utf8").toLowerCase().includes(word.toLowerCase()),
});
/** Core notes (memcore.db, the 1.0.25 core) holding `word`: the bring-over made each live notebook chunk a note at the first core open. */
const coreHolds = (b: Bot, word: string) => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM notes WHERE bot=? AND instr(lower(text),lower(?))>0").get(b.id, word) as { n: number }).n); } finally { db.close(); } };
/** The owner edits the bot's notebook chunk (Settings > Memory correct, authority.ts correctMemory): a new version holding `text`. */
const editChunk = async (b: Bot, text: string, file = "MEMORY.md") => {
  const id = peek(db => `${String((db.prepare("SELECT s.id FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id>='legacy:' AND s.id<'legacy;' AND json_extract(v.payload,'$.path') LIKE ?").get(`%/${b.id}/${file}`) as { id: string }).id)}:chunk:0`);
  const version = peek(db => Number((db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(id) as { v: number }).v));
  expect((await api("POST", "/api/memory/action", { action: "correct", id, version, text })).status, "setup: the owner's edit of the chunk").toBeLessThan(300);
};
/** Live notebook chunk versions (edited ones included) of bot `b`'s own copies (its bot scope) holding `word`. */
const chunksHold = (b: Bot, word: string) => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id AND s.kind='bot' AND s.owner_key=? WHERE r.id>='legacy:' AND r.id<'legacy;' AND r.state<>'deleted' AND instr(lower(r.text),lower(?))>0").get(b.id, word) as { n: number }).n));
/** A topic file of the bot's notebook (memory/edits.md), stored as an older build did, then its chunk edited by the owner to hold `edit`. */
const seedEditedTopic = async (b: Bot, edit: string, trace = "") => {
  writeFileSync(join(fixture.info.dataDir, "workspaces", b.id, "memory", "edits.md"), "- quarrendon: water the moss.\n# Plainfold lantern\n");
  expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id, topic: "edits.md" }], { bots: [{ id: b.id }] })).length).toBeGreaterThanOrEqual(1);
  await editChunk(b, `- quarrendon: the owner's own line.\n# ${edit} lantern${trace}`, "memory/edits.md");
  expect(chunksHold(b, edit), `setup: the edited chunk holds ${edit}`).toBe(1);
};
/** The kept lines: still in a live chunk and in the file. */
const kept = (b: Bot, n: [string, string, string]) => n.map(word => ({ word, ...holds(b, word) })).map(row => `${row.word}:${row.chunks > 0 ? "chunk" : "-"}:${row.file ? "file" : "-"}`);

posixOnly("Notebook headings and fences in files and stored copies", () => {
  beforeAll(async () => {
    const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
    // an ordered turn makes its memory calls and records what the door answered (forgettool-1024-api.test.ts pattern); any other turn answers as before
    const replacement = `{
      const orderFile = fhPath.join(process.env.MURAGE_DATA_DIR, 'fh-doors-order.json');
      if (fhFs.existsSync(orderFile)) {
        const order = JSON.parse(fhFs.readFileSync(orderFile, 'utf8')); fhFs.rmSync(orderFile);
        void (async () => {
          const env = turn.integrations?.memory?.env;
          if (!env) throw Error('fixture memory mount missing');
          for (const step of order.steps) {
            const response = await fetch(new URL(step.path, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + fhSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body) });
            const text = await response.text(); let result; try { result = JSON.parse(text); } catch { result = { text }; }
            fhFs.appendFileSync(fhPath.join(process.env.MURAGE_DATA_DIR, 'fh-doors-results.jsonl'), JSON.stringify({status: response.status, result}) + '\\n');
          }
        })().catch(error => fhFs.appendFileSync(fhPath.join(process.env.MURAGE_DATA_DIR, 'fh-doors-results.jsonl'), JSON.stringify({status: -1, result: {error: String(error)}}) + '\\n')).finally(() => {
          emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory call sent',threadId:turn.threadId,turnId});
          active.delete(turn.threadId);
          emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
        });
        return;
      }
    }
    ${anchor}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import('node:fs'); const path = await import('node:path');
      // the 1.0.25 core switch, set before the server serves: on at a start while the data folder holds ${SWITCH}
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '';
      // D4: while ${KILL} exists, a words forget kills its own server right after its call rows commit (before step 3, the core delete)
      globalThis.__fhDoorsKill = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(KILL)}));
      // D5k: while ${KILL_PHRASE} exists, a phrase forget kills its own server after the core door committed, before the notebook passes
      globalThis.__fhDoorsKillPhrase = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(KILL_PHRASE)}));
      // D5rk: while ${KILL_BEFORE_DOOR} exists, a phrase forget kills its own server after its owed rows committed, before the door
      globalThis.__fhDoorsKillBeforeDoor = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(KILL_BEFORE_DOOR)}));
      // W-PC1: while ${KILL_CHATS} exists, a phrase forget kills its server after the core door's delete committed, before its chat sweep
      globalThis.__fhDoorsKillChats = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(KILL_CHATS)}));
      // D3 PHRASE-DISK (ASTRA :21377 High 2): at the moment the words forget forms its answer, which raw files of messages.db hold the word
      globalThis.__fhDoorsSnap2 = (owed) => { const dir = process.env.MURAGE_DATA_DIR, word = ${JSON.stringify(phraseOf(QUIET_WORD))}; fs.writeFileSync(path.join(dir, 'fh-doors-snap2.json'), JSON.stringify({ owed, onDisk: ['messages.db', 'messages.db-wal'].filter(name => fs.existsSync(path.join(dir, name)) && fs.readFileSync(path.join(dir, name)).includes(Buffer.from(word))) })); }; globalThis.__fhDoorsSnap = (left) => { const dir = process.env.MURAGE_DATA_DIR, word = ${JSON.stringify(PHRASE_TRACE)};
        fs.writeFileSync(path.join(dir, 'fh-doors-snap.json'), JSON.stringify({ left, onDisk: ['messages.db', 'messages.db-wal'].filter(name => fs.existsSync(path.join(dir, name)) && fs.readFileSync(path.join(dir, name)).includes(Buffer.from(word))) })); };
      ${LEGACY_IMPORT_SEED_HOOK}
      const patch = (url, pairs) => { let source = fs.readFileSync(new URL(url),'utf8'); for (const [at, add] of pairs) { if (source.split(at).length !== 2) throw Error('fh-doors fixture anchor changed: ' + at.slice(0, 60)); source = source.replace(at, at + add); } return {format:'module-typescript',shortCircuit:true,source}; };
      // D5k on a build before the passes (cfd7934ad2: the wrapper is one line, no anchor above): the same kill point, right after the door's work committed
      const fhBaseKill = (out) => ({ ...out, source: out.source.replace(${JSON.stringify(BASE_KILL_PHRASE_AT)}, ${JSON.stringify(BASE_KILL_PHRASE_TO)}) });
      const fhKillAt = (url) => ${JSON.stringify(KILL_PHRASE_ATS)}.find(at => fs.readFileSync(new URL(url), 'utf8').includes(at));
      const {registerHooks} = await import('node:module');
      registerHooks({load(url, context, next) {
        // the fake engine stands in for an engine whose tool items Murage sees in full (forgettool-1024-api.test.ts): its turns are not outside-marked
        if (url.endsWith('/memcore/door.ts')) return patch(url, ${JSON.stringify(DOOR_CHAT_ATS)}.map(at => [at, "    if (globalThis.__fhDoorsKillChats()) process.kill(process.pid, 'SIGKILL');\\n"]));
        if (url.endsWith('/email/external-marks.ts')) return patch(url, [['export function engineSeenInFull(driverKind: string | undefined): boolean { return ', "driverKind === 'fakeLateTerminal' || "]]);
        if (url.endsWith('/memory/forget-one.ts')) return fhBaseKill(patch(url, [...(fs.readFileSync(new URL(url), 'utf8').includes(${JSON.stringify(SNAP_AT)}) ? [[${JSON.stringify(SNAP_AT)}, '    globalThis.__fhDoorsSnap2([...owed]);\\n']] : []), ...(fhKillAt(url) ? [[fhKillAt(url), "  if (globalThis.__fhDoorsKillPhrase()) process.kill(process.pid, 'SIGKILL');\\n"]] : []), [${JSON.stringify(KILL_BEFORE_DOOR_AT)}, "  if (globalThis.__fhDoorsKillBeforeDoor()) process.kill(process.pid, 'SIGKILL');\\n"], ['    // 3 DELETE, core file (own try: a failure is said, the next steps still run)\\n', "    if (globalThis.__fhDoorsKill()) process.kill(process.pid, 'SIGKILL');\\n"], ['    left.push("routine-cards", "engine-sessions", "cards");\\n', '    globalThis.__fhDoorsSnap([...left]);\\n']]));
        if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
        let source = "import * as fhFs from 'node:fs'; import * as fhPath from 'node:path'; import {turnSecret as fhSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
        if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
      }});
      const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL("../drivers/builtIn.ts", import.meta.url).href)});
      const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL("../testing/fake-late-terminal-driver.ts", import.meta.url).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
      const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
      // FAKE_LATE_STOP_PROOF: the engine proves its close on Stop (a words forget stops the asking turn first and needs that proof)
      cfg.instances.fhdoors = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await secret();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("FN12-tool restoring a backup keeps the other bot's line after a scoped Forget", { timeout: 240_000 }, async () => {
    const first = await bot("Restore tool fixture"), second = await bot("Restore other fixture");
    const scoped = "The garden gate is painted blue.", owner = "The fern needs water on Friday.", longer = "Note: The garden gate is painted blue, since May.";
    for (const b of [first, second]) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
      writeFileSync(notebookFile(b), `# Memory\n\n${scoped}\n${longer}\n${owner}\n`);
    }
    const saved = await answer(first, scoped, "/api/internal/memory/save", { text: scoped, evidence: [{ quote: scoped }], idempotencyKey: "fixture-restore-tool" });
    expect({ status: saved.status, state: saved.result?.state }).toEqual({ status: 200, state: "active" });
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation, rollbackInstallationRestore } = await import("../installation-restore.ts");
    const { removeTempDirSync } = await import("../testing/cleanup.ts");
    const dir = fixture.info.dataDir, scratch = mkdtempSync(`${dir}-restore-tool-`);
    try {
      await fixture.stop();
      const backup = await writeInstallationArchive(dir, join(scratch, "backup.zip"));
      await fixture.restart(); await secret();
      const tool = await answer(first, "Please forget the selected memory.", "/api/internal/memory/forget", { id: saved.result.candidateId, version: 1 });
      // MAIN-RULING :32378 (MAIN 19:22Z item 4 for this rehearsal: it wins over :32251 for direct chat): the owner's direct turn continues after
      // the Forget, so the tool door answers 200 with the fixed note only, as D2 (before: 409 LEDGER_REFUSAL_LINE under :32251).
      expect(tool.status, JSON.stringify(tool.result).slice(0, 300)).toBe(200);
      expect(toolAnswers(saved.result.candidateId), "exact record, status and fixed note only").toContainEqual(tool.result);
      expect(JSON.stringify(tool.result), "the tool answer carries the forgotten words").not.toMatch(/garden gate/);
      const deleted = peek(db => db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND reason='owner-forget'").get(saved.result.candidateId));
      expect(deleted).toBeDefined();
      expect(readFileSync(notebookFile(first), "utf8")).not.toContain(scoped);
      expect(readFileSync(notebookFile(first), "utf8")).not.toContain(longer);
      expect(readFileSync(notebookFile(second), "utf8")).toContain(scoped);
      const remembered = await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-restore-owner", text: owner });
      expect(remembered.status).toBe(200);
      const { id, version } = remembered.body.record;
      expect((await api("POST", "/api/memory/action", { action: "forget", kind: "record", id, revision: version })).status).toBe(200);
      const afterBackup = "A spare pot sits by the window.";
      appendFileSync(notebookFile(first), `${afterBackup}\n`);
      await fixture.stop();
      await restoreInstallation(dir, backup.path, backup.sha256);
      try {
        const one = readFileSync(notebookFile(first), "utf8"), two = readFileSync(notebookFile(second), "utf8");
        expect(one).not.toContain(afterBackup);
        // MAIN-RULING :33090 (1): the bot's own Forget is replayed for that bot only, the longer line holding its sentence too; the owner's reaches every bot
        expect([one.includes(scoped), one.includes(longer), two.includes(scoped), two.includes(longer), one.includes(owner), two.includes(owner)]).toEqual([false, false, true, true, false, false]);
      } finally {
        rollbackInstallationRestore(dir);
        await fixture.restart(); await secret();
      }
    } finally { removeTempDirSync(scratch); }
  });

  // MAIN-RULING :33146 (A2): a line the bot forgets, is told again, then forgets again after a backup: the backup already holds that bot's
  // requester row for the line from the first Forget, and the restore still takes the line out of that bot's notebook (the second Forget is newer)
  it("FN12-tool-twice restoring a backup taken between two Forgets of the same line by a bot keeps it out of that bot's notebook", { timeout: 240_000 }, async () => {
    const first = await bot("Restore twice fixture"), second = await bot("Restore twice other fixture");
    const line = "The shed key hangs by the back door.", kept = "The hedge is trimmed in June.";
    for (const b of [first, second]) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
      writeFileSync(notebookFile(b), `# Memory\n\n${line}\n${kept}\n`);
    }
    const saveLine = async (key: string) => {
      const saved = await answer(first, line, "/api/internal/memory/save", { text: line, evidence: [{ quote: line }], idempotencyKey: key });
      expect({ status: saved.status, state: saved.result?.state }).toEqual({ status: 200, state: "active" });
      return saved.result.candidateId as string;
    };
    const forget = async (id: string) => {
      const tool = await answer(first, "Please forget the selected memory.", "/api/internal/memory/forget", { id, version: 1 });
      // MAIN-RULING :32378 (wins over :32251 for direct chat): the asking turn continues, 200 with the fixed note only (before: 409)
      expect(tool.status, JSON.stringify(tool.result).slice(0, 300)).toBe(200);
      expect(toolAnswers(id), "exact record, status and fixed note only").toContainEqual(tool.result);
      expect(JSON.stringify(tool.result), "the tool answer carries the forgotten words").not.toMatch(/shed key/);
      expect(readFileSync(notebookFile(first), "utf8")).not.toContain(line);
    };
    await forget(await saveLine("fixture-twice-one"));
    // told again: the line is back in the bot's notebook and stored again, then the backup
    appendFileSync(notebookFile(first), `${line}\n`);
    const again = await saveLine("fixture-twice-two");
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation, rollbackInstallationRestore } = await import("../installation-restore.ts");
    const { removeTempDirSync } = await import("../testing/cleanup.ts");
    const dir = fixture.info.dataDir, scratch = mkdtempSync(`${dir}-restore-twice-`);
    try {
      await fixture.stop();
      const backup = await writeInstallationArchive(dir, join(scratch, "backup.zip"));
      await fixture.restart(); await secret();
      await forget(again);
      await fixture.stop();
      await restoreInstallation(dir, backup.path, backup.sha256);
      try {
        const one = readFileSync(notebookFile(first), "utf8"), two = readFileSync(notebookFile(second), "utf8");
        expect([one.includes(line), one.includes(kept), two.includes(line), two.includes(kept)]).toEqual([false, true, true, true]);
      } finally {
        rollbackInstallationRestore(dir);
        await fixture.restart(); await secret();
      }
    } finally { removeTempDirSync(scratch); }
  });

  it("D2 TOOL-ONE: the bot's forget of one memory (routes.ts:365-367) takes its words out of the heading and fence of every notebook copy and the notebook file", { timeout: 240_000 }, async () => {
    const b = await bot("Doors tool fixture"), word = "Tarnwick", n: [string, string, string] = ["alderquay", "birchmont", "copperlea"];
    await seedNotebook(b, word, n);
    const saved = await answer(b, `${word} orchard gate 4827`, "/api/internal/memory/save", { text: `${word} orchard gate 4827`, evidence: [{ quote: `${word} orchard gate 4827` }], idempotencyKey: "fh-doors-d2" });
    expect({ status: saved.status, state: saved.result?.state }, "setup: the owner's line is an active memory").toEqual({ status: 200, state: "active" });
    expect({ ...holds(b, word), kept: kept(b, n) }, "setup: the heading and the fence hold the words in a chunk, a revision and the file").toEqual({ chunks: 1, revisions: 1, file: true, kept: n.map(w => `${w}:chunk:file`) });
    const forgot = await answer(b, "Please forget the orchard gate.", "/api/internal/memory/forget", { id: saved.result.candidateId, version: 1 });
    // MAIN-RULING :32378 (SEAN RULING, revokekeep; q1026-turnkeep d676cc78f3 consuming-turn-response.ts:129): the owner's direct turn CONTINUES
    // after a Forget, so the tool door answers 200 (before: 409 LEDGER_REFUSAL_LINE, MAIN r9 item 5). The answer the engine reads carries
    // none of the forgotten words; the witness is the copies below.
    expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored }, `the tool door answered ${JSON.stringify(forgot.result).slice(0, 300)}`).toEqual({ status: 200, forgotten: false, stored: true });
    expect(JSON.stringify(forgot.result), "the tool answer carries the forgotten words").not.toMatch(/Tarnwick|orchard gate|4827/);
    expect(toolAnswers(saved.result.candidateId), "exact record, status and fixed note only").toContainEqual(forgot.result);
    // WITNESS: no notebook copy (chunk or stored revision) and no notebook file line holds the words; the kept lines stay
    expect(holds(b, word), "D2 TOOL-ONE the words are left in a heading or fence").toEqual({ chunks: 0, revisions: 0, file: false });
    expect(kept(b, n), "D2 TOOL-ONE a kept line was lost").toEqual(n.map(w => `${w}:chunk:file`));
  });

  it("D2b TOOL-ONE LINES: forgetting a two-line memory takes each short line out of a heading and a fence of the notebook file and every copy", { timeout: 240_000 }, async () => {
    const b = await bot("Doors tool lines fixture"), n: [string, string, string] = ["nettlebank", "ospreyfold", "pellingham"];
    mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
    writeFileSync(notebookFile(b), `- ${n[0]}: water the fern every third day.\n# Varnholt 77\n- ${n[1]}: keep it out of direct sun.\n~~~Kestle 42\nthe fence body keeps ${n[2]}.\n~~~\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length).toBeGreaterThanOrEqual(1);
    const saved = await answer(b, "Varnholt 77 and Kestle 42", "/api/internal/memory/save", { text: "Varnholt 77\nKestle 42", evidence: [{ quote: "Varnholt 77 and Kestle 42" }], idempotencyKey: "fh-doors-d2b" });
    expect({ status: saved.status, state: saved.result?.state }, `setup: the owner's two lines are one active memory: ${JSON.stringify(saved.result).slice(0, 200)}`).toEqual({ status: 200, state: "active" });
    expect({ varnholt: holds(b, "Varnholt"), kestle: holds(b, "Kestle") }, "setup: the heading and the fence hold the lines in a chunk, a revision and the file").toEqual({ varnholt: { chunks: 1, revisions: 1, file: true }, kestle: { chunks: 1, revisions: 1, file: true } });
    const forgot = await answer(b, "Please forget those two.", "/api/internal/memory/forget", { id: saved.result.candidateId, version: 1 });
    // MAIN-RULING :32378: as D2, the asking turn continues (200) and its tool answer carries neither forgotten line.
    expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored }, `the tool door answered ${JSON.stringify(forgot.result).slice(0, 300)}`).toEqual({ status: 200, forgotten: false, stored: true });
    expect(JSON.stringify(forgot.result), "the tool answer carries the forgotten words").not.toMatch(/Varnholt|Kestle/);
    expect(toolAnswers(saved.result.candidateId), "exact record, status and fixed note only").toContainEqual(forgot.result);
    // WITNESS: the notebook file keeps neither short line in its heading or fence
    expect({ varnholt: holds(b, "Varnholt").file, kestle: holds(b, "Kestle").file }, "D2b TOOL-ONE LINES a short line is left in the notebook file").toEqual({ varnholt: false, kestle: false });
    expect({ varnholt: holds(b, "Varnholt"), kestle: holds(b, "Kestle"), kept: kept(b, n) }, "D2b TOOL-ONE LINES copies or kept lines").toEqual({ varnholt: { chunks: 0, revisions: 0, file: false }, kestle: { chunks: 0, revisions: 0, file: false }, kept: n.map(w => `${w}:chunk:file`) });
  });

  it("D4 FINISH: a words forget cut off after its call rows commit is finished by the next start (forget-one.ts finishOwedForgets) in every notebook copy and the notebook file", { timeout: 240_000 }, async () => {
    // the upgrade path: the copies were stored with the core off (an older build), then the core is switched on; its first open brings each
    // live chunk over as a note (memcore/legacy-v14.ts) and the 1.0.24 copy stays in messages.db until a start after a forget through the
    // core purges it (door.ts purgeIfOwed). D4 runs first: D3's forget owes that purge, which a later start would run
    const b = await bot("Doors finish fixture"), word = FINISH_WORD, n = FINISH_KEPT;
    phraser = await bot("Doors phrase fixture");
    await seedNotebook(b, word, n);
    await seedNotebook(phraser, PHRASE_WORD, PHRASE_KEPT);
    // ANOTHER bot holds the same heading, fence and edited words (ASTRA :21377 High 1): no forget asked by b or phraser touches it
    const other = await bot("Doors other finish fixture");
    phraseOther = await bot("Doors other phrase fixture");
    await seedNotebook(other, word, ["tamberline", "umberwick", "vellacott"]);
    await seedNotebook(phraseOther, PHRASE_WORD, ["wendleby", "yarrowfen", "zellingham"]);
    // a topic chunk the owner edited (core off: the old store takes edits), in the asking bot's own notebook and the other bot's, to hold words
    // no stored revision holds
    // D5/D6: MEMORY.md (heading + fence) and a topic-file line hold the phrase, stored as an older build did
    quiet = await bot("Doors settings phrase fixture"); asker = await bot("Doors tool phrase fixture"); askerOther = await bot("Doors tool phrase other fixture");
    killed = await bot("Doors killed phrase fixture");
    for (const [x, w] of [[quiet, QUIET_WORD], [asker, ASK_WORD], [askerOther, ASK_WORD], [killed, KILLED_WORD]] as Array<[Bot, string]>) {
      // one import of both files (the importer keeps at most 20 previews per process)
      mkdirSync(join(fixture.info.dataDir, "workspaces", x.id, "memory"), { recursive: true });
      writeFileSync(notebookFile(x), notebookText(w, [`${w.toLowerCase()}kept1`, `${w.toLowerCase()}kept2`, `${w.toLowerCase()}kept3`]));
      writeFileSync(join(fixture.info.dataDir, "workspaces", x.id, "memory", "barn.md"), `- the barn door sticks.\n- ${w} orchard gate is by the barn.\n`);
      expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: x.id }, { kind: "bot", botId: x.id, topic: "barn.md" }], { bots: [{ id: x.id }] })).length).toBeGreaterThanOrEqual(2);
    }
    idTool = await bot("Doors id tool fixture"); idToolOther = await bot("Doors id tool other fixture"); idSettings = await bot("Doors id settings fixture");
    for (const [x, w] of [[idTool, ID_TOOL_WORD], [idToolOther, ID_TOOL_WORD], [idSettings, ID_SETTINGS_WORD]] as Array<[Bot, string]>) await seedNotebook(x, w, [`${w.toLowerCase()}kept1`, `${w.toLowerCase()}kept2`, `${w.toLowerCase()}kept3`]);
    idRenumber = await bot("Doors id renumber fixture");
    mkdirSync(join(fixture.info.dataDir, "workspaces", idRenumber.id, "memory"), { recursive: true });
    writeFileSync(notebookFile(idRenumber), `${ID_RENUMBER_LINE}\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: idRenumber.id }], { bots: [{ id: idRenumber.id }] })).length).toBeGreaterThanOrEqual(1);
    for (const [e, edit, trace] of [[b, FINISH_EDIT], [phraser, PHRASE_EDIT, ` ${PHRASE_TRACE}`], [other, FINISH_EDIT], [phraseOther, PHRASE_EDIT]] as Array<[Bot, string, string?]>) await seedEditedTopic(e, edit, trace);
    writeFileSync(dataFile(SWITCH), "");
    await fixture.restart(); await secret();
    expect({ ...holds(b, word), core: coreHolds(b, word) > 0, kept: kept(b, n) }, "setup: the heading and the fence hold the words in a chunk, a revision, a core note and the file").toEqual({ chunks: 1, revisions: 1, core: true, file: true, kept: n.map(w => `${w}:chunk:file`) });
    const child = fixture.child;
    writeFileSync(dataFile(KILL), "");
    await ordered(b, `Forget ${word} everywhere.`, [{ path: "/api/internal/memory/forget", body: { words: [word, FINISH_EDIT] } }]);
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL), { force: true });
    // the forget's call rows are what the cut-off forget left (precondition: it was cut off after step 2, before any notebook work)
    expect({ owed: peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")}`).get() as { n: number }).n) > 0), file: holds(b, word).file }, "setup: the forget was cut off after its call rows").toEqual({ owed: true, file: true });
    await fixture.restart(); await secret();
    expect(coreHolds(b, word), "setup: the start's finish pass removed the core note holding the words").toBe(0);
    // WITNESS: the start finished the forget before serving
    expect(holds(b, word), "D4 FINISH the words are left in a heading or fence").toEqual({ chunks: 0, revisions: 0, file: false });
    expect(kept(b, n), "D4 FINISH a kept line was lost").toEqual(n.map(w => `${w}:chunk:file`));
    expect(chunksHold(b, FINISH_EDIT), "D4 FINISH an owner-edited chunk keeps the words").toBe(0);
    // WITNESS H1 (ASTRA :21377): the asking bot's copies lost the words, the other bot's heading, fence and edited chunk kept them
    const h = holds(other, word);
    expect({ mine: holds(b, word).revisions, other: { chunks: h.chunks > 0, revisions: h.revisions > 0, file: h.file, edit: chunksHold(other, FINISH_EDIT) } }, "D4 FINISH-REACH another bot's notebook copy lost the words").toEqual({ mine: 0, other: { chunks: true, revisions: true, file: true, edit: 1 } });
  });

  it("D3 PHRASE: the words forget with the core on (forget-one.ts step 5) takes the words out of the heading and fence of every notebook copy and the notebook file", { timeout: 240_000 }, async () => {
    expect(existsSync(dataFile(SWITCH)), "the core stays on from D4").toBe(true);
    const b = phraser!, word = PHRASE_WORD, n = PHRASE_KEPT;
    expect({ ...holds(b, word), core: coreHolds(b, word) > 0, kept: kept(b, n) }, "setup: the heading and the fence hold the words in a chunk, a revision, a core note and the file").toEqual({ chunks: 1, revisions: 1, core: true, file: true, kept: n.map(w => `${w}:chunk:file`) });
    // the asking turn is stopped before its own answer reaches it (forget-one.ts step 1; memcore-door-1025-api.test.ts G1-OUTSIDE), so its
    // status is not read: the forget ran when the notebook file lost the words (the file pass, step 5, runs on the base build too)
    const before = await ordered(b, `Forget ${word} everywhere.`, [{ path: "/api/internal/memory/forget", body: { words: [word, PHRASE_EDIT] } }]);
    await expect.poll(() => results().length, { timeout: 60_000 }).toBe(before + 1);
    await idleBot(b);
    await expect.poll(() => holds(b, word).file, { timeout: 30_000, message: `setup: the words forget ran (answer ${JSON.stringify(results()[before]).slice(0, 300)})` }).toBe(false);
    expect(coreHolds(b, word), "setup: the core note holding the words is gone").toBe(0);
    // WITNESS
    expect(holds(b, word), "D3 PHRASE the words are left in a heading or fence").toEqual({ chunks: 0, revisions: 0, file: false });
    expect(kept(b, n), "D3 PHRASE a kept line was lost").toEqual(n.map(w => `${w}:chunk:file`));
    expect(chunksHold(b, PHRASE_EDIT), "D3 PHRASE an owner-edited chunk keeps the words").toBe(0);
    // WITNESS H2 (ASTRA :21377): when the forget formed its answer (after its log scrub) and did not owe the disk log, no byte of the edited
    // line was left in messages.db or its log (read by the server at that moment, __fhDoorsSnap)
    const snap = JSON.parse(readFileSync(dataFile("fh-doors-snap.json"), "utf8")) as { left: string[]; onDisk: string[] };
    expect({ diskLog: snap.left.includes("disk-log"), onDisk: snap.onDisk }, "D3 PHRASE-DISK the words are on disk when the answer says the log is clean").toEqual({ diskLog: false, onDisk: [] });
    // WITNESS H1 (ASTRA :21377): the other bot's heading, fence and edited chunk kept the words
    const h = holds(phraseOther!, word);
    expect({ mine: holds(b, word).revisions, other: { chunks: h.chunks > 0, revisions: h.revisions > 0, file: h.file, edit: chunksHold(phraseOther!, PHRASE_EDIT) } }, "D3 PHRASE-REACH another bot's notebook copy lost the words").toEqual({ mine: 0, other: { chunks: true, revisions: true, file: true, edit: 1 } });
  });
  /** Where the phrase still is for bot `b`: its live copy chunks, stored revisions, MEMORY.md and the topic file barn.md. */
  const phraseAt = (b: Bot, word: string) => ({
    chunks: peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id AND s.kind='bot' AND s.owner_key=? WHERE r.id>='legacy:' AND r.id<'legacy;' AND r.state<>'deleted' AND instr(r.text,?)>0").get(b.id, phraseOf(word)) as { n: number }).n)),
    revisions: peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id JOIN memory_scopes c ON c.id=s.scope_id AND c.kind='bot' AND c.owner_key=? WHERE v.source_id>='legacy:' AND v.source_id<'legacy;' AND instr(v.payload,?)>0").get(b.id, phraseOf(word)) as { n: number }).n)),
    file: readFileSync(notebookFile(b), "utf8").includes(phraseOf(word)),
    topic: readFileSync(join(fixture.info.dataDir, "workspaces", b.id, "memory", "barn.md"), "utf8").includes(phraseOf(word)),
  });
  const lines = (b: Bot, file: string) => readFileSync(join(fixture.info.dataDir, "workspaces", b.id, file), "utf8").split("\n");

  it("D5 SETTINGS-PHRASE (MAIN-RULING :21366 (b)): the owner's Settings forget of a phrase (core door) takes it out of the stored copies and the notebook files of a bot with no chats", { timeout: 240_000 }, async () => {
    const b = quiet!, word = QUIET_WORD;
    expect(phraseAt(b, word), "setup: the copies, MEMORY.md and the topic file hold the phrase").toEqual({ chunks: 2, revisions: 2, file: true, topic: true });
    const neighbours = [...lines(b, "MEMORY.md").filter(line => line.includes("kept")), "- the barn door sticks."];
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: phraseOf(word), idempotencyKey: `${Date.now()}-fh-doors-d5` });
    expect(forgot.status, `the Settings door answered ${JSON.stringify(forgot.body).slice(0, 300)}`).toBe(200);
    // WITNESS (b): no copy, no MEMORY.md line and no topic-file line holds the phrase
    expect(phraseAt(b, word), "D5 SETTINGS-PHRASE the phrase is left in a notebook copy or file").toEqual({ chunks: 0, revisions: 0, file: false, topic: false });
    expect(neighbours.filter(line => !lines(b, "MEMORY.md").includes(line) && !lines(b, "memory/barn.md").includes(line)), "D5 SETTINGS-PHRASE a neighbour line changed").toEqual([]);
    // WITNESS (b) said: the passes ran, so the answer owes no notebook
    expect(forgot.body?.pending ?? [], "D5 SETTINGS-PHRASE-SAID the answer owes the notebook").not.toContain("notebook");
    // WITNESS (b) disk (the class of ASTRA :21377 High 2): right after its passes and the log scrub (read by the server, __fhDoorsSnap2), no byte of the phrase is left in messages.db or its log
    const snap2 = JSON.parse(readFileSync(dataFile("fh-doors-snap2.json"), "utf8")) as { owed: string[]; onDisk: string[] };
    expect({ diskLog: snap2.owed.includes("disk-log") || (forgot.body?.pending ?? []).includes("disk-log"), onDisk: snap2.onDisk }, "D5 SETTINGS-PHRASE-DISK the phrase is on disk when the answer owes no disk log").toEqual({ diskLog: false, onDisk: [] });
  });

  it("D6 TOOL-PHRASE (MAIN-RULING :21366 (c)): the owner turn's memory_forget {phrase} cleans the asking bot's copies and files, never another bot's", { timeout: 240_000 }, async () => {
    const b = asker!, other = askerOther!, word = ASK_WORD;
    expect({ mine: phraseAt(b, word), other: phraseAt(other, word) }, "setup: both bots hold the phrase").toEqual({ mine: { chunks: 2, revisions: 2, file: true, topic: true }, other: { chunks: 2, revisions: 2, file: true, topic: true } });
    const otherBytes = [readFileSync(notebookFile(other)), readFileSync(join(fixture.info.dataDir, "workspaces", other.id, "memory", "barn.md"))];
    const before = await ordered(b, `Forget ${phraseOf(word)}.`, [{ path: "/api/internal/memory/forget", body: { phrase: phraseOf(word), idempotencyKey: `${Date.now()}-fh-doors-d6` } }]);
    await expect.poll(() => results().length, { timeout: 60_000 }).toBe(before + 1);
    await idleBot(b);
    // the door committed: the asking turn's own answer is the stop-first refusal line on every build (the turn is stopped first), so the core is read
    expect(coreHolds(b, word), `D6 setup: the core door forgot the phrase (answer ${JSON.stringify(results()[before]).slice(0, 200)})`).toBe(0);
    // WITNESS (c): the asking bot's copies and files are clean
    expect(phraseAt(b, word), `D6 TOOL-PHRASE the phrase is left in the asking bot's notebook (answer ${JSON.stringify(results()[before]).slice(0, 300)})`).toEqual({ chunks: 0, revisions: 0, file: false, topic: false });
    // WITNESS (c) reach: the other bot's copies and files are unchanged
    expect({ other: phraseAt(other, word), bytes: [readFileSync(notebookFile(other)), readFileSync(join(fixture.info.dataDir, "workspaces", other.id, "memory", "barn.md"))].map((buf, i) => buf.equals(otherBytes[i]!)) }, "D6 TOOL-PHRASE-REACH another bot's notebook changed").toEqual({ other: { chunks: 2, revisions: 2, file: true, topic: true }, bytes: [true, true] });
  });
  /** The core note the bring-over made of bot `b`'s notebook chunk holding `word`. */
  const chunkNote = (b: Bot, word: string) => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return String((db.prepare("SELECT id FROM notes WHERE bot=? AND instr(text,?)>0").get(b.id, word) as { id: string }).id); } finally { db.close(); } };

  it("D7 TOOL-ID (MAIN-RULING :21381 d-tool): the owner turn's memory_forget {noteIds} of a notebook chunk's note cleans the asking bot's copies and file, never another bot's", { timeout: 240_000 }, async () => {
    const b = idTool!, other = idToolOther!, word = ID_TOOL_WORD;
    expect({ mine: holds(b, word), other: holds(other, word) }, "setup: both bots' copies and files hold the words").toEqual({ mine: { chunks: 1, revisions: 1, file: true }, other: { chunks: 1, revisions: 1, file: true } });
    const otherBytes = readFileSync(notebookFile(other));
    const forgot = await answer(b, "Please forget that note.", "/api/internal/memory/forget", { noteIds: [chunkNote(b, word)] });
    expect({ status: forgot.status, notes: forgot.result?.notes }, `the core door answered ${JSON.stringify(forgot).slice(0, 300)}`).toEqual({ status: 200, notes: 1 });
    // WITNESS (d-tool): the asking bot's stored copies and notebook file no longer hold the note's lines
    expect(holds(b, word), "D7 TOOL-ID the words are left in the asking bot's notebook copy or file").toEqual({ chunks: 0, revisions: 0, file: false });
    // WITNESS (d-tool) said: the passes ran, so the answer owes no notebook
    expect(forgot.result?.pending ?? [], "D7 TOOL-ID-SAID the answer owes the notebook").not.toContain("notebook");
    // WITNESS (d-tool) reach: the other bot's copies and file are unchanged
    expect({ other: holds(other, word), bytes: readFileSync(notebookFile(other)).equals(otherBytes) }, "D7 TOOL-ID-REACH another bot's notebook changed").toEqual({ other: { chunks: 1, revisions: 1, file: true }, bytes: true });
  });

  it("D8 SETTINGS-ID (MAIN-RULING :32584): the Memory screen's notes-forget {noteIds} cleans the stored copies and matching notebook lines", { timeout: 240_000 }, async () => {
    const b = idSettings!, word = ID_SETTINGS_WORD;
    expect(holds(b, word), "setup: the copies and the file hold the words").toEqual({ chunks: 1, revisions: 1, file: true });
    const laterLine = "- Water the plants after lunch.\n";
    writeFileSync(notebookFile(b), readFileSync(notebookFile(b), "utf8") + laterLine);
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [chunkNote(b, word)] });
    expect({ status: forgot.status, notes: forgot.body?.notes }, `the Settings door answered ${JSON.stringify(forgot.body).slice(0, 300)}`).toEqual({ status: 200, notes: 1 });
    expect(holds(b, word), "D8 SETTINGS-ID the words are left in the notebook copy or file").toEqual({ chunks: 0, revisions: 0, file: false });
    expect(readFileSync(notebookFile(b), "utf8")).toContain(laterLine);
    expect(forgot.body?.pending ?? [], "D8 SETTINGS-ID-SAID the answer owes the notebook").not.toContain("notebook");
  });
  it("W-ID1 SETTINGS-ID RENUMBERED (MAIN-RULING :44050, Astra 08a9faeb68 BLOCK): a line the owner forgot by id stays out of the next import of the notebook with its list number changed", { timeout: 240_000 }, async () => {
    const b = idRenumber!;
    expect(holds(b, "Sorrelby"), "setup: the stored copy and the file hold the numbered line").toEqual({ chunks: 1, revisions: 1, file: true });
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [chunkNote(b, "Sorrelby")] });
    expect({ status: forgot.status, notes: forgot.body?.notes }, `the Settings door answered ${JSON.stringify(forgot.body).slice(0, 300)}`).toEqual({ status: 200, notes: 1 });
    expect(holds(b, "Sorrelby"), "setup: the by-id Forget took the line out of the copy and the file").toEqual({ chunks: 0, revisions: 0, file: false });
    // the owner writes the line again under another number, with a new line, and the notebook is imported again (the importer, import.ts)
    writeFileSync(notebookFile(b), `${ID_RENUMBER_AGAIN}\n- Tollmere bakery opens at nine\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length, "setup: the notebook was imported again").toBeGreaterThanOrEqual(1);
    expect(holds(b, "Tollmere").chunks, "setup: the new line was stored").toBeGreaterThan(0);
    const again = holds(b, "Sorrelby");
    expect({ chunks: again.chunks, revisions: again.revisions }, "W-ID1 the line forgot by id came back in memory under its new list number").toEqual({ chunks: 0, revisions: 0 });
  });
  it("D5k SETTINGS-PHRASE KILLED (MAIN-RULING :21366, the kill row): a Settings phrase forget killed after the core door committed, before the notebook passes, gives the owner no success answer, and the re-sent forget (same key) finishes the notebook", { timeout: 240_000 }, async () => {
    const b = killed!, word = KILLED_WORD, key = `${Date.now()}-fh-doors-d5k`, body = { action: "notes-forget", phrase: phraseOf(word), idempotencyKey: key };
    expect(phraseAt(b, word), "setup: the copies, MEMORY.md and the topic file hold the phrase").toEqual({ chunks: 2, revisions: 2, file: true, topic: true });
    const child = fixture.child;
    writeFileSync(dataFile(KILL_PHRASE), "");
    const first = await api("POST", "/api/memory/action", body).then(r => `status ${r.status}`, () => "no answer");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_PHRASE), { force: true });
    await fixture.restart(); await secret();
    // what the owner has after the kill: no success answer; the core notes are gone (the door committed) and the restart's purge of the old
    // store (door.ts purgeIfOwed) took the stored copies
    expect({ first, core: coreHolds(b, word) }, "D5k KILLED what the owner has after the kill").toEqual({ first: "no answer", core: 0 });
    // FORGET-DESIGN-1222 rev 6 W17/B1 (S3, Astra r5 pass 2 High 3): the forget owed its line keys before the door, so the start pass cut the
    // notebook FILES too, before any turn and before the owner sends it again (was: the files kept the phrase, only a log row was owed); its
    // owed rows are settled
    const owedLeft = peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get() as { n: number }).n));
    expect({ notebook: phraseAt(b, word), owedLeft }, "D5k KILLED W17 the start pass left the phrase in a notebook file after the restart").toEqual({ notebook: { chunks: 0, revisions: 0, file: false, topic: false }, owedLeft: 0 });
    // the owner sends it again with the same key: the door's replay, then the passes
    const again = await api("POST", "/api/memory/action", body);
    expect(again.status, `the re-sent forget answered ${JSON.stringify(again.body).slice(0, 300)}`).toBe(200);
    expect(phraseAt(b, word), "D5k KILLED the re-sent forget left the phrase in the notebook").toEqual({ chunks: 0, revisions: 0, file: false, topic: false });
  });
  it("D5r SETTINGS-PHRASE REFUSED (Astra r8 High 1 on B1): a phrase forget the door refuses (its key already used for another phrase, 409) cuts nothing, also at the next start", { timeout: 240_000 }, async () => {
    const b = await bot("Doors refused phrase fixture"), key = `${Date.now()}-fh-doors-d5r`, line = "- Wexcombe orchard gate stays latched", kept = "- Pellingworth ferry runs at nine";
    mkdirSync(join(fixture.info.dataDir, "workspaces", b.id), { recursive: true });
    writeFileSync(notebookFile(b), `# Memory\n\n${line}\n${kept}\n`);
    const first = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Thornacre orchard gate", idempotencyKey: key });
    expect(first.status, `setup: the first forget under the key answered ${JSON.stringify(first.body).slice(0, 200)}`).toBe(200);
    const refused = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Wexcombe orchard gate", idempotencyKey: key });
    expect(refused.status, `setup: the same key with another phrase is refused ${JSON.stringify(refused.body).slice(0, 200)}`).toBe(409);
    expect(readFileSync(notebookFile(b), "utf8"), "setup: the refused forget cut no line live").toContain(line);
    await fixture.stop(); await fixture.restart(); await secret();
    const owedLeft = peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get() as { n: number }).n));
    const text = readFileSync(notebookFile(b), "utf8");
    expect({ line: text.includes(line), kept: text.includes(kept), owedLeft }, "D5r REFUSED the start pass cut a line of a forget the door refused").toEqual({ line: true, kept: true, owedLeft: 0 });
  });
  it("D5rk SETTINGS-PHRASE REFUSED, KILLED (Astra r8 pass 2 High 1, FORGET-DESIGN-1222 B3): a phrase forget the door refuses, its server killed before the door could refuse it, cuts nothing at the next start", { timeout: 240_000 }, async () => {
    const b = await bot("Doors refused killed fixture"), key = `${Date.now()}-fh-doors-d5rk`, line = "- Ravensholt orchard gate stays latched", kept = "- Quenby ferry runs at ten";
    mkdirSync(join(fixture.info.dataDir, "workspaces", b.id), { recursive: true });
    writeFileSync(notebookFile(b), `# Memory\n\n${line}\n${kept}\n`);
    const first = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Saltmere orchard gate", idempotencyKey: key });
    expect(first.status, `setup: the first forget under the key answered ${JSON.stringify(first.body).slice(0, 200)}`).toBe(200);
    const child = fixture.child;
    writeFileSync(dataFile(KILL_BEFORE_DOOR), "");
    // the same key with another phrase: the door refuses it (409); a build that owes its keys first is killed before the door runs
    const refused = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Ravensholt orchard gate", idempotencyKey: key }).then(r => `status ${r.status}`, () => "no answer");
    if (refused === "no answer") await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_BEFORE_DOOR), { force: true });
    if (refused !== "no answer") await fixture.stop();
    await fixture.restart(); await secret();
    const owedLeft = peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get() as { n: number }).n));
    const text = readFileSync(notebookFile(b), "utf8");
    expect({ line: text.includes(line), kept: text.includes(kept), owedLeft }, "D5rk REFUSED KILLED the start pass cut a line of a forget the door refuses").toEqual({ line: true, kept: true, owedLeft: 0 });
    expect(refused, "D5rk the refusal is answered before anything is owed").toBe("status 409");
  });
  it("D5n SETTINGS-PHRASE KILLED, NUMBERED LINES (Astra r8 pass 2 High 2, B1): a phrase forget killed after the door cuts at the next start only the lines holding the phrase, never another bot's line that differs only in its list number", { timeout: 240_000 }, async () => {
    const a = await bot("Doors numbered fixture"), other = await bot("Doors numbered other fixture");
    const line = "60418. Gate code Brindlecombe", near = "93752. Gate code Brindlecombe", kept = "- Tollbury market opens at eight";
    for (const [b, text] of [[a, `# Memory\n\n${line}\n${kept}\n`], [other, `# Memory\n\n${near}\n${kept}\n`]] as const) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", b.id), { recursive: true });
      writeFileSync(notebookFile(b), text);
    }
    const child = fixture.child;
    writeFileSync(dataFile(KILL_PHRASE), "");
    const first = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "60418", idempotencyKey: `${Date.now()}-fh-doors-d5n` }).then(r => `status ${r.status}`, () => "no answer");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_PHRASE), { force: true });
    await fixture.restart(); await secret();
    expect(first, "setup: the forget was killed after its door, before the notebook passes").toBe("no answer");
    const [mine, theirs] = [readFileSync(notebookFile(a), "utf8"), readFileSync(notebookFile(other), "utf8")];
    expect({ near: theirs.includes(near), keptOther: theirs.includes(kept), kept: mine.includes(kept) }, "D5n NUMBERED the start pass cut a line that does not hold the phrase").toEqual({ near: true, keptOther: true, kept: true });
    expect(mine.includes(line), "D5n the start pass left the forgotten line").toBe(false);
  });
  it("D5s SETTINGS-PHRASE KILLED BEFORE THE DOOR, NUMBERED LINES IN STORED COPIES (Astra r9 High, B1): the start pass cuts from the stored notebook copies only the exact line holding the phrase, never another bot's copy line that differs only in its list number; an older build's line key still cuts its line", { timeout: 240_000 }, async () => {
    const a = await bot("Doors stored numbered fixture"), other = await bot("Doors stored numbered other fixture");
    const line = "60418. Gate code Wexcombe", near = "93752. Gate code Wexcombe", kept = "- Tollbury market opens at eight", old = "12. Old pin Harrowgate 5531";
    for (const [b, text] of [[a, `# Memory\n\n${line}\n${kept}\n`], [other, `# Memory\n\n${near}\n${kept}\n${old}\n`]] as const) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
      writeFileSync(notebookFile(b), text);
      // each bot's notebook is also a stored copy, as an older build imported it
      expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length).toBeGreaterThanOrEqual(1);
    }
    expect([holds(a, "60418"), holds(other, "93752"), holds(other, "Harrowgate")], "setup: each stored copy holds its numbered line").toEqual([1, 1, 1].map(() => ({ chunks: 1, revisions: 1, file: true })));
    const child = fixture.child;
    writeFileSync(dataFile(KILL_BEFORE_DOOR), "");
    // killed after its exact line keys were owed, before the door: no copy is masked and no 1.0.24 purge is owed, so the start pass alone cuts
    const first = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "60418", idempotencyKey: `${Date.now()}-fh-doors-d5s` }).then(r => `status ${r.status}`, () => "no answer");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_BEFORE_DOOR), { force: true });
    // control: an older build's record Forget keyed `7. Old pin Harrowgate 5531` without its number (line-keys.ts forgottenLineKey); that key
    // is kept as it was and still takes the other bot's `12. Old pin Harrowgate 5531` out of its copy at the start
    const db = new DatabaseSync(dataFile("messages.db"), { timeout: 15_000 });
    try {
      const scope = String((db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(other.id) as { id: string }).id);
      db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,0,'owner-forget',?)").run(`fh-doors-d5s-${Date.now()}`, scope, forgottenLineKey("7. Old pin Harrowgate 5531")!, Date.now());
    } finally { db.close(); }
    // the 1.0.24 purge is owed and fails at this start before it deletes anything (fixture only: memcore.db's purge mark is an index of the
    // same name, so its first statement throws, memcore/door.ts purgeIfOwed; as a purge that cannot take its lock); the start pass then
    // reads the stored copies the purge would have emptied
    const core = new DatabaseSync(dataFile("memcore.db"), { timeout: 15_000 });
    try { core.exec("DROP TABLE IF EXISTS legacy_purged; INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,1); CREATE INDEX legacy_purged ON legacy_purge_owed(at);"); } finally { core.close(); }
    await fixture.restart(); await secret();
    try {
      expect(first, "setup: the forget was killed before its door").toBe("no answer");
      expect([holds(a, "Tollbury").revisions, holds(other, "Tollbury").revisions], "setup: the purge failed, the stored copies are still there").toEqual([1, 1]);
      expect(holds(other, "93752"), "D5s NUMBERED the start pass cut another bot's stored copy line that does not hold the phrase").toEqual({ chunks: 1, revisions: 1, file: true });
      expect(holds(a, "60418"), "D5s the start pass left the forgotten line in a stored copy or the file").toEqual({ chunks: 0, revisions: 0, file: false });
      expect([holds(a, "Tollbury"), holds(other, "Tollbury")].map(row => row.file && row.chunks > 0), "D5s the start pass cut a kept line").toEqual([true, true]);
      expect({ chunks: holds(other, "Harrowgate").chunks, revisions: holds(other, "Harrowgate").revisions }, "D5s LEGACY an older build's line key (kept as it was) did not cut its line from the other bot's copy").toEqual({ chunks: 0, revisions: 0 });
    } finally {
      // the purge mark back, and a start that runs the owed purge, for the tests after this one
      await fixture.stop();
      const unhold = new DatabaseSync(dataFile("memcore.db"), { timeout: 15_000 });
      try { unhold.exec("DROP INDEX IF EXISTS legacy_purged;"); } finally { unhold.close(); }
      await fixture.restart(); await secret();
    }
  });
  it("W-PS1 SETTINGS-PHRASE KILLED BEFORE THE CORE DELETE (Astra 602079d1b2 High, interrupted phrase Forget): the start pass takes the core note holding the phrase, as the door would have, and keeps a note without it", { timeout: 240_000 }, async () => {
    const coreCount = (word: string) => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(lower(text),lower(?))>0").get(word) as { n: number }).n); } finally { db.close(); } };
    const tag = Date.now();
    // note 3 holds the phrase inside a longer word, which the door's match (door.ts holdsPhrase, instr) takes too (Astra 6f97d2e7d1 High)
    for (const [n, text] of [[1, "Kestrelford orchard gate code is 4471"], [2, "Ambledown ferry runs at noon"], [3, "Spare key for the Kestrelford orchard gatehouse is under the mat"]] as const) {
      const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: `fh-doors-ps1-${tag}-${n}`, text });
      expect(saved.status, `setup: the owner's line ${n} was saved ${JSON.stringify(saved.body).slice(0, 200)}`).toBe(200);
    }
    expect([coreCount("Kestrelford"), coreCount("Ambledown")], "setup: the core holds the owner's three notes").toEqual([2, 1]);
    const child = fixture.child;
    writeFileSync(dataFile(KILL_BEFORE_DOOR), "");
    const first = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Kestrelford orchard gate", idempotencyKey: `${tag}-fh-doors-ps1` }).then(r => `status ${r.status}`, () => "no answer");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_BEFORE_DOOR), { force: true });
    await fixture.restart(); await secret();
    expect(first, "setup: the forget was killed after its owed rows, before the door").toBe("no answer");
    const owedLeft = peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get() as { n: number }).n));
    expect({ forgotten: coreCount("Kestrelford"), kept: coreCount("Ambledown"), owedLeft }, "W-PS1 the start pass left the core note holding the phrase of an interrupted Forget").toEqual({ forgotten: 0, kept: 1, owedLeft: 0 });
  });
  it("W-PS2 TOOL-PHRASE KILLED BEFORE THE CORE DELETE (MAIN r175 (4), forget-one.ts:752): the start pass takes the workspace note the asking bot's turn reaches, as the tool door would have, and keeps one without the phrase", { timeout: 240_000 }, async () => {
    const workspace = (text: string) => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM notes WHERE bot='' AND place='workspace' AND instr(text, ?) > 0").get(text) as { n: number }).n); } finally { db.close(); } };
    const tag = Date.now(), phrase = "Pellridge orchard gate", b = await bot("Tool phrase start fixture");
    for (const [n, text] of [[1, `${phrase} code is 3390`], [2, "Saltmoor ferry runs at noon"]] as const) {
      const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: `fh-doors-ps2-${tag}-${n}`, text });
      expect(saved.status, `setup: the owner's line ${n} was saved ${JSON.stringify(saved.body).slice(0, 200)}`).toBe(200);
    }
    expect([workspace(phrase), workspace("Saltmoor")], "setup: two workspace notes, one holding the phrase").toEqual([1, 1]);
    const child = fixture.child;
    writeFileSync(dataFile(KILL_BEFORE_DOOR), "");
    await ordered(b, `Forget ${phrase}.`, [{ path: "/api/internal/memory/forget", body: { phrase, idempotencyKey: `${tag}-fh-doors-ps2` } }]);
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_BEFORE_DOOR), { force: true });
    await fixture.restart(); await secret();
    expect(workspace("Saltmoor"), "setup: the kill left the core as it was").toBe(1);
    const owedLeft = peek(db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get() as { n: number }).n));
    expect({ forgotten: workspace(phrase), owedLeft }, "W-PS2 the start pass left the workspace note holding the phrase of an interrupted tool Forget").toEqual({ forgotten: 0, owedLeft: 0 });
  });
  /** The bot's own chat: the ids of its messages holding `text` (case folded) and of the rest, as messages.db stores them. */
  const chatRows = (b: Bot, text: string) => peek(db => (db.prepare("SELECT id, instr(lower(text), lower(?)) > 0 AS hit FROM messages WHERE thread_id=?").all(text, b.threadId) as Array<{ id: string; hit: number }>)
    .reduce((acc, row) => { (Number(row.hit) ? acc.holding : acc.rest).push(String(row.id)); return acc; }, { holding: [] as string[], rest: [] as string[] }));
  const leftOut = (b: Bot, ids: readonly string[]) => peek(db => { const refs = forgottenForEngine(db, b.threadId); return ids.map(id => refs.message(id)); });
  // INVARIANT (Astra f6d6c6acad High, the chat side of a phrase Forget): a phrase Forget stopped after the core door's delete committed never
  // leaves a chat in its reach holding the phrase: after a real restart every message of that chat holding it is left out of engine and bot
  // input (forget-refs.ts forgottenForEngine) and the phrase is on the bot's forgotten list. One row per door (SITES.md): the owner's Settings
  // door (POST /api/memory/action notes-forget, memcore/door.ts:482) and an owner turn's memory_forget {phrase} (routes.ts:277, door.ts:359).
  for (const site of ["settings", "tool"] as const) it(`W-PC1 ${site.toUpperCase()}-PHRASE KILLED AFTER THE CORE DELETE, BEFORE THE CHAT SWEEP (Astra f6d6c6acad High): after a restart the chat keeps no message holding the phrase`, { timeout: 240_000 }, async () => {
    const tag = Date.now(), word = site === "settings" ? "Thornwick" : "Brambleford", phrase = `${word} orchard gate`;
    const b = await bot(`Chat side ${site} fixture`);
    expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: `The ${phrase} code is 5512.` })).status, "setup: the owner's line in the bot's chat").toBe(202);
    await idleBot(b);
    const remembered = await api("POST", "/api/memory/action", { action: "remember", actionId: `fh-doors-pc1-${site}-${tag}`, text: `${phrase} code is 5512` });
    expect(remembered.status, "setup: a core note holding the phrase (the door's delete is seen through it)").toBe(200);
    const before = chatRows(b, phrase);
    expect({ holding: before.holding.length > 0, rest: before.rest.length > 0, out: leftOut(b, [...before.holding, ...before.rest]).some(Boolean) }, "setup: the chat holds the phrase and nothing is left out yet").toEqual({ holding: true, rest: true, out: false });
    const child = fixture.child;
    writeFileSync(dataFile(KILL_CHATS), "");
    const key = `${tag}-fh-doors-pc1-${site}`;
    const first = site === "settings"
      ? await api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: key }).then(r => `status ${r.status}`, () => "no answer")
      : (await ordered(b, `Forget ${phrase}.`, [{ path: "/api/internal/memory/forget", body: { phrase, idempotencyKey: key } }]), "no answer");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 60_000 }).toBe(true);
    rmSync(dataFile(KILL_CHATS), { force: true });
    await fixture.restart(); await secret();
    expect(first, "setup: the forget was killed inside the door").toBe("no answer");
    const coreLeft = (() => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text, ?) > 0").get(phrase) as { n: number }).n); } finally { db.close(); } })();
    expect(coreLeft, "setup: the core door's delete committed before the kill").toBe(0);
    const after = chatRows(b, phrase);
    // WITNESS: every message holding the phrase is left out, and the phrase is on the bot's forgotten list
    expect({ out: leftOut(b, after.holding), listed: peek(db => holdsForgottenPhrase(db, b.id, `the ${phrase} code`)) }, `W-PC1 ${site} a chat kept the phrase after the restart`).toEqual({ out: after.holding.map(() => true), listed: true });
    // and only those: the bot's reply without the phrase stays in
    expect(leftOut(b, after.rest), `W-PC1 ${site} a message without the phrase was left out`).toEqual(after.rest.map(() => false));
  });
  it("W-PC2 SETTINGS-PHRASE LIVE: the chat sweep moved before the door still moves the engine-session count of the bot whose chat it changed", { timeout: 240_000 }, async () => {
    const phrase = "Hazelmere orchard gate", b = await bot("Chat epoch fixture");
    expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: `The ${phrase} code is 7710.` })).status, "setup: the owner's line").toBe(202);
    await idleBot(b);
    const epoch = () => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return Number((db.prepare("SELECT n FROM note_epoch WHERE bot=?").get(b.id) as { n: number } | undefined)?.n ?? 0); } finally { db.close(); } };
    const was = epoch();
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-fh-doors-pc2` });
    expect({ status: forgot.status, messages: forgot.body?.messages }, `the forget answered ${JSON.stringify(forgot.body).slice(0, 200)}`).toEqual({ status: 200, messages: 1 });
    // WITNESS: the bot's kept engine session is ended at its next dispatch (memcoreSessionStale reads this count)
    expect(epoch(), "W-PC2 the bot whose chat the Forget changed kept its engine-session count").toBeGreaterThan(was);
  });
  it("W-PC3 SETTINGS-PHRASE REFUSED BY THE CORE (Astra 561e7cc49c High): a phrase Forget the core refuses after step 0 (its replay cut, memcore/index.ts tooLate) leaves every chat as it was", { timeout: 240_000 }, async () => {
    const phrase = "Wickhollow orchard gate", b = await bot("Chat refused fixture"), day = 86_400_000;
    expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: `The ${phrase} code is 6604.` })).status, "setup: the owner's line").toBe(202);
    await idleBot(b);
    // fixture only: a kept answer issued two days ago, so the core's own transaction moves its replay cut there and refuses an older key
    await fixture.stop();
    const core = new DatabaseSync(dataFile("memcore.db"), { timeout: 15_000 });
    // and a save of the bot still waiting for the owner that holds the phrase (Astra b6b8c26107 High: a refused forget dropped it)
    try {
      core.prepare("INSERT INTO forget_replay(key,shape,notes,entries,refused,stored,at) VALUES(?,?,0,0,0,1,?)").run(`${Date.now() - 2 * day}-fh-doors-pc3-old`, "fixture", Date.now() - 2 * day);
      core.prepare("INSERT INTO held(id,bot,place,text,at,kind,record) VALUES(?,?,?,?,?,'note',?)").run("fh-doors-pc3-held", b.id, "workspace", `${phrase} code is 6604`, Date.now(), "fh-doors-pc3-record");
    } finally { core.close(); }
    await fixture.restart(); await secret();
    const before = chatRows(b, phrase);
    const waiting = async () => ((await api("POST", "/api/memory/action", { action: "notes-list", botId: b.id })).body?.waiting ?? []).map((row: any) => row.heldId);
    expect({ chat: before.holding.length > 0, waiting: await waiting() }, "setup: the chat holds the phrase and the save waits for the owner").toEqual({ chat: true, waiting: ["fh-doors-pc3-held"] });
    const refused = await api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now() - 3 * day}-fh-doors-pc3` });
    expect({ status: refused.status, tooLate: JSON.stringify(refused.body).includes("TOO_LATE") }, `setup: the core refused the forget ${JSON.stringify(refused.body).slice(0, 200)}`).toEqual({ status: 409, tooLate: true });
    // WITNESS: nothing of the refused forget reached the chat: no message left out, the phrase not on the bot's forgotten list
    expect({ out: leftOut(b, before.holding), listed: peek(db => holdsForgottenPhrase(db, b.id, `the ${phrase} code`)) }, "W-PC3 a refused phrase Forget changed the chat").toEqual({ out: before.holding.map(() => false), listed: false });
    // WITNESS: and the save still waits for the owner (the refusal says nothing was removed)
    expect(await waiting(), "W-PC3 a refused phrase Forget dropped a save waiting for the owner").toEqual(["fh-doors-pc3-held"]);
  });
  it("D7w TOOL-ID WORKSPACE (ASTRA r22 pass 2): the owner turn's memory_forget {noteIds} of a WORKSPACE note (the owner's remembered line) cleans the asking bot's copies and file of that line", { timeout: 240_000 }, async () => {
    const b = idToolOther!, word = ID_TOOL_WORD, line = `${word} orchard gate 4827`;
    // D5k's restart ran the owed purge of the old store (door.ts purgeIfOwed), so only the notebook FILE half is left to witness here
    // the file's kept lines hold the word inside their own names (kelderwynkept1), so the line is looked for, not the word
    const lineIn = () => readFileSync(notebookFile(b), "utf8").toLowerCase().includes(phraseOf(word).toLowerCase());
    expect(lineIn(), "setup: the bot's notebook file holds the line in its heading and fence").toBe(true);
    const remembered = await api("POST", "/api/memory/action", { action: "remember", actionId: "fh-doors-d7w-line", text: line });
    expect(remembered.status, `setup: the owner's remembered line is a workspace note ${JSON.stringify(remembered.body).slice(0, 200)}`).toBe(200);
    const id = (() => { const db = new DatabaseSync(dataFile("memcore.db"), { readOnly: true, timeout: 15_000 }); try { return String((db.prepare("SELECT id FROM notes WHERE bot='' AND place='workspace' AND text=?").get(line) as { id: string } | undefined)?.id); } finally { db.close(); } })();
    const forgot = await answer(b, "Please forget that line.", "/api/internal/memory/forget", { noteIds: [id] });
    expect({ status: forgot.status, notes: forgot.result?.notes }, `the core door answered ${JSON.stringify(forgot).slice(0, 300)}`).toEqual({ status: 200, notes: 1 });
    // WITNESS: the line left the asking bot's notebook file (its heading and fence)
    expect(lineIn(), "D7w TOOL-ID WORKSPACE the line is left in the asking bot's notebook file").toBe(false);
    // WITNESS said: the passes ran, so the answer owes no notebook
    expect(forgot.result?.pending ?? [], "D7w TOOL-ID WORKSPACE-SAID the answer owes the notebook").not.toContain("notebook");
    // and only that line: the kept lines stay in the file
    expect(kept(b, [`${word.toLowerCase()}kept1`, `${word.toLowerCase()}kept2`, `${word.toLowerCase()}kept3`]).map(row => row.endsWith(":file")), "D7w the forget took kept lines from the file").toEqual([true, true, true]);
  });

  it("W-P10E-CARD-REACH: upgrade protects old titles and a direct bot Forget leaves another room alone", async () => {
    const direct = await bot("Direct fixture"), member = await bot("Room fixture");
    const made = await api("POST", "/api/projects", { clientId: "old-card-reach", purpose: "Check invoices", mode: "chat", members: [member.id], leadBotId: member.id });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const board = `/api/groups/${made.body.group.id}/board`;
    const old = "Stonefern", kept = "Riverelm", LEFT_ID = "fixture-left-copy";
    for (const title of [old, kept]) expect((await api("POST", board + "/cards", { clientId: "card-" + title, title })).status).toBe(200);
    const titles = async () => (await api("GET", board)).body.cards.map((card: any) => card.title).sort();
    expect(await titles()).toEqual([kept, old]);
    await fixture.stop();
    const db = new DatabaseSync(dataFile("messages.db"));
    try {
      const { noteForgottenPhrases } = await import("./forgotten-phrases.ts");
      noteForgottenPhrases(db, member.id, [old]);
      db.exec("DROP TABLE IF EXISTS project_forget_clock");
    } finally { db.close(); }
    writeFileSync(dataFile(SWITCH), "");
    await fixture.restart(); await secret();
    const hidden = "The text of this card was forgotten with its source";
    expect.soft(await titles()).toEqual([kept, hidden]);
    // a copy captured (1.0.24, capture.ts captureSource) in the direct bot's chat while this session runs (every start with the core on
    // purges the 1.0.24 copies, memcore/legacy-v14.ts) that the live Forget cannot blank: the words are in its origin, metadata the Forget
    // never rewrites (forget-words-places.ts forgetInSourcePayloads), so it is said left until the next start. The asking line's copy is blanked live.
    const live = new DatabaseSync(dataFile("messages.db"), { timeout: 15_000 });
    try {
      const { captureSource } = await import("./capture.ts");
      captureSource(live, { id: `message:${direct.threadId}:${LEFT_ID}`, threadId: direct.threadId, messageId: LEFT_ID, kind: "text", speaker: "owner", outcome: "recorded",
        text: "The invoices go in the blue folder.", origin: { kind: "channel", channel: `${kept} invoices` } });
    } finally { live.close(); }
    const forgot = await answer(direct, `Forget ${kept} from our chats.`, "/api/internal/memory/forget", { words: [kept] });
    // MAIN :32378 keeps the owner's direct turn running. :21778 and :12614 leave the legacy purge for startup and require the answer to say so.
    expect(forgot.status, JSON.stringify(forgot.result)).toBe(200);
    expect(forgot.result?.left).toContain("legacy-copy");
    expect(forgot.result?.left).toContain("turn");
    expect(forgot.result?.finished).toBe(false);
    expect(forgot.result?.forgotten).toBeUndefined();
    expect(forgot.result?.note).toBe("Not finished: legacy copy, turn.");
    const copies = () => peek(db => Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(kept)?.n));
    expect(copies()).toBeGreaterThan(0);
    expect(peek(db => db.prepare("SELECT source_id AS id FROM memory_source_versions WHERE instr(payload, ?) > 0").all(kept).map(row => String(row.id))), "only the copy the live Forget cannot blank is left")
      .toEqual([`message:${direct.threadId}:${LEFT_ID}`]);
    const { holdsForgottenPhrase } = await import("./forgotten-phrases.ts");
    expect(peek(db => [direct, member].map(b => holdsForgottenPhrase(db, b.id, kept)))).toEqual([true, false]);
    expect(await titles()).toContain(kept);
    await fixture.restart(); await secret();
    expect(copies()).toBe(0);
    expect(await titles()).toEqual([kept, hidden]);
  }, 120_000);
  it("W-ID2 BY-ID RESTART (MAIN-RULING :44050, restart continuation): a restore carries the owner's by-id Forget of a workspace line; the start pass keys it without its list number, so the line renumbered stays out of the next import", { timeout: 240_000 }, async () => {
    const b = await bot("Doors id restart fixture"), line = "5. Gate pin Wendlecote 3318", again = "9. Gate pin Wendlecote 3318";
    mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
    writeFileSync(notebookFile(b), `# Memory\n\n${line}\n- Hartsmere dairy opens at six\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length).toBeGreaterThanOrEqual(1);
    const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: `fh-doors-id2-${Date.now()}`, text: line });
    const noteId = String(saved.body?.note?.noteId ?? "");
    expect({ status: saved.status, noteId: noteId.length > 0, copy: holds(b, "Wendlecote") }, `setup: the owner's line is a core note and the stored copy and file hold it ${JSON.stringify(saved.body).slice(0, 200)}`).toEqual({ status: 200, noteId: true, copy: { chunks: 1, revisions: 1, file: true } });
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { removeTempDirSync } = await import("../testing/cleanup.ts");
    const dir = fixture.info.dataDir, scratch = mkdtempSync(`${dir}-restore-id2-`);
    try {
      await fixture.stop();
      const backup = await writeInstallationArchive(dir, join(scratch, "backup.zip"));
      await fixture.restart(); await secret();
      const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [noteId] });
      expect({ status: forgot.status, notes: forgot.body?.notes }, `setup: the owner's by-id Forget answered ${JSON.stringify(forgot.body).slice(0, 200)}`).toEqual({ status: 200, notes: 1 });
      await fixture.stop();
      // the backup from before the Forget becomes live: its stored copy holds the line, and the carry owes the line's key to the start pass
      // the fixture's own start hook lives in the data folder, which the restore replaces: it is put back (fixture only)
      const hooks = readdirSync(dir).filter(name => name.startsWith(".verification-")).map(name => [join(dir, name), readFileSync(join(dir, name))] as const);
      await restoreInstallation(dir, backup.path, backup.sha256);
      // the owner's recovery review and activation, as the app runs them before the restored folder starts
      const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
      activateInstallation(dir, reviewInstallation(dir).reviewHash, { acknowledgedNotice: true });
      for (const [file, text] of hooks) if (!existsSync(file)) writeFileSync(file, text);
      // and the fixture's core switch (the restore keeps only the installation's own files; a real install keeps its switch outside the folder)
      writeFileSync(join(dir, SWITCH), "");
      // fixture only, as D5s: the 1.0.24 purge owed at this start fails before it deletes anything, so the start pass reads the stored copies
      const core = new DatabaseSync(dataFile("memcore.db"), { timeout: 15_000 });
      try { core.exec("DROP TABLE IF EXISTS legacy_purged; INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,1); CREATE INDEX legacy_purged ON legacy_purge_owed(at);"); } finally { core.close(); }
      await fixture.restart().catch((error: Error) => { const at = /see (\S+)/.exec(String(error?.message))?.[1]; console.error('W-ID2-DIAG', String(error?.message)); if (at && existsSync(at)) console.error('W-ID2-DIAG-LOG\n' + readFileSync(at, 'utf8').split('\n').slice(-80).join('\n')); throw error; }); await secret();
      try {
        expect({ copy: holds(b, "Wendlecote"), kept: holds(b, "Hartsmere").revisions }, "setup: the start pass took the carried line out of the restored copy and file, the other line kept").toEqual({ copy: { chunks: 0, revisions: 0, file: false }, kept: 1 });
        // the owner writes the line again under another number, with a new line, and the notebook is imported again (the importer, import.ts)
        writeFileSync(notebookFile(b), `# Memory\n\n${again}\n- Tollgrave mill opens at seven\n`);
        expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: b.id }], { bots: [{ id: b.id }] })).length, "setup: the notebook was imported again").toBeGreaterThanOrEqual(1);
        expect(holds(b, "Tollgrave").chunks, "setup: the new line was stored").toBeGreaterThan(0);
        const back = holds(b, "Wendlecote");
        expect({ chunks: back.chunks, revisions: back.revisions }, "W-ID2 the line forgot by id came back in memory under its new list number after the restart pass").toEqual({ chunks: 0, revisions: 0 });
      } finally {
        await fixture.stop();
        const unhold = new DatabaseSync(dataFile("memcore.db"), { timeout: 15_000 });
        try { unhold.exec("DROP INDEX IF EXISTS legacy_purged;"); } finally { unhold.close(); }
        await fixture.restart(); await secret();
      }
    } finally { removeTempDirSync(scratch); }
  });
  it.each(["words", "phrase"])("notebook availability %s", async kind => {
    // The preceding desktop restore pauses tool access.
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const b = await bot("Garden " + kind), word = kind === "words" ? "birchwood" : "orchard bench";
    const path = `/api/bots/${b.id}/general-notes`, loaded = await api("GET", path);
    const keep = "The rose is yellow.";
    expect((await api("PUT", path, { text: `${keep}\nOld ${word} line.\n`, expectedRevision: loaded.body.revision })).status).toBe(200);
    const file = dataFile(`workspaces/${b.id}.general/GENERAL.md`), aside = dataFile("garden.md");
    renameSync(file, aside);
    try {
      if (kind === "words") {
        const forgot = await answer(b, "Please forget that word.", "/api/internal/memory/forget", { words: [word] });
        expect(forgot.status, forgot.result?.error).toBe(200);
        expect.soft(forgot.result?.left ?? []).toContain("notebook");
      } else {
        const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: word, idempotencyKey: `${Date.now()}-garden` });
        expect(forgot.status, forgot.body?.error).toBe(200);
        expect.soft(forgot.body.pending).toContain("notebook");
      }
      const owed = async () => (await api("GET", "/api/memory/status")).body.forget.bots.map((bot: Bot) => bot.id);
      expect.soft(await owed()).toContain(b.id);
      await fixture.restart(); await secret();
      expect.soft(await owed()).toContain(b.id);
    } finally { renameSync(aside, file); }
    await fixture.restart(); await secret();
    expect(readFileSync(file, "utf8").trim()).toBe(keep);
    expect((await api("GET", "/api/memory/status")).body.forget.bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
  }, 240_000);

  it("notebook availability topic", async () => {
    // The preceding desktop restore pauses tool access.
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const b = await bot("Garden topic"), word = "willowbank", keep = "The gate is green.";
    const dir = dataFile("workspaces/" + b.id + "/memory"), topic = join(dir, "walk.md"), aside = dataFile("walk.md");
    mkdirSync(dir, { recursive: true });
    writeFileSync(aside, keep + "\nOld " + word + " line.\n");
    symlinkSync(aside, topic);
    const forgot = await answer(b, "Please forget that word.", "/api/internal/memory/forget", { words: [word] });
    expect(forgot.status, forgot.result?.error).toBe(200);
    expect(forgot.result?.left ?? []).toContain("notebook");
    renameSync(topic, dataFile("saved-walk"));
    await fixture.restart(); await secret();
    const status = async () => (await api("GET", "/api/memory/status")).body.forget;
    expect.soft((await status()).bots.map((bot: Bot) => bot.id)).toContain(b.id);
    const retry = await api("POST", "/api/memory/action", { action: "forget-retry" });
    expect.soft(retry.body.forget.bots.map((bot: Bot) => bot.id)).toContain(b.id);
    expect.soft(retry.body.forget.finished).toBe(false);
    const sent = await api("POST", "/api/bots/" + b.id + "/messages", { threadId: b.threadId, text: "Describe the garden." });
    expect.soft(sent.status).toBe(202);
    await idleBot(b);
    expect.soft((await status()).finished).toBe(false);
    renameSync(aside, topic);
    await fixture.restart(); await secret();
    expect(readFileSync(topic, "utf8").trim()).toBe(keep);
    expect((await status()).bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
  }, 240_000);

});
