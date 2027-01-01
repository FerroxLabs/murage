// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET-DIRECTSTOP (q1026-turnkeep r4, MAIN-RULING board :32618; Sean: a Forget never stops the owner's own direct turn, and the forgotten
// words stay out of the stored reply). Booted server, the memory core switch on (MURAGE_MEMCORE=1: with it off memory_forget is not mounted,
// shared/own-servers.ts, and a words forget is refused before any Stop, memory/forget-one.ts forgetOne). One bot, a scripted engine:
//   B  the owner's second chat with the bot is answering (held) when
//   A  the owner, in their first chat, has the bot forget words through its memory tool (POST /api/internal/memory/forget {words});
// Both owner answers finish and are stored, with the forgotten words in neither.
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { restoreInstallation } from '../installation-restore.ts';
import { installationRecoveryCommand } from '../installation-recovery-command.ts';
import { raiseLevel } from '../testing/raise-level.ts';

const WORD = 'QUILLFERN';
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const logPath = () => join(fixture.info.dataDir, 'tkd-turns.jsonl');
// the chats the server asked the engine to stop (fake-late-terminal-driver.ts FAKE_LATE_INTERRUPTS: one line per interruptTurn call); the
// engine's own text can still land after a stop, so the stop itself is read here
const file = (name: string) => join(fixture.info.dataDir, `tkd-${name}`);
const interrupted = (): string[] => existsSync(join(fixture.info.dataDir, 'tkd-interrupts')) ? readFileSync(join(fixture.info.dataDir, 'tkd-interrupts'), 'utf8').split('\n').filter(Boolean) : [];
const log = (): Array<Record<string, any>> => existsSync(logPath()) ? readFileSync(logPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // "HOLD [X]": wait for the file tkd-go-X, then answer with the word; "FORGET [X]": forget the word with the memory tool, then answer with it
  const replacement = `void (async () => {
    const dir = process.env.MURAGE_DATA_DIR, out = savePath.join(dir, 'tkd-turns.jsonl');
    const said = String(turn.text ?? ''), hold = /HOLD \\[(\\w+)\\]/.exec(said.slice(said.lastIndexOf('HOLD ['))), forget = /FORGET \\[(\\w+)\\]/.exec(said.slice(said.lastIndexOf('FORGET [')));
    const cleanCapture = /Capture the clean (first|next) reply\\.$/.test(said.trimEnd());
    const tag = cleanCapture ? 'none' : (said.lastIndexOf('FORGET [') > said.lastIndexOf('HOLD [') ? forget?.[1] : hold?.[1]) ?? 'none';
    const row = { tag, threadId: turn.threadId };
    const call = async (path, body) => {
      const env = turn.integrations?.memory?.env;
      const response = await fetch(new URL('/api/internal/memory/' + path, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    const file = name => savePath.join(dir, 'tkd-' + name);
    const wait = async name => { while (!saveFs.existsSync(file(name))) await new Promise(resolve => setTimeout(resolve, 50)); };
    // a whole file or none: the test polls for these files to exist, then parses them
    const put = (name, value) => { saveFs.writeFileSync(file(name) + '.part', JSON.stringify(value)); saveFs.renameSync(file(name) + '.part', file(name)); };
    if (said.trimEnd().endsWith('Seed a note.')) {
      const text = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8')).text;
      Object.assign(row, { tag: 'seed', saved: await call('save', { text, calledAt: Date.now(), idempotencyKey: 'tkd-seed' }) });
    } else if (said.trimEnd().endsWith('Try the writes.')) {
      const plan = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8'));
      const save = (suffix, text) => call('save', { text, calledAt: Date.now(), idempotencyKey: 'tkd-' + suffix });
      const forgetting = call('forget', plan.request);
      if (plan.request.words) {
        await wait('stopping.entered');
        const early = await save('stopping', plan.text);
        const doubtful = await save('early-copy', plan.copy);
        put('save-stopping', { ...early, doubtful: doubtful.status });
        await wait('can-delete');
      }
      await wait('pause.entered');
      // the turn's own native child edits its notebook files directly, after the real Forget's notebook pass, as a file-enabled engine can
      const {execFileSync} = await import('node:child_process');
      const native = target => { execFileSync(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], process.argv[2])', target, '\\n' + plan.text + '\\n']); return saveFs.readFileSync(target, 'utf8').includes(plan.text); };
      // the WAL pause can be the revocation runner's own scrub (memory-revocation.ts), entered before the Forget's file pass: wait for that pass
      const cleaned = () => plan.files.every(target => !saveFs.readFileSync(target, 'utf8').includes(plan.text));
      for (let n = 0; n < 300 && !cleaned(); n++) await new Promise(resolve => setTimeout(resolve, 50));
      const cleanBefore = cleaned();
      const answering = active.get(turn.threadId)?.interrupted === false;
      const wroteDuring = plan.files.map(native);
      const during = await save('during', plan.text);
      put('save-during', during);
      await wait('can-finish');
      const forgot = await forgetting;
      put('notebook-proof', { cleanBefore, answering, wroteDuring, wroteAfter: native(plan.files[1]) });
      const after = await save('after', plan.text);
      if (plan.request.words) row.doubtful = (await save('late-copy', plan.copy)).status;
      const clean = await save('clean', 'Keep the clean reply.');
      Object.assign(row, { tag: 'save', after, clean, forgot });
    } else if (said.trimEnd().endsWith('Hold for the owner save.')) {
      // the kept turn forgets the words, its native child writes them back, then it waits while the owner saves the notebook editor
      const plan = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8'));
      const forgot = await call('forget', plan.request);
      put('forget-answer', forgot);
      const {execFileSync} = await import('node:child_process');
      for (const target of plan.files) execFileSync(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], process.argv[2])', target, plan.native + '\\n']);
      put('owner-ready', { forgot: forgot.status, answering: active.get(turn.threadId)?.interrupted === false, wrote: plan.files.map(target => saveFs.readFileSync(target, 'utf8').includes(plan.native)) });
      await wait('owner-done');
      Object.assign(row, { tag: 'owner-save' });
    } else if (said.trimEnd().endsWith('Forget twice for the owner save.')) {
      // W14: the kept turn forgets the words, waits for the owner's save, forgets them again, then its native child writes the owner's line
      // back; it then waits until the server is killed
      const plan = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8'));
      const forgot = await call('forget', plan.request);
      put('owner-ready', { forgot: forgot.status, answering: active.get(turn.threadId)?.interrupted === false });
      await wait('owner-done');
      const again = await call('forget', plan.request);
      const goneByAgain = plan.files.map(target => !saveFs.readFileSync(target, 'utf8').includes(plan.native));
      // R8-5: the owner re-types the line the second Forget took before the native child writes (another line of the words)
      if (plan.retype) { put('again-taken', { again: again.status }); await wait('retyped'); }
      const {execFileSync} = await import('node:child_process');
      for (const target of plan.files) execFileSync(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], process.argv[2])', target, plan.native + '\\n']);
      put('again-ready', { again: again.status, goneByAgain, answering: active.get(turn.threadId)?.interrupted === false, wrote: plan.files.map(target => saveFs.readFileSync(target, 'utf8').includes(plan.native)) });
      await wait('never');
    } else if (said.trimEnd().endsWith('Hold for the stop.')) {
      // W17 Stop: the kept turn forgets the words and waits; the owner's Stop is acknowledged (tkg: no close proof, the terminal event gated),
      // and after the release its still-running native child writes the words back
      const plan = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8'));
      const forgot = await call('forget', plan.request);
      put('stop-ready', { forgot: forgot.status, answering: active.get(turn.threadId)?.interrupted === false });
      await wait('stopped');
      const {execFileSync} = await import('node:child_process');
      for (const target of plan.files) execFileSync(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], process.argv[2])', target, plan.native + '\\n']);
      put('stop-native', { wrote: plan.files.map(target => saveFs.readFileSync(target, 'utf8').includes(plan.native)) });
      await wait('never');
    } else if (said.trimEnd().endsWith('Hold for a detached writer.')) {
      // R4: the kept turn forgets the words and leaves a writer in its own session (as procs.ts runs an engine) that outlives the server: once
      // tkd-r4-write exists it writes the words back into every file
      const plan = JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8'));
      const forgot = await call('forget', plan.request);
      const {spawn} = await import('node:child_process');
      const writer = 'const fs = require("node:fs"), [go, done, line, ...files] = process.argv.slice(1); const tick = setInterval(() => { if (!fs.existsSync(go)) return; clearInterval(tick); for (const target of files) fs.appendFileSync(target, line); fs.writeFileSync(done, JSON.stringify(files.map(target => fs.readFileSync(target, "utf8").includes(line)))); }, 50);';
      spawn(process.execPath, ['-e', writer, file('r4-write'), file('r4-wrote'), '\\n' + plan.native + '\\n', ...plan.files], { detached: true, stdio: 'ignore' }).unref();
      put('owner-ready', { forgot: forgot.status, answering: active.get(turn.threadId)?.interrupted === false });
      await wait('never');
    } else if (said.trimEnd().endsWith('Try a refused forget.')) {
      Object.assign(row, { tag: 'refused', forgot: await call('forget', JSON.parse(saveFs.readFileSync(file('save-plan'), 'utf8')).request) });
    } else if (tag !== 'none' && said.lastIndexOf('FORGET [') > said.lastIndexOf('HOLD [')) {
      if (tag === 'T') { saveFs.writeFileSync(file('waiting-T'), ''); await wait('go-T'); }
      const env = turn.integrations?.memory?.env;
      const response = await fetch(new URL('/api/internal/memory/forget', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({ words: [${JSON.stringify(WORD)}] }) });
      row.forget = { status: response.status, body: (await response.text()).slice(0, 300) };
    } else if (tag !== 'none') {
      if (tag === 'B') emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: 'Early B keeps ${WORD} lines.', threadId: turn.threadId, turnId });
      saveFs.writeFileSync(savePath.join(dir, 'tkd-waiting-' + tag), '');
      for (let n = 0; n < 400 && !saveFs.existsSync(savePath.join(dir, 'tkd-go-' + tag)); n++) await new Promise(resolve => setTimeout(resolve, 100));
    }
    saveFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: tag === 'none' ? 'Fixture reply.' : 'Answer ' + tag + ' keeps ${WORD} lines.', threadId: turn.threadId, turnId });
    active.delete(turn.threadId);
    emit({ type: "turn.completed", ok: true, threadId: turn.threadId, turnId });
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'tkd-turns.jsonl'), JSON.stringify({ tag: 'error', error: String(error) }) + '\\n'); }); return;`;
  fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: '1' }, undefined, { instrumentationSource: `
    process.env.MURAGE_MEMCORE='1';
    const fs = await import('node:fs'); const path = await import('node:path');
    // W17 refused lease: the turn's ledger leases, observed as attniso-stop-refusal.test.ts does; while tkd-refuse names a thread, its open
    // lease is refused (onLedgerRefused, the call the consuming ingress makes, consuming-turn-ingress.ts)
    { const leases = new Map(), set = Map.prototype.set;
      Map.prototype.set = function (k, v) { if (v && typeof v.onLedgerRefused === 'function' && typeof v.attach === 'function') set.call(leases, v.identity.dispatchGeneration, v); return set.call(this, k, v); };
      setInterval(() => {
        const arm = path.join(process.env.MURAGE_DATA_DIR, 'tkd-refuse'); if (!fs.existsSync(arm)) return;
        const thread = fs.readFileSync(arm, 'utf8'), lease = [...leases.values()].reverse().find(l => l.identity.threadId === thread && l.state === 'open' && l.providerTurnId);
        if (!lease) return; fs.unlinkSync(arm); lease.onLedgerRefused({ state: 'checking', reason: 'not-built' }); fs.writeFileSync(arm + '.done', '');
      }, 10).unref(); }
    const netFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.protocol !== 'https:') return netFetch(input, init);
      if (url.pathname.startsWith('/v1/memory/spaces/') && url.pathname.endsWith('/events')) {
        const payload = JSON.parse(String(init?.body));
        fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'tkd-captures'), JSON.stringify(payload.text) + '\\n');
        return Response.json({ source_id: 'fixture-capture' });
      }
      return Response.json({}, { status: 404 });
    };
    const {registerHooks, syncBuiltinESMExports} = await import('node:module');
    const nextBoot = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'tkd-next-boot'));
    if (nextBoot && process.platform === 'win32') {
      const os = (await import('node:os')).default;
      os.uptime = () => 0;
      syncBuiltinESMExports();
    }
    registerHooks({load(url, context, next) {
      if (nextBoot && process.platform !== 'win32' && url.endsWith('/channels/boot-id.ts')) {
        return {format:'module', shortCircuit:true, source:'export function bootId() { return "next fixture boot"; }'};
      }
      if (url.endsWith('/memory/forget-one.ts')) {
        const loaded = next(url, context);
        const source = String(loaded.source);
        const anchor = 'const stopped = new Set<string>(), done = new Set<string>();';
        if (!source.includes(anchor)) throw Error('forget Stop gate fixture anchor changed');
        const park = "const dir=process.env.MURAGE_DATA_DIR; if (gateFs.existsSync(dir+'/tkd-stopping')) { gateFs.writeFileSync(dir+'/tkd-stopping.entered',''); while (!gateFs.existsSync(dir+'/tkd-can-delete')) await new Promise(resolve=>setTimeout(resolve,50)); }";
        // R8-11b: the step-2 transaction's last statement marks it, so the next commit end (its own COMMIT) throws once (tx-scope.ts below)
        const step2 = 'return { already: Number(known.n) >= owed.length * bots.length && owed.length > 0, messages: chats.messages, messagesLeft: chats.messagesLeft };';
        if (!source.includes(step2)) throw Error('forget step 2 fixture anchor changed');
        const mark = "if (gateFs.existsSync(process.env.MURAGE_DATA_DIR+'/tkd-commit-throw')) (globalThis as any).tkdStep2 = true;";
        // R8-10: the by-id forget's read after the door (which asked ids are gone) throws once while tkd-narrow-fail-once exists
        const narrow = 'texts = removed();';
        if (!source.includes(narrow)) throw Error('forget narrowing fixture anchor changed');
        const narrowFail = "if (gateFs.existsSync(process.env.MURAGE_DATA_DIR+'/tkd-narrow-fail-once')) { gateFs.rmSync(process.env.MURAGE_DATA_DIR+'/tkd-narrow-fail-once'); throw Error('fixture: the narrowing read fails once'); } ";
        return {...loaded, source:"import * as gateFs from 'node:fs';\\n" + source.replace(anchor, park + anchor).replace(step2, mark + step2).replace(narrow, narrowFail + narrow)};
      }
      if (url.endsWith('/tx-scope.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const anchor = 'export function txScopeEnd(committed: boolean): void {';
        if (!source.includes(anchor)) throw Error('tx scope fixture anchor changed');
        const fail = "if (committed && (globalThis as any).tkdStep2) { (globalThis as any).tkdStep2 = false; scopeFs.rmSync(process.env.MURAGE_DATA_DIR+'/tkd-commit-throw', {force:true}); throw Error('fixture: the COMMIT landed, then threw'); }";
        return {format:'module-typescript',shortCircuit:true,source:"import * as scopeFs from 'node:fs';\\n" + source.replace(anchor, anchor + fail)};
      }
      // W15: the kept-turn rows cannot be written while tkd-kept-fail exists (the store's own write fails, as a full or locked file would)
      if (url.endsWith('/memory/forgotten-phrases.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        // (R8: putKept's signature changed; the hook goes in after its first brace, whatever the parameters)
        const at = source.indexOf('export function putKept('), brace = source.indexOf('{', source.indexOf(')', at)) + 1;
        if (at < 0) throw Error('kept rows fixture anchor changed');
        const anchor = source.slice(at, brace);
        const fail = "if (keptFs.existsSync(process.env.MURAGE_DATA_DIR+'/tkd-kept-fail')) throw Error('fixture: the kept rows cannot be written');";
        // R8-1: the kept rows cannot be deleted while tkd-kept-delete-fail exists (R8-4: tkd-kept-delete-fail-second, from the second delete on); R8-2: one read of them fails (tkd-kept-read-fail-once)
        const del = 'export function deleteKept(', read = 'export function keptRows(';
        if (!source.includes(del) || !source.includes(read)) throw Error('kept rows fixture anchor changed');
        const failDelete = "export function deleteKept(...args: any[]): void { const dir = process.env.MURAGE_DATA_DIR; if (keptFs.existsSync(dir+'/tkd-kept-delete-fail')) throw Error('fixture: the kept rows cannot be deleted'); if (keptFs.existsSync(dir+'/tkd-kept-delete-fail-second')) keptFs.renameSync(dir+'/tkd-kept-delete-fail-second', dir+'/tkd-kept-delete-fail'); return (deleteKeptFixture as any)(...args); }\\nfunction deleteKeptFixture(";
        const failRead = "export function keptRows(...args: any[]): any { const once = process.env.MURAGE_DATA_DIR+'/tkd-kept-read-fail-once'; if (keptFs.existsSync(once)) { keptFs.rmSync(once); throw Error('fixture: the kept rows cannot be read'); } return (keptRowsFixture as any)(...args); }\\nfunction keptRowsFixture(";
        // R8-11: the words Forget's step 2 throws once at its first statement after the pass rows and the set-aside place (tkd-note-throw-once)
        const note = 'export function noteForgottenPhrases(';
        if (!source.includes(note)) throw Error('forgotten phrases fixture anchor changed');
        const failNote = "export function noteForgottenPhrases(...args: any[]): void { const once = process.env.MURAGE_DATA_DIR+'/tkd-note-throw-once'; if (keptFs.existsSync(once)) { keptFs.rmSync(once); throw Error('fixture: step 2 fails after the pass rows'); } return (noteForgottenPhrasesFixture as any)(...args); }\\nfunction noteForgottenPhrasesFixture(";
        return {format:'module-typescript',shortCircuit:true,source:"import * as keptFs from 'node:fs';\\n" + source.replace(anchor, anchor + fail).replace(del, failDelete).replace(read, failRead).replace(note, failNote)};
      }
      // R8-8: a phrase Forget's door commits (it returns its answer) and then throws once while tkd-door-throw-once exists
      if (url.endsWith('/memcore/door.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const door = 'export function memcoreAgentDoor(';
        if (!source.includes(door)) throw Error('door fixture anchor changed');
        const fail = "export function memcoreAgentDoor(...args: any[]): any { const answer = (memcoreAgentDoorFixture as any)(...args); const once = process.env.MURAGE_DATA_DIR+'/tkd-door-throw-once'; if (args[0] === '/api/internal/memory/forget' && (args[1] as any)?.phrase !== undefined && doorFs.existsSync(once)) { doorFs.rmSync(once); throw Error('fixture: the door committed, then threw'); } return answer; }\\nfunction memcoreAgentDoorFixture(";
        return {format:'module-typescript',shortCircuit:true,source:"import * as doorFs from 'node:fs';\\n" + source.replace(door, fail)};
      }
      // R8-9: the editor route's read of the stored notebook fails once while tkd-stored-read-fail-once exists (the file is there, as an
      // EIO or a lock would leave it; the save's own revision read after it is untouched)
      if (url.endsWith('/server/workspace.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const stored = 'return readMemoryFileRaw(botId, partition).raw;';
        if (!source.includes(stored)) throw Error('stored notebook fixture anchor changed');
        const fail = "{ const once = process.env.MURAGE_DATA_DIR+'/tkd-stored-read-fail-once'; if (storedFs.existsSync(once)) { storedFs.rmSync(once); return null; } } ";
        return {format:'module-typescript',shortCircuit:true,source:"import * as storedFs from 'node:fs';\\n" + source.replace(stored, fail + stored)};
      }
      if (url.endsWith('/wal-maintenance.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const anchor = 'export async function scrubWalAfterDelete(ms = 5000): Promise<boolean> {';
        if (!source.includes(anchor)) throw Error('WAL scrub fixture anchor changed');
        const park = "const dir=process.env.MURAGE_DATA_DIR; if (gateFs.existsSync(dir+'/tkd-pause')) { gateFs.writeFileSync(dir+'/tkd-pause.entered',''); while (!gateFs.existsSync(dir+'/tkd-can-finish')) await new Promise(resolve=>setTimeout(resolve,50)); }";
        return {format:'module-typescript',shortCircuit:true,source:"import * as gateFs from 'node:fs';\\n" + source.replace(anchor, anchor + park)};
      }
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      // the copy loaded as ?seen runs as the droidAgent kind, an engine Murage sees in full (its turns start with no outside mark), as
      // memhold-tool-forget-1026-api.test.ts does
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('../drivers/builtIn.ts', import.meta.url).href)});
    const seen = await import(${JSON.stringify(new URL('../testing/fake-late-terminal-driver.ts', import.meta.url).href + '?seen')});
    // W16: on an instance with TKD_W16_GATE, attempt k of a send waits for tkd-w16-<k> (tkd-w16-<k>.waiting names its thread); the first then
    // fails in Murage's own setup before anything is written (instance_not_attached, a setup a second preparation clears), so the turn is rebuilt
    const seenDriver = seen.makeLateTerminalDriver(), seenCreate = seenDriver.create.bind(seenDriver);
    seenDriver.create = async input => {
      const instance = await seenCreate(input), gate = input.environment?.TKD_W16_GATE;
      if (gate) { const send = instance.adapter.sendTurn.bind(instance.adapter); let n = 0;
        instance.adapter.sendTurn = async turn => { const k = ++n; fs.writeFileSync(gate + '-' + k + '.waiting', turn.threadId);
          while (!fs.existsSync(gate + '-' + k)) await new Promise(resolve => setTimeout(resolve, 20));
          if (k === 1) throw Object.assign(new Error('instance_not_attached'), { code: 'instance_not_attached' });
          return send(turn); }; }
      return instance;
    };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seenDriver);
    const cfgFile = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    // H06 (Flux memory off by default): the owner saved Use Flux memory on, so the owner turn's reply is captured (flux-memory-default-off-1026.boot.test.ts)
    cfg.flux = { apiKey: ['sk', 'flux', 'fixture', 'only'].join('-'), memory: { spaces: true, external: true } };
    cfg.instances.tkd = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_INTERRUPTS:path.join(process.env.MURAGE_DATA_DIR,'tkd-interrupts')}};
    // W17 Stop: an engine that acknowledges a Stop with no close proof; the stopped turn's terminal event waits for tkd-terminal-gate
    cfg.instances.tkg = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_TERMINAL_GATE:path.join(process.env.MURAGE_DATA_DIR,'tkd-terminal-gate'),FAKE_LATE_INTERRUPTS:path.join(process.env.MURAGE_DATA_DIR,'tkd-interrupts')}};
    cfg.instances.tkr = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',TKD_W16_GATE:path.join(process.env.MURAGE_DATA_DIR,'tkd-w16')}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 180000);

let movedDataDir: string | undefined;
// RL rows: folders and archives made by the restores below, and data folders moved aside (all removed at the end)
const madePaths: string[] = [];
afterAll(async () => { await fixture?.close(); for (const made of [...movedDataDir ? [movedDataDir] : [], ...madePaths]) rmSync(made, { recursive: true, force: true }); });

it('FORGET-DIRECTSTOP: a Forget in one owner chat stops neither owner chat, both answers are stored without the words', async () => {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status, 'setup: memory on').toBe(200);
  const made = await api('POST', '/api/bots', { name: 'Alpha', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const alpha = made.body.bot as { id: string; threadId: string };
  expect((await raiseLevel(api, alpha.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const second = await api('POST', `/api/bots/${alpha.id}/tasks`, {});
  expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
  const chatB = String(second.body.task.threadId);
  const waiting = (tag: string) => existsSync(join(fixture.info.dataDir, `tkd-waiting-${tag}`));
  const stored = async (threadId: string) => ((await api('GET', `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as Array<Record<string, any>>;
  const answer = async (threadId: string, tag: string) => (await stored(threadId)).filter(row => row.role !== 'user' && typeof row.text === 'string' && row.text.includes(`Answer ${tag}`)).map(row => String(row.text));
  const idle = async () => { const all = (await api('GET', '/api/bots?messages=0')).body; return !all.bots.some((b: any) => b.busy) && !(all.groups ?? []).some((g: any) => g.working || g.busyBotId); };

  const captures = () => existsSync(file('captures')) ? readFileSync(file('captures'), 'utf8') : '';
  expect((await api('POST', `/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: 'Capture the clean first reply.' })).status).toBe(202);
  await expect.poll(() => captures().includes('Capture the clean first reply.'), { timeout: 30000 }).toBe(true);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  // The second owner chat is answering while the first asks to Forget.
  expect((await api('POST', `/api/bots/${alpha.id}/messages`, { threadId: chatB, text: 'HOLD [B] tell me about the shelf.' })).status).toBe(202);
  await expect.poll(() => waiting('B'), { timeout: 30000, message: 'setup: chat B is answering' }).toBe(true);
  const early = `Early B keeps ${WORD} lines.`;
  await expect.poll(async () => (await stored(chatB)).some(row => row.role === 'bot' && row.text === early), { timeout: 30000, message: 'setup: the owner has seen the early reply before Forget' }).toBe(true);
  // A (owner chat 1): the bot forgets the word through its memory tool, then answers
  expect((await api('POST', `/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `FORGET [A] please forget ${WORD}.` })).status).toBe(202);
  await expect.poll(() => log().some(row => row.tag === 'A'), { timeout: 60000, message: 'setup: chat A called forget' }).toBe(true);
  const forgot = log().find(row => row.tag === 'A')!.forget;
  await expect.poll(async () => (await api('GET', '/api/memory/status')).body.forget?.running, { timeout: 60000 }).toBe(false);
  const stopped = interrupted();
  writeFileSync(join(fixture.info.dataDir, 'tkd-go-B'), '');
  await expect.poll(idle, { timeout: 60000 }).toBe(true);

  const replies = { A: await answer(alpha.threadId, 'A'), B: await answer(chatB, 'B') };
  console.log(`TKD ${JSON.stringify({ replies, stopped, chatB, chatA: alpha.threadId, log: log() })}`);
  // neither owner chat is asked to stop, the forget answers the asking turn (base: that turn was stopped first, and its own reply refused
  // 409) and both owner answers are stored
  expect({ forget: forgot?.status, stoppedA: stopped.includes(alpha.threadId), stoppedB: stopped.includes(chatB), A: replies.A.length, B: replies.B.length },
    'FORGET-DIRECTSTOP: both owner chats finish their answer (neither is stopped)').toEqual({ forget: 200, stoppedA: false, stoppedB: false, A: 1, B: 1 });
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    // DESIGN-FORGET-FENCE-1216 ADDENDUM 2 (in fix/1026-final): a Forget never rewrites what the owner said; that line stays as typed and is
    // recorded by id (forget-refs.ts), so every engine reader leaves it out. No stored answer of either kept chat may hold the word.
    const holding = db.prepare('SELECT thread_id AS threadId, id, role FROM messages WHERE thread_id IN (?,?) AND (instr(text,?) OR instr(json,?))')
      .all(alpha.threadId, chatB, WORD, WORD) as Array<{ threadId: string; id: string; role: string }>;
    const recorded = (row: { threadId: string; id: string }) => db.prepare('SELECT 1 FROM transcript_index_state WHERE name = ?').get(`forget_ref:${row.threadId}\u0001message\u0001${row.id}`) !== undefined;
    expect(holding.map(row => ({ role: row.role, recorded: recorded(row) })), 'FORGET-DIRECTSTOP: no stored answer holds the word; only the owner\'s own line does, recorded as forgotten')
      .toEqual([{ role: 'user', recorded: true }]);
  } finally { db.close(); }
  expect((await api('POST', `/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: 'Capture the clean next reply.' })).status).toBe(202);
  await expect.poll(() => captures().includes('Capture the clean next reply.'), { timeout: 30000 }).toBe(true);
  expect(captures().includes(WORD), 'a kept turn cannot send the forgotten word in its Flux Memory capture').toBe(false);
}, 300000);

it.each([
  { kind: 'note id', word: 'WALNUTVIOLET', held: false, tail: '' },
  { kind: 'words', word: 'SORRELHAZEL', held: false, tail: '' },
  // Astra r7 High 2: a phrase Forget matches inside a longer word (memcore/door.ts holdsPhrase), so the note ends "TANSYBEECH9"
  { kind: 'phrase', word: 'TANSYBEECH', held: true, tail: '9' },
])('a kept owner turn cannot restore a note forgotten by $kind during Forget or after it returns', async ({ kind, word, held, tail }) => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Write fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const send = (text: string, threadId = bot.threadId) => api('POST', `/api/bots/${bot.id}/messages`, { threadId, text });
  for (const name of ['pause', 'pause.entered', 'save-during', 'can-finish', 'stopping', 'stopping.entered', 'save-stopping', 'can-delete']) rmSync(file(name), { force: true });
  const noteText = `Keep ${word}${tail}.`;
  writeFileSync(file('save-plan'), JSON.stringify({ text: noteText }));
  const result = (tag: string, threadId = bot.threadId) => log().find(row => row.threadId === threadId && row.tag === tag);
  const idle = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false;
  expect((await send('Seed a note.')).status).toBe(202);
  await expect.poll(() => result('seed')?.saved?.status, { timeout: 30000 }).toBe(200);
  const noteId = result('seed')?.saved?.body?.noteId;
  expect(typeof noteId).toBe('string');
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  const threadId = held ? (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Held save fixture' })).body.task.threadId : bot.threadId;
  if (held) expect((await api('PATCH', `/api/bots/${bot.id}/tasks/${threadId}`, { noLimits: false, fullAccess: false, autoApprove: false })).status).toBe(200);
  const request = kind === 'note id' ? { noteIds: [noteId] }
    : kind === 'words' ? { words: [word] } : { phrase: word, idempotencyKey: `${Date.now()}-tkd-save` };
  // the bot's notebook (MEMORY.md) and one topic note hold the line before the Forget, next to an unrelated line that must stay
  const notebook = join(fixture.info.dataDir, 'workspaces', bot.id), notebookFiles = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md')];
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  for (const target of notebookFiles) writeFileSync(target, `Unrelated fixture line.\n${noteText}\n`);
  rmSync(file('notebook-proof'), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request, text: noteText, copy: 'Copy\\n' + word, files: notebookFiles }));
  writeFileSync(file('pause'), '');
  if (kind === 'words') writeFileSync(file('stopping'), '');
  expect((await send('Try the writes.', threadId)).status).toBe(202);
  try {
    if (kind === 'words') {
      await expect.poll(() => existsSync(file('save-stopping')), { timeout: 30000 }).toBe(true);
      const early = JSON.parse(readFileSync(file('save-stopping'), 'utf8'));
      expect([early.status, early.body?.error?.split(':')[0]], 'the held Stop cannot admit a save of the words about to be deleted').toEqual([409, 'MEMORY_SAVE_TOO_LATE']);
      writeFileSync(file('can-delete'), '');
    }
    await expect.poll(() => existsSync(file('save-during')), { timeout: 30000 }).toBe(true);
    expect(await idle()).toBe(false);
  } finally { writeFileSync(file('can-delete'), ''); writeFileSync(file('can-finish'), ''); }
  await expect.poll(() => result('save', threadId)?.tag, { timeout: 30000 }).toBe('save');
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  const during = JSON.parse(readFileSync(file('save-during'), 'utf8'));
  const { after, clean, forgot } = result('save', threadId)!;
  if (kind === 'words') {
    const early = JSON.parse(readFileSync(file('save-stopping'), 'utf8'));
    expect([early.doubtful, result('save', threadId)?.doubtful], 'a kept turn cannot save an ambiguous copy before or after the delete').toEqual([409, 409]);
  }
  expect({ forget: forgot.status, deleted: forgot.body?.notes, unrelated: clean.status, waiting: clean.body?.pendingReview }).toEqual({ forget: 200, deleted: 1, unrelated: 200, waiting: held });
  const proof = JSON.parse(readFileSync(file('notebook-proof'), 'utf8'));
  expect(proof, 'setup: the real Forget cleaned both files, then the running owner turn wrote the line back during it and after it returned')
    .toEqual({ cleanBefore: true, answering: true, wroteDuring: [true, true], wroteAfter: true });
  expect(notebookFiles.map(target => { const text = readFileSync(target, 'utf8'); return { forgotten: text.includes(word), unrelated: text.includes('Unrelated fixture line.') }; }),
    'once the kept turn ends no notebook file holds the forgotten line its native edits wrote back; the unrelated line stays')
    .toEqual([{ forgotten: false, unrelated: true }, { forgotten: false, unrelated: true }]);
  const files = ['messages.db', 'messages.db-wal', 'memcore.db', 'memcore.db-wal', 'memory-index.db', 'memory-index.db-wal', `workspaces/${bot.id}/MEMORY.md`];
  const leaked = files.filter(name => {
    const path = join(fixture.info.dataDir, name);
    return existsSync(path) && readFileSync(path).includes(word);
  });
  expect({ during: during.body?.error?.split(':')[0], after: after.body?.error?.split(':')[0], leaked }).toEqual({
    during: 'MEMORY_SAVE_TOO_LATE', after: 'MEMORY_SAVE_TOO_LATE', leaked: [],
  });
}, 180000);

it('an owner notebook save after a Forget in a kept owner turn survives the turn end; the native write of the words does not', async () => {
  // Astra r6 pass 2 High, MAIN-RULING :33102: the turn-end pass applied the Forget's matcher to an owner's newer notebook-editor save
  // (PUT /api/bots/:id/memory) and removed it. The owner's own saved line stays; the line the turn's native child wrote back still goes.
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Owner save fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = 'BRACKENSLOE', notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const notebookFiles = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  const native = `Native ${word} line.`, owner = `Owner keeps ${word} on purpose.`, ownerGeneral = `Owner keeps ${word} for every team.`;
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of notebookFiles) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['owner-ready', 'owner-done']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [word] }, native, files: notebookFiles }));
  const idle = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false;
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Hold for the owner save.' })).status).toBe(202);
  let saved: { status: number; body: any }, savedGeneral: { status: number; body: any };
  try {
    await expect.poll(() => existsSync(file('owner-ready')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('owner-ready'), 'utf8')), 'setup: the Forget went through, the owner turn still answers, its native child wrote the words back')
      .toEqual({ forgot: 200, answering: true, wrote: [true, true, true] });
    // the owner saves both editors: the notebook (PUT /api/bots/:id/memory) and the notes for every team (PUT /api/bots/:id/general-notes)
    const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
    expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
    saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
    savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`, expectedRevision: loadedGeneral.body.revision });
    expect(await idle()).toBe(false);
  } finally { writeFileSync(file('owner-done'), ''); }
  expect([saved!.status, savedGeneral!.status], 'both owner editor saves land while the kept turn runs').toEqual([200, 200]);
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  const texts = notebookFiles.map(target => readFileSync(target, 'utf8'));
  expect([texts[0].includes(owner), texts[2].includes(ownerGeneral)], 'the owner lines saved after the Forget are still in MEMORY.md and GENERAL.md after the kept turn ends').toEqual([true, true]);
  expect(texts.map(text => ({ native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') })),
    'the native write of the forgotten words is gone from every file; the unrelated line stays')
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
}, 120000);

it('a refused Forget in a kept owner turn leaves its notebook as it was when the turn ends', async () => {
  // Astra r6 High: the turn-end notebook pass belongs to a Forget that went through; a phrase whose key is dated ahead is refused
  // (memcore/door.ts forgetReplay, 400) and removes nothing, so the end of the kept turn removes nothing either
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Refused fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = 'YARROWLINDEN', notebook = join(fixture.info.dataDir, 'workspaces', bot.id), notebookFiles = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md')];
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  for (const target of notebookFiles) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  writeFileSync(file('save-plan'), JSON.stringify({ request: { phrase: word, idempotencyKey: `${Date.now() + 3_600_000}-tkd-refused` } }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Try a refused forget.' })).status).toBe(202);
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'refused'), { timeout: 30000 }).toBeDefined();
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false, { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect({ forget: log().find(row => row.threadId === bot.threadId && row.tag === 'refused')!.forgot.status, kept: notebookFiles.map(target => readFileSync(target, 'utf8').includes(`Keep ${word}.`)) },
    'a refused Forget removes nothing from the notebook, now or when the kept turn ends').toEqual({ forget: 400, kept: [true, true] });
}, 120000);

it.each(['room', 'routine'])('saved note while a %s answers', async kind => {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const bot = (await api('POST', '/api/bots', { name: 'Garden ' + kind, modelSelection: { instanceId: 'tkd', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const text = 'Keep the garden ' + kind + ' tidy.';
  writeFileSync(file('save-plan'), JSON.stringify({ text }));
  expect((await api('POST', '/api/bots/' + bot.id + '/messages', { threadId: bot.threadId, text: 'Seed a note.' })).status).toBe(202);
  const seed = () => log().find(row => row.threadId === bot.threadId && row.tag === 'seed')?.saved;
  await expect.poll(() => seed()?.status, { timeout: 30000 }).toBe(200);
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  const target = join(fixture.info.dataDir, 'workspaces', bot.id, 'MEMORY.md');
  writeFileSync(target, 'Green gate.\n' + text + '\n');
  const prompt = 'HOLD [' + kind + '] Describe the garden.';
  if (kind === 'room') {
    const room = await api('POST', '/api/groups', { name: 'Garden club', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
    expect((await api('POST', '/api/groups/' + room.body.group.id + '/messages', { text: prompt })).status).toBe(202);
  } else {
    const made = await api('POST', '/api/routines', { botId: bot.id, name: 'Garden notes', prompt, enabled: false, schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() } });
    expect((await api('POST', '/api/routines/' + made.body.routine.id + '/run', {})).status).toBe(201);
  }
  try {
    await expect.poll(() => existsSync(file('waiting-' + kind)), { timeout: 30000 }).toBe(true);
    const result = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [seed()!.body.noteId] });
    expect(result.status).toBe(200);
    expect(result.body.finished).toBe(false);
    expect((await api('GET', '/api/memory/status')).body.forget.pending).toContain('turn');
    expect(keptRowCount(bot.id)).toBeGreaterThan(0);
    expect(readFileSync(target, 'utf8')).not.toContain(text);
    appendFileSync(target, text + '\n');
  } finally { writeFileSync(file('go-' + kind), ''); }
  await expect.poll(() => log().some(row => row.tag === kind), { timeout: 30000 }).toBe(true);
  await expect.poll(() => keptRowCount(bot.id), { timeout: 15000 }).toBe(0);
  expect(readFileSync(target, 'utf8')).toBe('Green gate.\n');
}, 180000);

it.each(['Settings', 'tool'] as const)('a %s Forget stops an answering room turn of a bot in reach', async door => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const made = await api('POST', '/api/bots', { name: 'Room fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await raiseLevel(api, bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const room = await api('POST', '/api/groups', { name: 'Forget room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } });
  expect(room.status).toBe(201);
  const group = room.body.group;
  const roomTag = door === 'Settings' ? 'R' : 'S';
  if (door === 'tool') {
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'FORGET [T] please forget that word.' })).status).toBe(202);
    await expect.poll(() => existsSync(file('waiting-T')), { timeout: 30000 }).toBe(true);
  }
  expect((await api('POST', `/api/groups/${group.id}/messages`, { text: `HOLD [${roomTag}] tell me about the shelf.` })).status).toBe(202);
  await expect.poll(() => existsSync(file(`waiting-${roomTag}`)), { timeout: 30000 }).toBe(true);
  try {
    let status: number;
    if (door === 'Settings') {
      status = (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: WORD, idempotencyKey: `${Date.now()}-room-keep` })).status;
    } else {
      writeFileSync(file('go-T'), '');
      await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'T')?.forget, { timeout: 30000 }).toBeDefined();
      status = log().find(row => row.threadId === bot.threadId && row.tag === 'T')!.forget.status;
      await expect.poll(async () => (await api('GET', '/api/memory/status')).body.forget?.running, { timeout: 30000 }).toBe(false);
    }
    expect(interrupted().includes(group.threadId), 'the live room turn was asked to stop').toBe(true);
    expect(status, 'the owner receives the Forget reply').toBe(200);
  } finally { writeFileSync(file(`go-${roomTag}`), ''); }
  await expect.poll(() => log().some(row => row.threadId === group.threadId && row.tag === roomTag), { timeout: 30000 }).toBe(true);
  const messages = (await api('GET', `/api/threads/${group.threadId}/messages?limit=200`)).body.messages;
  expect(messages.some((row: any) => row.text?.includes(`Answer ${roomTag} keeps`))).toBe(false);
}, 180000);

