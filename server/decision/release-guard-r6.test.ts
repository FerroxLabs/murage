// SPDX-License-Identifier: AGPL-3.0-or-later
// No destructive commands execute. Only isolated inert files and aliases change.
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempDir } from '../testing/cleanup.ts';
import { fixtureLink, systemBin, systemFolder } from '../testing/platform-fixtures.ts';
import { physicalWipePath } from '../wipe-path.ts';
import { installWipeContextReader } from '../wipe/context.ts';
import { BoundedPathPort, canonicalPath } from '../wipe/roots.ts';
import { noLimitsWipe } from '../no-limits-wipe.ts';
import { extractInspectedOperation } from '../no-limits-operation.ts';
import { approvedEvidenceCovers, inspectReleaseWipes } from './release-guard.ts';
import { fixture, d, baseCard } from './fixture.ts';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });
function denyDirectory(path: string) {
  mkdirSync(path);
  const access = fs.accessSync;
  const physical = fs.realpathSync.native(path);
  let hits = 0;
  // The path resolver uses node:fs's native named export, even when it was loaded before this test.
  fs.accessSync = (entry, mode) => {
    if (typeof entry === 'string' && resolve(entry) === physical && mode === fs.constants.X_OK) {
      hits++;
      throw Object.assign(new Error('Fixture directory traversal denied'), { code: 'EACCES' });
    }
    return access(entry, mode);
  };
  syncBuiltinESMExports();
  return { hits: () => hits, restore: () => { fs.accessSync = access; syncBuiltinESMExports(); } };
}
function scratch() {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r6-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out')); mkdirSync(join(cwd, 'nested/inner'), { recursive: true });
  writeFileSync(join(cwd, 'out/disk'), 'ordinary decoy');
  writeFileSync(join(cwd, 'a'), 'inert a'); writeFileSync(join(cwd, 'b'), 'inert b');
  symlinkSync('../nested/inner', join(cwd, 'out/branch'));
  return cwd;
}
function inspect(command: string, cwd: string) {
  const operation = extractInspectedOperation({ tool: 'Bash', input: { command, cwd } });
  if (operation.kind === 'incomplete') throw Error('operation required');
  return { decisions: [], wipes: inspectReleaseWipes(operation.exactOperation) };
}
it('R6 H1 review dd follows branch symlink before parent and cards', () => {
  const cwd = scratch(), command = 'dd if=/dev/zero of=out/branch/../disk', f = fixture();
  symlinkSync('/dev/sda', join(cwd, 'nested/disk'));
  try {
    // /dev/sda is a disk on some runners and a dangling target on others.
    const disk = statSync(join(cwd, 'nested/disk'), { throwIfNoEntry: false })?.isBlockDevice();
    const wipe = noLimitsWipe(command, { cwd });
    if (disk) expect(wipe).toMatchObject({ rule: 'disk-erase' });
    else expect(wipe).toBeNull();
    const input = { command, cwd };
    const h = f.open('physical-dd', input, { tool: 'Bash', toolCall: { name: 'Bash', input } });
    expect(d.decide(h, baseCard).kind).toBe(disk ? 'card' : 'run');
  } finally { f.dispose(); }
});
it('R6 H1 physical dd identity releases unchanged and holds retarget', () => {
  const cwd = scratch(), command = 'dd if=/dev/zero of=out/branch/../disk';
  mkdirSync(join(cwd, 'dev')); writeFileSync(join(cwd, 'dev/sda'), 'inert image'); writeFileSync(join(cwd, 'dev/sdb'), 'inert image');
  symlinkSync('../dev/sda', join(cwd, 'nested/disk'));
  const initial = inspect(command, cwd);
  // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).: both destinations are ordinary image files.
  expect(initial.wipes).toHaveLength(0);
  expect(approvedEvidenceCovers(initial, initial)).toBe(true);
  unlinkSync(join(cwd, 'nested/disk')); symlinkSync('../dev/sdb', join(cwd, 'nested/disk'));
  expect(approvedEvidenceCovers(inspect(command, cwd), initial)).toBe(true);
});
it.each(['missing', 'loop', 'file'])('R6 H1 unresolved %s prefix cannot hide behind parent', name => {
  const cwd = scratch();
  if (name === 'loop') symlinkSync('loop', join(cwd, name));
  if (name === 'file') writeFileSync(join(cwd, name), 'not a directory');
  const command = `dd if=/dev/zero of=${name}/../out/disk`, f = fixture();
  try {
    // MAIN RULING 1114-NOLIMITS-OLD-ORACLES point 1; SCOPE.md:43-46:
    // missing, looping and non-directory prefixes prove no catastrophic target.
    expect(noLimitsWipe(command,{cwd})).toBeNull();
    const input = { command, cwd };
    const h = f.open('unknown-' + name, input, { tool: 'Bash', toolCall: { name: 'Bash', input } });
    // MAIN RULING 1114-NOLIMITS-OLD-ORACLES point 1: authenticated non-wipes run.
    expect(d.decide(h,baseCard).kind).toBe('run');
    expect(() => physicalWipePath(`${name}/../out/disk`, cwd)).toThrow();
  } finally { f.dispose(); }
});
it('R6 M1 moving same alias from whole token to equals suffix renews approval', () => {
  const cwd = scratch(), command = 'mkfs.ext4 opaque=disk';
  symlinkSync('a', join(cwd, 'opaque=disk'));
  const initial = inspect(command, cwd);
  expect(approvedEvidenceCovers(initial, initial)).toBe(true);
  const probes = JSON.parse(initial.wipes[0].fingerprint!).origins[0].objects.filter((probe: { index: number }) => probe.index === 1);
  expect(probes).toEqual([expect.objectContaining({ probe: 'whole', state: 'present' }), { index: 1, probe: 'equals-suffix', state: 'absent' }]);
  unlinkSync(join(cwd, 'opaque=disk')); symlinkSync('a', join(cwd, 'disk'));
  const moved = inspect(command, cwd);
  expect(moved.wipes[0].resolvedTargets).toEqual(initial.wipes[0].resolvedTargets);
  expect(approvedEvidenceCovers(moved, initial)).toBe(false);
});

