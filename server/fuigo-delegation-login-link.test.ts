// C03 (customer, Windows 1.0.25): a team lead's delegation to a Fuigo bot at No limits ends "could not start: Murage could not set up
// its turn" on a Windows account that may not create symlinks (Developer Mode off), while the same bot works once symlinks are allowed.
// Owners: this witness = q1026-delegfail; the login-sharing mechanism it waits on = q1026-winfuigolink (C01); the Windows run = MAIN.
//
// Entry point: the Fuigo driver's own sendTurn (real spawn of the fake engine), with the delegated turn's real shape: an 'ineligible'
// origin (trust-origin.ts:25-29) at level 'unlimited', so the turn is automatic (acp/core.ts:3966-3967) and builds the private
// configuration home that shares the owner's login (folder-trust-seed.ts:178-180). Both permission shapes a delegated turn can carry
// are rows: noLimits true also builds the per-bot No limits home first (fuigo.ts:736 -> scoped-cli-home.ts).
//
// The account without the symlink privilege: on Windows the operating system refuses by itself. Elsewhere node:fs refuses a file
// symlink with EPERM (the error Windows raises) and still links a folder, exactly what Windows grants such an account. Nothing in
// the product is replaced; the control row (symlinks allowed) shows the same turn starting.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fixture as decisionFixture, d } from './decision/fixture.ts';
import type { Initiator } from './decision/types.ts';
import { useOutsideStoreFixture } from './testing/outside-store-fixture.ts';
import { EVENTS_DIR, NATIVE_DIR } from './config.ts';
import type { FolderTrustTurnInput, ProviderInstance, SendTurnInput } from './contracts.ts';
import { FuigoAgentDriver } from './drivers/acp/fuigo.ts';
import { resetIsolationCache } from './drivers/isolation-cache.ts';
import { forgetExclusionAddon } from './engine-exclusion.ts';
import { dropServerShutdownPrivileges, resetShutdownDropForTests } from './procs.ts';
import { recordEvents, type EventRecorder } from './testing/events.ts';
import { removeTempDir } from './testing/cleanup.ts';

// Windows grants a folder link (a junction) to every account and refuses a file symlink without the privilege; every product site that
// links a folder asks for a junction on win32 (shared-login-link.ts:111, no-limits-state.ts:26), so only a link to a file is refused.
// The real node:fs module is patched and synced into every ES import of it (modules loaded by the setup file included).
const realSymlinkSync = fs.symlinkSync;
function refuseFileSymlinks(): () => void {
  fs.symlinkSync = ((target: string, at: string, type?: string) => {
    let folder = false;
    try { folder = fs.statSync(resolve(dirname(String(at)), String(target))).isDirectory(); } catch { /* a missing target is a file link */ }
    if (type !== 'junction' && !folder) throw Object.assign(new Error(`EPERM: operation not permitted, symlink '${String(target)}' -> '${String(at)}'`), { code: 'EPERM', errno: -1, syscall: 'symlink' });
    return realSymlinkSync(target, at, type as never);
  }) as typeof fs.symlinkSync;
  syncBuiltinESMExports();
  return () => { fs.symlinkSync = realSymlinkSync; syncBuiltinESMExports(); };
}

/** Whether this account may create a file symlink at all (false on Windows with Developer Mode off). */
function nativeSymlinksAllowed(): boolean {
  const probe = realpathSync(mkdtempSync(join(tmpdir(), 'symlink-probe-')));
  try { writeFileSync(join(probe, 'file'), ''); symlinkSync(join(probe, 'file'), join(probe, 'link')); return true; }
  catch { return false; }
  finally { rmSync(probe, { recursive: true, force: true }); }
}
const windows = process.platform === 'win32';
const nativeAllowed = nativeSymlinksAllowed();