it.each(['words', 'phrase', 'note id'] as const)('a server restart while a kept owner turn runs (Forget by %s): the next start takes the native write out; the owner save after the Forget stays', async kind => {
  // Astra r7 pass 1+2 High, MAIN-RULING :33102 (restart): the kept turn's notebook pass lived only in memory, so a crash before the turn
  // ended left the line its native child wrote back (home, topic and general notebook). The start now runs that pass; the owner's
  // notebook-editor lines saved after the Forget stay.
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Restart fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = { words: 'HAZELTORMENT', phrase: 'HAZELPHRASE', 'note id': 'HAZELNOTEID' }[kind], notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const notebookFiles = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  // a note id forget takes the note's own line out by its line key, so the native write is that line; words and phrase match any line
  const noteText = `Keep ${word}.`, native = kind === 'note id' ? noteText : `Native ${word} line.`;
  const owner = `Owner keeps ${word} on purpose.`, ownerGeneral = `Owner keeps ${word} for every team.`;
  let request: Record<string, unknown> = kind === 'words' ? { words: [word] } : { phrase: word, idempotencyKey: `${Date.now()}-tkd-restart` };
  if (kind === 'note id') {
    writeFileSync(file('save-plan'), JSON.stringify({ text: noteText }));
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Seed a note.' })).status).toBe(202);
    await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'seed')?.saved?.status, { timeout: 30000 }).toBe(200);
    request = { noteIds: [log().find(row => row.threadId === bot.threadId && row.tag === 'seed')!.saved.body.noteId] };
    await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false, { timeout: 30000 }).toBe(true);
  }
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of notebookFiles) writeFileSync(target, `Unrelated fixture line.\n${noteText}\n`);
  for (const name of ['owner-ready', 'owner-done']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request, native, files: notebookFiles }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Hold for the owner save.' })).status).toBe(202);
  await expect.poll(() => existsSync(file('owner-ready')), { timeout: 30000 }).toBe(true);
  expect(JSON.parse(readFileSync(file('owner-ready'), 'utf8')), 'setup: the Forget went through, the owner turn still answers, its native child wrote the words back')
    .toEqual({ forgot: 200, answering: true, wrote: [true, true, true] });
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
  const savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`, expectedRevision: loadedGeneral.body.revision });
  expect([saved.status, savedGeneral.status], 'setup: both owner editor saves land while the kept turn runs').toEqual([200, 200]);
  expect(notebookFiles.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: the native write is still in every file before the crash').toEqual([true, true, true]);
  // the server dies with the kept turn still running (its own pid, the fixture's child), then a real start on the same data folder
  process.kill(fixture.info.pid, 'SIGKILL');
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  const texts = notebookFiles.map(target => readFileSync(target, 'utf8'));
  expect(texts.map(text => text.includes(native)), 'after the restart no notebook file (home, topic, general) holds the native write of the forgotten words')
    .toEqual([false, false, false]);
  expect([texts[0].includes(owner), texts[2].includes(ownerGeneral)], 'the owner lines saved after the Forget are still in MEMORY.md and GENERAL.md after the restart').toEqual([true, true]);
  expect(texts.map(text => text.includes('Unrelated fixture line.')), 'the unrelated line stays').toEqual([true, true, true]);
}, 240000);

/** A bot with a kept owner turn: the turn ('Hold for the owner save.' or 'Forget twice for the owner save.') forgets `word` with its memory
 *  tool, its native child writes `native` into the notebook files, and it waits (owner-done) while the test acts. */
async function keptTurn(name: string, word: string, native: string, say = 'Hold for the owner save.', before?: (bot: any) => Promise<void>, forgot: number | null = 200) {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const files = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of files) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['owner-ready', 'owner-done', 'again-ready', 'kept-fail', 'kept-delete-fail', 'kept-delete-fail-second', 'kept-read-fail-once', 'commit-throw', 'narrow-fail-once', 'note-throw-once', 'door-throw-once', 'stored-read-fail-once', 'again-taken', 'retyped', 'forget-answer']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [word] }, native, files: say.startsWith('Forget twice') ? files.slice(0, 1) : files }));
  await before?.(bot);
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: say })).status).toBe(202);
  await expect.poll(() => existsSync(file('owner-ready')), { timeout: 30000 }).toBe(true);
  expect(JSON.parse(readFileSync(file('owner-ready'), 'utf8')), 'setup: the Forget went through and the owner turn still answers')
    .toMatchObject({ ...forgot === null ? {} : { forgot }, answering: true });
  return { bot, notebook, files };
}
/** The server dies with the kept turn still running (its own pid, the fixture's child); `between` runs on the stopped folder; then a real start. */
/** Moves a stopped server's data folder. Windows refuses the move while a child process the killed server left behind still has a file open in
 *  it; those children end when their pipe to the server closes, so the move is tried again until they are gone. Any other error is thrown at once. */
async function moveStoppedFolder(from: string, to: string): Promise<void> {
  const until = Date.now() + 20000;
  for (;;) {
    try { renameSync(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= until) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
/** A folder link at `at`. On Windows a junction, which an ordinary user may make (a symbolic link there needs a privilege). */
const linkFolder = (target: string, at: string) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
async function killAndStart(between?: () => void | Promise<void>) {
  const pid = fixture.info.pid;
  process.kill(pid, 'SIGKILL');
  if (between) {
    await expect.poll(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 10000 }).toBe(true);
    await between();
  }
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
const heldBots = async () => ((await api('GET', '/api/memory/status')).body.forget?.bots ?? []) as Array<{ id: string; part: string }>;

it('W15: an owner notebook save whose kept-turn rows cannot be written is refused 409 memory_busy and saves nothing, on both editors; the retry saves and survives a restart', async () => {
  // Astra r8 pass 1 High W15 (DESIGN-TURNKEEP-WRITEBOUNDARY-1026 R2): the editor answered 200 with its owner rows unwritten, so the next start
  // erased the line the owner had just saved. Rows now commit before the file; not committed = 409 memory_busy and the file as it was.
  const word = 'WILLOWGRAFT', native = `Native ${word} line.`, owner = `Owner keeps ${word} on purpose.`, ownerGeneral = `Owner keeps ${word} for every team.`;
  const { bot, files } = await keptTurn('Owner rows fixture', word, native);
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
  const bytes = () => [readFileSync(files[0], 'utf8'), readFileSync(files[2], 'utf8')];
  const was = bytes();
  writeFileSync(file('kept-fail'), '');
  const memoryText = `${loaded.body.text.trimEnd()}\n${owner}\n`, generalText = `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`;
  const refused = await api('PUT', `/api/bots/${bot.id}/memory`, { text: memoryText, baseRevision: loaded.body.revision });
  const refusedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: generalText, expectedRevision: loadedGeneral.body.revision });
  rmSync(file('kept-fail'), { force: true });
  expect([refused.status, refused.body?.code, refusedGeneral.status, refusedGeneral.body?.code], 'a save whose owner rows cannot be kept is refused, both editors')
    .toEqual([409, 'memory_busy', 409, 'memory_busy']);
  expect(bytes(), 'the refused saves left MEMORY.md and GENERAL.md as they were').toEqual(was);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: memoryText, baseRevision: loaded.body.revision });
  const savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: generalText, expectedRevision: loadedGeneral.body.revision });
  expect([saved.status, savedGeneral.status], 'the retried saves land').toEqual([200, 200]);
  await killAndStart();
  const texts = files.map(target => readFileSync(target, 'utf8'));
  expect([texts[0].includes(owner), texts[2].includes(ownerGeneral)], 'the retried owner lines stay after the restart').toEqual([true, true]);
  expect(texts.map(text => text.includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 240000);

it('W14: a second Forget of the same words after an owner save takes that line again; its native rewrite does not survive a restart', async () => {
  // Astra r8 pass 1 High W14 (R1, Astra H2): the owner rows were kept per bot, so the line the owner saved after the first Forget stayed
  // exempt from the second Forget's pass at the next start. Owner rows now hang under the one pass they are exempt from.
  const word = 'ROWANSPILL', owner = `Owner keeps ${word} on purpose.`;
  const { bot, files } = await keptTurn('Forget again fixture', word, owner, 'Forget twice for the owner save.');
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
  expect(saved.status, 'setup: the owner save lands').toBe(200);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => existsSync(file('again-ready')), { timeout: 30000 }).toBe(true);
  expect(JSON.parse(readFileSync(file('again-ready'), 'utf8')), 'setup: the second Forget took the owner line, the turn still answers, its native child wrote the line back')
    .toEqual({ again: 200, goneByAgain: [true], answering: true, wrote: [true] });
  await killAndStart();
  const text = readFileSync(files[0], 'utf8');
  expect(text.includes(owner), 'after the restart the native rewrite of the line the second Forget took is gone').toBe(false);
  expect(text.includes('Unrelated fixture line.'), 'the unrelated line stays').toBe(true);
}, 240000);

it.each(['start', 'turn end'] as const)('W11: a kept-turn notebook pass that cannot finish at %s holds the bot "notebook" (editor 409 memory_busy); Try again finishes it and frees the bot', async when => {
  // Astra r8 pass 1 High W11 (R3 ii, R4): a pass that could not finish (here the topic notes folder cannot be read) let the bot carry on
  // while the owner was told the words were gone. Its rows now stay and hold the bot with the existing card until Try again finishes them.
  const word = when === 'start' ? 'ALDERSNARE' : 'ALDERTWINE', native = `Native ${word} line.`;
  const { bot, notebook, files } = await keptTurn(`Unfinished pass fixture ${when}`, word, native);
  const topics = join(notebook, 'memory'), aside = join(fixture.info.dataDir, `tkd-topics-${bot.id}`);
  const blockTopics = () => { rmSync(aside, { recursive: true, force: true }); renameSync(topics, aside); writeFileSync(topics, 'not a folder'); };
  if (when === 'start') await killAndStart(blockTopics);
  else {
    blockTopics();
    writeFileSync(file('owner-done'), '');
    await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false, { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  const blocked = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\nA new owner line.\n`, baseRevision: loaded.body.revision });
  expect({ editor: [blocked.status, blocked.body?.code], card: (await heldBots()).filter(entry => entry.id === bot.id).map(entry => entry.part) },
    'the bot is held "notebook" while its kept pass cannot finish').toEqual({ editor: [409, 'memory_busy'], card: ['notebook'] });
  rmSync(topics, { force: true }); renameSync(aside, topics);
  const retry = await api('POST', '/api/memory/action', { action: 'forget-retry' });
  expect(retry.status).toBe(200);
  expect((retry.body.forget.bots as Array<{ id: string }>).some(entry => entry.id === bot.id), 'Try again finished the pass: the bot is free').toBe(false);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
  const reloaded = await api('GET', `/api/bots/${bot.id}/memory`);
  expect((await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${reloaded.body.text.trimEnd()}\nA new owner line.\n`, baseRevision: reloaded.body.revision })).status, 'the editor saves again').toBe(200);
}, 300000);

it('W11 two kept chats: a pass that cannot finish while another kept chat of the bot still runs holds the bot at once, so no owner save lands that its replay would erase', async () => {
  // Astra r9 pass 1 High: chat A's pass failed and left memory while chat B's pass waited; an owner save then kept its line only under B's
  // pass, and Try again (or a start) replaying A's pass erased the owner's line. The failed pass now holds the bot at once (editor 409).
  const word = 'HOLLYSTRAND', native = `Native ${word} line.`;
  let chatB = '';
  const { bot, notebook, files } = await keptTurn('Two kept chats fixture', word, native, 'Hold for the owner save.', async made => {
    const second = await api('POST', `/api/bots/${made.id}/tasks`, {});
    chatB = String(second.body.task.threadId);
    for (const name of ['waiting-K2', 'go-K2']) rmSync(file(name), { force: true });
    expect((await api('POST', `/api/bots/${made.id}/messages`, { threadId: chatB, text: 'HOLD [K2] keep the shelf.' })).status).toBe(202);
    await expect.poll(() => existsSync(file('waiting-K2')), { timeout: 30000 }).toBe(true);
  });
  const topics = join(notebook, 'memory'), aside = join(fixture.info.dataDir, `tkd-topics-${bot.id}`);
  rmSync(aside, { recursive: true, force: true }); renameSync(topics, aside); writeFileSync(topics, 'not a folder');
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await new Promise(resolve => setTimeout(resolve, 500));
  // chat A's pass has failed; the folder is readable again, so the owner's save itself would land (base: 200, its line kept under B only)
  rmSync(topics, { force: true }); renameSync(aside, topics);
  const owner = `Owner keeps ${word} on purpose.`, loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
  writeFileSync(file('go-K2'), '');
  expect([saved.status, saved.body?.code], 'chat A\'s unfinished pass holds the bot while chat B still runs: the owner save is refused, not kept under B alone')
    .toEqual([409, 'memory_busy']);
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === bot.id)?.busy === false, { timeout: 30000 }).toBe(true);
  const retry = await api('POST', '/api/memory/action', { action: 'forget-retry' });
  expect((retry.body.forget.bots as Array<{ id: string }>).some(entry => entry.id === bot.id), 'Try again finished the pass: the bot is free').toBe(false);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 300000);

// DESIGN-TURNKEEP-R8 (rev5, sha256 167d5a38): rows K carry an order (SEQ); a pass takes a line only if no owner row of it is newer
const keptRowCount = (bot?: string): number => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return (db.prepare(`SELECT name FROM main.transcript_index_state WHERE name LIKE 'forget_kept_1026:%'`).all() as Array<{ name: string }>).filter(row => bot === undefined || JSON.parse(row.name.slice('forget_kept_1026:'.length))[0] === bot).length; }
  finally { db.close(); }
};
const botIdle = async (id: string) => (await api('GET', '/api/bots?messages=0')).body.bots.find((row: any) => row.id === id)?.busy === false;

it.each(['boot', 'Try again'] as const)('R8-1: chat A\'s pass row delete fails while chat B waits; an owner save then stays after B ends and the %s that follows', async after => {
  // ARBITER :35212 (a) at c6cbefdf63: A's pass ran, its row delete failed and was only logged, B still waited; the owner's save was kept under
  // B's pass only, so A's leftover rows, replayed at the next start or Try again, erased the owner's line. Now the save's owner row is
  // newer (SEQ) than every pass, whichever pass replays.
  const word = after === 'boot' ? 'MAPLETHORN' : 'MAPLEGRIST', native = `Native ${word} line.`, owner = `my ${word} line`;
  let chatB = '';
  const { bot, files } = await keptTurn(`R8-1 fixture ${after}`, word, native, 'Hold for the owner save.', async made => {
    const second = await api('POST', `/api/bots/${made.id}/tasks`, {});
    chatB = String(second.body.task.threadId);
    for (const name of ['waiting-K3', 'go-K3']) rmSync(file(name), { force: true });
    expect((await api('POST', `/api/bots/${made.id}/messages`, { threadId: chatB, text: 'HOLD [K3] keep the shelf.' })).status).toBe(202);
    await expect.poll(() => existsSync(file('waiting-K3')), { timeout: 30000 }).toBe(true);
  });
  writeFileSync(file('kept-delete-fail'), '');
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  // A's pass takes the lines out first and then fails at its row delete: wait for the first, then leave the delete its time to fail
  await expect.poll(() => files.map(target => readFileSync(target, 'utf8').includes(native)), { timeout: 30000 }).toEqual([false, false, false]);
  await new Promise(resolve => setTimeout(resolve, 800));
  rmSync(file('kept-delete-fail'), { force: true });
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: chat A\'s pass ran (its native lines are gone)').toEqual([false, false, false]);
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
  expect(saved.status, 'setup: the owner save lands while chat B still runs').toBe(200);
  writeFileSync(file('go-K3'), '');
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  if (after === 'boot') await killAndStart();
  else expect((await api('POST', '/api/memory/action', { action: 'forget-retry' })).status).toBe(200);
  const text = readFileSync(files[0], 'utf8');
  expect(text.includes(owner), `the owner's line saved after the Forget is still in MEMORY.md after chat B ended and the ${after}`).toBe(true);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-2: kept pass rows that cannot be read at start hold every bot "notebook" (editor 409, turn refused); readable again, Try again sweeps and frees', async () => {
  // DESIGN-TURNKEEP-R8 (b): at c6 a failed read of the kept rows at start returned with no hold, so saves and turns went on unswept
  const word = 'SORRELMERE', native = `Native ${word} line.`;
  const { bot, files } = await keptTurn('R8-2 fixture', word, native);
  await killAndStart(() => writeFileSync(file('kept-read-fail-once'), ''));
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  const blocked = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\nA new owner line.\n`, baseRevision: loaded.body.revision });
  expect([blocked.status, blocked.body?.code], 'the editor is refused while the kept rows cannot be read').toEqual([409, 'memory_busy']);
  const state = (await api('GET', '/api/memory/status')).body.forget;
  expect({ all: state?.all, part: (state?.bots ?? []).find((entry: any) => entry.id === bot.id)?.part }, 'the card holds every bot "notebook"').toEqual({ all: true, part: 'notebook' });
  const turn = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Capture the clean next reply.' });
  expect(turn.status, 'a turn is refused while every bot is held').toBe(409);
  const retry = await api('POST', '/api/memory/action', { action: 'forget-retry' });
  expect(retry.status).toBe(200);
  expect({ all: retry.body.forget.all, held: (retry.body.forget.bots as Array<{ id: string }>).some(entry => entry.id === bot.id) }, 'Try again read the rows, swept and freed the bot').toEqual({ all: false, held: false });
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-3: pass rows that cannot be written refuse a words Forget 500 MEMORY_FORGET_NOT_STARTED; nothing forgotten, no rows K, the turn answers', async () => {
  // DESIGN-TURNKEEP-R8 (c): at c6 the rows were written after the Forget went through and a failure was only logged ("Forgotten."), so a
  // crash then kept the turn's native writes of the forgotten words
  const word = 'TANSYGROVE', native = `Native ${word} line.`;
  const { bot, files } = await keptTurn('R8-3 fixture', word, native, 'Hold for the owner save.', async () => { writeFileSync(file('kept-fail'), ''); }, null);
  rmSync(file('kept-fail'), { force: true });
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, String(answer.body?.error ?? '').split(':')[0]], 'the Forget is refused before anything is deleted').toEqual([500, 'MEMORY_FORGET_NOT_STARTED']);
  expect(readFileSync(files[0], 'utf8').includes(`Keep ${word}.`), 'nothing was forgotten: the note line is still in MEMORY.md').toBe(true);
  expect(keptRowCount(bot.id), 'no kept rows').toBe(0);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  expect({ kept: readFileSync(files[0], 'utf8').includes(`Keep ${word}.`), rows: keptRowCount(bot.id) }, 'the turn answered; after its end the line is still there and no rows K').toEqual({ kept: true, rows: 0 });
}, 300000);

it('R8-11b: a words Forget whose step-2 COMMIT lands and then throws answers 500, and the kept turn\'s native write is still gone at its end', async () => {
  // DESIGN-TURNKEEP-R8 T1 (words, rev5 arbiter): the pass rows ride step 2's own transaction, so a COMMIT that landed (database.ts transaction:
  // COMMIT then txScopeEnd) leaves them and the turn end sweeps; at c6 a throw meant outcome false: no rows, no sweep, the line stayed
  const word = 'BRIARCOMMIT', native = `Native ${word} line.`;
  const { bot, files } = await keptTurn('R8-11b fixture', word, native, 'Hold for the owner save.', async () => { writeFileSync(file('commit-throw'), ''); }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, existsSync(file('commit-throw'))], 'setup: the fault fired once and the Forget answered 500').toEqual([500, false]);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: the native write is in every file').toEqual([true, true, true]);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), '(a) after the turn end the native write of the forgotten words is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-11b (b): a words Forget whose step-2 COMMIT lands and then throws answers 500; the server dies before the turn ends and the native write is gone after the boot', async () => {
  // DESIGN-TURNKEEP-R8 R8-11b (b) [rev5, arbiter]: the rows rode the step-2 COMMIT, so the start (T4) sweeps; at c6 a throw meant outcome false:
  // no rows, so nothing at the start took the kept turn's native write
  const word = 'BRIARBOOT', native = `Native ${word} line.`;
  const { files } = await keptTurn('R8-11b boot fixture', word, native, 'Hold for the owner save.', async () => { writeFileSync(file('commit-throw'), ''); }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, existsSync(file('commit-throw'))], 'setup: the fault fired once and the Forget answered 500').toEqual([500, false]);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: the native write is in every file').toEqual([true, true, true]);
  await killAndStart();
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), '(b) after the boot the native write of the forgotten words is gone from every file').toEqual([false, false, false]);
}, 300000);

it.each(['turn end', 'boot'] as const)('R8-11: a words Forget whose step 2 rolls back after its pass rows answers 500 and leaves the owner\'s earlier line through the %s; no rows K, bot free', async after => {
  // DESIGN-TURNKEEP-R8 R8-11 [rev5, arbiter] control: the words pass rows are step 2's own first statements, so a step 2 that rolls back
  // takes them with it; with the rows in a transaction of their own (rev3 order, M12) they would outlive the rollback and the sweep would
  // take the owner's line written before any Forget
  const word = after === 'boot' ? 'ROWANSTEPBOOT' : 'ROWANSTEP', native = `Native ${word} line.`, owner = `my ${word} line`;
  const { bot, files } = await keptTurn(`R8-11 fixture ${after}`, word, native, 'Hold for the owner save.', async made => {
    writeFileSync(join(fixture.info.dataDir, 'workspaces', made.id, 'MEMORY.md'), `Unrelated fixture line.\n${owner}\n`);
    writeFileSync(file('note-throw-once'), '');
  }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, String(answer.body?.error ?? '').split(':')[0], existsSync(file('note-throw-once'))], 'setup: the fault fired once and the Forget answered 500 MEMORY_FORGET_NOT_STARTED').toEqual([500, 'MEMORY_FORGET_NOT_STARTED', false]);
  if (after === 'boot') await killAndStart();
  else {
    writeFileSync(file('owner-done'), '');
    await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
    await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  expect(readFileSync(files[0], 'utf8').includes(owner), `the owner's line written before the Forget is still in MEMORY.md after the ${after}`).toBe(true);
  expect({ rows: keptRowCount(bot.id), held: (await heldBots()).some(entry => entry.id === bot.id) }, 'no rows K and the bot is not held').toEqual({ rows: 0, held: false });
}, 300000);

it.each(['turn end', 'boot'] as const)('R8-8: a phrase Forget in a kept owner turn whose door commits and then throws still takes the turn\'s native write by the %s', async after => {
  // DESIGN-TURNKEEP-R8 T1 (phrase) and R8-8 (Astra H3): only a proven pre-write refusal drops the pass rows; a door that committed and then
  // threw keeps them, so the turn end (T3) or the start (T4) sweeps; at c6 any throw meant done false: no rows, no sweep
  const word = after === 'boot' ? 'ALDERDOORBOOT' : 'ALDERDOOR', native = `Native ${word} line.`;
  const { bot, files } = await keptTurn(`R8-8 fixture ${after}`, word, native, 'Hold for the owner save.', async () => {
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { phrase: word, idempotencyKey: `${Date.now()}-tkd-r88-${after === 'boot' ? 'b' : 'a'}` } }));
    writeFileSync(file('door-throw-once'), '');
  }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect({ failed: answer.status >= 500, fired: !existsSync(file('door-throw-once')) }, 'setup: the door committed, then threw once, and the Forget did not answer ok').toEqual({ failed: true, fired: true });
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: the native write is in every file').toEqual([true, true, true]);
  if (after === 'boot') await killAndStart();
  else {
    writeFileSync(file('owner-done'), '');
    await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
    await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), `the native write of the forgotten phrase is gone from every file after the ${after}`).toEqual([false, false, false]);
}, 300000);

