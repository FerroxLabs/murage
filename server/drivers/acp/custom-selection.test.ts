import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAcpDriver } from './core.ts';
import { CustomAcpDriver, customAcpSupport } from './custom.ts';
import { recordEvents } from '../../testing/events.ts';
import { removeTempDir } from '../../testing/cleanup.ts';
it('pins each bots native model and thinking before prompting an isolated CLI', async () => {
  const home = mkdtempSync(join(tmpdir(), 'murage-custom-selection-'));
  const instance = await CustomAcpDriver.create({ instanceId: 'custom-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CUSTOM_ACP_DIRECTORY: home },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}`, fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.refreshModels?.();
    expect(instance.models.options.find(m => m.id === 'glm-5.3-flash')?.variants?.map(v => v.id)).toEqual(['medium', 'high']);
    for (const [threadId, model, variant] of [['one', 'glm-5.3', 'max'], ['two', 'glm-5.3-flash', 'high']]) {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: 'ACP_PICKER_CHECK', model, variant });
      await recorder.until(e => e.type === 'turn.completed' && e.turnId === turnId);
    }
    const prompts = readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s)).filter(r => r.method === 'session/prompt');
    expect(prompts.map(r => [r.model, r.variant])).toEqual([['glm-5.3', 'max'], ['glm-5.3-flash', 'high']]);
    expect(recorder.events.filter(e => e.type === 'runtime.error')).toEqual([]);
  } finally { recorder.stop(); await instance.dispose(); removeTempDir(home); }
});

it('processes a load response and thinking update in one stdout write', async () => {
  const home = mkdtempSync(join(tmpdir(), 'murage-custom-load-'));
  const instance = await CustomAcpDriver.create({ instanceId: 'load-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CUSTOM_ACP_DIRECTORY: home, FAKE_CUSTOM_LOAD_UPDATE: '1' },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}`, fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'load-thread', text: 'ACP_PICKER_FIRST', model: 'glm-5.3', variant: 'low' });
    expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === first.turnId), JSON.stringify(recorder.events.filter(e => e.type === 'runtime.error'))).toMatchObject({ ok: true });
    const rows = () => readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const cursor = rows().find(r => r.method === 'session/prompt').sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'load-thread', resumeCursor: cursor, text: 'ACP_PICKER_SECOND', model: 'glm-5.3', variant: 'low' });
    expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(rows().filter(r => r.method === 'session/load')).toHaveLength(1);
    expect(rows().filter(r => r.method === 'session/prompt').map(r => r.variant)).toEqual(['low', 'low']);
    expect(rows().some(r => r.method === 'session/set_config_option' && r.configId === 'thinking' && r.value === 'low')).toBe(true);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(home); }
});

it.each([false, true])('an Engine decides turn after a chosen level opens one fresh session at the engine default, including after restart (unknown default: %s)', async unknown => {
  const home = mkdtempSync(join(tmpdir(), 'murage-custom-default-'));
  const create = () => CustomAcpDriver.create({ instanceId: 'default-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CUSTOM_ACP_DIRECTORY: home, ...(unknown ? { FAKE_CUSTOM_NO_DEFAULT: '1' } : {}) },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}`, fullAuto: false } });
  let instance = await create();
  let recorder = recordEvents(instance.adapter);
  let cursor: string | undefined;
  const rows = () => readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const send = async (variant?: string) => {
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'default-thread', resumeCursor: cursor, text: 'ACP_PICKER_DEFAULT', model: 'glm-5.3', variant });
    expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === turnId)).toMatchObject({ ok: true });
    cursor = rows().filter(r => r.method === 'session/prompt').at(-1).sessionId;
  };
  try {
    await send('max');
    await send();
    await send('max');
    recorder.stop(); await instance.dispose();
    instance = await create(); recorder = recordEvents(instance.adapter);
    await send();
    expect(rows().filter(r => r.method === 'session/prompt').map(r => r.variant)).toEqual(['max', 'low', 'max', 'low']);
    expect(rows().filter(r => r.method === 'session/load')).toHaveLength(3);
    const ids = rows().filter(r => r.method === 'session/prompt').map(r => r.sessionId);
    // ACP-EFFORT r9 U2: Murage never sends a default to a touched session; each Engine decides turn after a choice opens one fresh session
    expect(new Set(ids).size).toBe(3);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(home); }
});