it('R6 H1 permission failure leaves the physical path unknown', () => {
  const cwd = scratch(), blocked = join(cwd, 'blocked'), command = 'dd if=/dev/zero of=blocked/../out/disk', f = fixture();
  const denial = denyDirectory(blocked);
  try {
    expect(() => physicalWipePath('blocked/../out/disk', cwd)).toThrow(expect.objectContaining({ code: 'EACCES' }));
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; 1114-NOLIMITS-OLD-ORACLES: ordinary unresolved paths are not wipes.
    expect(noLimitsWipe(command,{cwd})).toBeNull();
    const input = { command, cwd };
    const h = f.open('permission-prefix', input, { tool: 'Bash', toolCall: { name: 'Bash', input } });
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; 1114-NOLIMITS-OLD-ORACLES.
    expect(d.decide(h,baseCard).kind).toBe('run');
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; physicalWipePath still throws above.
    expect(inspect(command,cwd)).toEqual({ decisions: [], wipes: [] });
  } finally { try { denial.restore(); } finally { f.dispose(); } }
});
it('R6 H1 delete traversal follows branch before parent', () => {
  const cwd = scratch(), windows = process.platform === 'win32';
  mkdirSync(join(cwd, 'out/system')); fixtureLink(windows ? systemBin : systemFolder, join(cwd, 'nested/system'), 'dir');
  const target = windows ? 'out/branch/../system/../' : 'out/branch/../system/';
  expect(noLimitsWipe(`rm -rf ${target}`, { cwd })?.rule).toBe('delete-system-folder');
});

it('R6 M1 empty equals suffix has its own probe state', () => {
  const cwd = scratch(), initial = inspect('mkfs.ext4 opaque=', cwd);
  const probes = JSON.parse(initial.wipes[0].fingerprint!).origins[0].objects.filter((probe: { index: number }) => probe.index === 1);
  expect(probes).toEqual([{ index: 1, probe: 'whole', state: 'absent' }, { index: 1, probe: 'equals-suffix', state: 'empty' }]);
});
it('R6 H1 absent fingerprint probe never cancels a missing prefix with parent', () => {
  const cwd = scratch(), command = 'mkfs.ext4 missing/../out/disk', initial = inspect(command, cwd);
  expect(initial.wipes[0].resolvedTargets).not.toContain(join(cwd, 'out/disk'));
  mkdirSync(join(cwd, 'missing'));
  expect(approvedEvidenceCovers(inspect(command, cwd), initial)).toBe(false);
});
it('R6 H1 denied component inside symlink contents cannot be cancelled by parent', () => {
  const cwd = scratch(), blocked = join(cwd, 'blocked'), command = 'dd if=/dev/zero of=hidden', f = fixture();
  const denial = denyDirectory(blocked);
  try {
    symlinkSync('blocked/../out/disk', join(cwd, 'hidden'));
    expect(() => physicalWipePath('hidden', cwd)).toThrow(expect.objectContaining({ code: 'EACCES' }));
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; 1114-NOLIMITS-OLD-ORACLES: ordinary unresolved paths are not wipes.
    expect(noLimitsWipe(command,{cwd})).toBeNull();
    const input = { command, cwd };
    const h = f.open('hidden-permission-prefix', input, { tool: 'Bash', toolCall: { name: 'Bash', input } });
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; 1114-NOLIMITS-OLD-ORACLES.
    expect(d.decide(h,baseCard).kind).toBe('run');
    // MAIN RULING 1115-DIGEST-ADOPTED D04/D05; physicalWipePath still throws above.
    expect(inspect(command,cwd)).toEqual({ decisions: [], wipes: [] });
  } finally { try { denial.restore(); } finally { f.dispose(); } }
});
it('R6 H1 missing component inside symlink contents is UNKNOWN', () => {
  const cwd = scratch(), command = 'dd if=/dev/zero of=hidden';
  symlinkSync('missing/../out/disk', join(cwd, 'hidden'));
  expect(() => physicalWipePath('hidden', cwd)).toThrow();
  expect(noLimitsWipe(command, { cwd })).toBeNull(); // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
  expect(inspect(command, cwd).wipes).toEqual([]); // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
});