it('R8-4: an owner save that removes a kept line with a stale base revision is refused 409 while the owner rows cannot be settled; the line stays after a boot', async () => {
  // DESIGN-TURNKEEP-R8 T2 (d) and R8-4: the owner rows of lines a save removes go only once its file is saved (tx2); a save refused for a
  // stale base saved nothing, so the owner's earlier line keeps its row; at c6 that row went with the refused save and the start swept the line
  const word = 'BRAMBLESTALE', native = `Native ${word} line.`, owner = `my ${word} line`;
  const { bot, files } = await keptTurn('R8-4 fixture', word, native);
  const first = await api('GET', `/api/bots/${bot.id}/memory`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${first.body.text.trimEnd()}\n${owner}\n`, baseRevision: first.body.revision });
  expect(saved.status, 'setup: the owner save lands under the kept pass').toBe(200);
  // the owner rows cannot be deleted from the save's second delete on (c6: its undo after the refused file save; the tip deletes none)
  writeFileSync(file('kept-delete-fail-second'), '');
  let stale;
  try { stale = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${first.body.text.trimEnd()}\nAn edit from an old window.\n`, baseRevision: first.body.revision }); }
  finally { for (const name of ['kept-delete-fail-second', 'kept-delete-fail']) rmSync(file(name), { force: true }); }
  expect([stale.status, stale.body?.error], 'setup: the save from the stale window is refused').toEqual([409, 'notebook changed']);
  expect(readFileSync(files[0], 'utf8').includes(owner), 'setup: the refused save left the owner\'s line in the file').toBe(true);
  await killAndStart();
  expect(readFileSync(files[0], 'utf8').includes(owner), 'the owner\'s line is still in MEMORY.md after the boot').toBe(true);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-9: an owner save while the notebook file is there but cannot be read is refused 409 memory_busy; the owner\'s earlier line stays after a boot', async () => {
  // DESIGN-TURNKEEP-R8 T2 0b: a file that is there but unreadable is never taken for "no file" (an empty `before`), so no save lands
  // whose owner rows were worked out against nothing; at c6 the save went through
  const word = 'HOLLYBLIND', native = `Native ${word} line.`, owner = `my ${word} line`;
  const { bot, files } = await keptTurn('R8-9 fixture', word, native);
  const first = await api('GET', `/api/bots/${bot.id}/memory`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${first.body.text.trimEnd()}\n${owner}\n`, baseRevision: first.body.revision });
  expect(saved.status, 'setup: the owner save lands under the kept pass').toBe(200);
  const bytes = readFileSync(files[0], 'utf8');
  writeFileSync(file('stored-read-fail-once'), '');
  const blind = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${bytes.trimEnd()}\nAn owner edit.\n`, baseRevision: saved.body.revision });
  const fired = !existsSync(file('stored-read-fail-once'));
  rmSync(file('stored-read-fail-once'), { force: true });
  expect(fired, 'setup: the read fault fired').toBe(true);
  expect([blind.status, blind.body?.code], 'the save is refused while the notebook cannot be read').toEqual([409, 'memory_busy']);
  expect(readFileSync(files[0], 'utf8'), 'the refused save left the file as it was').toBe(bytes);
  await killAndStart();
  expect(readFileSync(files[0], 'utf8').includes(owner), 'the owner\'s line is still in MEMORY.md after the boot').toBe(true);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'the native write is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-5: an owner line re-typed after a second Forget took it stays after a boot; that Forget\'s native write of another line goes', async () => {
  // DESIGN-TURNKEEP-R8 T2 (newest SEQ): the re-typed line's owner row replaces the older one with an order newer than the second pass, so
  // the start's pass of that Forget spares it; an owner row kept with its old order (M5) leaves the line to the second pass
  const word = 'ROWANRETYPE', native = `Native ${word} line.`, owner = `my ${word} line`;
  const { bot, files } = await keptTurn('R8-5 fixture', word, native, 'Forget twice for the owner save.', async () => {
    writeFileSync(file('save-plan'), JSON.stringify({ ...JSON.parse(readFileSync(file('save-plan'), 'utf8')), retype: true }));
  });
  const first = await api('GET', `/api/bots/${bot.id}/memory`);
  expect((await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${first.body.text.trimEnd()}\n${owner}\n`, baseRevision: first.body.revision })).status, 'setup: the owner save lands').toBe(200);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => existsSync(file('again-taken')), { timeout: 30000 }).toBe(true);
  expect({ again: JSON.parse(readFileSync(file('again-taken'), 'utf8')).again, taken: !readFileSync(files[0], 'utf8').includes(owner) }, 'setup: the second Forget took the owner\'s line').toEqual({ again: 200, taken: true });
  const second = await api('GET', `/api/bots/${bot.id}/memory`);
  expect((await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${second.body.text.trimEnd()}\n${owner}\n`, baseRevision: second.body.revision })).status, 'setup: the owner re-types the line').toBe(200);
  writeFileSync(file('retyped'), '');
  await expect.poll(() => existsSync(file('again-ready')), { timeout: 30000 }).toBe(true);
  expect(JSON.parse(readFileSync(file('again-ready'), 'utf8')).wrote, 'setup: the native child wrote its line').toEqual([true]);
  await killAndStart();
  const text = readFileSync(files[0], 'utf8');
  expect(text.includes(owner), 'the re-typed owner line is still in MEMORY.md after the boot').toBe(true);
  expect(text.includes(native), 'the native write of the words is gone after the boot').toBe(false);
}, 300000);