// Windows refuses every delegated engine launch unless the server's shutdown privileges were removed and the engine can be put in a
// job (procs.ts:438, :237); the suite's stand-in addon (testing/setup.ts:94) can do neither, so on 287a99f34e both rows died at the
// launch, not at the login. The Windows run points C03_WIN_EXCLUSION_ADDON at the installed signed engine-exclusion.node (route 1);
// without it this file fails here, never green.
beforeAll(() => {
  if (!windows) return;
  const addon = process.env.C03_WIN_EXCLUSION_ADDON;
  if (!addon) throw new Error('C03 on Windows needs C03_WIN_EXCLUSION_ADDON = the installed signed engine-exclusion.node');
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = addon; forgetExclusionAddon(); resetShutdownDropForTests();
  expect(dropServerShutdownPrivileges()).toEqual({ ok: true });
});

// the fake engine reads its login as Fuigo 1.0.50 does (the file FUIGO_AUTH_PATH names, else $FUIGO_HOME/auth.json; none = session/new
// refused) and refreshes it where it read it, by temporary file + rename (fake-acp-cli.ts FAKE_ACP_FUIGO_LOGIN / _REFRESH)
const REFRESH = 'c03-login-refreshed';
const REFRESHED_LOGIN = JSON.stringify({ fixture: 'owner-login', refreshed: REFRESH });
useOutsideStoreFixture();
const cli = join(dirname(fileURLToPath(import.meta.url)), 'testing/fake-acp-cli.ts');
let root: string, cwd: string, home: string;
let instance: ProviderInstance | undefined, recorder: EventRecorder | undefined;
let authority: ReturnType<typeof decisionFixture> | undefined;
let restoreSymlinks: (() => void) | undefined;
beforeEach(() => {
  // The data folders, never ensureDirs(): that is app startup, and on Windows it keeps the data folder's identity for the life of the
  // process (windows-private-directory.ts:181-183), while decision/fixture.ts:10 makes a new data folder for every test. Row 2 then
  // stopped in setup with 'Private directory changed' (Windows run on 39e4395db7) and never reached its assertion.
  for (const dir of [EVENTS_DIR, NATIVE_DIR]) mkdirSync(dir, { recursive: true }); resetIsolationCache(); if (!windows) chmodSync(cli, 0o755);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'delegfail-')));
  cwd = join(root, 'workspace'); home = join(root, 'home');
  mkdirSync(cwd); mkdirSync(join(home, '.fuigo'), { recursive: true });
  // the owner is signed in to Fuigo: the delegated turn must share this login, never a copy
  writeFileSync(join(home, '.fuigo/auth.json'), '{"fixture":"owner-login"}');
});
afterEach(async () => {
  restoreSymlinks?.(); restoreSymlinks = undefined;
  authority?.dispose(); authority = undefined; recorder?.stop(); recorder = undefined;
  await instance?.dispose(); instance = undefined; await removeTempDir(root);
});

