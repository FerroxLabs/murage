// SPDX-License-Identifier: AGPL-3.0-or-later
// H236 W1/W2 (DESIGN-H236, native Windows only): the real engine-exclusion addon makes the guard pipe private, and no guard start launches
// PowerShell. Entry point: startWipeGuardTurn (server.ts:245), the turn's guard start, with the real addon (MURAGE_ENGINE_EXCLUSION_PATH or
// the packaged build) and no mock of the addon, the pipe or the DACL. Listed in ci/WINDOWS-REQUIRED.txt; other OSes report it skipped.
// W1: a second process reads each published pipe's DACL with GetNamedSecurityInfoW: protected, allow-only, not inherited, only the
//     current user and SYSTEM, user present. Mutants (rebuild the addon): W1-DROP-PROTECTED, W1-ADD-EVERYONE.
// W2: launches of powershell/pwsh by each guard start = 0, checked right after every start. Base (283de12c0f) launches one per start, so it
//     fails at the first start, before any read-back (the read-back is one PowerShell for all ten pipes, after the starts, never counted).
// Fixture data only (temp roots).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../testing/cleanup.ts';

const state = vi.hoisted(() => ({ recording: false, launches: [] as string[] }));
// Pass-through: every launch still runs for real; only the ones made while a guard start is in progress are recorded.
vi.mock('node:child_process', async original => {
  const cp = await original<typeof import('node:child_process')>();
  const record = (file: unknown) => { if (state.recording) state.launches.push(String(file)); };
  return {
    ...cp,
    execFileSync: ((file: string, ...rest: never[]) => { record(file); return (cp.execFileSync as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof cp.execFileSync,
    execFile: ((file: string, ...rest: never[]) => { record(file); return (cp.execFile as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof cp.execFile,
    spawn: ((file: string, ...rest: never[]) => { record(file); return (cp.spawn as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof cp.spawn,
    spawnSync: ((file: string, ...rest: never[]) => { record(file); return (cp.spawnSync as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof cp.spawnSync,
  };
});

// The suite setup (server/testing/setup.ts) points MURAGE_ENGINE_EXCLUSION_PATH at the stub, which has no securePipe. Point it at the real
// build instead: H236_ENGINE_EXCLUSION_ADDON (a prebuilt MSVC addon) or the checkout's dist-native build, and drop any addon already loaded.
const realAddon = resolve(process.env.H236_ENGINE_EXCLUSION_ADDON?.trim() || join('dist-native', 'engine-exclusion', `${process.platform}-${process.arch}`, 'engine-exclusion.node'));
if (process.platform === 'win32') process.env.MURAGE_ENGINE_EXCLUSION_PATH = realAddon;
const { exclusionAddonPath, forgetExclusionAddon } = await import('../engine-exclusion.ts');
forgetExclusionAddon();
const { startWipeGuardTurn } = await import('./server.ts');
const client = fileURLToPath(new URL('./client.mjs', import.meta.url));
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  state.recording = false; state.launches.length = 0;
});

// Read-back from a separate process, not through the addon under test. Prints the current user SID, then each pipe's DACL as SDDL.
const READ_DACL = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
public static class H236Read {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="GetNamedSecurityInfoW")]
  static extern uint GetNamed(string name, int type, uint information, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  public static string Read(string name) {
    IntPtr owner, group, acl, sacl, actual;
    uint result = GetNamed(name, 1, 4, out owner, out group, out acl, out sacl, out actual);
    if (result != 0) throw new InvalidOperationException("read failed " + result);
    try {
      byte[] bytes = new byte[GetSecurityDescriptorLength(actual)]; Marshal.Copy(actual, bytes, 0, bytes.Length);
      return new RawSecurityDescriptor(bytes, 0).GetSddlForm(AccessControlSections.Access);
    } finally { LocalFree(actual); }
  }
}
'@
[Console]::Out.WriteLine([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
foreach ($pipe in ($env:H236_PIPES -split [char]10)) { [Console]::Out.WriteLine([H236Read]::Read($pipe)) }
`;
function readDacls(pipes: string[]): { user: string; sddls: string[] } {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
  const out = execFileSync(win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(READ_DACL, 'utf16le').toString('base64')],
    { env: { ...process.env, H236_PIPES: pipes.join('\n') }, windowsHide: true, timeout: 30_000, encoding: 'utf8' });
  const [user, ...sddls] = out.trim().split(/\r?\n/).map(line => line.trim());
  return { user: user!, sddls };
}
// "D:P(A;;FA;;;SY)(A;;FA;;;S-1-5-21-...)" -> flags and one row per ACE.
function parseDacl(sddl: string) {
  const match = /^D:([A-Z]*)((?:\([^)]*\))*)$/.exec(sddl);
  if (!match) return { flags: '', aces: [] as Array<{ type: string; aceFlags: string; sid: string }>, raw: sddl };
  const aces = [...match[2]!.matchAll(/\(([^)]*)\)/g)].map(([, ace]) => { const part = ace!.split(';'); return { type: part[0]!, aceFlags: part[1]!, sid: part[5]! }; });
  return { flags: match[1]!, aces, raw: sddl };
}

function setup() {
  const parent = mkdtempSync(join(tmpdir(), 'wg-h236w-'));
  cleanups.push(() => removeTempDirSync(parent));
  const root = join(parent, 'project'); mkdirSync(root);
  const options = { directory: parent, threadId: 't', roots: [root], client: [process.execPath, client] as [string, string],
    realTools: { rm: process.execPath }, context: { project: root, cwd: parent, home: join(parent, 'home'), dataDir: join(parent, 'data') },
    isLive: () => true, askWipe: async () => 'deny' as const };
  const start = async () => { state.recording = true; try { return await startWipeGuardTurn(options); } finally { state.recording = false; } };
  return { start };
}
const powershell = () => state.launches.filter(file => /powershell|pwsh/i.test(file));

describe.runIf(process.platform === 'win32')('H236 Windows guard pipe (real addon)', () => {
  it('W1 W2: ten guard starts, no start launches PowerShell, and each published pipe is owner and SYSTEM only, protected', async () => {
    // The real addon is the one loaded, never the stub (a missing build fails here, it never skips).
    expect(existsSync(realAddon), realAddon).toBe(true);
    expect(exclusionAddonPath()).toBe(realAddon);
    const f = setup();
    const guards: Array<{ start: number; socket: string; end: () => Promise<void> }> = [];
    for (let i = 0; i < 10; i++) {
      const guard = await f.start();
      cleanups.push(() => guard.end());
      // W2: this guard start launched no PowerShell (base: one per start, so base stops here at start 0).
      expect(powershell(), `start ${i}`).toEqual([]);
      expect(existsSync(guard.file), `start ${i}`).toBe(true);
      const { socket } = JSON.parse(readFileSync(guard.file, 'utf8')) as { socket: string };
      expect(socket).toMatch(/^\\\\\.\\pipe\\murage-wipe-[0-9a-f]{48}$/);
      guards.push({ start: i, socket, end: () => guard.end() });
    }
    // W1: all ten pipes are still open; one separate process reads every DACL back.
    const { user, sddls } = readDacls(guards.map(guard => guard.socket));
    expect(sddls).toHaveLength(10);
    // Windows writes the computer's built-in Administrator (RID 500) by its short name.
    const own = (sid: string) => sid === user || sid === 'LA' && /^S-1-5-21-[\d-]+-500$/.test(user);
    for (const [index, guard] of guards.entries()) {
      const dacl = parseDacl(sddls[index]!);
      const aces = dacl.aces.map(ace => `${ace.type}:${ace.aceFlags.includes('ID') ? 'inherited' : 'explicit'}:${own(ace.sid) ? 'USER' : ace.sid}`);
      // Every ACE is an explicit allow for the user or SYSTEM (SY / S-1-5-18).
      expect({ start: guard.start, protectedDacl: dacl.flags.includes('P'), userPresent: dacl.aces.some(ace => own(ace.sid)),
        broad: aces.filter(ace => !/^A:explicit:(USER|SY|S-1-5-18)$/.test(ace)) }, `${dacl.raw}`)
        .toEqual({ start: guard.start, protectedDacl: true, userPresent: true, broad: [] });
    }
    for (const guard of guards) await guard.end();
  });
});
