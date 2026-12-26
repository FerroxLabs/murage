// control: retain the isolated turn and mount admission used by server dispatch.
import { fileURLToPath } from "node:url";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CopilotAgentDriver, copilotSupport } from './copilot.ts';
import { recordEvents } from '../../testing/events.ts';
import { removeTempDir } from '../../testing/cleanup.ts';
it('omits client MCP servers on new and load in unpooled Copilot launches', async () => {
  const home = mkdtempSync(join(tmpdir(), 'copilot-launch-contract-'));
  const receipt = join(home, 'receipt.jsonl'), mountReceipt = join(home, 'mount-receipt.jsonl');
  const instance = await CopilotAgentDriver.create({ instanceId: 'copilot-fixture', displayName: 'Copilot fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, COPILOT_HOME: home, COPILOT_FIXTURE_RECEIPT: receipt, COPILOT_FIXTURE_MOUNT_RECEIPT: mountReceipt },
    config: { cli: `${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('server/testing/fake-copilot-launcher.mjs'))}`, fullAuto: false } });
  bindFixtureAdapter(instance.adapter);
  const events = recordEvents(instance.adapter);
  try {
    for (const revision of ['first', 'refreshed']) {
      rmSync(mountReceipt, { force: true }); // each turn starts its own server
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: 'same-thread', resumeCursor: revision === 'first' ? undefined : 'fixture-session', text: 'synthetic', model: 'auto',
        integrations: { agents: { command: 'node', args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), 'unused-fixture-proxy'], env: { FIXTURE_REVISION: revision, FIXTURE_REVISION_RECEIPT: mountReceipt } } } });
      const ended = await events.until(e => e.type === 'turn.completed' && e.turnId === turnId);
      const errors = events.events.filter(e => e.type === 'runtime.error' && e.turnId === turnId);
      expect(ended, JSON.stringify(errors)).toMatchObject({ ok: true });
      expect(await instance.adapter.awaitTurnTeardown!('same-thread', turnId)).toMatchObject({ closeConfirmed: true });
    }
    const rows = readFileSync(receipt, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    expect(rows.map(r => r.names)).toEqual([['agents'], ['agents']]);
    expect(rows.map(r => r.sessionMethod)).toEqual(['session/new', 'session/load']);
    expect(rows.map(r => r.sessionId)).toEqual(['fixture-session', 'fixture-session']);
    expect(rows.map(r => r.marker)).toEqual(['first', 'refreshed']);
    expect(rows[0].pid).not.toBe(rows[1].pid);
  } finally { events.stop(); await instance.dispose(); await removeTempDir(home); }
});

it('a Stop pressed before Copilot has started ends the turn, starts nothing and leaves no launch file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'copilot-early-stop-')), launchFiles = join(home, 'tmp'), receipt = join(home, 'receipt.jsonl'), started = join(home, 'started.jsonl');
  mkdirSync(launchFiles); vi.stubEnv('TMPDIR', launchFiles); vi.stubEnv('TEMP', launchFiles); vi.stubEnv('TMP', launchFiles);
  const instance = await CopilotAgentDriver.create({ instanceId: 'copilot-early-stop', displayName: 'Copilot fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, COPILOT_HOME: home, COPILOT_FIXTURE_RECEIPT: receipt, COPILOT_FIXTURE_CONNECT: started },
    config: { cli: `${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('server/testing/fake-copilot-launcher.mjs'))}`, fullAuto: false } });
  bindFixtureAdapter(instance.adapter);
  const events = recordEvents(instance.adapter);
  try {
    const turn = { cwd: fixtureBotFolder(), text: 'synthetic', model: 'auto', integrations: { agents: { command: 'node', args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} } } };
    const { turnId } = await instance.adapter.sendTurn({ ...turn, threadId: 'stopped-thread' });
    await instance.adapter.interruptTurn('stopped-thread', turnId);
    expect(await events.until(e => e.type === 'turn.completed' && e.turnId === turnId)).toMatchObject({ stopReason: 'cancelled' });
    // a full turn after it gives a late start of the stopped one every chance to show
    const next = await instance.adapter.sendTurn({ ...turn, threadId: 'next-thread' });
    expect(await events.until(e => e.type === 'turn.completed' && e.turnId === next.turnId)).toMatchObject({ ok: true });
    expect(await instance.adapter.awaitTurnTeardown!('next-thread', next.turnId)).toMatchObject({ closeConfirmed: true });
    expect(readFileSync(started, 'utf8').trim().split('\n')).toHaveLength(1);
    const own = readdirSync(launchFiles).filter(name => name.startsWith('murage-copilot-mcp-'));
    expect(own).toHaveLength(1);
    expect(readdirSync(join(launchFiles, own[0]!))).toEqual(['owner.json']);
  } finally { events.stop(); await instance.dispose(); vi.unstubAllEnvs(); await removeTempDir(home); }
});

it('fingerprints scoped launch credentials independently of unpooled Copilot processes', async () => {
  const { acpMcpSpawnFingerprint } = await import('./core.ts');
  expect(copilotSupport.pooledSessions).not.toBe(true);
  const servers = (value: string) => [{ name: 'computer', command: 'node', args: ['proxy'], env: [{ name: 'TOKEN', value }] }];
  const first = acpMcpSpawnFingerprint(copilotSupport, servers('first'));
  expect(first).toHaveLength(1);
  expect(first).toEqual(acpMcpSpawnFingerprint(copilotSupport, servers('first')));
  expect(first).not.toEqual(acpMcpSpawnFingerprint(copilotSupport, servers('refreshed')));
  expect(first.join('')).not.toContain('first');
});
