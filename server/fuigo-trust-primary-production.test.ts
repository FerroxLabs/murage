import { fixture as decisionFixture, d } from './decision/fixture.ts';
import type { Initiator } from './decision/types.ts';
import { useOutsideStoreFixture } from './testing/outside-store-fixture.ts';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS_DIR, NATIVE_DIR } from './config.ts';
import type { FolderTrustTurnInput, ProviderInstance, SendTurnInput } from './contracts.ts';
import * as delivery from './drivers/acp/approval-delivery.ts';
import { FuigoAgentDriver } from './drivers/acp/fuigo.ts';
import { FolderTrustStore } from './folder-trust.ts';
import * as stamps from './folder-trust-stamp.ts';
import * as seeds from './folder-trust-seed.ts';
import { writeFuigoSeedDurable } from './folder-trust-seed.ts';
import * as activity from './folder-trust-activity.ts';
import * as procs from './procs.ts';
import * as wipeGuard from './drivers/murage-exec-wipe.ts';
import { setWarmAcpReuseSource } from './drivers/warm-acp-reuse-flag.ts';
import { resetIsolationCache } from './drivers/isolation-cache.ts';
import { nodeLinkIo } from './drivers/shared-login-link.ts';
import { recordEvents, type EventRecorder } from './testing/events.ts';
import { removeTempDir } from './testing/cleanup.ts';
import { folderTrustOwner, trustOriginNow } from './decision/trust-origin.ts';

useOutsideStoreFixture();
let lastRun: { timeline: string[]; activity: Array<{ kind: unknown; observation: unknown; reason: unknown }> } = { timeline: [], activity: [] };
// C02 store-moved (MAIN-RULING :20903): how many times the driver called the turn's folderTrustRebuild
let rebuildCalls = 0;
type AuthorityCut = 'before-seed' | 'after-seed' | 'before-spawn' | 'during-hold' | 'before-prompt';
// C02 (MAIN-RULING :20808): a change at these cuts lands between setup and start, so the turn retries once and completes
const PRE_SPAWN_CUTS: readonly AuthorityCut[] = ['before-seed', 'after-seed'];
const cli = join(dirname(fileURLToPath(import.meta.url)), 'testing/fake-acp-cli.ts');
let root: string, cwd: string, home: string, log: string, dump: string;
let instance: ProviderInstance | undefined, recorder: EventRecorder;
let authority: ReturnType<typeof decisionFixture> | undefined;
beforeEach(() => {
  // The data folders, never ensureDirs() per test: on Windows it keeps the data folder's identity for the life of the process
  // (windows-private-directory.ts:181-183) while decision/fixture.ts makes a new one per test, so rows stopped in setup with
  // 'Private directory changed' (Windows run on e67c91ea0e, WINRUN q1026-winfuigolink.done LEG B; same fix as q1026-delegfail 3eb4517924).
  for (const dir of [EVENTS_DIR, NATIVE_DIR]) mkdirSync(dir, { recursive: true }); resetIsolationCache(); if (process.platform !== 'win32') chmodSync(cli, 0o755);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trust-primary-')));
  cwd = join(root, 'workspace'); home = join(root, 'home'); log = join(root, 'wire.jsonl'); dump = join(root, 'dump.json');
  mkdirSync(cwd); mkdirSync(join(home, '.fuigo'), { recursive: true });
  writeFileSync(join(home, '.fuigo/auth.json'), '{}');
  writeFileSync(join(cwd, 'AGENTS.md'), 'AUTHORIZED_CONFIGURATION_MARKER');
});
afterEach(async () => { setWarmAcpReuseSource(() => undefined); authority?.dispose(); authority = undefined; vi.restoreAllMocks(); delete process.env.MURAGE_ACP_POOL; recorder?.stop(); await instance?.dispose(); instance = undefined; await removeTempDir(root); });

