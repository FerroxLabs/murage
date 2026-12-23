import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { PiDriver } from './pi.ts';
import { ensureDirs } from '../config.ts';
import { installNativeReleaseReader } from '../decision/provider-release.ts';
import { fixtureBotFolder } from '../testing/bot-folder-fixture.ts';
import { recordEvents } from '../testing/events.ts';
import { removeTempDir } from '../testing/cleanup.ts';
it('R7 Pi keeps the next tool on the live approval path after a level switch', async () => {
 ensureDirs(); const scratch = mkdtempSync(join(tmpdir(), 'pi-posture-'));
 const cli = fileURLToPath(new URL('../testing/fake-pi-cli.ts', import.meta.url)); chmodSync(cli, 0o755);
 const instance = await PiDriver.create({ instanceId: 'posture', displayName: 'Posture', enabled: true, environment: { FAKE_PI_MODE: 'gate', FAKE_PI_GATE_TWICE: '1', FAKE_PI_GATE_CALL: JSON.stringify({ tool: 'bash', input: { command: 'echo fixture' } }) }, config: { cli, fullAuto: false } });
 const recorder = recordEvents(instance.adapter); let ask = true;
 const pending = new Set<string>();
 installNativeReleaseReader(identity => identity.threadId === 'pi-switch' && identity.providerInstanceId === 'posture' && pending.delete(identity.requestId));
 try {
  await instance.adapter.sendTurn({ threadId: 'pi-switch', cwd: fixtureBotFolder(), text: 'fixture', askLevel: true, routeAsks: true,
   permissionNow: () => ask ? { askLevel: true, routeAsks: true } : { noLimits: true, stopLine: true } });
  const first = await recorder.until(e => e.type === 'request.opened');
  ask = false;
  await instance.adapter.respondToRequest('pi-switch', String(first.requestId), { behavior: 'deny' });
  const next = await recorder.until(e => e.type === 'request.opened' && e.requestId !== first.requestId);
  pending.add(String(next.requestId));
  await instance.adapter.respondToRequest('pi-switch', String(next.requestId), { behavior: 'allow' });
  await recorder.until(e => e.type === 'turn.completed');
  expect(recorder.events.some(e => e.type === 'request.resolved' && e.requestId === next.requestId && e.behavior === 'allow')).toBe(true);
 } finally { installNativeReleaseReader(() => false); recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});

// design r4 5.4, MAIN-RULING :19822 (11): a project turn at "Ask before every change" on a full-auto Pi instance with no Murage level set
// loads the permission gate, so the file write is a permission ask to Murage's broker instead of running unasked
it('Ask before every change: a full-auto Pi turn asks the broker before a file write', async () => {
 ensureDirs(); const scratch = mkdtempSync(join(tmpdir(), 'pi-ask-every-'));
 const cli = fileURLToPath(new URL('../testing/fake-pi-cli.ts', import.meta.url)); chmodSync(cli, 0o755);
 const instance = await PiDriver.create({ instanceId: 'ask-every', displayName: 'AskEvery', enabled: true, environment: { FAKE_PI_MODE: 'gate', FAKE_PI_GATE_CALL: JSON.stringify({ tool: 'write', input: { path: join(scratch, 'plan.md'), content: 'x' } }) }, config: { cli, fullAuto: true } });
 const recorder = recordEvents(instance.adapter);
 try {
  await instance.adapter.sendTurn({ threadId: 'pi-ask-every', cwd: fixtureBotFolder(), text: 'fixture', askEveryChange: true, permissionNow: () => ({}) });
  await Promise.race([recorder.until(e => e.type === 'request.opened' || e.type === 'turn.completed'), new Promise(done => setTimeout(done, 10_000))]);
  expect(recorder.events.filter(e => e.type === 'request.opened').map(e => ({ requestType: (e as { requestType?: string }).requestType, tool: (e as { tool?: string }).tool }))).toEqual([{ requestType: 'permission', tool: 'Write' }]);
 } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});
