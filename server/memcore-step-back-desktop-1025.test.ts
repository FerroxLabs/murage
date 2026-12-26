// The desktop runs the 1.0.25 -> 1.0.24 step back (DESIGN-MEMRAW-1025 section 9: "run by 1.0.25 before the 1.0.24 install starts").
// Owners: lane q1025-memraw-migrate (Help item, prepare flow, argv, runner and protocol for memory-step-back); confirm copy around the
// two declared losses = OPEN NO-OWNER (row 4); the two loss lines themselves are memcore/step-back.ts STEP_BACK_CONFIRM_LINES.
// Entry point: electron/main.mjs prepareForPreviousVersion and its Help menu items, run from main.mjs's own source (the house pattern
// of electron/installation-recovery-main.node-test.mjs). Its recovery call goes through main.mjs's own runDesktopRecovery argv, the real
// runner (electron/installation-recovery-runner.mjs), the real worker process (scripts/installation-recovery-worker.ts), the real
// recovery command and memcore/step-back.ts on a core file written by the real note writer. Stubbed: Electron's dialog, app, Menu and
// utilityProcess (a node child stands in for the utility process).
import { spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
const { runInstallationRecoveryWorker } = await import(new URL('../electron/installation-recovery-runner.mjs', import.meta.url).href) as { runInstallationRecoveryWorker: (options: Record<string, unknown>) => Promise<Record<string, unknown>> };
import { createServerChildLifecycle } from '../electron/server-child-lifecycle.mjs';
const { voiceFinishingDialog } = await import(new URL('../electron/prepare-voice-finishing.mjs', import.meta.url).href) as { voiceFinishingDialog: (failure: unknown, language: string) => unknown };
import { DatabaseSync } from 'node:sqlite';
import { initializeMessageTables } from './message-tables.ts';
import { migrateMemorySchema } from './memory/schema.ts';
import { MemoryIndex } from './memcore/index.ts';
import { saveNote } from './memcore/note-store.ts';
import { STEP_BACK_CONFIRM_LINES } from './memcore/step-back.ts';
import { removeTempDirSync } from './testing/cleanup.ts';

const { helpStepBacks, stepBackTarget } = await import(new URL('../electron/previous-release.mjs', import.meta.url).href) as Record<string, (version?: string) => unknown>;
const source = readFileSync(fileURLToPath(new URL('../electron/main.mjs', import.meta.url)), 'utf8');
const worker = fileURLToPath(new URL('../scripts/installation-recovery-worker.ts', import.meta.url));
const between = (start: string, end: string) => {
  const at = source.indexOf(start); expect(at).toBeGreaterThan(-1);
  const to = source.indexOf(end, at); expect(to).toBeGreaterThan(at);
  return source.slice(at, to);
};
// main.mjs runDesktopRecovery's own argv expression (one copy in the file)
const argvSource = between('  const args = operation === "backup-encrypted"', '\n  if (!args ||');
const desktopArgs = new Function('operation', 'parameters', 'dataDirectory', 'ageTool', `${argvSource}\nreturn args;`) as (operation: string, parameters: Record<string, unknown>, dataDirectory: string, ageTool: null) => string[];
const prepareSource = between('/** Help menu: prepare the previous release', '// The renderer reports the ready notice');
const menuSource = between('  if (app.isPackaged) {\n    const stepBackItems', '\n  }\n') + '\n  }';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
const BOT = 'fixture-bot';
function coreFixture(notes: Array<{ place: string; text: string; at: number }> = [{ place: `direct:${BOT}`, text: 'fixture note kept for the owner', at: 1 }, { place: 'room:fixture-room', text: 'fixture note saved in a room', at: 2 }]) {
  const root = mkdtempSync(join(tmpdir(), 'murage-step-back-desktop-')); roots.push(root);
  const data = join(root, 'data'); mkdirSync(data, { recursive: true, mode: 0o700 });
  const index = new MemoryIndex(join(data, 'memcore.db'));
  try {
    for (const note of notes) saveNote(index.database, { bot: BOT, ...note });
  } finally { index.close(); }
  return { data, core: join(data, 'memcore.db'), notebook: join(data, 'workspaces', BOT, 'memory', 'from-1.0.25.md') };
}
type Call = { operation: string; parameters: Record<string, unknown>; args?: string[]; summary?: Record<string, unknown>; error?: string };
function desktop(data: string, extraEnv: Record<string, string> = {}) {
  const calls: Call[] = [], boxes: Array<Record<string, string>> = [];
  let quits = 0;
  const scope = {
    app: { isPackaged: true, quit: () => { quits++; } },
    dialog: { showMessageBox: async (...args: unknown[]) => { boxes.push(args.at(-1) as Record<string, string>); return { response: 0 }; } },
    mainWindow: undefined, desktopDataOwner: {}, desktopDataDir: data,
    desktopStepUpLanguage: () => 'en', systemLanguage: () => 'en', fs, path, ownedDesktopDataDir: () => data,
    downgradeWorkPendingMessage: () => 'work pending', voiceFinishingDialog, stepBackTarget, noteShutdownCause: () => {},
    runDesktopRecovery: async (operation: string, parameters: Record<string, unknown>) => {
      const call: Call = { operation, parameters }; calls.push(call);
      call.args = desktopArgs(operation, parameters, data, null);
      try {
        call.summary = await runInstallationRecoveryWorker({
          fork: (entry: string, argv: string[], options: Record<string, unknown>) => spawn(process.execPath, [entry, ...argv], options),
          entry: worker, args: call.args, env: { ...process.env, ...extraEnv }, track: createServerChildLifecycle, timeoutMs: 60_000,
        });
        return call.summary;
      } catch (error) { call.error = (error as { code?: string }).code; throw error; }
    },
  };
  const make = new Function('scope', `let {app,dialog,mainWindow,desktopDataOwner,desktopDataDir,desktopStepUpLanguage,systemLanguage,fs,path,ownedDesktopDataDir,downgradeWorkPendingMessage,voiceFinishingDialog,stepBackTarget,noteShutdownCause,runDesktopRecovery}=scope;
let desktopRecoveryMode=false,desktopShutdownStarted=false;
${prepareSource}
return prepareForPreviousVersion;`);
  return { prepare: make(scope) as (version?: string) => Promise<void>, calls, boxes, quits: () => quits };
}

it('the Help item for 1.0.24 steps the 1.0.25 core back on the real worker and says the declared losses', async () => {
  const f = coreFixture(), d = desktop(f.data);
  await d.prepare('1.0.24');
  const seen = { to: d.calls[0]?.parameters.to, argv: d.calls[0]?.args?.slice(3), answer: d.calls[0]?.summary?.operation ?? d.calls[0]?.error, exported: d.calls[0]?.summary?.exported, coreFile: existsSync(f.core), notebook: existsSync(f.notebook), final: d.boxes.at(-1)?.message, done: [/starts empty/.test(d.boxes.at(-1)?.detail ?? ''), /memories are kept/.test(d.boxes.at(-1)?.detail ?? '')], quits: d.quits() };
  expect(seen).toEqual({ to: '14', argv: ['--to', '14'], answer: 'memory-step-back', exported: { [BOT]: 2 }, coreFile: false, notebook: true, final: 'Ready for Murage 1.0.24.', done: [true, false], quits: 1 });
  const confirm = d.boxes[0];
  expect({ title: confirm?.title, losses: STEP_BACK_CONFIRM_LINES.map(line => confirm?.detail.includes(line)), forgot: /If you forgot anything, deleted a chat or left a chat out of memory in this version, the memory list in 1\.0\.24 starts empty/.test(confirm?.detail ?? '') }).toEqual({ title: 'Prepare to reinstall Murage 1.0.24', losses: [true, true], forgot: true });
  expect(readFileSync(f.notebook, 'utf8')).toContain('fixture note saved in a room');
}, 90_000);

it('preparing 1.0.18 while the core file is there names the 1.0.24 step first and leaves the core file', async () => {
  const f = coreFixture(), d = desktop(f.data);
  await d.prepare('1.0.18');
  const last = d.boxes.at(-1);
  expect({ argv: d.calls[0]?.args?.slice(3), answer: d.calls[0]?.error, coreFile: existsSync(f.core), names1024: /Choose Help > Prepare to reinstall Murage 1\.0\.24 first/.test(last?.detail ?? ''), quits: d.quits() }).toEqual({ argv: ['--to', '13'], answer: 'MEMORY_STEP_BACK_TO_1024_FIRST', coreFile: true, names1024: true, quits: 1 });
}, 90_000);

it('the Help menu offers the 1.0.24 step back and its item runs prepare for 1.0.24', () => {
  const appended: Array<{ label: string; click: () => void }> = [], prepared: Array<string | undefined> = [];
  const helpItem = { role: 'help', submenu: { append: (item: { label: string; click: () => void }) => { appended.push(item); } } };
  const run = new Function('app', 'Menu', 'MenuItem', 'prepareForPreviousVersion', 'helpStepBacks', menuSource);
  run({ isPackaged: true, getVersion: () => '1.0.26' }, { getApplicationMenu: () => ({ items: [helpItem] }), setApplicationMenu: () => {} }, class { constructor(item: object) { Object.assign(this, item); } }, async (version?: string) => { prepared.push(version); }, helpStepBacks);
  for (const item of appended) item.click();
  expect({ labels: appended.map(item => item.label), prepared }).toEqual({ labels: ['Prepare to reinstall Murage 1.0.25…', 'Prepare to reinstall Murage 1.0.24…', 'Prepare to reinstall Murage 1.0.18…', 'Prepare to reinstall Murage 1.0.2…'], prepared: ['1.0.25', '1.0.24', '1.0.18', '1.0.2'] });
});

it('a step back that stops part way never says the chats and memories are as they were', async () => {
  const f = coreFixture(), d = desktop(f.data), elsewhere = join(f.data, '..', 'elsewhere');
  mkdirSync(elsewhere); mkdirSync(join(f.data, 'workspaces')); symlinkSync(elsewhere, join(f.data, 'workspaces', BOT), 'dir');
  await d.prepare('1.0.24');
  const last = d.boxes.at(-1);
  expect({ answer: d.calls[0]?.error, asTheyWere: /as they were/.test(last?.detail ?? ''), openAgain: /Open this version of Murage again before installing 1\.0\.24/.test(last?.detail ?? '') }).toEqual({ answer: 'UNSAFE_NOTEBOOK_PATH', asTheyWere: false, openAgain: true });
}, 90_000);

// The 1.0.18 prepare without a core file (memory-downgrade --to 13) answers to:13; the protocol accepted only to:10, so the desktop
// refused a finished downgrade as INVALID_RECOVERY_RESULT and said the chats and memories were "as they were" (inherited from dev/1022).
it('preparing 1.0.18 with no core file finishes the downgrade and says it is ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'murage-prepare-118-desktop-')); roots.push(root);
  const data = join(root, 'data'); mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, 'config.json'), '{"profile":{"name":"Fixture"}}');
  const db = new DatabaseSync(join(data, 'messages.db')); initializeMessageTables(db); migrateMemorySchema(db); db.close();
  const d = desktop(data);
  await d.prepare('1.0.18');
  const after = new DatabaseSync(join(data, 'messages.db'), { readOnly: true });
  const version = (() => { try { return after.prepare('SELECT schema_version FROM memory_meta').get()?.schema_version; } finally { after.close(); } })();
  const last = d.boxes.at(-1);
  expect({ argv: d.calls[0]?.args?.slice(3), answer: d.calls[0]?.summary?.operation ?? d.calls[0]?.error, to: d.calls[0]?.summary?.to, version, final: last?.message, asTheyWere: /as they were/.test(last?.detail ?? ''), quits: d.quits() }).toEqual({ argv: ['--to', '13'], answer: 'memory-downgrade', to: 13, version: 13, final: 'Ready for Murage 1.0.18.', asTheyWere: false, quits: 1 });
}, 90_000);