/** A team lead's hand-off to this Fuigo bot, as the server hands it to the driver. */
async function delegatedTurn(noLimits: boolean | undefined) {
  authority = decisionFixture();
  const initiator = { k: 'delegation' } as Initiator;
  d.installProvenanceReader({ turnGenerationFor: () => 'fixture-generation',
    provenance: () => ({ generation: 'fixture-generation', threadId: 'delegated-thread', botId: 'b', principal: 'owner', roomOwnerOnly: true, at: 1, initiator }),
    live: () => ({ botId: 'b', turnId: 'turn', providerInstanceId: 'delegated-fixture', principal: 'owner', owner: true, level: 'unlimited' }) } as never);
  instance = await FuigoAgentDriver.create({ instanceId: 'delegated-fixture', displayName: 'Fuigo', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, '.fuigo'), FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_TRUST_V: '2', FAKE_ACP_VERSION: 'fuigo 1.0.62',
      FAKE_ACP_RPC_LOG: join(root, 'rpc.jsonl'), FAKE_ACP_MCP_READY: '1', FAKE_ACP_TRUST_LOG: join(root, 'wire.jsonl'), FAKE_ACP_DUMP: join(root, 'dump.json'), FAKE_ACP_FUIGO_LOGIN: '1', FAKE_ACP_FUIGO_LOGIN_REFRESH: REFRESHED_LOGIN },
    config: { cli, fullAuto: false } });
  recorder = recordEvents(instance.adapter);
  const gate = { key: cwd, folder: cwd, sources: ['AGENTS.md'], trustKeys: [], rejects: [], upstreamReadable: true, seedComplete: true } as FolderTrustTurnInput;
  const input = { warmIdentity: { botId: 'b', audience: 'owner' }, threadId: 'delegated-thread', text: 'the delegated task', cwd, stopLine: true, noLimits, folderTrust: gate,
    // a delegated origin keeps the bot's own level (No limits) and never owns the folder answer
    folderTrustAuthorityNow: () => ({ generation: 'fixture-generation', level: 'unlimited', owner: false, ownerDirect: false, revision: 'fixture-revision' }),
  } as unknown as SendTurnInput;
  let started: { turnId: string } | Error;
  try { started = await instance.adapter.sendTurn(input); } catch (error) { started = error as Error; }
  const ended = started instanceof Error ? undefined
    : await recorder.until(e => e.type === 'turn.completed' && e.turnId === (started as { turnId: string }).turnId) as { ok?: boolean; error?: string } | undefined;
  // the product frame that refused the start (its site), so a receipt names the link that needed the privilege
  const site = started instanceof Error ? (started.stack ?? '').split('\n').filter(line => /server[\\/](?!.*\.test\.)/.test(line)).slice(0, 2)
    .map(line => line.replace(/^.*server[\\/]/, 'server/').replace(/\)$/, '')).join(' <- ') : undefined;
  const failure = started instanceof Error ? `${started.name}: ${started.message} @ ${site ?? '?'}` : ended?.ok === true ? null : `turn ended ok=${String(ended?.ok)}: ${ended?.error ?? ''}`;
  let promptReached = false;
  try { promptReached = readFileSync(join(root, 'rpc.jsonl'), 'utf8').split('\n').filter(Boolean).some(line => JSON.parse(line).method === 'session/prompt'); } catch { /* the engine never started */ }
  // ONE login: the engine's refresh through the turn's home landed in the owner's own file (a copy or a skipped link cannot do this)
  const ownerLogin = JSON.parse(readFileSync(join(home, '.fuigo/auth.json'), 'utf8'));
  return { failure, promptReached, ownerLogin };
}

describe('C03 delegated Fuigo turn on an account that may not create symlinks', () => {
  // Windows decides by itself (Developer Mode off refuses); elsewhere the refusal above stands in for that account.
  const refusing = windows ? !nativeAllowed : true;
  it.runIf(refusing).each([
    ['noLimits false (private configuration home only)', undefined],
    ['noLimits true (No limits home, then private configuration home)', true],
  ] as const)('C03-W1 %s: the delegated turn starts and reaches the engine', async (_row, noLimits) => {
    if (!windows) restoreSymlinks = refuseFileSymlinks();
    const result = await delegatedTurn(noLimits);
    expect(result.failure, 'a delegated turn must never need Developer Mode to share the owner\'s Fuigo login').toBeNull();
    expect(result.promptReached, 'the delegated task reached the engine').toBe(true);
    expect(result.ownerLogin, 'the delegated turn shared the owner\'s login, never a copy').toMatchObject({ fixture: 'owner-login', refreshed: REFRESH });
  });
  // Control: the same hand-off where symlinks are allowed (Windows with Developer Mode on, or any other OS) starts on the base.
  it.runIf(!windows || nativeAllowed)('C03-W0 control: with symlinks allowed the same delegated turn starts', async () => {
    const result = await delegatedTurn(undefined);
    expect(result.failure).toBeNull();
    expect(result.promptReached).toBe(true);
    expect(result.ownerLogin).toMatchObject({ fixture: 'owner-login', refreshed: REFRESH });
  });
});