it('binds the fallback owner before a notification in the same stdout write', async () => {
  const home = mkdtempSync(join(tmpdir(), 'murage-custom-fallback-owner-'));
  const instance = await CustomAcpDriver.create({ instanceId: 'fallback-owner-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CUSTOM_ACP_DIRECTORY: home, FAKE_CUSTOM_NO_DEFAULT: '1', FAKE_CUSTOM_NEW_UPDATE: '1' },
    config: { cli: JSON.stringify(process.execPath) + ' --experimental-strip-types ' + JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts')), fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'fallback-owner-thread', text: 'ACP_PICKER_FIRST', model: 'glm-5.3', variant: 'max' });
    expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === first.turnId), JSON.stringify(recorder.events.filter(e => e.type === 'runtime.error'))).toMatchObject({ ok: true });
    const rows = () => readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const cursor = rows().find(r => r.method === 'session/prompt').sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'fallback-owner-thread', resumeCursor: cursor, text: 'ACP_PICKER_SECOND', model: 'glm-5.3' });
    expect(await recorder.until(e => e.type === 'turn.completed' && e.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(rows().filter(r => r.method === 'session/new')).toHaveLength(2);
    expect(JSON.stringify(recorder.events.filter(e => 'turnId' in e && e.turnId === second.turnId))).toContain('ACP_FALLBACK_ONE_WRITE');
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(home); }
});


it.each(["direct", "room"] as const)('a late thinking update before the final fence runs the %s turn on a fresh session at the default, then checks the submission boundary (ACP-EFFORT X10)', async surface => {
  // was: the turn failed with "changed thinking before the prompt". r9 W5 / design G3 forbid that throw: a level that moved after its
  // confirmation falls back to a fresh session with one line, and beforeSubmit is still called once, after the fence.
  const home = mkdtempSync(join(tmpdir(), 'murage-custom-submit-'));
  const beforeSubmit = vi.fn();
  let changeThinking = surface === "direct";
  const driver = createAcpDriver({
    driverKind: 'customAcp', displayName: 'Boundary fixture', nativeSource: 'fixture.acp',
    defaultCli: '', models: { default: 'glm-5.3', options: [{ id: 'glm-5.3', label: 'Fixture' }] },
    modelVariants: true, selectModel: { configId: 'model' }, spawnArgs: () => [],
    isAuthenticated: () => true, pickAuthMethod: () => null, authFailure: 'continue', loginNote: 'Fixture',
    configureSession: async ({ request, sessionId }) => {
      if (changeThinking) await request('fixture/change_thinking', { sessionId, value: 'max' });
    }, fluxReach: () => "elsewhere" as const
  });
  const instance = await driver.create({ instanceId: 'submit-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CUSTOM_ACP_DIRECTORY: home },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}`, fullAuto: false } });
  const events = recordEvents(instance.adapter);
  try {
    const rows = () => readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const prompts = () => rows().filter(r => r.method === 'session/prompt');
    const input = { cwd: fixtureBotFolder(), threadId: 'submit-boundary', text: 'ACP_PICKER_SUBMIT', model: 'glm-5.3', variant: 'low' };
    const earlier = 'Earlier room exchange';
    const room = { roomMember: true as const, text: `${earlier}\n${input.text}`, roomResumeText: input.text };
    let resumeCursor: string | undefined;
    if (surface === "room") {
      for (const extra of [{}, room]) {
        const sent = await instance.adapter.sendTurn({ ...input, ...extra, resumeCursor });
        expect(await events.until(e => e.type === 'turn.completed' && e.turnId === sent.turnId)).toMatchObject({ ok: true });
        resumeCursor = prompts().at(-1).sessionId;
      }
      expect(prompts().at(-1).promptText).not.toContain(earlier);
      changeThinking = true;
    }
    const { turnId } = await instance.adapter.sendTurn({ ...input, ...(surface === "room" ? room : {}), resumeCursor, beforeSubmit });
    const ended = await events.until(e => e.type === 'turn.completed' && e.turnId === turnId);
    expect(ended).toMatchObject({ ok: true });
    expect(beforeSubmit).toHaveBeenCalledTimes(1);
    expect(rows().filter(r => r.method === 'session/new')).toHaveLength(2);
    expect(prompts()).toHaveLength(surface === "room" ? 3 : 1);
    if (surface === "room") {
      expect(prompts().at(-1).sessionId).not.toBe(resumeCursor);
      expect(prompts().at(-1).promptText).toContain(earlier);
    }
    expect(JSON.stringify(events.events)).toContain('could not confirm effort low');
  } finally { events.stop(); await instance.dispose(); await removeTempDir(home); }
});

// These scripted CLIs have no model host; the separate reach suite tests an unknown custom host.
let restoreFixtureHost: (() => void) | undefined;
beforeEach(() => { const spy = vi.spyOn(customAcpSupport, "fluxReach").mockReturnValue("elsewhere"); restoreFixtureHost = () => spy.mockRestore(); });
afterEach(() => restoreFixtureHost?.());
