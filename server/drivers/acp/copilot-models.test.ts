import { expect, it, vi } from 'vitest';
vi.mock('./core.ts', () => ({ createAcpDriver: (support: unknown) => support }));
vi.mock('./custom-model-catalog.ts', () => ({
  discoverAcpModels: vi.fn(), DISCOVERY_CLIENT_NAME: 'murage-model-discovery',
  AcpDiscoveryRpcError: class extends Error { code: unknown; rpcMessage: string; constructor(code: unknown, message: string) { super(message); this.code = code; this.rpcMessage = message; } },
}));
import { discoverAcpModels, AcpDiscoveryRpcError } from './custom-model-catalog.ts';
import { copilotModelLabel, copilotSignedIn, copilotSupport, resolveCopilotModels } from './copilot.ts';
import { SessionModelControls } from './session-model-controls.ts';

it('keeps premium multipliers and discovers live per-model effort without a startup probe', async () => {
  const catalog = { default: 'auto', options: [{ id: 'auto', label: 'Auto' }, { id: 'deep', label: 'Deep · 2x', variants: [{ id: 'max', label: 'Max' }] }] };
  vi.mocked(discoverAcpModels).mockResolvedValue(catalog);
  expect(copilotSupport.resolveModelsOnCreate).toBe(false);
  await copilotSupport.isAuthenticated({ COPILOT_HOME: '/isolated-unused' }, { cli: 'fake' } as never);
  expect(discoverAcpModels).not.toHaveBeenCalled();
  expect(await resolveCopilotModels({ COPILOT_HOME: '/isolated-models' }, { cli: 'fake' })).toEqual(catalog);
  expect(copilotModelLabel({ id: 'deep', label: 'Deep' }, { configOptions: [{ id: 'model', type: 'select', options: [{ value: 'deep', _meta: { copilotUsage: '2x' } }] }] })).toBe('Deep · 2x');
  expect(copilotSupport.install?.command?.linux).toBe("curl -fsSL https://gh.io/copilot-install | bash");
});
it('uses an empty discovery for explicit sign-in checks, sharing its result', async () => {
  vi.mocked(discoverAcpModels).mockClear().mockResolvedValue({ default: 'auto', options: [{ id: 'auto', label: 'Auto' }] });
  const env = { COPILOT_HOME: '/isolated-login' };
  expect(await copilotSignedIn(env, { cli: 'fake' })).toBe(true);
  expect(await copilotSignedIn(env, { cli: 'fake' })).toBe(true);
  expect(discoverAcpModels).toHaveBeenCalledTimes(1);
  expect(discoverAcpModels).toHaveBeenCalledWith(env, 'fake', ['--acp', '--stdio'], expect.objectContaining({ variants: false }));
  vi.mocked(discoverAcpModels).mockRejectedValue(new AcpDiscoveryRpcError(-32000, 'Not signed in'));
  expect(await copilotSignedIn({ COPILOT_HOME: '/isolated-expired' }, { cli: 'fake' })).toBe(false);
});
it('falls back to offered Auto and accepts its unset value without weakening explicit model confirmation', async () => {
  const config = (currentValue?: string) => ({ configOptions: [{ id: 'model', type: 'select', currentValue, options: [{ value: 'auto' }, { value: 'deep' }] }] });
  expect(copilotSupport.fallbackModel!(config(), 'withdrawn')).toBe('auto');
  expect(copilotSupport.fallbackModel!({}, 'withdrawn')).toBeNull();
  let state: any = config('deep');
  let model = 'auto';
  const c = new SessionModelControls({ selection: copilotSupport.selectModel, variants: true, displayName: 'Copilot', model: () => model, reportedModel: () => model, state: () => state, store: x => { state = x; }, report: () => {} });
  await expect(c.select(async (_m, _p, _t, receive) => { receive?.(config()); return config(); }, 's', 100)).resolves.toBe('auto');
  model = 'deep';
  await expect(c.select(async () => ({}), 's', 100)).rejects.toThrow('did not switch to deep');
});

it('keeps premium annotations inside the shared ACP label bound', () => {
  const session = (usage: string) => ({ configOptions: [{ id: 'model', type: 'select', options: [{ value: 'deep', _meta: { copilotUsage: usage } }] }] });
  const boundary = { id: 'deep', label: 'x'.repeat(256) };
  expect(copilotModelLabel(boundary, session('2x'))).toHaveLength(256);
  expect(copilotModelLabel(boundary, session('2x'))).toBe(boundary.label);
  expect(copilotModelLabel({ id: 'deep', label: 'Deep' }, session('9'.repeat(256) + 'x'))).toBe('Deep');
  expect(copilotModelLabel({ id: 'deep', label: 'x'.repeat(251) }, session('2x'))).toHaveLength(256);
});

// H19 (carried-17 COPILOT-ACP-IDENTITY, Sean 11-16; DESIGN-1020 C1): the remembered sign-in belongs to the Copilot file a path
// runs, not to the path text. Through the driver's own hooks: a catalog refresh on one path answers isAuthenticated on a second
// path to the same file, and a file replaced behind the first path (an upgrade, another install) is not reported signed in.
it('H19 shares one sign-in across two paths to the same Copilot and withdraws it when the file is replaced', async () => {
  const { mkdtempSync, renameSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'h19-copilot-'));
  const real = join(dir, 'copilot'), linked = join(dir, 'copilot-link');
  writeFileSync(real, '#!/bin/sh\necho fixture-1\n', { mode: 0o755 });
  symlinkSync(real, linked);
  const env = { HOME: join(dir, 'home'), PATH: dir };
  vi.mocked(discoverAcpModels).mockClear().mockResolvedValue({ default: 'auto', options: [{ id: 'auto', label: 'Auto' }] });
  await copilotSupport.resolveModels!(env, { cli: real } as never);
  await new Promise((r) => setTimeout(r, 0));
  expect(copilotSupport.isAuthenticated!(env, { cli: real } as never)).toBe(true);
  expect(copilotSupport.isAuthenticated!(env, { cli: linked } as never)).toBe(true);
  expect(copilotSupport.isAuthenticated!(env, { cli: 'copilot' } as never)).toBe(true);
  writeFileSync(join(dir, 'copilot.new'), '#!/bin/sh\necho fixture-2 upgraded\n', { mode: 0o755 });
  renameSync(join(dir, 'copilot.new'), real);
  expect(copilotSupport.isAuthenticated!(env, { cli: real } as never)).toBeUndefined();
  expect(copilotSupport.isAuthenticated!(env, { cli: linked } as never)).toBeUndefined();
});

it('a late Copilot catalog cannot overwrite a newer sign-in', async () => {
  let refuse!: (error: Error) => void;
  vi.mocked(discoverAcpModels).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }))
    .mockResolvedValueOnce({ default: 'auto', options: [{ id: 'auto', label: 'Auto' }] });
  const env = { COPILOT_HOME: '/isolated-late' }, config = { cli: 'fake' };
  const old = resolveCopilotModels(env, config);
  await resolveCopilotModels(env, config);
  refuse(new AcpDiscoveryRpcError(-32000, 'Not signed in'));
  await old.catch(() => {});
  expect(await copilotSupport.isAuthenticated(env, config as never)).toBe(true);
});