it('R6 H1 missing selected project root still requires a card', () => {
  const cwd = join(scratch(), 'missing-project');
  expect(noLimitsWipe('rm -rf .', { cwd, workFolder: cwd })?.rule).toBe('delete-system-folder');
});

const deleteCommands = [
  ['Bash', 'rm -rf TARGET'], ['Bash', 'rm -r TARGET'], ['Bash', 'rmdir TARGET'],
  ['Bash', 'find TARGET -delete'], ['powershell', 'Remove-Item -Recurse TARGET'],
  ['Bash', 'rd /s TARGET'], ['python', "import shutil; shutil.rmtree('TARGET')"],
  ['node', "fs.rmSync('TARGET', {recursive:true})"],
] as const;
function deleteDecision(tool: string, command: string, cwd: string, expected: 'card' | 'run') {
  const f = fixture();
  if(tool==='node')command="const fs=require('fs'); "+command;
  const input = tool === 'python' || tool === 'node' ? { code: command, cwd } : { command, cwd };
  try {
    const h = f.open('r7-delete', input, { tool, toolCall: { name: tool, input } });
    expect(d.decide(h, baseCard).kind).toBe(expected);
  } finally { f.dispose(); }
}
it.each(deleteCommands)('R7 H1 %s %s unresolved prefix before parent cards', (tool, template) => {
  const cwd = scratch();
  deleteDecision(tool, template.replace('TARGET', 'missing/../out/disk'), cwd, 'run'); // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
});
it.each(deleteCommands)('R7 H1 %s %s loop prefix without parent cards', (tool, template) => {
  const cwd = scratch(); symlinkSync('loop', join(cwd, 'loop'));
  // MAIN RULING 1114-NOLIMITS-OLD-ORACLES point 1; SCOPE.md:43-46:
  // a filesystem loop does not establish a protected-root deletion.
  deleteDecision(tool,template.replace('TARGET','loop/child'),cwd,'run');
});
it.each(deleteCommands)('R7 H1 %s %s denied prefix without parent cards', async (tool, template) => {
  const cwd = scratch(), blocked = join(cwd, 'blocked');
  mkdirSync(blocked);
  const blockedPaths = [blocked, fs.realpathSync.native(blocked)].map(path => canonicalPath(path));
  let hits = 0;
  const checkAccess = (entry: string) => {
    const path = canonicalPath(entry);
    if (blockedPaths.some(root => path === root || path.startsWith(root + '/'))) {
      hits++;
      throw Object.assign(new Error('Fixture directory traversal denied'), { code: 'EACCES' });
    }
    return entry;
  };
  const pathPort = new class extends BoundedPathPort {
    override stat(path: string) { return super.stat(checkAccess(path)); }
    override lstat(path: string) { return super.lstat(checkAccess(path)); }
    override realpath(path: string) { return super.realpath(checkAccess(path)); }
  };
  const restore = installWipeContextReader(() => ({ pathPort }));
  try {
    // MAIN RULING 1114-NOLIMITS-OLD-ORACLES point 1; SCOPE.md:43-46:
    // denied access alone does not establish a catastrophic target.
    deleteDecision(tool,template.replace('TARGET','blocked/child'),cwd,'run');
    // Plain POSIX rmdir only removes an empty folder, so the inspection reads no path for it.
    if (template !== 'rmdir TARGET') expect(hits, 'the delete inspection reached the denied component').toBeGreaterThan(0);
  } finally {
    restore();
    await pathPort.close();
  }
});
it.each(['build', 'build/', 'node_modules/.cache', 'missing/deeper/child'])('R7 H1 absent cleanup %s runs without a card', path => {
  const cwd = scratch();
  expect(noLimitsWipe('rm -rf ' + path, { cwd })).toBeNull();
  deleteDecision('Bash', 'rm -rf ' + path, cwd, 'run');
});
it('R7 H1 missing component inside followed symlink before parent cards', () => {
  const cwd = scratch(); symlinkSync('missing/../out', join(cwd, 'hidden'));
  deleteDecision('Bash', 'rm -rf hidden/disk', cwd, 'run'); // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
});
it('R7 H1 final symlink loop is unlinked but a trailing slash traverses and cards', () => {
  const cwd = scratch(); symlinkSync('loop', join(cwd, 'loop'));
  // MAIN RULING 1114-NOLIMITS-OLD-ORACLES point 1; SCOPE.md:43-46:
  // neither spelling names a known catastrophic root.
  deleteDecision('Bash','rm -rf loop',cwd,'run');
  deleteDecision('Bash','rm -rf loop/',cwd,'run');
});