const folderTrustAuthorityOf = (input: SendTurnInput) => input.folderTrustAuthorityNow!()!;
async function run(options: { kept?: boolean; movesAtPrompt?: boolean;  model?: string; cause?: string; version?: string; scoped?: boolean; ownGrant?: boolean; routed?: boolean; transport?: 'delay' | 'error' | 'stop' | 'authority-change'; drop?: AuthorityCut; dropEvery?: boolean; savedStore?: 'still' | 'moves'; rebuild?: 'trust' | 'reject' | 'none'; command?: string; slowStart?: boolean; localModel?: boolean; askedScope?: string; sourced?: boolean; login?: 'no-symlink' | 'symlink'; ownerAuthPath?: string; refresh?: string; models?: boolean } = {}) {
  authority = decisionFixture();
  const timeline: string[] = [];
  let revision = 'fixture-revision';
  let selectedConfig: string | null = null;
  let keyLists: string | null = null;
  let privateHome: string | undefined;
  const originalWrite = delivery.writeAcpResponse;
  // W-T07: the owner's authority changes at exactly one cut; every later read sees the replacement revision
  const activityRows: Array<{ kind: unknown; observation: unknown; reason: unknown }> = [];
  // dropEvery: the authority moves again at every pass through the cut (a folder that keeps changing)
  let drops = 0;
  // savedStore: the gate carries the server's saved-folder snapshot; 'moves' saves a new choice at the cut (the store revision moves with it)
  let storeRevision = 'store-revision-1';
  const drop = (at: AuthorityCut) => { if (options.drop === at) { timeline.push(`drop:${at}`); revision = options.dropEvery ? `replacement-revision-${++drops}` : 'replacement-revision'; if (options.savedStore === 'moves') storeRevision = 'store-revision-2'; } };
  lastRun = { timeline, activity: activityRows };
  rebuildCalls = 0;
  const record = activity.recordActivity;
  vi.spyOn(activity, 'recordActivity').mockImplementation((...args) => {
    const recorded = record(...args);
    activityRows.push({ kind: args[1], observation: args[4], reason: args[5] });
    if (args[1] === 'process-choice-sent') drop('before-prompt');
    return recorded;
  });
  if (options.drop) {
    const isolate = seeds.isolatedFuigoConfigurationHome;
    vi.spyOn(seeds, 'isolatedFuigoConfigurationHome').mockImplementation((...args) => { drop('before-seed'); const made = isolate(...args); drop('after-seed'); return made; });
  }
  if (options.drop || options.localModel || options.models) {
    const spawnCli = procs.spawnCli;
    vi.spyOn(procs, 'spawnCli').mockImplementation((...args) => {
      if (args[5]?.threadId === 'trust-fixture-thread') privateHome = args[2].env?.FUIGO_HOME;
      if (!options.drop) return spawnCli(...args);
      drop('before-spawn'); timeline.push('spawn');
      const made = spawnCli(...args), stream = made.stdin!, write = stream.write.bind(stream);
      vi.spyOn(stream, 'write').mockImplementation((...bytes: Parameters<typeof write>) => {
        if (JSON.parse(String(bytes[0])).id === 9006) timeline.push('reply-written');
        return write(...bytes);
      });
      return made;
    });
  }
  if (options.transport || options.localModel || options.models || options.drop) vi.spyOn(delivery, 'writeAcpResponse').mockImplementation((stream, value, done, ...rest) => {
    const frame = value as { id?: number; method?: string; result?: unknown };
    if (frame.method === 'session/prompt') {
      timeline.push('prompt');
      if (options.localModel || options.models) {
        // The child's session setup may still be replacing its dump when the prompt is written.
        if (!privateHome) throw new Error('The turn did not launch with a Fuigo home');
        // what the engine does with a stale list during a turn: a new file renamed onto the old one
        keyLists = existsSync(join(privateHome, 'provider-keys')) ? realpathSync(join(privateHome, 'provider-keys')) : null;
        if (keyLists) { writeFileSync(join(privateHome, 'provider-keys/.tmp1'), 'renewed'); renameSync(join(privateHome, 'provider-keys/.tmp1'), join(privateHome, 'provider-keys/models-openai.json')); }
        const file = join(privateHome, 'config.toml');
        selectedConfig = existsSync(file) ? readFileSync(file, 'utf8') : null;
      }
    }
    if (frame.id === 9006 && frame.result) drop('during-hold');
    if (!options.transport) return originalWrite(stream, value, done, ...rest);
    if (frame.id !== 9006 || !frame.result) return originalWrite(stream, value, done, ...rest);
    timeline.push('reply-enqueued');
    if (options.transport === 'error') { timeline.push('reply-error'); done(Object.assign(new Error('fixture write failure'), { code: 'EPIPE' }), false); return; }
    return originalWrite(stream, value, (error, accepted) => {
      if (options.transport === 'stop') void instance?.adapter.interruptTurn('trust-fixture-thread');
      if (options.transport === 'authority-change') revision = 'replacement-revision';
      setTimeout(() => { timeline.push('reply-callback'); done(error, accepted); }, 300);
    }, ...rest);
  });
  const { cause = 'picked', version = '1.0.62', scoped = true, ownGrant = false, routed = false } = options;
  const initiator: Initiator = options.cause === 'routine-webhook'
    ? { k: 'routine-webhook', form: 'webhook', sourceRunId: 'run', sourceBotId: 'source', recipientGeneration: 'fixture-generation', trigger: 'webhook' } as unknown as Initiator
    : ['guest', 'other-human', 'webhook', 'delegation'].includes(options.cause ?? '') ? { k: options.cause } as Initiator : { k: 'owner-typed' };
  d.installProvenanceReader({ turnGenerationFor: () => 'fixture-generation',
    provenance: () => ['missing-proof', 'unproven'].includes(options.cause ?? '') ? undefined : ({ generation: 'fixture-generation', threadId: 'trust-fixture-thread', botId: 'b', principal: 'owner', roomOwnerOnly: true, at: 1, initiator }),
    live: () => ({ botId: 'b', turnId: 'turn', providerInstanceId: 'trust-fixture', principal: 'owner', owner: true, level: 'unlimited', routine: { sourceRunId: 'run', sourceBotId: 'source', recipientGeneration: 'fixture-generation', owner: true } }) });
  const storeFile = join(root, 'saved-folders.json');
  const saved = new FolderTrustStore(storeFile);
  saved.remember(cwd, cause === 'decline' ? 'reject' : 'trust', ['decline', 'saved-asks'].includes(cause) ? 'card' : 'picker', cause === 'saved-asks' ? { key: cwd, consent: 2 } : {});
  // Q3 re-base (DECISIONS.md R1): the descendant's saved no lives in the real store, where the production gate's snapshot reads it
  if (cause === 'descendant-decline') saved.remember(join(cwd, 'declined-child'), 'reject', 'card', { key: join(cwd, 'declined-child') });
  const savedBefore = readFileSync(storeFile, 'utf8');
  // A published seed is enough for the fixture: on Windows the suite's engine-exclusion stub has no write-through move, so the seed
  // reads "uncertain" there, never "synced" (WINRUN r7 :23079 LEG B, setup defect).
  expect(writeFuigoSeedDurable(join(home, '.fuigo'), ownGrant ? `[folders.${JSON.stringify(cwd)}]\ntrusted = true\nconsent = 2\n` : ''), 'the owner Fuigo seed is written (fixture setup)').not.toBe('failed');
  // C01: 'no-symlink' = a Windows account with Developer Mode off: no symlink of any kind can be made
  if (options.login === 'no-symlink') vi.spyOn(nodeLinkIo, 'symlinkSync').mockImplementation(() => { throw Object.assign(new Error('fixture: symlink privilege not held'), { code: 'EPERM' }); });
  const before = existsSync(join(home, '.fuigo/trusted_folders.toml')) ? readFileSync(join(home, '.fuigo/trusted_folders.toml'), 'utf8') : null;
  instance = await FuigoAgentDriver.create({ instanceId: 'trust-fixture', displayName: 'Fuigo', enabled: true,
    environment: { HOME: home, FUIGO_HOME: join(home, '.fuigo'), FAKE_ACP_MODE: 'folder-trust', FAKE_ACP_TRUST_V: scoped ? '2' : '', FAKE_ACP_VERSION: `fuigo ${version}`,
      FAKE_ACP_RPC_LOG: join(root, 'rpc.jsonl'), FAKE_ACP_MCP_READY: '1', ...(options.kept ? { FAKE_ACP_PROMPT_SCOPE: '1' } : {}), ...(['full-unpicked', 'saved-asks'].includes(cause) ? { FAKE_ACP_TRUST_KINDS: '' } : {}), ...(options.movesAtPrompt ? { FAKE_ACP_TRUST_ASK_AGAIN: '1' } : {}), ...(options.askedScope ? { FAKE_ACP_TRUST_SCOPE: options.askedScope } : {}), ...(options.slowStart ? { FAKE_ACP_INIT_DELAY_MS: '2500', FAKE_ACP_TRUST_DELAY_MS: '300' } : {}), FAKE_ACP_TRUST_LOG: log, FAKE_ACP_DUMP: dump,
      ...(options.login ? { FAKE_ACP_FUIGO_LOGIN: '1' } : {}), ...(options.refresh ? { FAKE_ACP_FUIGO_LOGIN_REFRESH: options.refresh } : {}), ...(options.ownerAuthPath ? { FUIGO_AUTH_PATH: options.ownerAuthPath } : {}),
      ...(cause === 'unpicked-request' ? { FAKE_ACP_TRUST_WORKSPACE: join(root, 'another-folder') } : {}),
      ...(options.command ? { FAKE_ACP_TRUST_THEN_COMMAND: options.command } : {}) },
    config: { cli, fullAuto: false } });
  recorder = recordEvents(instance.adapter);
  // W-T18: a command card the owner is asked is answered Don't allow, so the turn can end
  const commandCards: string[] = [];
  const stopAnswering = options.command ? instance.adapter.onEvent(event => {
    if (event.type !== 'request.opened') return;
    const { execEnv: _env, ...card } = event as { execEnv?: unknown };
    commandCards.push(JSON.stringify(card));
    void instance!.adapter.respondToRequest('trust-fixture-thread', event.requestId!, { behavior: 'deny' });
  }) : undefined;
  const gate = { key: cwd, folder: cwd, sources: ['AGENTS.md'], trustKeys: [], rejects: [], noCardPickKeys: [cwd],
    upstreamReadable: true, seedComplete: true,
    ...(cause === 'decline' ? { decision: 'reject', fromRecord: true, rejects: [{ key: cwd, folder: cwd }] } : {}),
    ...(['actor-filtered-level', 'unavailable-provenance'].includes(cause) ? { noCardPickKeys: [], decision: 'trust', fromRecord: true, trustKeys: [cwd] } : {}),
    ...(cause === 'descendant-decline' ? { rejects: [{ key: join(cwd, 'declined-child'), folder: join(cwd, 'declined-child') }] } : {}),
    ...(cause === 'unreadable' ? { upstreamReadable: false } : {}),
    ...(cause === 'incomplete' ? { seedComplete: false } : {}),
    ...(cause === 'unpicked' ? { noCardPickKeys: [] } : {}), ...(cause === 'full-unpicked' ? { noCardPickKeys: [], sources: [], snapshot: { revision: 'store-revision-1', declines: () => [], hasDescendantDecline: () => false, rejectFor: () => null, trusts: () => false, seedComplete: true, rejectCount: 0, seed: { trustKeys: [], rejects: [] } } } : {}),
    ...(cause === 'forgotten' ? { noCardPickKeys: [], forgotten: true, forgottenNow: () => true } : {}),
    ...(ownGrant ? { upstreamTrusted: true } : {}),
    ...(cause === 'saved-asks' ? { noCardPickKeys: [], decision: 'trust', fromRecord: true, trustKeys: [cwd] } : {}),
    ...(cause === 'saved-trust' ? { decision: 'trust', fromRecord: true, trustKeys: [cwd] } : {}),
    ...(options.savedStore ? {
      snapshot: { revision: 'store-revision-1', declines: () => [], hasDescendantDecline: () => false, rejectFor: () => null, seedComplete: true, rejectCount: 0, seed: { trustKeys: [], rejects: [] } },
      sourceNow: () => ({ picked: true, readable: true, declined: false, seedComplete: true, revision: `source-${storeRevision}`, storeRevision }),
    } : {}),
    ...(options.sourced ? { sourceNow: () => ({ picked: true, readable: true, declined: false, seedComplete: true, revision: 'fixture-source-revision' }) } : {}),
  } as FolderTrustTurnInput;
  // Q3 re-base (DECISIONS.md R1): production gates always carry the saved-store snapshot and a live source answer
  // (index.ts folderTrustForTurn: snapshot = folderTrust.snapshot(), sourceNow = the store and engine trust file as they are now).
  // A gate without them is refused outright ("a gate that cannot say is a no"), so the fixture gives every gate the real store's.
  gate.snapshot ??= saved.snapshot();
  gate.sourceNow ??= () => ({ picked: gate.noCardPickKeys?.includes(cwd) === true, readable: gate.upstreamReadable === true, declined: gate.upstreamDeclined === true,
    seedComplete: gate.seedComplete === true, revision: `fixture-source-${saved.snapshot().revision}`, storeRevision: saved.snapshot().revision });
  if (options.movesAtPrompt) {
    const live = gate.sourceNow, prompted = () => existsSync(join(root, 'rpc.jsonl')) && readFileSync(join(root, 'rpc.jsonl'), 'utf8').includes('"session/prompt"');
    gate.sourceNow = () => ({ ...live(), ...(prompted() ? { revision: 'another-source-revision' } : {}) });
  }
  const snapshot = JSON.stringify(gate);
  // rebuild: the server's builder answers from the store as it is now, the owner's choice saved at the cut included ('none' = no gate)
  const folderTrustRebuild = async () => {
    rebuildCalls++;
    if (options.rebuild === 'none') return undefined;
    const choice = options.rebuild === 'reject' ? { decision: 'reject', rejects: [{ key: cwd, folder: cwd }], trustKeys: [] } : { decision: 'trust', trustKeys: [cwd] };
    return { folderTrust: { ...gate, ...choice, fromRecord: true, snapshot: { ...gate.snapshot!, revision: storeRevision } } as FolderTrustTurnInput };
  };
  const input = { warmIdentity: { botId: 'b', audience: 'owner' }, threadId: 'trust-fixture-thread', text: 'go', cwd, stopLine: true, noLimits: ['actor-filtered-level', 'unavailable-provenance', 'forgotten', 'asks', 'saved-asks', 'full-unpicked'].includes(cause) ? undefined : true,
    folderTrust: gate, ...(options.rebuild ? { folderTrustRebuild } : {}), ...(options.model ? { model: options.model } : {}), ...(options.localModel ? { model: 'omlx::fixture-model' } : {}),
    folderTrustAuthorityNow: () => ['missing-proof', 'unavailable-provenance'].includes(cause) ? null : ({ generation: 'fixture-generation', level: cause === 'full-unpicked' ? 'full' : ['forgotten', 'asks', 'saved-asks'].includes(cause) ? 'ask' : 'unlimited', owner: !['actor-filtered-level'].includes(cause) && folderTrustOwner(trustOriginNow({ threadId: 'trust-fixture-thread', generation: 'fixture-generation', botId: 'b' })), revision }),
    ...(routed ? { model: 'fixture-model', providerRoute: { connectionId: 'fixture-route', preset: 'openai', protocol: 'openai', baseUrl: 'http://127.0.0.1:49999/v1', apiKey: 'fixture-provider-key', model: 'fixture-model', revision: 'fixture-revision' } } : {}),
  } as SendTurnInput;
  const { turnId } = await instance.adapter.sendTurn(input);
  if (options.transport === 'error') {
    await expect.poll(() => timeline.includes('reply-error'), { timeout: 5000 }).toBe(true);
    await expect.poll(() => timeline.includes('prompt') || recorder.events.some(e => e.type === 'turn.completed' && e.turnId === turnId), { timeout: 5000, message: 'a failed configuration reply must end the transport attempt' }).toBe(true);
    expect(timeline, 'a failed configuration reply cannot release the first prompt').not.toContain('prompt');
    expect(recorder.events.filter(e => e.type === 'turn.completed' && e.turnId === turnId)).toHaveLength(1);
  }
  expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === turnId)).toMatchObject({ ok: !['error', 'authority-change'].includes(options.transport ?? '') && !(options.drop && !PRE_SPAWN_CUTS.includes(options.drop)) });
  stopAnswering?.();
  const wire = JSON.parse(readFileSync(dump, 'utf8'));
  if (options.localModel || options.models) expect(wire.env.FUIGO_HOME).toBe(privateHome);
  const events = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  expect(readFileSync(storeFile, 'utf8'), 'automatic configuration never rewrites the real saved store').toBe(savedBefore);
  expect(JSON.stringify(gate), 'automatic replies preserve their saved seed input').toBe(snapshot);
  // a Trust the owner saved on a card is a lasting one: the engine writes it down itself; no automatic answer does
  const after = existsSync(join(home, '.fuigo/trusted_folders.toml')) ? readFileSync(join(home, '.fuigo/trusted_folders.toml'), 'utf8') : null;
  if (cause === 'saved-asks') expect(after).toContain('consent = 2'); else expect(after).toBe(before);
  // W-T18 counts its command cards itself; every other run must open none
  if (!options.command) expect(recorder.events.filter(e => e.type === 'request.opened'), 'configuration rejection adds no owner question').toEqual([]);
  const native = join(NATIVE_DIR, 'trust-fixture-thread.ndjson');
  const seedGateRecord = existsSync(native) ? readFileSync(native, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.msg?.acpPool === 'folder-config-seed').at(-1)?.msg : undefined;
  const unfitRows = existsSync(native) ? readFileSync(native, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.msg?.acpPool === 'unfit').map(row => row.msg.reason) : [];
  const seedGateTrace = seedGateRecord ? { seed: seedGateRecord.reason === 'seed-suppressed' ? 'suppressed' : 'present', preset: seedGateRecord.outcome === 'trust' ? 'allowed' : 'withheld' } : undefined;
  return { input, wire, timeline, activity: activityRows, commandCards, commandReplies: events.filter(e => e.event === 'command-reply').map(e => JSON.parse(e.raw).result?.outcome), selectedConfig, keyLists, seedGateTrace, unfitRows, events: recorder.events, replies: (scoped ? events.filter(e => e.event === 'reply').map(e => JSON.parse(e.raw).result) : [wire.decision]), text: recorder.events.filter(e => e.type === 'content.delta').map(e => (e as { delta?: string }).delta ?? '').join('') };
}

