// SPDX-License-Identifier: AGPL-3.0-or-later
// H236 (1.0.26): on Windows the wipe guard makes its pipe private through the engine-exclusion addon (exclusion.c secure_pipe),
// never through a PowerShell child per guard start, and never publishes the guard when that fails or the addon cannot do it.
// Entry point: startWipeGuardTurn, the turn's guard start (server.ts:245), with process.platform reading win32 for the start only.
// Fixture data only (temp roots); the pipe DACL itself is Windows-only and is read back on the Windows box (DESIGN-H236 W1/W2).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../testing/cleanup.ts';

const state = vi.hoisted(() => ({ addon: null as null | Record<string, unknown>, launches: [] as string[] }));
// Records every program the guard start launches; a launch succeeds (as PowerShell did on Windows) so only the guard's own
// choice decides whether it publishes.
vi.mock('node:child_process', async original => {
  const cp = await original<typeof import('node:child_process')>();
  return { ...cp, execFileSync: (file: string, ...rest: unknown[]) => { state.launches.push(String(file)); void rest; return Buffer.alloc(0); } };
});
// Windows-only console hiding needs the real Windows hook; it is not under test (identity here).
vi.mock('../../shared/win-hide-child-process.mjs', async original => ({ ...(await original<Record<string, unknown>>()), withHideInherit: <T>(options: T) => options }));
vi.mock('../engine-exclusion.ts', async original => ({ ...(await original<typeof import('../engine-exclusion.ts')>()), loadExclusionAddon: () => state.addon }));
// The guard folder's own Windows ACL (guard-file.ts:7) is not under test here.
vi.mock('../sentinel/win-acl.ts', async original => ({ ...(await original<typeof import('../sentinel/win-acl.ts')>()),
  windowsAclRestrict: () => true, windowsAclCheck: () => 'owner-only' }));

const { startWipeGuardTurn } = await import('./server.ts');
const client = fileURLToPath(new URL('./client.mjs', import.meta.url));
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  Object.defineProperty(process, 'platform', realPlatform);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  state.addon = null; state.launches.length = 0;
});

function setup() {
  const parent = mkdtempSync(join(tmpdir(), 'wg-h236-'));
  cleanups.push(() => removeTempDirSync(parent));
  const root = join(parent, 'project'); mkdirSync(root);
  // On this host the win32 pipe name is a relative socket path: keep it inside the fixture.
  const cwd = process.cwd(); process.chdir(parent); cleanups.push(() => process.chdir(cwd));
  const options = { directory: parent, threadId: 't', roots: [root], client: [process.execPath, client] as [string, string],
    realTools: { rm: process.execPath }, context: { project: root, cwd: parent, home: join(parent, 'home'), dataDir: join(parent, 'data') },
    isLive: () => true, askWipe: async () => 'deny' as const };
  const guardFiles = () => readdirSync(parent).filter(name => name.startsWith('wg-')).filter(dir => existsSync(join(parent, dir, 'guard.json')));
  const start = async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    try { return await startWipeGuardTurn(options); } finally { Object.defineProperty(process, 'platform', realPlatform); }
  };
  return { parent, start, guardFiles };
}
const powershell = () => state.launches.filter(file => /powershell|pwsh/i.test(file));

describe('H236 guard pipe DACL is set by the addon, never by PowerShell', () => {
  it('ten guard starts: securePipe on each published pipe before its guard file, zero PowerShell launches', async () => {
    const f = setup();
    const seen: Array<{ pipe: string; publishedBefore: number }> = [];
    state.addon = { securePipe: (pipe: string) => { seen.push({ pipe, publishedBefore: f.guardFiles().length }); } };
    for (let i = 0; i < 10; i++) {
      const guard = await f.start();
      expect(powershell(), `start ${i}`).toEqual([]);
      const data = JSON.parse(readFileSync(guard.file, 'utf8')) as { socket: string };
      expect(data.socket).toMatch(/^\\\\\.\\pipe\\murage-wipe-[0-9a-f]{48}$/);
      expect(seen.at(-1)).toEqual({ pipe: data.socket, publishedBefore: 0 });
      await guard.end();
    }
    expect(seen).toHaveLength(10);
  });

  it.each([
    ['no addon (missing or damaged install)', () => null, /^guard pipe DACL restriction failed$/],
    ['an addon without securePipe (older build)', () => ({}), /^guard pipe DACL restriction failed$/],
    ['securePipe finds the DACL broad', () => ({ securePipe: () => { throw new Error('guard pipe DACL broad'); } }), /^guard pipe DACL broad$/],
    ['securePipe cannot set the DACL', () => ({ securePipe: () => { throw new Error('guard pipe DACL restriction failed'); } }), /^guard pipe DACL restriction failed$/],
  ])('%s: the guard start fails closed and publishes no guard file', async (_name, addon, message) => {
    const f = setup();
    state.addon = addon() as Record<string, unknown> | null;
    const outcome = await f.start().then(guard => ({ started: guard.file }), (error: Error) => ({ error: error.message }));
    expect(outcome).toEqual({ error: expect.stringMatching(message) });
    expect(f.guardFiles()).toEqual([]);
    expect(powershell()).toEqual([]);
  });
});