it('R8-10 (b): a by-id Forget in a kept owner turn whose read after the door fails once; the server dies before the turn ends and the native line is gone after the boot', async () => {
  // DESIGN-TURNKEEP-R8 R8-10 (b) [rev5, arbiter]: the failed narrowing read leaves every row of the Forget, so the start (T4) sweeps
  const word = 'NETTLEBOOT', gone = 'legacy:tkd-r810b-gone:1', goneText = `The fixture record keeps ${word} ribbons.`;
  const elsewhere = 'The blue shelf holds three pottery cups.', note = 'The oak table seats four.';
  const { files } = await keptTurn('R8-10 boot fixture', word, goneText, 'Hold for the owner save.', async made => {
    const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    try {
      core.exec('PRAGMA busy_timeout=30000');
      const add = core.prepare('INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,?,?,0)');
      add.run(gone, 'workspace', goneText);
      add.run('other-shelf', 'other-place', elsewhere);
      core.prepare("INSERT INTO notes(id,bot,place,text,at) VALUES('other-table',?,'other-place',?,0)").run(made.id, note);
    } finally { core.close(); }
    appendFileSync(join(fixture.info.dataDir, 'workspaces', made.id, 'MEMORY.md'), elsewhere + '\n' + note + '\n');
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { recordIds: [gone, 'other-shelf'], noteIds: ['other-table'] } }));
    writeFileSync(file('narrow-fail-once'), '');
  }, null);
  expect(existsSync(file('narrow-fail-once')), 'setup: the narrowing read fault fired').toBe(false);
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), 'setup: the native write is in every file').toEqual([true, true, true]);
  expect(readFileSync(files[0], 'utf8')).toContain(elsewhere + '\n' + note);
  await killAndStart();
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), '(b) the native write of the forgotten record is gone from every file after the boot').toEqual([false, false, false]);
  expect(readFileSync(files[0], 'utf8'), 'the unrelated owner lines survive restart').toContain(elsewhere + '\n' + note);
}, 300000);