describe('F02/F03 real ACP spawn, seed, wire and prompt', () => {
  it('T-TRUST-F02-selected-model: native isolation retains the selected local model without copying folder configuration', async () => {
    const result = await run({ localModel: true });
    expect(result.selectedConfig).toContain('model = "fixture-model"');
    expect(result.wire.env.FUIGO_HOME).not.toBe(join(home, '.fuigo'));
    expect(result.replies).toEqual([{ outcome: 'trust', scope: 'configAndCommands', duration: 'process' }]);
    expect(result.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
  });
  it('T-TRUST-F04-callback: first prompt follows successful reply callback, including a slow startup', async () => {
    const result = await run({ transport: 'delay', slowStart: true });
    expect(result.timeline).toEqual(['reply-enqueued', 'reply-callback', 'prompt']);
    expect(result.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
  });
  it.each(['error', 'stop', 'authority-change'] as const)('T-TRUST-F04-%s: no prompt or success notice after the response capability is lost', async transport => {
    const result = await run({ transport });
    expect(result.timeline).not.toContain('prompt');
    expect(result.events.filter(e => e.type === 'item.started').map(e => (e as { title?: string }).title)).not.toContain('folder process choice sent:');
  });
  it.each(['decline', 'descendant-decline', 'guest', 'actor-filtered-level', 'unavailable-provenance', 'missing-proof', 'unreadable', 'incomplete', 'unpicked', 'unpicked-request'])('T-TRUST-C1-%s: no startup or wire grant, no instruction marker', async cause => {
    const result = await run({ cause });
    expect(result.wire.argv, 'no automatic durable launch grant').not.toContain('--trust');
    expect(result.wire.folderTrust.trustedAtBuild).toBe(false);
    expect(result.replies).toEqual([{ outcome: 'reject' }]);
    expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
    expect(result.text).toContain('agents: withheld');
  });
  it('T-TRUST-H2-picked: process duration and first-prompt configuration without persistence', async () => {
    const result = await run();
    expect(result.wire.argv).not.toContain('--trust');
    expect(result.replies).toEqual([{ outcome: 'trust', scope: 'configAndCommands', duration: 'process' }]);
    expect(result.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
  });
  it('T-TRUST-C1-own-home: a saved grant cannot preload rejected configuration', async () => {
    const result = await run({ cause: 'decline', ownGrant: true });
    expect(result.wire.folderTrust.trustedAtBuild).toBe(false);
    expect(result.text).toContain('agents: withheld');
    expect(result.replies).toEqual([{ outcome: 'reject' }]);
  });
  it('T-TRUST-C1-seed: the routed launch does not materialize a No limits grant', async () => {
    const result = await run({ cause: 'decline', routed: true });
    expect(result.seedGateTrace, 'the live seed path must not mint even an unused grant snapshot').toEqual({ seed: 'suppressed', preset: 'withheld' });
    expect(result.wire.folderTrust.trustedAtBuild).toBe(false);
    expect(result.replies).toEqual([{ outcome: 'reject' }]);
    expect(result.text).toContain('agents: withheld');
  });
  it.each(['1.0.34', '1.0.37', 'nightly'])('T-TRUST-C1-old-%s: configuration stays withheld without a durable compatibility grant', async version => {
    const result = await run({ version, scoped: version !== '1.0.34' });
    expect(result.wire.argv).not.toContain('--trust');
    expect(result.replies).toEqual([{ outcome: 'reject' }]);
    expect(result.text).toContain('agents: withheld');
  });
});

// These witnesses use the production ACP driver, a real saved store and a real seed write.
// W-T07: an automatic launch has no seed file (its private home is the seed), so cuts 1 and 2 bracket that home's build.
it.each(['before-seed', 'after-seed', 'before-spawn', 'during-hold', 'before-prompt'] as const)('authority-drop-retires-grant (W-T07 cut %s)', async cut => {
  if (PRE_SPAWN_CUTS.includes(cut)) {
    // C02 (MAIN-RULING :20808, replaces the bounce this row asserted before): the launch fence still refuses the first attempt
    // before any engine exists, and the turn then sets up once more under the replacement authority by itself, never asking
    // the owner to send again.
    const result = await run({ drop: cut }).catch((error: Error) => ({ bounced: error.message }));
    expect(result, 'a folder change between setup and start never bounces to the owner').not.toHaveProperty('bounced');
    const { timeline } = result as Awaited<ReturnType<typeof run>>;
    expect(timeline.filter(step => step === `drop:${cut}`), 'the first attempt was cut, then the turn set up once more').toHaveLength(2);
    expect(timeline.filter(step => step === 'spawn'), 'one engine').toHaveLength(1);
    expect(timeline.indexOf('spawn'), 'the engine starts only after the last cut').toBeGreaterThan(timeline.lastIndexOf(`drop:${cut}`));
    expect(timeline.filter(step => step === 'prompt'), 'the message is sent exactly once').toHaveLength(1);
    return;
  }
  const result = await run({ drop: cut });
  expect(result.timeline, 'the cut was reached').toContain(`drop:${cut}`);
  expect(result.timeline, 'no session/prompt after authority drop').not.toContain('prompt');
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
  expect(result.wire.argv).not.toContain('--trust');
  if (cut === 'before-spawn' || cut === 'during-hold') expect(result.timeline, 'no physical trust reply after authority drop').not.toContain('reply-written');
  // decided after the drop, the reply is refused at its own write fence: the engine hears no grant and nothing is recorded as sent
  if (cut === 'before-spawn') { expect(result.replies).toEqual([]); expect(result.activity).toEqual([]); }
});
it('C02 retry is once (MAIN-RULING :20808): a folder that changes again during the retry is reported, never retried in a loop', async () => {
  await expect(run({ drop: 'before-seed', dropEvery: true })).rejects.toThrow('Folder settings changed. Send your message again.');
  expect(lastRun.timeline, 'two attempts, each cut before any engine: no spawn, no reply, no prompt').toEqual(['drop:before-seed', 'drop:before-seed']);
  expect(lastRun.activity, 'nothing is recorded as sent').toEqual([]);
});
it.each(['still', 'moves'] as const)('C02 retry reads no stale saved choice (MAIN-RULING :20808): saved-folder store %s between setup and start', async savedStore => {
  if (savedStore === 'moves') {
    // no folderTrustRebuild on the turn: a choice saved between setup and start is not in the gate the server built, so it is reported as before
    await expect(run({ drop: 'before-seed', savedStore })).rejects.toThrow('Folder settings changed. Send your message again.');
    expect(lastRun.timeline, 'no retry on a stale saved snapshot: one attempt, no engine').toEqual(['drop:before-seed']);
    return;
  }
  const result = await run({ drop: 'before-seed', savedStore }).catch((error: Error) => ({ bounced: error.message }));
  expect(result, 'only the authority moved: the saved snapshot is current, so the turn retries').not.toHaveProperty('bounced');
  expect((result as Awaited<ReturnType<typeof run>>).timeline.filter(step => step === 'spawn')).toHaveLength(1);
});
// C02 store-moved (MAIN-RULING :20903): the owner saves a folder choice between setup and start. The one retry runs on the gate
// the server's builder rebuilds from the store as it is now (folderTrustRebuild), never on the gate frozen before the save.
it.each(['trust', 'reject'] as const)('C02 store moved, owner saved %s in the window: the turn runs once on the rebuilt gate, never bounces', async rebuild => {
  const result = await run({ drop: 'before-seed', savedStore: 'moves', rebuild }).catch((error: Error) => ({ bounced: error.message }));
  expect(result, 'a choice saved between setup and start never bounces to the owner').not.toHaveProperty('bounced');
  const done = result as Awaited<ReturnType<typeof run>>;
  expect(rebuildCalls, 'the server builder is asked once, for the one retry').toBe(1);
  expect(done.timeline.filter(step => step === 'spawn'), 'one engine').toHaveLength(1);
  expect(done.timeline.filter(step => step === 'prompt'), 'the message is sent exactly once').toHaveLength(1);
  if (rebuild === 'reject') {
    // Don't trust saved in the window: the retry never starts trusted (the declined outcome)
    expect(done.replies, 'the saved Don\'t trust wins on the retry').toEqual([{ outcome: 'reject' }]);
    expect(done.wire.argv).not.toContain('--trust');
    expect(done.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
  } else {
    expect(done.replies).toEqual([{ outcome: 'trust', scope: 'configAndCommands', duration: 'process' }]);
    expect(done.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
  }
});
it('C02 store moved, the builder has no gate: reported as before, no retry', async () => {
  await expect(run({ drop: 'before-seed', savedStore: 'moves', rebuild: 'none' })).rejects.toThrow('Folder settings changed. Send your message again.');
  expect(rebuildCalls).toBe(1);
  expect(lastRun.timeline, 'one attempt, no engine').toEqual(['drop:before-seed']);
});
it('authority-unavailable-reason (W-T07, M-T30): a failed authority lookup is withheld with that reason, never as a saved no', async () => {
  const result = await run({ cause: 'missing-proof' });
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.activity.filter(row => row.kind === 'configuration-withheld').map(({ observation, reason }) => ({ observation, reason })))
    .toEqual([{ observation: 'configuration-withheld', reason: 'authority-unavailable' }]);
});
it('automatic-unpicked-trust-never-persists (W-T01)', async () => {
  const result = await run({ cause: 'unpicked-request' });
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
});
it('saved-decline-withholds-configuration (W-T02)', async () => {
  const result = await run({ cause: 'decline', routed: true });
  expect(result.seedGateTrace).toEqual({ seed: 'suppressed', preset: 'withheld' });
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
});
it.each(['guest', 'other-human', 'webhook', 'routine-webhook', 'delegation', 'unproven'])(
  'ineligible-origin-gets-no-configuration (W-T04 %s, noLimits=true)', async cause => {
    const result = await run({ cause });
    expect(result.replies).toEqual([{ outcome: 'reject' }]);
    expect(result.wire.argv).not.toContain('--trust');
    expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
  });
it.each(['configOnly', 'none'])('scope-other-than-config-and-commands-never-process-trusts (W-T04 scope %s, picked owner at No limits)', async askedScope => {
  const result = await run({ askedScope });
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.activity.filter(row => row.kind === 'configuration-withheld').map(row => row.reason)).toEqual(['unsupported-scope']);
  expect(result.wire.argv).not.toContain('--trust');
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
});
it('picked-source-never-answers-a-different-request-key (W-T01 source says picked)', async () => {
  const result = await run({ cause: 'unpicked-request', sourced: true });
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
});
it('generation1-saved-trust-at-no-limits-passes-no-trust-flag (W-T05)', async () => {
  const result = await run({ cause: 'saved-trust', version: '1.0.34', scoped: false });
  expect(result.wire.argv).not.toContain('--trust');
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
});
it('generation1-no-automatic-trust-flag (W-T05)', async () => {
  const result = await run({ version: '1.0.34', scoped: false });
  expect(result.wire.argv).not.toContain('--trust');
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
});
/** W-T06 (1.0.29): the first message runs at No limits in a picked folder, so its engine takes an automatic "trust" for its life. The next
 * message is sent as `next` changes it; the result says which engine ran each prompt and why an engine was closed in between. */
async function twoMessages(next: (input: SendTurnInput) => SendTurnInput, first: Parameters<typeof run>[0] = {}, ok = true) {
  // the shipped switches and the shipped engine's prompt scope: without either no engine is kept at all
  process.env.MURAGE_ACP_POOL = '1'; setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
  const result = await run({ model: 'fake-acp-model', kept: true, ...first });
  const wireRows = () => readFileSync(join(root, 'rpc.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; pid: number });
  const turn = next({ ...result.input, folderTrust: { ...result.input.folderTrust! }, resumeCursor: 'fake-acp-session' });
  const { turnId } = await instance!.adapter.sendTurn(turn);
  expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === turnId)).toMatchObject({ ok });
  const rows = readFileSync(join(NATIVE_DIR, 'trust-fixture-thread.ndjson'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).msg);
  return { ...result, prompts: wireRows().filter(row => row.method === 'session/prompt').map(row => row.pid),
    pool: rows.map(msg => msg?.acpPool === 'close' || msg?.acpPool === 'unfit' ? `${msg.acpPool}:${msg.reason}` : msg?.acpPool).filter(word => word && word !== 'folder-config-seed') };
}
it.each(['asks', 'saved-asks', 'full-unpicked'])('below No limits (%s) the next message keeps the engine while nothing that decided the answer changed (W-T06)', async cause => {
  const result = await twoMessages(input => input, { cause });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).toBe(result.prompts[0]);
});
it('picked-owner-process-trust-before-first-prompt (W-T06 control, real provenance): the next message keeps the engine while nothing that decided the answer changed', async () => {
  const result = await twoMessages(input => input);
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).toBe(result.prompts[0]);
  expect(result.replies, 'one answer, given once').toEqual([{ outcome: 'trust', scope: 'configAndCommands', duration: 'process' }]);
  expect(result.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
  // the engine still runs on the home it was started on; the second message's own, never used, is gone; the last one goes with the engine
  const started = result.wire.env.FUIGO_HOME as string, homes = () => readdirSync(dirname(started)).filter(name => name.split('-')[0] === basename(started).split('-')[0]);
  expect(homes()).toEqual([basename(started)]);
  await instance!.dispose(); instance = undefined;
  expect(homes()).toEqual([]);
});
it.each(['unreadable', 'missing-proof', 'actor-filtered-level'])('an answer given while what it rests on could not be read, or not for the owner, never keeps its engine (W-T06: %s)', async cause => {
  const result = await twoMessages(input => input, { cause });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('a settings file edited in a folder with a saved Trust starts a fresh engine (W-T06)', async () => {
  const result = await twoMessages(input => { writeFileSync(join(cwd, 'AGENTS.md'), 'EDITED_CONFIGURATION_MARKER'); return input; }, { cause: 'saved-asks' });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('the owner\'s own hooks changed between messages at No limits start a fresh engine (W-T06)', async () => {
  const hooks = join(home, '.fuigo/hooks'); mkdirSync(hooks); writeFileSync(join(hooks, 'own.json'), '{}');
  const result = await twoMessages(input => { writeFileSync(join(hooks, 'own.json'), '{"edited":true}'); return input; });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('the owner\'s own engine settings changed between messages start a fresh engine (W-T06)', async () => {
  const result = await twoMessages(input => { writeFileSync(join(home, '.fuigo/config.toml'), '[model."another-model"]\nmodel = "another-model"\n'); return input; });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it.each<[string, (input: SendTurnInput) => SendTurnInput]>([
  ['a lower level', input => ({ ...input, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), level: 'auto' }) as never })],
  ['somebody other than the owner', input => ({ ...input, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), owner: false }) as never })],
  ['an owner who is not there in person', input => ({ ...input, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), ownerDirect: false }) as never })],
])('in the bot\'s own folder a live authority that now names %s starts a fresh engine (W-T06)', async (_what, next) => {
  const result = await twoMessages(next, { cause: 'full-unpicked' });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('an engine answered again after the saved choices moved still counts by its first answer (W-T06)', async () => {
  const result = await twoMessages(input => input, { cause: 'full-unpicked', movesAtPrompt: true });
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('an engine started without a wipe guard never serves a message that has one (W-T06)', async () => {
  const guarded = wipeGuard.wipeGuardTurnEnvironment;
  vi.spyOn(wipeGuard, 'wipeGuardTurnEnvironment').mockImplementationOnce(async options => options.env).mockImplementation(guarded);
  const result = await twoMessages(input => input);
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
it('a wipe guard that cannot be put where the kept engine looks starts a fresh engine (W-T06)', async () => {
  let file = '';
  const guarded = wipeGuard.wipeGuardTurnEnvironment;
  vi.spyOn(wipeGuard, 'wipeGuardTurnEnvironment').mockImplementation(async options => { const env = await guarded(options); file ||= env.MURAGE_WIPE_GUARD ?? ''; return env; });
  const result = await twoMessages(input => {
    expect(file).not.toBe('');
    renameSync(dirname(file), `${dirname(file)}-moved`); mkdirSync(dirname(file), { mode: 0o700 }); writeFileSync(file, '{}'); // somebody else's folder and file
    return input;
  });
  expect(result.pool.join(' ')).not.toContain('reuse');
  expect(result.prompts).toHaveLength(2);
  expect(result.prompts[1]).not.toBe(result.prompts[0]);
});
it('the kept engine\'s wipe guard goes with the engine (W-T06)', async () => {
  const files: string[] = [], guarded = wipeGuard.wipeGuardTurnEnvironment;
  vi.spyOn(wipeGuard, 'wipeGuardTurnEnvironment').mockImplementation(async options => { const env = await guarded(options); files.push(env.MURAGE_WIPE_GUARD ?? ''); return env; });
  const result = await twoMessages(input => input);
  expect(result.prompts[1]).toBe(result.prompts[0]);
  expect(files.map(file => existsSync(file)), 'the first message\'s file stands for the engine, the second\'s own is gone').toEqual([true, false]);
  await instance!.dispose(); instance = undefined;
  await expect.poll(() => existsSync(dirname(files[0]!))).toBe(false);
});
const withGate = (input: SendTurnInput, gate: Partial<FolderTrustTurnInput>): SendTurnInput => ({ ...input, folderTrust: { ...input.folderTrust!, ...gate } });
const sourceOf = (input: SendTurnInput) => input.folderTrust!.sourceNow!();
it.each<[string, (input: SendTurnInput) => SendTurnInput]>([
  ['the access level was lowered', input => ({ ...input, noLimits: undefined, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), level: 'ask' }) as never })],
  ['only the live authority says a lower level', input => ({ ...input, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), level: 'full' }) as never })],
  ['the authority cannot be read', input => ({ ...input, folderTrustAuthorityNow: () => null })],
  ['trust was withdrawn', input => withGate(input, { noCardPickKeys: [], decision: 'reject', fromRecord: true, rejects: [{ key: cwd, folder: cwd }] })],
  ['only the live source says trust was withdrawn', input => withGate(input, { sourceNow: () => ({ ...sourceOf(input), declined: true }) })],
  ['the saved choices moved', input => withGate(input, { sourceNow: () => ({ ...sourceOf(input), revision: 'another-source-revision' }) })],
  ['the saved choices cannot be read', input => withGate(input, { sourceNow: () => ({ ...sourceOf(input), readable: false }) })],
  ['the folder was forgotten', input => withGate({ ...input, noLimits: undefined, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), level: 'ask' }) as never }, { noCardPickKeys: [], forgotten: true, forgottenNow: () => true })],
  ['a settings file of the folder was edited', input => { writeFileSync(join(cwd, 'AGENTS.md'), 'EDITED_CONFIGURATION_MARKER'); return input; }],
  ['a settings file was added to the folder', input => { writeFileSync(join(cwd, 'CLAUDE.md'), 'ADDED_CONFIGURATION_MARKER'); return withGate(input, { sources: ['AGENTS.md', 'CLAUDE.md'] }); }],
  ['the next message is a guest\'s', input => ({ ...input, warmIdentity: { botId: 'b', audience: 'non-owner' }, folderTrustAuthorityNow: () => ({ ...folderTrustAuthorityOf(input), owner: false }) as never })],
  ['the next message runs as another bot', input => ({ ...input, warmIdentity: { botId: 'another-bot', audience: 'owner' } })],
])('an engine that took an automatic answer never serves the next message when %s (W-T06)', async (_what, next) => {
  const result = await twoMessages(next);
  expect(result.prompts).toHaveLength(2);
  expect(result.pool, 'nothing of this message reached the earlier engine').not.toContain('reuse');
  expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
});
describe('a change that lands after the kept engine was taken, before its prompt (W-T06)', () => {
  /** The saved choices move once the pool has handed the kept engine to this message (its own record of that, written at once). */
  const movesAfterAdoption = (input: SendTurnInput) => {
    const live = input.folderTrust!.sourceNow!, taken = () => readFileSync(join(NATIVE_DIR, 'trust-fixture-thread.ndjson'), 'utf8').includes('"acpPool":"reuse"');
    return withGate(input, { sourceNow: () => ({ ...live(), ...(taken() ? { revision: 'another-source-revision' } : {}) }) });
  };
  it('at Full access in the bot\'s own folder the message starts a fresh engine', async () => {
    const result = await twoMessages(movesAfterAdoption, { cause: 'full-unpicked' });
    expect(result.pool, 'the kept engine was taken first').toContain('reuse');
    expect(result.pool).toContain('folder_trust_changed');
    expect(result.prompts).toHaveLength(2);
    expect(result.prompts[1]).not.toBe(result.prompts[0]);
  });
  /** A settings file is edited once the kept engine was handed to this message: the next look at the files is the one before the prompt. */
  const editsAfterAdoption = () => {
    const look = stamps.folderTrustFileStamp;
    vi.spyOn(stamps, 'folderTrustFileStamp').mockImplementation(async (...args) => {
      const native = join(NATIVE_DIR, 'trust-fixture-thread.ndjson');
      if (existsSync(native) && readFileSync(native, 'utf8').includes('"acpPool":"reuse"')) writeFileSync(join(cwd, 'AGENTS.md'), 'EDITED_CONFIGURATION_MARKER');
      return look(...args);
    });
  };
  it.each(['picked', 'saved-asks'])('a settings file edited then (%s) starts a fresh engine', async cause => {
    editsAfterAdoption();
    const result = await twoMessages(input => input, { cause });
    expect(result.pool, 'the kept engine was taken first').toContain('reuse');
    expect(result.prompts).toHaveLength(2);
    expect(result.prompts[1], result.pool.join(' ')).not.toBe(result.prompts[0]);
  });
  it.skipIf(process.platform === 'win32')('the fresh engine keeps its private home when the earlier engine closes after the message', async () => {
    editsAfterAdoption();
    const kill = procs.killCliTree;
    const retired: { release?: () => void; home?: string } = {};
    try {
      const result = await twoMessages(input => {
        retired.home = JSON.parse(readFileSync(dump, 'utf8')).env.FUIGO_HOME;
        vi.spyOn(procs, 'killCliTree').mockImplementationOnce((child, observer) => {
          retired.release = () => kill(child, observer);
        });
        return input;
      });
      expect(result.prompts).toHaveLength(2);
      expect(result.prompts[1]).not.toBe(result.prompts[0]);
      expect(result.pool.at(-1), 'the fresh engine is kept for the next message').toBe('park');
      expect(retired.release, 'the earlier engine is still closing when the message ends').toBeTypeOf('function');
      expect(retired.home && existsSync(retired.home)).toBe(true);
    } finally { retired.release?.(); }
    await expect.poll(() => existsSync(retired.home!), { timeout: 8_000 }).toBe(false);
    const started = JSON.parse(readFileSync(dump, 'utf8')).env.FUIGO_HOME as string;
    expect(started).not.toBe(retired.home);
    expect(existsSync(started)).toBe(true);
    await instance!.dispose(); instance = undefined;
    await expect.poll(() => existsSync(started)).toBe(false);
  });
  it.each(['picked', 'asks'])('in a folder the owner picked (%s) the message is refused before its prompt, as on a first engine', async cause => {
    const result = await twoMessages(movesAfterAdoption, { cause }, false);
    expect(result.pool, 'the kept engine was taken first').toContain('reuse');
    expect(result.prompts, 'only the first message was ever sent to an engine').toHaveLength(1);
  });
});
// W-T18, driver half: a configuration reject leaves the command path untouched. The driver hands every
// engine ask to the owner decision layer (which alone decides wipe-only at No limits), and the answer reaches the engine.
it.each(['rm -rf ~', 'echo fixture-command'])('wipe-still-cards-under-owner-no-limits-after-reject (W-T18 driver half: %s)', async command => {
  const result = await run({ cause: 'decline', command });
  expect(result.replies, 'the folder configuration stays withheld').toEqual([{ outcome: 'reject' }]);
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
  expect(result.commandCards, 'the ask reaches the decision layer once, unchanged').toEqual([expect.stringContaining(`"title":${JSON.stringify(command)}`)]);
  expect(result.commandReplies, 'the decision reaches the engine').toEqual([expect.objectContaining({ optionId: 'reject-once' })]);
});
it.each(['decline', 'actor-filtered-level'])('rejected-route-never-reuses-granted-home (W-T19 %s)', async cause => {
  const result = await run({ cause, ownGrant: true });
  expect(result.wire.env.FUIGO_HOME, 'the rejected route runs in a private home, not an unset one that falls back to the granted home').toEqual(expect.any(String));
  expect(result.wire.env.FUIGO_HOME).not.toBe(join(home, '.fuigo'));
  expect(result.replies).toEqual([{ outcome: 'reject' }]);
  expect(result.text).not.toContain('AUTHORIZED_CONFIGURATION_MARKER');
});

