// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H224: app startup (ensureDirs) protects a fresh Windows data folder in the background. That work starts icacls for each new
// directory and never PowerShell (server/no-powershell-spawn.test.ts lists the reviewed launches; this helper is not one).
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDirSync } from './testing/cleanup.ts';
import type { AsyncSecurityRunner, SecurityRunner } from './channels/signal/windows-security-runner.ts';

const sid = 'S-1-12-1-1-2-3-1001', platform = process.platform;
let home = '';
beforeEach(() => { vi.resetModules(); home = mkdtempSync(join(tmpdir(), 'pwsh-1026-')); });
afterEach(() => { vi.restoreAllMocks(); Object.defineProperty(process, 'platform', { value: platform }); vi.unstubAllEnvs(); removeTempDirSync(home); });

const isPowerShell = (file: string) => /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(file);

test('startup on a fresh Windows data folder starts icacls for each new directory and no PowerShell', async () => {
  vi.stubEnv('MURAGE_DATA_DIR', join(home, 'data'));
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  const config = await import('./config.ts');
  const launched: Array<{ file: string; path?: string }> = [];
  const record = (file: string, args: readonly string[]) => {
    // A directory grant (inheritable to children) for this user and SYSTEM, inheritance from the parent removed.
    launched.push({ file, path: /icacls\.exe$/i.test(file) && args.includes('/inheritance:r') && args.includes(`*${sid}:(OI)(CI)F`) ? args[0] : undefined });
    if (/whoami\.exe$/i.test(file)) return `"fixture","${sid}"`;
    return isPowerShell(file) ? 'MURAGE_SIGNAL_PROTECTED' : '';
  };
  const run: SecurityRunner = (file, args) => record(file, args);
  const runAsync: AsyncSecurityRunner = async (file, args) => record(file, args);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pending = () => warn.mock.calls.some(([line]) => String(line).includes('Windows ACL hardening pending'));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try { config.ensureDirs({ run, runAsync }); } finally { Object.defineProperty(process, 'platform', { value: platform }); }
  const marker = join(config.DATA_DIR, '.murage-acl-pending.json');
  // ensureDirs writes the pending marker before the background attempt starts; the attempt is over when it clears the marker
  // or logs that work is still pending.
  expect(existsSync(marker)).toBe(true);
  await vi.waitFor(() => { if (existsSync(marker) && !pending()) throw new Error('startup ACL attempt still running'); }, { timeout: 5_000 });
  expect(launched.filter(({ file }) => isPowerShell(file)).map(({ file }) => file)).toEqual([]);
  expect(launched.filter(({ path }) => path).map(({ path }) => path)).toEqual([config.DATA_DIR, config.EVENTS_DIR, config.NATIVE_DIR]);
});

test('the synchronous allocation path protects each new directory with icacls and no PowerShell', async () => {
  const { createPrivateWindowsDirectories } = await import('./windows-private-directory.ts');
  const root = join(home, 'profile'), events = join(root, 'events'), native = join(root, 'native');
  const launched: string[] = [], paths: string[] = [];
  const run: SecurityRunner = (file, args) => { launched.push(file); if (/icacls\.exe$/i.test(file) && args.includes('/inheritance:r') && args.includes(`*${sid}:(OI)(CI)F`)) paths.push(args[0]!); return isPowerShell(file) ? 'MURAGE_SIGNAL_PROTECTED' : ''; };
  createPrivateWindowsDirectories([root, events, native], { run, sid: () => sid });
  expect(launched.filter(isPowerShell)).toEqual([]);
  expect(paths).toEqual([root, events, native]);
});