// A second 1.0.18 prepare finds messages.db already at v13 (the first one downgraded it) and answers already-v13, from 13; the desktop
// must take that answer too, not refuse it and send the owner to "open this version again".
it('preparing 1.0.18 a second time on a file already at v13 says it is ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'murage-prepare-118-again-')); roots.push(root);
  const data = join(root, 'data'); mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, 'config.json'), '{"profile":{"name":"Fixture"}}');
  const db = new DatabaseSync(join(data, 'messages.db')); initializeMessageTables(db); migrateMemorySchema(db); db.close();
  await desktop(data).prepare('1.0.18');
  const d = desktop(data);
  await d.prepare('1.0.18');
  const after = new DatabaseSync(join(data, 'messages.db'), { readOnly: true });
  const version = (() => { try { return after.prepare('SELECT schema_version FROM memory_meta').get()?.schema_version; } finally { after.close(); } })();
  const last = d.boxes.at(-1);
  expect({ answer: d.calls[0]?.summary?.operation ?? d.calls[0]?.error, status: d.calls[0]?.summary?.status, from: d.calls[0]?.summary?.from, to: d.calls[0]?.summary?.to, version, final: last?.message, asTheyWere: /as they were/.test(last?.detail ?? ''), quits: d.quits() }).toEqual({ answer: 'memory-downgrade', status: 'already-v13', from: 13, to: 13, version: 13, final: 'Ready for Murage 1.0.18.', asTheyWere: false, quits: 1 });
}, 120_000);

