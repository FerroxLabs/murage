import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { ProviderRegistry } from '../../harness/registry.ts';
import { CopilotAgentDriver } from './copilot.ts';
import { removeTempDir } from '../../testing/cleanup.ts';

it('discovers Copilot premium labels and native thinking without prompting an isolated CLI', async () => {
  const home = mkdtempSync(join(tmpdir(), 'copilot-models-integration-'));
  const instance = await CopilotAgentDriver.create({ instanceId: 'copilot-models-fixture', displayName: 'Fixture', enabled: true,
    environment: { HOME: home, USERPROFILE: home, COPILOT_HOME: home, FAKE_CUSTOM_ACP_DIRECTORY: home },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}`, fullAuto: false } });
  try {
    await instance.refreshModels?.();
    expect(instance.models.options.find(model => model.id === 'glm-5.3')?.label).toBe('GLM-5.3 · 2x');
    expect(instance.models.options.find(model => model.id === 'glm-5.3-flash')?.variants?.map(choice => choice.id)).toEqual(['medium', 'high']);
    const requests = readFileSync(join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(requests.some(request => request.method === 'session/new')).toBe(true);
    expect(requests.filter(request => request.method === 'session/prompt')).toEqual([]);
  } finally { await instance.dispose(); await removeTempDir(home); }
});

it.each(['unanswered', 'changed', 'slow'])('Copilot explicit check replaces the last answer when %s', async mode => {
  const home = mkdtempSync(join(tmpdir(), 'copilot-status-'));
  const cli = join(home, 'check.cjs');
  const state = join(home, 'state');
  writeFileSync(cli, `
    if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
    const mode = require('node:fs').readFileSync(${JSON.stringify(state)}, 'utf8');
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id, method} = JSON.parse(line);
      if (mode === 'slow') return;
      const error = mode === 'out' ? {code:-32000,message:'Not signed in'} : mode === 'unanswered' ? {code:-32603,message:'Timed out'} : undefined;
      const result = method === 'initialize' ? {protocolVersion:1} : {sessionId:'fixture',models:{currentModelId:'auto',availableModels:[{modelId:'auto',name:'Auto'}]}};
      console.log(JSON.stringify({jsonrpc:'2.0', id, ...(error ? {error} : {result})}));
    });
  `);
  const registry = new ProviderRegistry([CopilotAgentDriver]);
  await registry.load({ check: { driver: 'copilotAgent', environment: { COPILOT_HOME: home },
    config: { cli: `"${process.execPath}" "${cli}"` } } });
  const instance = registry.get('check')!;
  try {
    writeFileSync(state, mode === 'changed' ? 'out' : 'in');
    await instance.refreshModels?.();
    expect((await instance.snapshot()).authenticated).toBe(mode !== 'changed');
    writeFileSync(state, mode === 'changed' ? 'in' : mode);
    if (mode === 'unanswered') await instance.refreshModels?.();
    const status = await registry.engineLogin('check');
    expect(status).toBeNull();
    expect((await instance.snapshot()).authenticated).toBe(mode === 'changed' ? true : undefined);
    writeFileSync(state, 'out');
    expect(await registry.engineLogin('check')).toBe(false);
  } finally { await instance.dispose(); await removeTempDir(home); }
});

it('local evidence from a successful Copilot catalog cannot confirm sign-in', async () => {
  const home = mkdtempSync(join(tmpdir(), 'catalog-'));
  const registry = new ProviderRegistry([CopilotAgentDriver]);
  await registry.load({ check: { driver: 'copilotAgent', environment: { COPILOT_HOME: home, FAKE_CUSTOM_ACP_DIRECTORY: home },
    config: { cli: `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(resolve('server/testing/fake-custom-acp-models.ts'))}` } } });
  try {
    const instance = registry.get('check')!;
    await instance.refreshModels?.();
    expect(instance.models.options.some(model => model.id === 'glm-5.3')).toBe(true);
    expect((await registry.describeOne('check'))?.snapshot).toMatchObject({ state: 'available', signInAnswerIsLocalHint: true, authUnverified: true });
    expect(await registry.engineLogin('check')).toBeNull();
  } finally { await registry.get('check')?.dispose(); await removeTempDir(home); }
});
