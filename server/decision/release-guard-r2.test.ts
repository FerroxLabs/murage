// SPDX-License-Identifier: AGPL-3.0-or-later
// Payloads are inert; only links in the isolated scratch directory change.
import { afterEach, expect, it, vi } from 'vitest';
import { lstatSync, mkdtempSync, mkdirSync, statSync, symlinkSync, unlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { extractInspectedOperation } from '../no-limits-operation.ts';
import { inspectOwnerOperation } from '../no-limits-inspection.ts';
import * as wipe from '../wipe-breaker.ts';
import * as fingerprintReader from './wipe-fingerprint.ts';
import { removeTempDir } from '../testing/cleanup.ts';
import { installReleaseContextReader, inspectReleaseWipes, releaseGuard, type ReleaseRequest } from './release-guard.ts';
import type { ApprovalRef } from './types.ts';
import { guardEngineRelease } from './provider-release.ts';
import { fixture, d, baseCard } from './fixture.ts';
import { systemFile } from '../testing/no-limits-paths.ts';
import { registeredWipeProjects, RootRegistry } from '../wipe/registry.ts';
import { projectReferents } from '../testing/no-limits-a4-fixture.ts';
import { installWipeContextReader } from '../wipe/context.ts';
import { fixturePathPort, linuxContext } from '../wipe/corpus/v3-context.fixture.ts';
let dispose = () => {};
let resetWipe = () => {};
const roots: string[] = [];
afterEach(async () => { dispose(); resetWipe(); vi.restoreAllMocks(); for (const root of roots.splice(0)) { registeredWipeProjects.drop(root); await removeTempDir(root); } });
function protectedPair(cwd: string, registry = registeredWipeProjects) {
  const [first, second] = ['a', 'b'].map(name => realpathSync.native(projectReferents(cwd, name)[0]));
  registry.replace(cwd, [first, second]);
  return { first, second };
}
// Windows removes or refuses a final link. A protected child beneath the link is a real wipe.
function retargetPair(cwd: string, link: string, tool: string, variant: string) {
  if (variant) {
    // The POSIX roots exist only in the corpus filesystem. No host link points at them.
    const first = '/etc', second = '/usr';
    let target = first;
    const context = linuxContext({ pathPort: { ...fixturePathPort,
      realpath: path => path.replaceAll('\\', '/').replace(/\/$/, '').endsWith('/notes') ? target : null,
    } });
    resetWipe = installWipeContextReader(() => context);
    return { first, second, suffix: '', retarget() { target = second; } };
  }
  // Use native readings for the isolated link while the approval path uses the real classifier.
  const pathPort = {
    realpath: (path: string) => {
      try { return realpathSync.native(path); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
        throw error;
      }
    },
    isBlockDevice: (path: string) => statSync(path, { throwIfNoEntry: false })?.isBlockDevice() ?? null,
    stat: (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false }) ?? null,
    lstat: (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false }) ?? null,
  };
  const registry = new RootRegistry(pathPort);
  const { first, second } = protectedPair(cwd, registry);
  resetWipe = installWipeContextReader(() => ({ platform: process.platform, pathPort, registry }));
  const child = process.platform === 'win32' && tool !== 'Bash';
  const point = (path: string) => symlinkSync(child ? dirname(path) : path, link, 'dir');
  point(first);
  return { first, second, suffix: child ? basename(first) + '/' : '', retarget() { unlinkSync(link); point(second); } };
}
function request(tool: string, input: unknown, cwd: string): ReleaseRequest {
  const result = extractInspectedOperation({ tool, input }, { cwd });
  if (result.kind === 'incomplete') throw Error('operation required');
  return { requestKey: 'r2:g:r', threadId: 't', generation: 'g', ...result, releaseKind: 'native' };
}
it.each([
  ['python', 'py', "import os, shutil; shutil.rmtree(os.environ['HOME'])"],
  ['node', 'js', "require('fs').rmSync(process.env.HOME, {recursive:true})"],
] as const)('H1 %s code fingerprint binds the engine home used by the wipe verdict', (tool, lang, code) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-env-')); roots.push(cwd);
  const { first } = protectedPair(cwd);
  const context={home:'/tmp',env:{HOME:first},cwd};
  const r=request(tool,{code},context.cwd);
  expect(wipe.wipeBreaker(code,{...context,lang})?.rule).toBe('delete-system-folder');
  expect(fingerprintReader.wipeFingerprint(r.exactOperation,'delete-system-folder',context).resolvedTargets).toEqual([first]);
});
const variants = ['', ' (virtual POSIX)'];
it.each(['delete_file', 'Bash', 'python'].flatMap(tool => variants.map(variant => [tool, variant] as const)))('H1 %s approval cannot follow a same-class retarget%s', (tool, variant) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out'));
  const pair = retargetPair(cwd, join(cwd, 'out/notes'), tool, variant);
  const path = 'out/notes/' + pair.suffix;
  const input = tool === 'delete_file' ? { path } : tool === 'Bash'
    ? { command: 'rm -rf out/notes/' } : { code: `import shutil; shutil.rmtree('${path}')` };
  const r = request(tool, input, cwd), ref = {} as ApprovalRef;
  const initial = { decisions: [], wipes: inspectReleaseWipes(r.exactOperation) };
  dispose = installReleaseContextReader(() => ({ posture: 'owner-no-limits', operationHash: r.operationHash,
    inspect: () => ({ decisions: [] }), approved: candidate => candidate === ref ? { operationHash: r.operationHash, inspection: initial } : undefined }));
  expect(initial.wipes).toHaveLength(1);
  expect(initial.wipes[0].hit.rule).toBe('delete-system-folder');
  expect(initial.wipes[0].resolvedTargets).toEqual([pair.first]);
  expect(releaseGuard(r).kind).toBe('hold');
  expect(releaseGuard({ ...r, approvedEvidence: ref }).kind).toBe('release');
  pair.retarget();
  const changed = inspectReleaseWipes(r.exactOperation);
  expect(changed).toHaveLength(1);
  expect(changed[0].hit.rule).toBe('delete-system-folder');
  expect(changed[0].resolvedTargets).toEqual([pair.second]);
  expect(releaseGuard({ ...r, approvedEvidence: ref }).kind).toBe('hold');
});
if (process.platform === 'win32') it.each(['junction', 'dir'] as const)('H1 final Windows %s needs no wipe approval even after retargeting', async kind => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-final-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out'));
  const { first, second } = protectedPair(cwd);
  const link = join(cwd, 'out/notes');
  symlinkSync(first, link, kind);
  const input = { path: 'out/notes/', cwd };
  const python = request('python', { code: "import shutil; shutil.rmtree('out/notes/')" }, cwd);
  const native = request('delete_file', input, cwd);
  expect(inspectReleaseWipes(python.exactOperation)).toEqual([]);
  expect(inspectReleaseWipes(native.exactOperation)).toEqual([]);
  const f = fixture();
  try {
    const h = f.open('final-link', input, { tool: 'delete_file', toolCall: { name: 'delete_file', input } });
    expect(d.decide(h, baseCard).kind).toBe('run');
    unlinkSync(link); symlinkSync(second, link, kind);
    await d.deliverRequest(h);
    expect(f.respond).toHaveBeenCalledOnce();
    const [target, answer] = f.respond.mock.calls[0];
    expect(answer.behavior).toBe('allow');
    expect(guardEngineRelease(target)).toBe(true);
    expect(d.openApprovals('t')).toHaveLength(0);
  } finally { f.dispose(); }
});
it.skipIf(process.platform === 'win32').each(['delete_file', 'Bash', 'python'] as const)('H1 %s through a link to a link identifies the protected destination', tool => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'release-r2-chain-'))); roots.push(cwd);
  const { first, second } = protectedPair(cwd);
  const hop = join(cwd, 'hop'); symlinkSync(first, hop); symlinkSync(hop, join(cwd, 'notes'));
  const r = request(tool, tool === 'delete_file' ? { path: 'notes/' } : tool === 'Bash' ? { command: 'rm -rf notes/' } : { code: "import shutil; shutil.rmtree('notes/')" }, cwd);
  const found = () => inspectReleaseWipes(r.exactOperation).map(w => [w.hit.rule, w.resolvedTargets]);
  expect(found()).toEqual([['delete-system-folder', [first]]]);
  unlinkSync(hop); symlinkSync(second, hop);
  expect(found()).toEqual([['delete-system-folder', [second]]]);
});
const code = '('.repeat(201) + '0' + ')'.repeat(201);
it('H2 the exact non-wipe Python cut releases after logging its diagnostic exception', () => {
  const r = request('python', { code }, '/tmp');
  expect(() => inspectOwnerOperation(r.exactOperation)).toThrow();
  const scan = vi.spyOn(wipe, 'wipeBreaker');
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const inspect = vi.fn(() => { expect(scan).toHaveBeenCalled(); return inspectOwnerOperation(r.exactOperation); });
  dispose = installReleaseContextReader(() => ({ posture: 'owner-no-limits', operationHash: r.operationHash, inspect, approved: () => undefined }));
  expect(releaseGuard(r)).toEqual({ kind: 'release' });
  expect(inspect).toHaveBeenCalledOnce(); expect(log).toHaveBeenCalled();
});
it.each(['unlimited', 'ask'] as const)('H2 exact Python cut at %s retains the correct delivery behavior', async level => {
  const f = fixture(level);
  try {
    const h = f.open('python-cut', { code }, { tool: 'python', toolCall: { name: 'python', input: { code } } });
    const outcome = d.decide(h, baseCard);
    expect(outcome.kind).toBe(level === 'unlimited' ? 'run' : 'card');
    await d.deliverRequest(h);
    if (level === 'unlimited') { expect(f.respond).toHaveBeenCalledOnce(); expect(f.respond.mock.calls[0][1]).toMatchObject({ behavior: 'allow' }); }
    else { expect(f.respond).not.toHaveBeenCalled(); expect(d.openApprovals('t')).toHaveLength(1); }
  } finally { f.dispose(); }
});
it('H2 a wipe scan exception fails closed before protected diagnostics', () => {
  const r = request('Bash', { command: 'printf fixture' }, '/tmp');
  vi.spyOn(wipe, 'wipeBreaker').mockImplementation(() => { throw Error('wipe scan failed'); });
  const inspect = vi.fn(() => ({ decisions: [] }));
  dispose = installReleaseContextReader(() => ({ posture: 'owner-no-limits', operationHash: r.operationHash, inspect, approved: () => undefined }));
  expect(releaseGuard(r)).toEqual({ kind: 'hold', inspection: { decisions: [] } });
  expect(inspect).not.toHaveBeenCalled();
});