// SWEEP-1210 SP16 (lane q1026-fix-platform3): the notebook line 1.0.24 bots read carries the note's date in the zone the prompt showed it
// in, never UTC. A note saved at 9 pm on the 9th in Pago Pago (UTC-11) is the 9th, not the 10th. The owner chose that zone (config.json
// profile.timeZone); the worker itself runs in the computer's zone (UTC here).
it('SP16-STEP-BACK the notebook a step back writes dates each note in the owner zone, as the prompt showed it', async () => {
  const f = coreFixture([{ place: `direct:${BOT}`, text: 'fixture note about the dentist tomorrow', at: Date.parse('2026-12-10T08:00:00Z') }]), d = desktop(f.data);
  writeFileSync(join(f.data, 'config.json'), JSON.stringify({ profile: { timeZone: 'Pacific/Pago_Pago' } }));
  await d.prepare('1.0.24');
  expect({ answer: d.calls[0]?.summary?.operation ?? d.calls[0]?.error, day: /^- fixture note about the dentist tomorrow \((\d{4}-\d{2}-\d{2}), direct:/.exec(readFileSync(f.notebook, 'utf8').split('\n').find(line => line.includes('dentist')) ?? '')?.[1] })
    .toEqual({ answer: 'memory-step-back', day: '2026-12-09' });
}, 90_000);