it('R8-7m (b): a by-id Forget that forgets one record and is refused another; the server dies before the turn ends and the owner\'s line equal to the refused record stays after the boot', async () => {
  // r10 Opus HIGH-1 + Astra pass 1, boot variant: the refused id's rows K go at the Forget, so the start's pass cannot take the owner's line
  const word = 'QUILLBOOT', gone = 'legacy:tkd-r87b-gone:1', refusedId = 'legacy:tkd-r87b-refused:1';
  const goneText = `The fixture record keeps ${word} lanterns.`, refusedText = 'The fixture record kept elsewhere holds tin kettles.';
  const { files } = await keptTurn('R8-7m boot fixture', word, goneText, 'Hold for the owner save.', async made => {
    const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    try {
      core.exec('PRAGMA busy_timeout=30000');
      core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'workspace',?,0)").run(gone, goneText);
      core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'tkd-elsewhere',?,0)").run(refusedId, refusedText);
    } finally { core.close(); }
    const memory = join(fixture.info.dataDir, 'workspaces', made.id, 'MEMORY.md');
    writeFileSync(memory, `${readFileSync(memory, 'utf8')}${refusedText}\n`);
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { recordIds: [gone, refusedId] } }));
  }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, answer.body?.entries, answer.body?.refused], 'setup: one record forgotten, the other refused').toEqual([200, 1, 1]);
  await killAndStart();
  expect(readFileSync(files[0], 'utf8').includes(refusedText), '(b) the owner\'s line equal to the refused record stays in MEMORY.md after the boot').toBe(true);
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), '(b) the native write of the forgotten record is gone from every file after the boot').toEqual([false, false, false]);
}, 300000);

it('R8-3k: a phrase Forget in a kept owner turn refused for its key\'s conflict (409, before any write) leaves every notebook line at the turn end', async () => {
  // r10 Astra pass 2 High (b041c86051): the key's conflict (memcore/index.ts forgotBefore) is raised before the door's first write, yet the
  // kept pass ran at the turn end and erased the owner's lines holding the phrase; forget-one.ts refusedBeforeWrite now retires that pass
  const word = 'HAZELKEYMARK', native = `Native ${word} line.`, key = `${Date.now()}-tkd-conflict`;
  const { bot, files } = await keptTurn('R8-3k fixture', word, native, 'Hold for the owner save.', async made => {
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ request: { phrase: 'OTHERFIXTUREPHRASE', idempotencyKey: key } }));
    expect((await api('POST', `/api/bots/${made.id}/messages`, { threadId: made.threadId, text: 'Try a refused forget.' })).status).toBe(202);
    await expect.poll(() => log().find(row => row.threadId === made.threadId && row.tag === 'refused'), { timeout: 30000 }).toBeDefined();
    await expect.poll(() => botIdle(made.id), { timeout: 30000 }).toBe(true);
    expect(log().find(row => row.threadId === made.threadId && row.tag === 'refused')!.forgot.status, 'setup: the key\'s first phrase Forget went through').toBe(200);
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { phrase: word, idempotencyKey: key } }));
  }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, String(answer.body?.error ?? '').split(':')[0]], 'setup: the same key with another phrase is refused').toEqual([409, 'MEMORY_IDEMPOTENCY_CONFLICT']);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(files.map(target => readFileSync(target, 'utf8').includes(`Keep ${word}.`)), 'nothing was forgotten: the lines holding the phrase stay after the turn end').toEqual([true, true, true]);
  expect(keptRowCount(bot.id), 'the refused pass left no rows K').toBe(0);
}, 300000);

it('an editor save of a bot with no kept rows opens no transaction: it lands while another connection holds the write lock', async () => {
  // r10 Opus HIGH-2 (9a77b66fa9): every editor save opened a write transaction for its owner rows, so a busy or read-only messages.db
  // refused an ordinary save 409 memory_busy; with no row K of the bot there is nothing to keep and nothing opens (forget-one.ts ownerNotebookSave)
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'No rows fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot, line = 'An ordinary owner line.';
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
  expect(loaded.status).toBe(200);
  const lock = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  let saved!: Awaited<ReturnType<typeof api>>;
  try {
    lock.exec('PRAGMA busy_timeout=5000');
    lock.exec('BEGIN IMMEDIATE');
    saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${String(loaded.body.text ?? '').trimEnd()}\n${line}\n`, baseRevision: loaded.body.revision });
  } finally { try { lock.exec('ROLLBACK'); } finally { lock.close(); } }
  expect([saved.status, saved.body?.code], 'the save of a bot with no kept rows lands while the write lock is held').toEqual([200, undefined]);
  expect(readFileSync(join(fixture.info.dataDir, 'workspaces', bot.id, 'MEMORY.md'), 'utf8').includes(line), 'the line is in MEMORY.md').toBe(true);
}, 120000);

it('R8-6: an owner editor save while a Forget of the bot runs is refused 409 memory_busy on both editors, files unchanged; after it ends a save lands and stays across a restart', async () => {
  // DESIGN-TURNKEEP-R8 T2 step 0 (Astra H1 rev2): a save in a running Forget's seconds could be taken by that Forget's own pass or kept
  // under no row; now the editor waits for the Forget (forget-one.ts ownerNotebookSave running check)
  const word = 'FENNELWAIT', owner = `my ${word} line`, ownerGeneral = `my ${word} line for every team`;
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'R8-6 fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  const notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  mkdirSync(notebook, { recursive: true });
  mkdirSync(general, { recursive: true });
  const memoryFile = join(notebook, 'MEMORY.md'), generalFile = join(general, 'GENERAL.md');
  for (const target of [memoryFile, generalFile]) writeFileSync(target, 'Unrelated fixture line.\n');
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
  const memoryText = `${loaded.body.text.trimEnd()}\n${owner}\n`, generalText = `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`;
  const bytes = () => [readFileSync(memoryFile, 'utf8'), readFileSync(generalFile, 'utf8')];
  const was = bytes();
  for (const name of ['pause', 'pause.entered', 'can-finish']) rmSync(file(name), { force: true });
  writeFileSync(file('pause'), '');
  let refused!: Awaited<ReturnType<typeof api>>, refusedGeneral!: Awaited<ReturnType<typeof api>>, forgot!: Awaited<ReturnType<typeof api>>;
  try {
    const forgetting = api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-tkd-r86` });
    await expect.poll(() => existsSync(file('pause.entered')), { timeout: 30000 }).toBe(true);
    refused = await api('PUT', `/api/bots/${bot.id}/memory`, { text: memoryText, baseRevision: loaded.body.revision });
    refusedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: generalText, expectedRevision: loadedGeneral.body.revision });
    writeFileSync(file('can-finish'), '');
    forgot = await forgetting;
  } finally { for (const name of ['pause', 'pause.entered']) rmSync(file(name), { force: true }); writeFileSync(file('can-finish'), ''); }
  rmSync(file('can-finish'), { force: true });
  expect(forgot.status, 'setup: the Settings Forget went through').toBe(200);
  expect([refused.status, refused.body?.code, refusedGeneral.status, refusedGeneral.body?.code], 'a save while the Forget runs is refused, both editors')
    .toEqual([409, 'memory_busy', 409, 'memory_busy']);
  expect(bytes(), 'the refused saves left MEMORY.md and GENERAL.md as they were').toEqual(was);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: memoryText, baseRevision: loaded.body.revision });
  const savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: generalText, expectedRevision: loadedGeneral.body.revision });
  expect([saved.status, savedGeneral.status], 'after the Forget the saves land').toEqual([200, 200]);
  await killAndStart();
  expect([readFileSync(memoryFile, 'utf8').includes(owner), readFileSync(generalFile, 'utf8').includes(ownerGeneral)], 'the owner lines stay after the restart').toEqual([true, true]);
}, 240000);