// C01 (ledger C01, MAIN-RULING :20903 (A), :22591): a Fuigo bot's automatic turn on a normal Windows account. The private
// home holds no link to the owner's login; the engine reads the owner's own auth.json through FUIGO_AUTH_PATH. The fake
// engine reads its login as Fuigo 1.0.50 does (FAKE_ACP_FUIGO_LOGIN): no readable login = session/new refused.
describe('C01 Fuigo login without the symlink privilege (real driver sendTurn)', () => {
  // The customer's failure is the turn refusing to start (no symlink privilege): it is asserted, never left as a throw.
  const started = async (options: Parameters<typeof run>[0]) => {
    const outcome = await run(options).then(result => ({ result, refused: undefined }), (error: Error) => ({ result: undefined, refused: `${error.name}: ${error.message} @ ${error.stack?.match(/[\w./\\-]+\.test\.ts:\d+/)?.[0] ?? 'no test frame'}` }));
    expect(outcome.refused, 'the Fuigo turn starts on an account that may not make symlinks').toBeUndefined();
    return outcome.result!;
  };
  it.each(['no-symlink', 'symlink'] as const)('W-C01 %s: the turn answers on the owner login, nothing of it is in the private home', async (login) => {
    const owner = realpathSync(join(home, '.fuigo/auth.json'));
    const result = await started({ login });
    expect(result.wire.login, 'the engine read the owner login by path, and its home holds no auth entry').toEqual({ from: 'path', file: owner, readable: true, homeEntries: [], fileLinks: [] });
    expect(result.wire.env.FUIGO_HOME).not.toBe(join(home, '.fuigo'));
    expect(result.text).toContain('AUTHORIZED_CONFIGURATION_MARKER');
    expect(readFileSync(owner, 'utf8'), "the owner's auth.json is unchanged").toBe('{}');
  });
  it('W-C01 not-no-limits: a turn below No limits (no scoped home) also reads the owner login by path', async () => {
    const owner = realpathSync(join(home, '.fuigo/auth.json'));
    const result = await started({ login: 'no-symlink', cause: 'actor-filtered-level' });
    expect(result.wire.login, 'the private launch home names the owner login itself').toEqual({ from: 'path', file: owner, readable: true, homeEntries: [], fileLinks: [] });
  });
  it('W-C01 owner-named: an owner who already names a login file keeps it', async () => {
    const named = join(root, 'owner-named-auth.json');
    writeFileSync(named, '{}');
    const result = await started({ login: 'no-symlink', ownerAuthPath: named });
    expect(result.wire.login.file, 'the owner FUIGO_AUTH_PATH is not replaced').toBe(named);
    expect(result.wire.login.homeEntries).toEqual([]);
  });
  // MAIN-RULING C01 FIX (1): no owner FILE is linked into a No limits turn home either (SITES.md S2: every shared state name).
  it.each(['sessions', 'skills', 'hooks', 'agents', 'logs'])('W-C01 owner-file %s: an owner file at a shared state name is never linked into the turn home', async (name) => {
    for (const file of ['active_sessions.json', 'active_sessions.json.lock', 'AGENTS.md']) writeFileSync(join(home, '.fuigo', file), `owner-${file}`);
    writeFileSync(join(home, '.fuigo', name), `owner-${name}`);
    const result = await started({ login: 'no-symlink' });
    expect(result.wire.login.fileLinks, 'the engine home holds no link to an owner file').toEqual([]);
    expect(readFileSync(join(home, '.fuigo', name), 'utf8')).toBe(`owner-${name}`);
  });
  // MAIN-RULING C01 FIX: a token refresh during a bot turn lands in the owner's one file, never in a copy in the turn home.
  it('W-C01 refresh: a login refreshed during the turn is the owner auth.json itself', async () => {
    const owner = realpathSync(join(home, '.fuigo/auth.json'));
    const refreshed = JSON.stringify({ token: 'fixture-refreshed-token' });
    const result = await started({ login: 'symlink', refresh: refreshed });
    expect(readFileSync(owner, 'utf8'), "the refreshed login is in the owner's auth.json").toBe(refreshed);
    expect(result.wire.login.homeEntries, 'no login copy was left in the turn home').toEqual([]);
  });
});