it.each(['delete_file', 'Bash'].flatMap(tool => variants.map(variant => [tool, variant] as const)))('H1 product %s delivery recards a changed target before consuming approval%s', async (tool, variant) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-product-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out'));
  const pair = retargetPair(cwd, join(cwd, 'out/notes'), tool, variant);
  const input = tool === 'delete_file' ? { path: 'out/notes/' + pair.suffix, cwd } : { command: 'rm -rf out/notes/', cwd };
  const f = fixture();
  try {
    const h = f.open('retarget', input, { tool, toolCall: { name: tool, input } });
    const outcome = d.decide(h, baseCard); expect(outcome.kind).toBe('card');
    if (outcome.kind !== 'card') throw Error('wipe card required');
    await d.presentApproval(outcome.ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    pair.retarget();
    await d.answerApproval(outcome.ref, { behavior: 'allow' });
    expect(f.respond).not.toHaveBeenCalled();
    const pending = d.openApprovals('t'); expect(pending).toHaveLength(1);
    expect(pending[0].why).toBe('wipe');
  } finally { f.dispose(); }
});

it.each(['delete_file', 'Bash'] as const)('H1 unchanged %s product wipe approval still delivers', async tool => {
  const f = fixture();
  // MAIN RULING 2026-11-12 release-guard fingerprint: argv tokens require an authenticated turn cwd, even when the wipe operand is absolute.
  const input = tool === 'delete_file' ? { path: '/etc/' } : { command: 'rm -rf /etc/', cwd: '/tmp' };
  try {
    const h = f.open('unchanged-wipe', input, { tool, toolCall: { name: tool, input } });
    const outcome = d.decide(h, baseCard); expect(outcome.kind).toBe('card');
    if (outcome.kind !== 'card') throw Error('wipe card required');
    await d.presentApproval(outcome.ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    await d.answerApproval(outcome.ref, { behavior: 'allow' });
    expect(f.respond).toHaveBeenCalledOnce(); expect(f.respond.mock.calls[0][1]).toMatchObject({ behavior: 'allow' });
  } finally { f.dispose(); }
});
it('H1 a shell wipe binds every resolved target in its canonical set', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-set-')); roots.push(cwd);
  const { first, second } = protectedPair(cwd);
  symlinkSync(first, join(cwd, 'a'), 'dir'); symlinkSync(second, join(cwd, 'b'), 'dir');
  const r = request('Bash', { command: 'rm -rf b/ a/ a/' }, cwd);
  expect(inspectReleaseWipes(r.exactOperation)[0].resolvedTargets).toEqual([first, second].sort());
});
it('H2 a failing wipe scan produces a product card and no allow reply', async () => {
  vi.spyOn(wipe, 'wipeBreaker').mockImplementation(() => { throw Error('wipe scan failed'); });
  const f = fixture();
  try {
    const h = f.open('wipe-scan-failed', { command: 'printf fixture' });
    // MAIN RULING: REDESIGN-WIPE-NARROW §7 F5: a breaker exception cards and cannot deliver allow.
    const outcome = d.decide(h, baseCard); expect(outcome.kind).toBe('card');
    await d.deliverRequest(h);
    expect(d.openApprovals('t')).toHaveLength(1);
    expect(f.respond).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it('H2 protected-only targets never change coverage of an approved wipe', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-diagnostic-')); roots.push(cwd);
  const r = request('Bash', { command: 'rm -rf /; printf fixture > notes' }, cwd), ref = {} as ApprovalRef;
  const initial = { decisions: [], wipes: inspectReleaseWipes(r.exactOperation) };
  expect(initial.wipes[0].resolvedTargets).toEqual([realpathSync.native('/')]);
  dispose = installReleaseContextReader(() => ({ posture: 'owner-no-limits', operationHash: r.operationHash,
    inspect: () => inspectOwnerOperation(r.exactOperation), approved: candidate => candidate === ref ? { operationHash: r.operationHash, inspection: initial } : undefined }));
  // MAIN RULING 2026-11-12 release-guard fingerprint: a newly resolving argv/redirect token changes the approved fingerprint.
  symlinkSync(systemFile, join(cwd, 'notes'));
  expect(releaseGuard({ ...r, approvedEvidence: ref }).kind).toBe('hold');
});

it.each(variants)('H1 the native writer rechecks resolved targets after the approval delivery check%s', async variant => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-r2-writer-')); roots.push(cwd);
  const pair = retargetPair(cwd, join(cwd, 'notes'), 'delete_file', variant);
  const input = { path: 'notes/' + pair.suffix, cwd }, f = fixture(); let released: boolean | undefined;
  try {
    const h = f.open('writer-retarget', input, { tool: 'delete_file', toolCall: { name: 'delete_file', input } });
    const outcome = d.decide(h, baseCard); expect(outcome.kind).toBe('card');
    if (outcome.kind !== 'card') throw Error('wipe card required');
    await d.presentApproval(outcome.ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    f.respond.mockImplementation(async target => {
      pair.retarget();
      released = guardEngineRelease(target);
      return { state: 'failed' };
    });
    // H113 (MAIN-RULING :24183 (2)): the held attempt's failed settlement never writes the record the writer renewed under it.
    await expect(d.answerApproval(outcome.ref, { behavior: 'allow' })).resolves.toBeUndefined();
    expect(released).toBe(false); expect(f.respond).toHaveBeenCalledOnce();
    expect(d.openApprovals('t')).toHaveLength(1); expect(d.openApprovals('t')[0].why).toBe('wipe');
    const renewed = d.openApprovals('t')[0]; expect(renewed.ref).not.toBe(outcome.ref);
    f.respond.mockImplementation(async () => ({ state: 'accepted' }));
    await d.answerApproval(renewed.ref, { behavior: 'allow' });
    expect(f.respond).toHaveBeenCalledTimes(2); expect(f.interrupt).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it('H1 an incomplete target scan cannot reuse an earlier wipe approval', () => {
  const r = request('Bash', { command: 'rm -rf /' }, '/tmp'), ref = {} as ApprovalRef;
  const initial = { decisions: [], wipes: inspectReleaseWipes(r.exactOperation) };
  const inspect = vi.fn(() => ({ decisions: [] }));
  dispose = installReleaseContextReader(() => ({ posture: 'owner-no-limits', operationHash: r.operationHash,
    inspect, approved: candidate => candidate === ref ? { operationHash: r.operationHash, inspection: initial } : undefined }));
  // MAIN RULING 2026-11-12 release-guard fingerprint: inject failure at the authoritative fingerprint scanner, replacing the retired operand scanner.
  vi.spyOn(fingerprintReader, 'wipeFingerprint').mockImplementation(() => { throw Error('incomplete fingerprint'); });
  expect(releaseGuard({ ...r, approvedEvidence: ref }).kind).toBe('hold');
  expect(inspect).not.toHaveBeenCalled();
});