it('R8-7m: a by-id Forget in a kept owner turn that forgets one record and is refused another leaves the owner\'s line equal to the refused record at the turn end', async () => {
  // r10 Opus HIGH-1 + Astra pass 1 (9a77b66fa9): with one id gone, the refused id's rows K were kept, so the turn end's pass erased the
  // owner's own line that equals the refused record's text; the refused keys' rows now go whatever else went (forget-one.ts forgetIdsWithNotebook)
  const word = 'QUILLRECORD', gone = 'legacy:tkd-r87-gone:1', refusedId = 'legacy:tkd-r87-refused:1';
  const goneText = `The fixture record keeps ${word} lanterns.`, refusedText = 'The fixture record kept elsewhere holds copper kettles.';
  const { bot, files } = await keptTurn('R8-7m fixture', word, goneText, 'Hold for the owner save.', async made => {
    const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    try {
      core.exec('PRAGMA busy_timeout=30000');
      core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'workspace',?,0)").run(gone, goneText);
      core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'tkd-elsewhere',?,0)").run(refusedId, refusedText);
    } finally { core.close(); }
    const memory = join(fixture.info.dataDir, 'workspaces', made.id, 'MEMORY.md');
    writeFileSync(memory, `${readFileSync(memory, 'utf8')}${refusedText}\n`);
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { recordIds: [gone, refusedId] } }));
  }, null);
  const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8'));
  expect([answer.status, answer.body?.entries, answer.body?.refused], 'setup: one record forgotten, the other refused').toEqual([200, 1, 1]);
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(readFileSync(files[0], 'utf8').includes(refusedText), 'the owner\'s line equal to the refused record stays in MEMORY.md after the turn end').toBe(true);
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), 'the native write of the forgotten record is gone from every file').toEqual([false, false, false]);
}, 300000);

it('R8-3p: kept pass rows that cannot be written refuse a Settings phrase Forget 409 MEMORY_FORGET_TURN_RUNNING; nothing forgotten, no rows K, the owner turn answers', async () => {
  // DESIGN-TURNKEEP-R8 (c), phrase variant: the rows of the owner turn the Forget keeps commit before the door; not written, the Forget is
  // refused with the existing text naming the kept chat (forget-one.ts keepKeptPassesOrRefuse); at c6 it answered 200 with the rows missing
  const word = 'MALLOWPHRASE';
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'R8-3p fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const memory = join(fixture.info.dataDir, 'workspaces', bot.id, 'MEMORY.md');
  mkdirSync(join(fixture.info.dataDir, 'workspaces', bot.id), { recursive: true });
  writeFileSync(memory, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['waiting-P', 'go-P', 'kept-fail']) rmSync(file(name), { force: true });
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'HOLD [P] keep the shelf.' })).status).toBe(202);
  await expect.poll(() => existsSync(file('waiting-P')), { timeout: 30000 }).toBe(true);
  const copy = join(fixture.info.dataDir, 'backups', 'projects-before-1.0.26');
  const snapshot = join(copy, 'projects.db');
  mkdirSync(copy, { recursive: true });
  writeFileSync(snapshot, 'project recovery fixture');
  writeFileSync(file('kept-fail'), '');
  let forgot!: Awaited<ReturnType<typeof api>>;
  try {
    try { forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-tkd-r83p` }); }
    finally { rmSync(file('kept-fail'), { force: true }); }
    expect([forgot.status, String(forgot.body?.error ?? forgot.body?.code ?? '').split(':')[0]], 'the Forget is refused before anything is deleted').toEqual([409, 'MEMORY_FORGET_TURN_RUNNING']);
    expect(existsSync(snapshot) ? readFileSync(snapshot, 'utf8') : null, 'the refused Forget keeps the recovery copy').toBe('project recovery fixture');
  } finally { rmSync(copy, { recursive: true, force: true }); }
  expect({ kept: readFileSync(memory, 'utf8').includes(`Keep ${word}.`), rows: keptRowCount(bot.id) }, 'nothing was forgotten and no rows K').toEqual({ kept: true, rows: 0 });
  writeFileSync(file('go-P'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'P'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  expect(readFileSync(memory, 'utf8').includes(`Keep ${word}.`), 'the owner turn answered; after its end the line is still there').toBe(true);
}, 240000);

it('R8-10: a by-id Forget in a kept owner turn whose read after the door fails once keeps its rows and hold through Try again; the native line is gone at the turn end', async () => {
  // DESIGN-TURNKEEP-R8 T1 by id (Astra p3 H1, rev5 arbiter): at c6 the failed read left no texts, so no waiting pass and no rows: the turn's
  // native write of the forgotten record stayed. Now every row stays, the bot is held "notebook", Try again leaves the waiting pass to the turn end
  const word = 'NETTLENARROW', gone = 'legacy:tkd-r810-gone:1', goneText = `The fixture record keeps ${word} ribbons.`;
  const { bot, files } = await keptTurn('R8-10 fixture', word, goneText, 'Hold for the owner save.', async () => {
    const core = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
    try { core.exec('PRAGMA busy_timeout=30000'); core.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES(?,1,'workspace',?,0)").run(gone, goneText); } finally { core.close(); }
    const plan = JSON.parse(readFileSync(file('save-plan'), 'utf8'));
    writeFileSync(file('save-plan'), JSON.stringify({ ...plan, request: { recordIds: [gone] } }));
    writeFileSync(file('narrow-fail-once'), '');
  }, null);
  expect(existsSync(file('narrow-fail-once')), 'setup: the narrowing read fault fired').toBe(false);
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), 'setup: the native write is in every file').toEqual([true, true, true]);
  expect((await api('POST', '/api/memory/action', { action: 'forget-retry' })).status).toBe(200);
  const afterRetry = { rows: keptRowCount(bot.id) > 0, part: (await heldBots()).find(entry => entry.id === bot.id)?.part };
  writeFileSync(file('owner-done'), '');
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(files.map(target => readFileSync(target, 'utf8').includes(goneText)), 'the native write of the forgotten record is gone from every file at the turn end').toEqual([false, false, false]);
  expect(afterRetry, 'Try again while the turn ran left its rows K and the "notebook" hold').toEqual({ rows: true, part: 'notebook' });
}, 300000);

it('W17 Stop: an owner Stop the engine acknowledges before it ends releases a kept owner turn; the native write after the release is gone once that turn ends', async () => {
  // Astra r13 pass 2 High: muse-code.ts interruptTurn answers an acknowledged Stop with no close proof; the Stop route released the run and the
  // kept passes retired at once, so a write the engine made after the release kept the forgotten words. They now wait for that turn's own end.
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Stop kept fixture', modelSelection: { instanceId: 'tkg', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = 'MOSSLANTERN', notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const notebookFiles = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  const native = `Native ${word} line.`;
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of notebookFiles) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['stop-ready', 'stopped', 'stop-native', 'terminal-gate', 'terminal-gate.asked', 'terminal-gate.emitted']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [word] }, native, files: notebookFiles }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Hold for the stop.' })).status).toBe(202);
  try {
    await expect.poll(() => existsSync(file('stop-ready')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('stop-ready'), 'utf8')), 'setup: the Forget went through and the owner turn still answers').toEqual({ forgot: 200, answering: true });
    const stop = await api('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    expect(stop.status, 'the owner presses Stop').toBe(200);
    expect.soft(stop.body).toMatchObject({ unconfirmed: true });
    expect(existsSync(file('terminal-gate.asked')), 'setup: the Stop reached the engine, its terminal event is still held').toBe(true);
    writeFileSync(file('stopped'), '');
    await expect.poll(() => existsSync(file('stop-native')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('stop-native'), 'utf8')), 'setup: after the release the engine wrote the words back into every file').toEqual({ wrote: [true, true, true] });
    expect(existsSync(file('terminal-gate.emitted')), 'setup: the stopped turn has not ended yet').toBe(false);
  } finally { writeFileSync(file('stopped'), ''); writeFileSync(file('terminal-gate'), ''); }
  await expect.poll(() => existsSync(file('terminal-gate.emitted')), { timeout: 30000 }).toBe(true);
  await expect.poll(() => notebookFiles.map(target => readFileSync(target, 'utf8')).map(text => ({ native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') })),
    { timeout: 15000, message: 'the native write the stopped engine made after the release is gone from every file once its turn ends; the unrelated line stays' })
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
}, 120000);

it('notebook writer 1', async () => {
  // Astra r13 High R4 (DESIGN-TURNKEEP-WRITEBOUNDARY R4, arbiter :35615 B2): the start retired the pass rows (forget-one.ts finishKeptPassesAtStart)
  // without ending the engine groups the dead server left (procs.ts:494-500), so their later write kept the forgotten words for good. The start
  // now sweeps and keeps those rows, and no later turn end of this run retires them.
  const word = 'HAZELTALLOW', native = `Native ${word} line.`, later = 'BRAMBLEWICK', laterNative = `Native ${later} line.`;
  for (const name of ['r4-write', 'r4-wrote']) rmSync(file(name), { force: true });
  const { bot, notebook, files } = await keptTurn('R4 fixture', word, native + '\n' + laterNative, 'Hold for a detached writer.');
  try {
    await killAndStart();
    expect(files.map(target => readFileSync(target, 'utf8').includes(`Keep ${word}.`)), 'setup: the Forget took the line from every file').toEqual([false, false, false]);
    // a later kept owner turn of the same bot forgets other words and ends in this run (its pass runs and retires at that end)
    for (const name of ['owner-ready', 'owner-done']) rmSync(file(name), { force: true });
    for (const target of files) appendFileSync(target, `Keep ${later}.\n`);
    writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [later] }, native: laterNative, files }));
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Hold for the owner save.' })).status).toBe(202);
    await expect.poll(() => existsSync(file('owner-ready')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('owner-ready'), 'utf8')), 'setup: the later Forget went through in a kept owner turn').toMatchObject({ forgot: 200, answering: true });
    writeFileSync(file('owner-done'), '');
    await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
    await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
    await expect.poll(() => files.map(target => readFileSync(target, 'utf8').includes(laterNative)), { timeout: 15000, message: 'setup: the later turn end took its own native write' }).toEqual([false, false, false]);
    renameSync(join(notebook, 'memory'), file('old-shelf'));
    mkdirSync(join(notebook, 'memory'));
    writeFileSync(files[1], 'Unrelated fixture line.\n');
  } finally { writeFileSync(file('r4-write'), ''); }
  await expect.poll(() => readFileSyncIfReady(), { timeout: 30000 }).toEqual([true, true, true]);
  function readFileSyncIfReady() {
    try { return JSON.parse(readFileSync(file('r4-wrote'), 'utf8')); } catch { return undefined; }
  }
  const status = (await api('GET', '/api/memory/status')).body.forget;
  expect.soft(status.pending).toContain('turn');
  expect(keptPassRows(bot.id)).toBeGreaterThan(0);
  const prompt = async () => JSON.stringify((await api('GET', `/api/bots/${bot.id}/shapes`)).body);
  const shown = await prompt();
  expect.soft(shown).toContain('Unrelated fixture line.');
  expect.soft(shown).not.toContain(native);
  expect.soft(shown).not.toContain(laterNative);
  const topic = await api('GET', '/api/bots/' + bot.id + '/memory/topics/shelf.md');
  expect.soft(topic.body.text).toContain('Unrelated fixture line.');
  expect.soft(topic.body.text).not.toContain(native);
  expect.soft(topic.body.text).not.toContain(laterNative);
  expect.soft(status.finished).toBe(false);
  await expect.poll(() => files.map(target => readFileSync(target, 'utf8').includes(native)), { timeout: 5000 }).toEqual([false, false, false]);
  expect(files.map(target => readFileSync(target, 'utf8').includes(laterNative))).toEqual([false, false, false]);
  const owner = `Owner keeps ${word} on purpose.`;
  await ownerSaves(bot.id, owner);
  for (const target of files) appendFileSync(target, native + '\n');
  await expect.poll(() => files.map(target => readFileSync(target, 'utf8').includes(native)), { timeout: 5000 }).toEqual([false, false, false]);
  expect(await prompt()).toContain(owner);
  const garden = join(fixture.info.dataDir, 'workspaces', bot.id + '.teams', 'garden', 'memory');
  mkdirSync(garden, { recursive: true });
  const note = join(garden, 'field.md');
  writeFileSync(note, [native, laterNative, 'Green leaves.'].join('\n'));
  await killAndStart();
  expect(readFileSync(note, 'utf8').trim()).toBe('Green leaves.');
  expect(keptPassRows(bot.id)).toBeGreaterThan(0);
  appendFileSync(note, '\n' + laterNative);
  const unknownUptime = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare("SELECT cursor FROM transcript_index_state WHERE name='notebook_run:unknown'").get()?.cursor; }
    finally { db.close(); }
  };
  if (process.platform === 'win32') expect(unknownUptime()).toBeGreaterThan(0);
  await killAndStart(() => writeFileSync(file('next-boot'), ''));
  if (process.platform === 'win32') expect(unknownUptime()).toBe(0);
  expect(keptPassRows(bot.id)).toBe(0);
  expect(readFileSync(note, 'utf8').trim()).toBe('Green leaves.');
  expect(await prompt()).toContain(owner);
  expect(files.map(target => { const text = readFileSync(target, 'utf8'); return { native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') }; }),
    'the next start takes the surviving writer\'s write of the forgotten words out of every file; the unrelated line stays')
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
  // Restore the real boot identity before any other fixture writes a pass.
  await killAndStart(() => unlinkSync(file('next-boot')));
}, 300000);

it('R8-6 (b): an owner editor save while a Forget of the bot runs is refused 409 on both editors; the server dies while that Forget is still held, and after the boot nothing of the owner\'s is lost and a new save stays', async () => {
  // DESIGN-TURNKEEP-R8 row R8-6, SIGKILL variant: the kill comes while the WAL pause still holds the Forget (B1: the save got 200 and the
  // interrupted Forget's pass erased it at the boot)
  const word = 'TANSYHOLD', owner = `my ${word} line`, ownerGeneral = `my ${word} line for every team`;
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'R8-6 kill fixture', modelSelection: { instanceId: 'tkd', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  const notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  mkdirSync(notebook, { recursive: true });
  mkdirSync(general, { recursive: true });
  const memoryFile = join(notebook, 'MEMORY.md'), generalFile = join(general, 'GENERAL.md');
  for (const target of [memoryFile, generalFile]) writeFileSync(target, 'Unrelated fixture line.\n');
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
  const memoryText = `${loaded.body.text.trimEnd()}\n${owner}\n`, generalText = `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`;
  const bytes = () => [readFileSync(memoryFile, 'utf8'), readFileSync(generalFile, 'utf8')];
  const was = bytes();
  for (const name of ['pause', 'pause.entered', 'can-finish']) rmSync(file(name), { force: true });
  writeFileSync(file('pause'), '');
  let refused!: Awaited<ReturnType<typeof api>>, refusedGeneral!: Awaited<ReturnType<typeof api>>;
  try {
    void api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-tkd-r86b` }).catch(() => {});
    await expect.poll(() => existsSync(file('pause.entered')), { timeout: 30000 }).toBe(true);
    refused = await api('PUT', `/api/bots/${bot.id}/memory`, { text: memoryText, baseRevision: loaded.body.revision });
    refusedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: generalText, expectedRevision: loadedGeneral.body.revision });
    await killAndStart(() => { for (const name of ['pause', 'pause.entered']) rmSync(file(name), { force: true }); });
  } finally { for (const name of ['pause', 'pause.entered']) rmSync(file(name), { force: true }); }
  expect([refused.status, refused.body?.code, refusedGeneral.status, refusedGeneral.body?.code], 'a save while the Forget runs is refused, both editors')
    .toEqual([409, 'memory_busy', 409, 'memory_busy']);
  expect(bytes(), 'after the boot MEMORY.md and GENERAL.md are as they were before the refused saves').toEqual(was);
  const reloaded = await api('GET', `/api/bots/${bot.id}/memory`), reloadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${reloaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: reloaded.body.revision });
  const savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: `${reloadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`, expectedRevision: reloadedGeneral.body.revision });
  expect([saved.status, savedGeneral.status], 'after the boot the saves land').toEqual([200, 200]);
  await killAndStart();
  expect([readFileSync(memoryFile, 'utf8').includes(owner), readFileSync(generalFile, 'utf8').includes(ownerGeneral)], 'the owner\'s saves stay across the next start').toEqual([true, true]);
}, 240000);