// 1.0.27: the picker reads the owner's Fuigo home, so a turn in a private home must reach the same models.
describe("the owner's own models in a private launch home (real driver sendTurn)", () => {
  const OWNER_CONFIG = `[session]
title_policy = "engine"
[model.mine]
model = "wire-mine"
model_provider = "gw"
[model_providers.gw]
base_url = "http://127.0.0.1:49999/v1"
env_key = "FIXTURE_GATEWAY"
[auth_provider.corp]
command = "fixture-signin"
[permission]
allow = ["Bash(*)"]
[folder_trust]
enabled = false
[hooks]
marker = "fixture-hook"
[mcp_servers.fixture]
command = "fixture-server"
`;
  const owner = () => join(home, '.fuigo');
  it.each([['No limits', 'picked'], ['a level below No limits', 'actor-filtered-level']])('%s: the key model lists are the owner folder itself, and a list renewed in the turn lands there', async (_level, cause) => {
    mkdirSync(join(owner(), 'provider-keys')); writeFileSync(join(owner(), 'provider-keys/models-openai.json'), 'old');
    const result = await run({ models: true, cause });
    expect(result.wire.env.FUIGO_HOME).not.toBe(owner());
    expect(result.keyLists, 'the turn home reaches the owner folder in place').toBe(realpathSync(join(owner(), 'provider-keys')));
    expect(readFileSync(join(owner(), 'provider-keys/models-openai.json'), 'utf8'), 'the owner folder survives the end of the turn with the renewed list').toBe('renewed');
  });
  it.each([['No limits', 'picked'], ['a level below No limits', 'actor-filtered-level']])('%s: a missing key folder is not made in the owner home', async (_level, cause) => {
    const result = await run({ models: true, cause });
    expect(result.keyLists).toBeNull();
    expect(readdirSync(owner())).not.toContain('provider-keys');
    expect(readdirSync(owner())).not.toContain('subscriptions');
  });
  it("a level below No limits: the owner's model and provider tables are there, permission, trust, hooks and MCP servers are not", async () => {
    writeFileSync(join(owner(), 'config.toml'), OWNER_CONFIG);
    const { selectedConfig } = await run({ models: true, cause: 'actor-filtered-level' });
    for (const kept of ['[model.mine]', 'model = "wire-mine"', '[model_providers.gw]', 'env_key = "FIXTURE_GATEWAY"', '[auth_provider.corp]']) expect(selectedConfig).toContain(kept);
    for (const left of ['permission', 'folder_trust', 'hooks', 'mcp_servers', 'fixture-server', '"engine"']) expect(selectedConfig).not.toContain(left);
    expect(String(selectedConfig).match(/\[session\]/g)).toHaveLength(1);
    expect(selectedConfig).toContain('title_policy = "host"');
    expect(readFileSync(join(owner(), 'config.toml'), 'utf8'), 'the owner file is only read').toBe(OWNER_CONFIG);
  });
  it.each([['No limits', 'picked', 'chatgpt/fixture', 'ChatGPT'], ['No limits', 'picked', 'xai/fixture', 'xAI'], ['a forgotten folder', 'forgotten', 'chatgpt/fixture', 'ChatGPT']])('%s (%s), %s: refused at once with the sign-in named, no engine is started', async (_level, cause, model, name) => {
    await expect(run({ model, cause })).rejects.toThrow(`Fuigo's own ${name} sign-in doesn't work here yet.`);
    expect(existsSync(dump) ? readFileSync(dump, 'utf8') : '', 'no engine was started for a turn').not.toContain('"stdio"');
  });
});