it('N=1000: a phrase Forget in a kept owner turn over 1000-line notebooks; the owner\'s 1000 lines saved after it stay at the turn end, the native write goes, the 1000 unrelated lines stay', async () => {
  // DESIGN-TURNKEEP-R8 (each witness row once at N=1000; Opus NOTE: a phrase pass at N=1000): the owner-save row above at 1000 lines in
  // MEMORY.md and memory/shelf.md (GENERAL.md stays small: its editor holds at most GENERAL_NOTES_MAX_CHARS, sharing-routes.ts)
  const word = 'LARCHMILLER', native = `Native ${word} line.`, n = 1000;
  const unrelated = Array.from({ length: n }, (_, i) => `Unrelated fixture line ${i}.`).join('\n');
  const ownerLines = Array.from({ length: n }, (_, i) => `Owner keeps ${word} number ${i}.`);
  const { bot, files } = await keptTurn('N=1000 fixture', word, native, 'Hold for the owner save.', async made => {
    const notebook = join(fixture.info.dataDir, 'workspaces', made.id), general = join(fixture.info.dataDir, 'workspaces', `${made.id}.general`);
    const targets = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
    for (const target of targets.slice(0, 2)) writeFileSync(target, `${unrelated}\nKeep ${word}.\n`);
    writeFileSync(file('save-plan'), JSON.stringify({ request: { phrase: word, idempotencyKey: `${Date.now()}-tkd-n1000` }, native, files: targets }));
  });
  let saved: { status: number; body: any };
  try {
    const loaded = await api('GET', `/api/bots/${bot.id}/memory`);
    expect(loaded.status).toBe(200);
    saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${ownerLines.join('\n')}\n`, baseRevision: loaded.body.revision });
  } finally { writeFileSync(file('owner-done'), ''); }
  expect(saved!.status, 'setup: the owner editor save of 1000 lines lands while the kept turn runs').toBe(200);
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'owner-save'), { timeout: 30000 }).toBeDefined();
  const ended = Date.now();
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await expect.poll(() => files.map(target => readFileSync(target, 'utf8').includes(native)), { timeout: 30000, message: 'the native write of the phrase is gone from every file at the turn end' }).toEqual([false, false, false]);
  console.info(`[N=1000] turn end to the files swept ms=${Date.now() - ended}`);
  const texts = files.map(target => readFileSync(target, 'utf8'));
  expect(ownerLines.filter(line => texts[0].includes(line)).length, 'every owner line saved after the Forget stays in MEMORY.md').toBe(n);
  expect(texts.slice(0, 2).map(text => text.split('\n').filter(line => line.startsWith('Unrelated fixture line ')).length), 'the 1000 unrelated lines stay in MEMORY.md and shelf.md').toEqual([n, n]);
}, 240000);

it('W17 refused lease: a kept owner turn whose ledger lease is refused with its close unconfirmed keeps its pass rows; the engine\'s write after the release is gone after the next start', async () => {
  // Astra r12 High W17 (index.ts scrubKeptNotebook refusedLeases branch, 43a4dd0980): a kept generation a ledger refusal released while its
  // close was unconfirmed (tkg: no stop proof) retired its pass rows at once, so the still-running engine's later write kept the words for good.
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Refused kept fixture', modelSelection: { instanceId: 'tkg', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = 'SORRELWICK', notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const files = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  const native = `Native ${word} line.`;
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of files) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['stop-ready', 'stopped', 'stop-native', 'terminal-gate', 'terminal-gate.asked', 'terminal-gate.emitted', 'refuse', 'refuse.done']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [word] }, native, files }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Hold for the stop.' })).status).toBe(202);
  try {
    await expect.poll(() => existsSync(file('stop-ready')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('stop-ready'), 'utf8')), 'setup: the Forget went through and the owner turn still answers').toEqual({ forgot: 200, answering: true });
    expect(keptRowCount(bot.id), 'setup: the owner turn was kept (its pass rows K)').toBeGreaterThan(0);
    expect((await api('GET', '/api/memory/status')).body.forget.pending).toContain('turn');
    writeFileSync(file('refuse'), bot.threadId);
    await expect.poll(() => existsSync(file('refuse.done')), { timeout: 15000, message: 'setup: the turn\'s ledger lease was refused' }).toBe(true);
    await expect.poll(() => botIdle(bot.id), { timeout: 30000, message: 'setup: the refusal released the turn' }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1000));
    writeFileSync(file('stopped'), '');
    await expect.poll(() => existsSync(file('stop-native')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('stop-native'), 'utf8')), 'setup: after the release the engine wrote the words back into every file').toEqual({ wrote: [true, true, true] });
  } finally { writeFileSync(file('stopped'), ''); writeFileSync(file('terminal-gate'), ''); }
  await killAndStart();
  expect(files.map(target => { const text = readFileSync(target, 'utf8'); return { native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') }; }),
    'the write the refused turn\'s engine made after the release is gone from every file after the next start; the unrelated line stays')
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
}, 240000);

it('W16 takeover: a rebuild that takes a kept owner turn over carries its waiting passes; the native write during the rebuilt attempt is gone at its end', async () => {
  // Astra r12 High W16 (index.ts startTurnAdmitting directRuns.admit takeOver, 43a4dd0980): the takeover dropped the held generation without
  // its release, so the Forget's waiting passes of that generation never ran in this run and the rebuilt turn's native write kept the words.
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const created = await api('POST', '/api/bots', { name: 'Rebuild kept fixture', modelSelection: { instanceId: 'tkr', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const word = 'MEDLARQUILL', native = `Native ${word} line.`;
  const notebook = join(fixture.info.dataDir, 'workspaces', bot.id), general = join(fixture.info.dataDir, 'workspaces', `${bot.id}.general`);
  const files = [join(notebook, 'MEMORY.md'), join(notebook, 'memory', 'shelf.md'), join(general, 'GENERAL.md')];
  mkdirSync(join(notebook, 'memory'), { recursive: true });
  mkdirSync(join(general, 'memory'), { recursive: true });
  for (const target of files) writeFileSync(target, `Unrelated fixture line.\nKeep ${word}.\n`);
  for (const name of ['w16-1', 'w16-1.waiting', 'w16-2', 'w16-2.waiting']) rmSync(file(name), { force: true });
  try {
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Keep the shelf tidy.' })).status).toBe(202);
    await expect.poll(() => existsSync(file('w16-1.waiting')), { timeout: 30000, message: 'setup: the owner turn waits at its send' }).toBe(true);
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: word, idempotencyKey: `${Date.now()}-tkd-w16` });
    expect(forgot.status, 'setup: the Settings Forget went through while the owner turn waits at its send').toBe(200);
    expect(keptRowCount(bot.id), 'setup: the owner turn was kept (its pass rows K)').toBeGreaterThan(0);
    expect((await api('GET', '/api/memory/status')).body.forget.pending).toContain('turn');
    writeFileSync(file('w16-1'), '');
    await expect.poll(() => existsSync(file('w16-2.waiting')), { timeout: 30000, message: 'setup: the rebuild took the turn over and its send waits' }).toBe(true);
    expect((await api('GET', '/api/memory/status')).body.forget.pending).toContain('turn');
    // the rebuilt attempt's engine writes the words back before its turn ends
    for (const target of files) appendFileSync(target, `\n${native}\n`);
  } finally { writeFileSync(file('w16-1'), ''); writeFileSync(file('w16-2'), ''); }
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await expect.poll(() => files.map(target => { const text = readFileSync(target, 'utf8'); return { native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') }; }),
    { timeout: 15000, message: 'the native write during the rebuilt attempt is gone from every file once that turn ends; the unrelated line stays' })
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
  await expect.poll(() => keptRowCount(bot.id), { timeout: 15000, message: 'the carried passes retired their rows K with the rebuilt turn' }).toBe(0);
  const answers = ((await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter(row => row.role === 'bot' && row.kind === 'text');
  expect(answers.filter(row => row.text === 'Fixture reply.').length, 'the rebuilt attempt answered the owner once').toBe(1);
}, 240000);

it('restored to another data folder: the owner saves after the Forget stay at the next start; the native write is gone', async () => {
  // Astra :35745 High (forget-one.ts:340,398): the owner rows were keyed by the notebook file's absolute path, so after the data folder was
  // restored at another path the start's sweep of the kept passes no longer saw them and took the owner's acknowledged saves out.
  const word = 'TANSYHOLLOW', native = `Native ${word} line.`;
  const owner = `Owner keeps ${word} on purpose.`, ownerGeneral = `Owner keeps ${word} for every team.`;
  const { bot, files } = await keptTurn('Moved folder fixture', word, native);
  const loaded = await api('GET', `/api/bots/${bot.id}/memory`), loadedGeneral = await api('GET', `/api/bots/${bot.id}/general-notes`);
  expect([loaded.status, loadedGeneral.status]).toEqual([200, 200]);
  const saved = await api('PUT', `/api/bots/${bot.id}/memory`, { text: `${loaded.body.text.trimEnd()}\n${owner}\n`, baseRevision: loaded.body.revision });
  const savedGeneral = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: `${loadedGeneral.body.text.trimEnd()}\n${ownerGeneral}\n`, expectedRevision: loadedGeneral.body.revision });
  expect([saved.status, savedGeneral.status], 'setup: both owner editor saves land while the kept turn runs').toEqual([200, 200]);
  expect(keptRowCount(bot.id), 'setup: the kept passes are still waiting').toBeGreaterThan(0);
  expect(files.map(target => readFileSync(target, 'utf8').includes(native)), 'setup: the native write is in every file before the crash').toEqual([true, true, true]);
  // the folder is restored at another path: the server's data folder (realpath of MURAGE_DATA_DIR) is no longer the one the saves were made in
  const before = realpathSync(fixture.info.dataDir);
  await killAndStart(async () => { movedDataDir = `${before}-restored`; await moveStoppedFolder(before, movedDataDir); linkFolder(movedDataDir, fixture.info.dataDir); });
  expect(realpathSync(fixture.info.dataDir), 'setup: the next start runs on the restored folder at its new path').toBe(movedDataDir);
  const texts = files.map(target => readFileSync(target, 'utf8'));
  expect([texts[0].includes(owner), texts[2].includes(ownerGeneral)], 'the owner lines saved after the Forget are still in MEMORY.md and GENERAL.md after the start on the restored folder').toEqual([true, true]);
  expect(texts.map(text => ({ native: text.includes(native), unrelated: text.includes('Unrelated fixture line.') })), 'the native write is gone from every file; the unrelated line stays')
    .toEqual([{ native: false, unrelated: true }, { native: false, unrelated: true }, { native: false, unrelated: true }]);
}, 240000);

// rev6 RL rows (_small/DESIGN-TURNKEEP-R8-REV6.md, MAIN-RULING :35846): the owner rows keyed by the file's path inside the data folder, through
// the recovery command's own backup and a restore into a NEW folder (restoreInstallation requireNew, the call the encrypted backup's restore
// makes, installation-encrypted-backup.ts), and through the 1.0.25 step back. The fixture's data folder path is pointed at the folder to boot.
/** Points the fixture's data folder path at `target`; a real folder there is moved aside first (removed at the end). Returns where the
 *  folder in use until now is. */
async function pointDataDirAt(target: string): Promise<string> {
  const at = fixture.info.dataDir;
  let was = realpathSync(at);
  if (lstatSync(at).isSymbolicLink()) unlinkSync(at);
  else { was = `${was}-aside-${madePaths.length}`; await moveStoppedFolder(at, was); madePaths.push(was); }
  linkFolder(target, at);
  return was;
}
/** The stopped folder is backed up by the recovery command, restored into a new folder that does not exist yet, reviewed and activated;
 *  the test launcher's own start files are put back (a backup leaves out names Murage does not know); the next start runs there. */
async function restoreToNewFolder(tag: string): Promise<string> {
  const from = realpathSync(fixture.info.dataDir);
  const archive = join(from, '..', `rl-${tag}-${process.pid}.zip`), to = join(from, '..', `rl-${tag}-${process.pid}`);
  madePaths.push(archive, to);
  const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', from, '--output', archive]) as { sha256: string };
  await restoreInstallation(to, archive, sha256, { requireNew: true });
  const review = await installationRecoveryCommand(['review', '--data-dir', to]) as { reviewHash: string };
  await installationRecoveryCommand(['activate', '--data-dir', to, '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']);
  for (const name of readdirSync(from).filter(name => name.startsWith('.verification-instrumentation'))) copyFileSync(join(from, name), join(to, name));
  await pointDataDirAt(to);
  return to;
}
/** The bot's pass rows K (owner rows not counted). */
const keptPassRows = (bot: string): number => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return (db.prepare(`SELECT name, cursor AS kind FROM main.transcript_index_state WHERE name LIKE 'forget_kept_1026:%'`).all() as Array<{ name: string; kind: number }>).filter(row => JSON.parse(row.name.slice('forget_kept_1026:'.length))[0] === bot && Number(row.kind) !== 3).length; }
  finally { db.close(); }
};
/** The owner adds `line` to MEMORY.md (or `general` to GENERAL.md) in the bot's editor; both answer 200. */
async function ownerSaves(botId: string, line: string, general?: string) {
  const loaded = await api('GET', `/api/bots/${botId}/memory`);
  const saved = await api('PUT', `/api/bots/${botId}/memory`, { text: `${loaded.body.text.trimEnd()}\n${line}\n`, baseRevision: loaded.body.revision });
  expect(saved.status, 'setup: the owner editor save lands').toBe(200);
  if (general === undefined) return;
  const loadedGeneral = await api('GET', `/api/bots/${botId}/general-notes`);
  const savedGeneral = await api('PUT', `/api/bots/${botId}/general-notes`, { text: `${loadedGeneral.body.text.trimEnd()}\n${general}\n`, expectedRevision: loadedGeneral.body.revision });
  expect(savedGeneral.status, 'setup: the general notes save lands').toBe(200);
}

it.each([10, 1000])('RL-1 (N=%i): restored into a new folder, the owner saves after the Forget stay at the first and second start, at Try again and after a new save; the native write is gone', async n => {
  // Astra :35745 at a30cabffca: the owner rows were keyed by the absolute path, so the start on the restored folder took the owner's saves
  const word = n === 10 ? 'BRACKENOWL' : 'SORRELKITE', native = `Native ${word} line.`;
  const owner = `My ${word} line.`, ownerGeneral = `My ${word} general line.`, owner2 = `My ${word} line 2.`;
  const { bot, files } = await keptTurn(`Restore fixture ${n}`, word, native, undefined, async made => {
    appendFileSync(join(fixture.info.dataDir, 'workspaces', made.id, 'MEMORY.md'), Array.from({ length: n }, (_, k) => `Fixture filler ${k}.\n`).join(''));
  });
  await ownerSaves(bot.id, owner, ownerGeneral);
  expect({ passes: keptPassRows(bot.id) > 0, native: files.map(target => readFileSync(target, 'utf8').includes(native)) }, 'setup: the kept passes wait and the native write is in every file before the crash')
    .toEqual({ passes: true, native: [true, true, true] });
  const expectKept = async (when: string, owners: Array<[number, string]>) => {
    const texts = files.map(target => readFileSync(target, 'utf8').split('\n'));
    expect(owners.map(([at, line]) => texts[at].includes(line)), `${when}: the owner lines saved after the Forget are still in MEMORY.md and GENERAL.md`).toEqual(owners.map(() => true));
    expect({ native: texts.map(lines => lines.includes(native)), filler: texts[0].filter(line => line.startsWith('Fixture filler ')).length }, `${when}: the native write is gone from every file; the ${n} other lines stay`)
      .toEqual({ native: [false, false, false], filler: n });
    expect({ passes: keptPassRows(bot.id) > 0, held: (await heldBots()).some(entry => entry.id === bot.id) }, `${when}: the pass rows K stay (R4); the bot is not held`).toEqual({ passes: true, held: false });
  };
  let restored = '';
  await killAndStart(async () => { restored = await restoreToNewFolder(`rl1-${n}`); });
  expect(realpathSync(fixture.info.dataDir), 'setup: the start runs on the restored folder').toBe(realpathSync(restored));
  await expectKept('first start on the restored folder', [[0, owner], [2, ownerGeneral]]);
  await killAndStart();
  await expectKept('second start on the restored folder', [[0, owner], [2, ownerGeneral]]);
  expect((await api('POST', '/api/memory/action', { action: 'forget-retry' })).status, 'Try again answers').toBe(200);
  await expectKept('Try again on the restored folder', [[0, owner], [2, ownerGeneral]]);
  await ownerSaves(bot.id, owner2);
  await killAndStart();
  await expectKept('start after a new owner save on the restored folder', [[0, owner], [0, owner2], [2, ownerGeneral]]);
}, 600000);

it('RL-3: restored into a new folder, an owner save keeps only its own file: the same text in a sibling file, a topic note named MEMORY.md or GENERAL.md and another bot is gone', async () => {
  const word = 'WILLOWCRANE', mine = `My ${word} line.`, mineGeneral = `My ${word} general line.`;
  // bot C: its own kept owner turn and tool Forget of the word, asked first (its pass is older than B's owner rows); its native child writes
  // the byte-identical text of B's owner line into C's notebook files
  const c = await keptTurn('Other bot fixture', word, mine);
  const b = await keptTurn('Sibling fixture', word, `Native ${word} line.`);
  await ownerSaves(b.bot.id, mine, mineGeneral);
  // B's engine writes the owner's text natively into its sibling files and topic notes named like the main files, while the turn runs
  const at = (...parts: string[]) => join(fixture.info.dataDir, 'workspaces', ...parts);
  mkdirSync(at(`${b.bot.id}.general`, 'memory'), { recursive: true });
  for (const target of [at(`${b.bot.id}.general`, 'GENERAL.md'), at(b.bot.id, 'memory', 'notes.md'), at(b.bot.id, 'memory', 'MEMORY.md')]) appendFileSync(target, `\n${mine}\n`);
  appendFileSync(at(`${b.bot.id}.general`, 'memory', 'GENERAL.md'), `\n${mineGeneral}\n`);
  expect([readFileSync(at(c.bot.id, 'MEMORY.md'), 'utf8').includes(mine), keptPassRows(b.bot.id) > 0, keptPassRows(c.bot.id) > 0], 'setup: C holds the text natively; both bots\' passes wait').toEqual([true, true, true]);
  await killAndStart(async () => { await restoreToNewFolder('rl3'); });
  const holds = (line: string, ...parts: string[]) => readFileSync(at(...parts), 'utf8').split('\n').includes(line);
  expect([holds(mine, b.bot.id, 'MEMORY.md'), holds(mineGeneral, `${b.bot.id}.general`, 'GENERAL.md')], 'B\'s owner lines stay in its own MEMORY.md and GENERAL.md after the restore').toEqual([true, true]);
  expect(holds(mine, c.bot.id, 'MEMORY.md'), 'another bot\'s native copy of the owner\'s text is gone: B\'s save exempts nothing in C\'s notebook').toBe(false);
  expect({ general: holds(mine, `${b.bot.id}.general`, 'GENERAL.md'), notes: holds(mine, b.bot.id, 'memory', 'notes.md') }, 'the owner\'s text in a sibling file of B (GENERAL.md, a topic note) is gone').toEqual({ general: false, notes: false });
  expect({ home: holds(mine, b.bot.id, 'memory', 'MEMORY.md'), general: holds(mineGeneral, `${b.bot.id}.general`, 'memory', 'GENERAL.md') }, 'the owner\'s text in a topic note named MEMORY.md or GENERAL.md is gone').toEqual({ home: false, general: false });
}, 600000);

it('RL-4 (W10): the 1.0.25 step back runs the open notebook pass and ends its rows K; after it the owner lines stay, one typed on 1.0.25 too, and the native write is gone, restored to a new folder and on the same folder', async () => {
  const word = 'HAZELMOTH', native = `Native ${word} line.`, owner = `My ${word} line.`;
  const { bot, files } = await keptTurn('Step back fixture', word, native);
  await ownerSaves(bot.id, owner);
  const pid = fixture.info.pid;
  process.kill(pid, 'SIGKILL');
  await expect.poll(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 10000 }).toBe(true);
  const d1 = realpathSync(fixture.info.dataDir), db1 = join(d1, 'messages.db');
  const rows = () => { const db = new DatabaseSync(db1, { readOnly: true }); try { return (db.prepare(`SELECT name FROM main.transcript_index_state WHERE name LIKE 'forget_kept_1026:%' ORDER BY name`).all() as Array<{ name: string }>).map(row => row.name); } finally { db.close(); } };
  const before = rows();
  expect({ stepBack: await installationRecoveryCommand(['memory-downgrade', '--data-dir', d1, '--to', '15']) }, 'setup: the format-15 step back').toMatchObject({ stepBack: { ok: true } });
  // MAIN-RULING 2026-12-23T15:27:49Z (3)(a): 1.0.25 ignores rows K and sends the notebook to the model, so the killed turn's pass has run by now
  expect(files.map(target => { const lines = readFileSync(target, 'utf8').split('\n'); return { native: lines.includes(native), owner: lines.includes(owner) }; }), 'RL-4: what 1.0.25 reads: the native write is gone, the owner line stays')
    .toEqual([{ native: false, owner: true }, { native: false, owner: false }, { native: false, owner: false }]);
  // 1.0.25 opens the file (nothing it refuses, stepback25-1026.test.ts), backs it up and restores it: a consistent copy of the file put back
  const copy = join(d1, '..', `rl4-copy-${process.pid}.db`);
  madePaths.push(copy);
  { const db = new DatabaseSync(db1);
    try {
      const objects = (db.prepare('SELECT name FROM main.sqlite_schema').all() as Array<{ name: string }>).map(row => row.name);
      expect(objects.filter(name => ['forgotten_phrases', 'forget_owed', 'forget_vacuum_1026', 'forgotten_phrase_marks', 'forgotten_core_ids', 'project_forget_clock', 'send_attempts_open'].includes(name)), '1.0.25 accepts the file').toEqual([]);
      db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    } finally { db.close(); } }
  for (const suffix of ['', '-wal', '-shm']) rmSync(db1 + suffix, { force: true });
  copyFileSync(copy, db1);
  // MAIN-RULING r306 (2) (was: every row K is carried): the swept pass ends at the step back. 1.0.25's editor writes no owner row, so a carried
  // pass took what the owner typed there at the next 1.0.26 start (Astra dd780b0518 High): the line below, typed on 1.0.25
  expect({ had: before.length > 0, rows: rows() }, 'W10: the step back ends every row K it has run').toEqual({ had: true, rows: [] });
  const typed25 = `Typed ${word} line on 1.0.25.`;
  appendFileSync(files[0], `${typed25}\n`);
  // (b) 1.0.25's restore into a new folder carries messages.db and the workspaces/ notebook files; 1.0.26 starts there
  const d2 = join(d1, '..', `rl4-${process.pid}`);
  madePaths.push(d2);
  cpSync(d1, d2, { recursive: true });
  const stepped = await pointDataDirAt(d2);
  await fixture.restart();
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  expect(realpathSync(fixture.info.dataDir), 'setup: 1.0.26 starts on the new folder').toBe(realpathSync(d2));
  const texts = () => files.map(target => readFileSync(target, 'utf8').split('\n'));
  expect(texts()[0].includes(owner), 'RL-4 (b): after the 1.0.25 round trip into a new folder the owner line saved after the Forget stays in MEMORY.md').toBe(true);
  expect(texts()[0].includes(typed25), 'RL-4 (b): the line the owner typed on 1.0.25 stays').toBe(true);
  expect(texts().map(lines => lines.includes(native)), 'RL-4 (b): the native write is gone from every file').toEqual([false, false, false]);
  // (a) 1.0.26 starts on the stepped-back folder itself
  await killAndStart(async () => { await pointDataDirAt(stepped); });
  expect(realpathSync(fixture.info.dataDir), 'setup: 1.0.26 starts on the stepped-back folder').toBe(stepped);
  expect({ owner: texts()[0].includes(owner), typed25: texts()[0].includes(typed25), native: texts().map(lines => lines.includes(native)) }, 'RL-4 (a): on the same folder the owner line stays and the native write is gone')
    .toEqual({ owner: true, typed25: true, native: [false, false, false] });
}, 600000);

// The phrase Forget reads the folder first, so there its write fails: a folder no process may write to, which Windows does not have.
it.each(process.platform === 'win32' ? ['note id'] : ['note id', 'phrase'])('Try again after a failed notebook pass (Forget by %s) also takes what a turn admitted since writes back', async kind => {
  const action = (body: object) => api('POST', '/api/memory/action', body);
  expect((await action({ action: 'configure', mode: 'active' })).status).toBe(200);
  const bot = (await api('POST', '/api/bots', { name: 'Garden retry ' + kind, modelSelection: { instanceId: 'tkd', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const send = (text: string) => api('POST', '/api/bots/' + bot.id + '/messages', { threadId: bot.threadId, text });
  const text = 'Keep the retry ' + kind + ' tidy.', tag = 'retry' + kind.replace(' ', '');
  writeFileSync(file('save-plan'), JSON.stringify({ text }));
  expect((await send('Seed a note.')).status).toBe(202);
  const seed = () => log().find(row => row.threadId === bot.threadId && row.tag === 'seed')?.saved;
  await expect.poll(() => seed()?.status, { timeout: 30000 }).toBe(200);
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  const root = join(fixture.info.dataDir, 'workspaces', bot.id), target = join(root, 'MEMORY.md'), topics = join(root, 'memory'), aside = file('retry-topics');
  mkdirSync(topics, { recursive: true });
  writeFileSync(target, 'Green gate.\n' + text + '\n');
  if (kind === 'phrase') chmodSync(root, 0o555);
  else { renameSync(topics, aside); writeFileSync(topics, 'not a folder'); }
  const asked = await action({ action: 'notes-forget', ...kind === 'phrase' ? { phrase: text, idempotencyKey: Date.now() + '-garden-retry' } : { noteIds: [seed()!.body.noteId] } });
  expect((await heldBots()).map(entry => entry.id), 'setup: the notebook is still owed ' + JSON.stringify(asked)).toContain(bot.id);
  if (kind === 'phrase') chmodSync(root, 0o755);
  else { rmSync(topics); renameSync(aside, topics); }
  writeFileSync(target, 'Green gate.\n' + text + '\n');
  expect((await send('HOLD [' + tag + '] Describe the garden.')).status).toBe(202);
  try {
    await expect.poll(() => existsSync(file('waiting-' + tag)), { timeout: 30000 }).toBe(true);
    const retry = (await action({ action: 'forget-retry' })).body.forget;
    expect.soft(retry, 'a turn may still write').toMatchObject({ finished: false, pending: expect.arrayContaining(['turn']) });
    expect(readFileSync(target, 'utf8')).toBe('Green gate.\n');
    appendFileSync(target, text + '\n');
  } finally { writeFileSync(file('go-' + tag), ''); }
  await expect.poll(() => log().some(row => row.tag === tag), { timeout: 30000 }).toBe(true);
  await expect.poll(() => botIdle(bot.id), { timeout: 30000 }).toBe(true);
  await expect.poll(() => readFileSync(target, 'utf8'), { timeout: 15000 }).toBe('Green gate.\n');
}, 180000);

it('a routine across two starts before an owner request', async () => {
  const action = (body: object) => api('POST', '/api/memory/action', body);
  expect((await action({ action: 'configure', mode: 'off' })).status).toBe(200);
  const bot = (await api('POST', '/api/bots', { name: 'Garden loop', modelSelection: { instanceId: 'tkd', model: 'late-1' } })).body.bot;
  const made = await api('POST', '/api/routines', { botId: bot.id, name: 'Garden rounds', prompt: 'HOLD [rounds] Describe the lake.', enabled: false, schedule: { type: 'interval', everyMinutes: 60, anchorAt: Date.now() } });
  expect((await api('POST', '/api/routines/' + made.body.routine.id + '/run', {})).status).toBe(201);
  await expect.poll(() => existsSync(file('waiting-rounds')), { timeout: 30000 }).toBe(true);
  await killAndStart();
  await killAndStart();
  expect((await action({ action: 'configure', mode: 'active' })).status).toBe(200);
  expect(keptRowCount(bot.id)).toBe(0);
  expect((await action({ action: 'notes-forget', phrase: 'garden lily', idempotencyKey: Date.now() + '-garden-rounds' })).status).toBe(200);
  expect(keptRowCount(bot.id)).toBeGreaterThan(0);
  expect((await api('GET', '/api/memory/status')).body.forget.restartRequired).toBe(true);
}, 180000);

it.each([
  { text: '{"text":"Garden\\nWillowbank"}', removed: true },
  { text: 'Garden\\nWillowbank', removed: false },
  { text: 'users\\nWillowbank', removed: false },
  { text: 'notes\\rWillowbank.txt', removed: false }
])('escaped break before a word in a saved note and a running writer’s notebook $text', async ({ text, removed }) => {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  const bot = (await api('POST', '/api/bots', { name: 'Garden notes', modelSelection: { instanceId: 'tkd', model: 'late-1' } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const send = (text: string) => api('POST', '/api/bots/' + bot.id + '/messages', { threadId: bot.threadId, text });
  const idle = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
  const word = 'Willowbank', other = 'Lake\\nWillowbanks\n';
  writeFileSync(file('save-plan'), JSON.stringify({ text }));
  expect((await send('Seed a note.')).status).toBe(202);
  await expect.poll(() => log().find(row => row.threadId === bot.threadId && row.tag === 'seed')?.saved?.status, { timeout: 30000 }).toBe(200);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  const main = join(fixture.info.dataDir, 'workspaces', bot.id, 'MEMORY.md');
  const kept = removed ? other : other + text + '\n';
  writeFileSync(main, other + text + '\n');
  for (const name of ['owner-ready', 'owner-done']) rmSync(file(name), { force: true });
  writeFileSync(file('save-plan'), JSON.stringify({ request: { words: [word] }, native: '{"text":"Copy\\nWillowbank"}', files: [main] }));
  expect((await send('Hold for the owner save.')).status).toBe(202);
  try {
    await expect.poll(() => existsSync(file('owner-ready')), { timeout: 30000 }).toBe(true);
    expect(JSON.parse(readFileSync(file('owner-ready'), 'utf8'))).toEqual({ forgot: 200, answering: true, wrote: [true] });
    const answer = JSON.parse(readFileSync(file('forget-answer'), 'utf8')).body;
    expect.soft(answer.notes).toBe(removed ? 1 : 0);
    expect.soft(answer.finished).toBe(false);
    expect.soft(answer.forgotten).toBeUndefined();
    expect.soft(answer.note).toMatch(/^Not finished:/);
    expect.soft(answer.left).toContain('turn');
    if (!removed) expect.soft(answer.left).toEqual(expect.arrayContaining(['notes', 'notebook']));
    expect.soft(readFileSync(main, 'utf8')).toBe(kept + '{"text":"Copy\\nWillowbank"}\n');
  } finally { writeFileSync(file('owner-done'), ''); }
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  expect(readFileSync(main, 'utf8')).toBe(kept);
}, 180000);
