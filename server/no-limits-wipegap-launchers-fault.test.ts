// SPDX-License-Identifier: AGPL-3.0-or-later
// All commands are inert classifier inputs; scripts are fixture files in a temp folder and are never run.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { removeTempDir } from './testing/cleanup.ts';
import { DATA_DIR } from './config.ts';

// MAIN-RULING :32736 (q1026-wipegap 115538dc75): the reader is made to fail here, at the walk every shell reading goes through.
const reader = vi.hoisted(() => ({ fail: false, thrown: 0 }));
vi.mock('./wipe/invocation.ts', async original => {
  const actual = await original<typeof import('./wipe/invocation.ts')>();
  return { ...actual, walk: (...args: Parameters<typeof actual.walk>) => {
    if (reader.fail) { reader.thrown++; throw Error('injected reader failure'); }
    return actual.walk(...args);
  } };
});
afterEach(() => { reader.fail = false; });
// The test setup loads the wipe reader before these mocks: load it fresh so the injected failure reaches it (asserted via reader.thrown).
let wipeBreaker: typeof import('./wipe-breaker.ts').wipeBreaker, inspectNativeWipe: typeof import('./wipe-breaker.ts').inspectNativeWipe;
let inspectReleaseWipes: typeof import('./decision/release-guard.ts').inspectReleaseWipes;
let wipeFingerprint: typeof import('./decision/wipe-fingerprint.ts').wipeFingerprint;
let guardEngineRelease: typeof import('./decision/provider-release.ts').guardEngineRelease;
let d: typeof import('./decision/fixture.ts').d, fixture: typeof import('./decision/fixture.ts').fixture, baseRun: typeof import('./decision/fixture.ts').baseRun;
beforeAll(async () => {
  vi.resetModules();
  ({ wipeBreaker, inspectNativeWipe } = await import('./wipe-breaker.ts'));
  ({ inspectReleaseWipes } = await import('./decision/release-guard.ts'));
  ({ wipeFingerprint } = await import('./decision/wipe-fingerprint.ts'));
  ({ d, fixture, baseRun } = await import('./decision/fixture.ts'));
  ({ guardEngineRelease } = await import('./decision/provider-release.ts'));
});

// MAIN-RULING :32736 item 1: only a bare launcher, or one in a system folder, is the launcher; a session script of that name is read.
const NAMES = ['env', 'nohup', 'time', 'sudo', 'xargs', 'command', 'nice', 'timeout', 'exec', 'setsid', 'stdbuf', 'doas', 'bash', 'sh', 'python3', 'node'];
it.each(NAMES)('a session script named ./%s is read, not taken for the launcher', async name => {
  const root = mkdtempSync(join(tmpdir(), 'wipegap-launcher-'));
  try {
    const file = join(root, name); writeFileSync(file, '#!/bin/sh\nrm -rf ~\n');
    mkdirSync(join(root, 'tools')); const tool = join(root, 'tools', name); writeFileSync(tool, '#!/bin/sh\nrm -rf ~\n');
    const edits = new Set([file, tool]);
    // r5 item 1: a relative path without ./ (tools/env) is a path too
    for (const command of [`./${name} tee out.txt`, `nohup ./${name} tee out.txt`, `${root}/${name} tee out.txt`, `tools/${name} tee out.txt`, `nohup tools/${name} tee out.txt`])
      expect(wipeBreaker(command, { cwd: root, sessionEdits: edits }), command).toMatchObject({ rule: expect.stringMatching(/^delete-/) });
    // the same name bare or in a system folder is the launcher: its body is not this file
    if (!['bash', 'sh', 'python3', 'node'].includes(name)) for (const command of [`${name} tee out.txt`, `/usr/bin/${name} tee out.txt`])
      expect(wipeBreaker(command, { cwd: root, sessionEdits: edits }), command).toBeNull();
  } finally { await removeTempDir(root); }
});
it('a launcher in a system folder still runs the session script after it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wipegap-launcher-'));
  try {
    const file = join(root, 'job.sh'); writeFileSync(file, '#!/bin/sh\nrm -rf ~\n');
    for (const command of ['/usr/bin/env ./job.sh', 'xargs ./job.sh', 'echo a | xargs -n 1 ./job.sh', '/usr/bin/nohup ./job.sh'])
      expect(wipeBreaker(command, { cwd: root, sessionEdits: new Set([file]) }), command).toMatchObject({ rule: expect.stringMatching(/^delete-/) });
    // r5 item 1: a session script named by a relative path without ./ is read
    mkdirSync(join(root, 'tools')); const tool = join(root, 'tools', 'job.sh'); writeFileSync(tool, '#!/bin/sh\nrm -rf ~\n');
    for (const command of ['tools/job.sh', '/usr/bin/env tools/job.sh', 'xargs tools/job.sh'])
      expect(wipeBreaker(command, { cwd: root, sessionEdits: new Set([tool]) }), command).toMatchObject({ rule: expect.stringMatching(/^delete-/) });
    // an interpreter outside the system folders (a virtualenv, a tools folder) still runs the session script after it
    const py = join(root, 'job.py'); writeFileSync(py, "import subprocess; subprocess.run(['rm', '-rf', '/usr'])\n");
    for (const command of ['.venv/bin/python job.py', 'tools/bin/bash job.sh'])
      expect(wipeBreaker(command, { cwd: root, sessionEdits: new Set([file, py]) }), command).toMatchObject({ rule: expect.stringMatching(/^delete-/) });
    writeFileSync(file, '#!/bin/sh\nrm -rf ./build\n');
    expect(wipeBreaker('xargs ./job.sh', { cwd: root, sessionEdits: new Set([file]) })).toBeNull();
  } finally { await removeTempDir(root); }
});

// MAIN-RULING :32736 item 2: a failed read gives no fingerprint; n4:32898: the owner's Allow on its card runs that exact command once.
const shell = (text: string) => ({ kind: 'exec' as const, dialect: 'sh' as const, text, cwd: DATA_DIR, cwdInvalid: false });
it('a shell read that fails makes no release fingerprint', () => {
  expect(inspectReleaseWipes(shell('rm -rf /usr'))).toHaveLength(1);
  reader.fail = true;
  const scan = wipeBreaker('rm -rf /usr', { cwd: DATA_DIR }, true);
  expect(reader.thrown).toBeGreaterThan(0);
  expect(scan).toMatchObject({ fault: true });
  expect(() => inspectReleaseWipes(shell('rm -rf /usr'))).toThrow('wipe-fingerprint-read-fault');
  expect(() => wipeFingerprint(shell('rm -rf /usr'), 'delete-system-folder')).toThrow('wipe-fingerprint-read-fault');
});
it('a native read that fails makes no fingerprint', () => {
  expect(inspectNativeWipe(null as any, 'Delete', {}, { cwd: DATA_DIR })).toMatchObject({ hit: { rule: 'wipe-check-fault' }, fault: true });
  expect(() => wipeFingerprint({ kind: 'native', effects: null as any, rawTool: 'Delete', rawInput: {}, cwd: DATA_DIR, cwdInvalid: false }, 'wipe-check-fault')).toThrow('wipe-fingerprint-read-fault');
});
it('at the decision entry a failed read still cards, Allow runs it once, and the next identical command asks again', async () => {
  reader.fail = true;
  const f = fixture();
  try {
    const first = d.decide(f.open('r1', { command: 'rm -rf /usr', cwd: DATA_DIR }), baseRun);
    expect(first.kind).toBe('card');
    expect(reader.thrown).toBeGreaterThan(0);
    if (first.kind !== 'card') throw Error('card expected');
    await d.presentApproval(first.ref, { title: 'Approval', subtitle: 'Inert fixture' });
    await d.answerApproval(first.ref, { behavior: 'allow' });
    expect(f.respond).toHaveBeenCalledOnce();
    expect(d.decide(f.open('r2', { command: 'rm -rf /usr', cwd: DATA_DIR }), baseRun).kind).toBe('card');
    expect(f.respond).toHaveBeenCalledOnce();
  } finally { f.dispose(); }
});
it('after a failed read an Allow never carries to a changed command: that one asks again, then runs once on its own Allow', async () => {
  reader.fail = true;
  const f = fixture();
  try {
    const h = f.open('r1', { command: 'rm -rf /usr', cwd: DATA_DIR }), first = d.decide(h, baseRun);
    if (first.kind !== 'card') throw Error('card expected');
    await d.presentApproval(first.ref, { title: 'Approval', subtitle: 'Inert fixture' });
    await d.answerApproval(first.ref, { behavior: 'allow', updatedInput: { command: 'rm -rf /etc', cwd: DATA_DIR } });
    expect(f.respond).not.toHaveBeenCalled();
    const pending = d.openApprovals('t');
    expect(pending).toHaveLength(1);
    await d.answerApproval(pending[0]!.ref, { behavior: 'allow' });
    expect(f.respond).toHaveBeenCalledOnce();
    expect(d.openApprovals('t')).toHaveLength(0);
  } finally { f.dispose(); }
});
// Astra r5 High: the provider's own handoff check carries no approval ref (implementation.ts guardEngineRelease); it must let the answered command cross once.
it('after a failed read the provider handoff runs the answered command once; a replay asks again', async () => {
  reader.fail = true;
  const f = fixture();
  let native: boolean | undefined;
  try {
    const first = d.decide(f.open('r-handoff', { command: 'rm -rf /usr', cwd: DATA_DIR }), baseRun);
    if (first.kind !== 'card') throw Error('card expected');
    await d.presentApproval(first.ref, { title: 'Approval', subtitle: 'Inert fixture' });
    const target = { threadId: 't', requestId: 'r-handoff', turnId: 'turn', providerInstanceId: 'p' };
    // ACP and Muse check twice before they send the one answer (acp/core.ts, muse-code.ts): both checks pass
    f.respond.mockImplementation(async () => { native = guardEngineRelease(target) && guardEngineRelease(target); return { state: native ? 'accepted' as const : 'failed' as const }; });
    await d.answerApproval(first.ref, { behavior: 'allow' });
    expect(native).toBe(true);
    expect(f.respond).toHaveBeenCalledOnce();
    expect(d.openApprovals('t')).toHaveLength(0);
    expect(guardEngineRelease(target)).toBe(false);
    expect(d.openApprovals('t')).toHaveLength(1);
  } finally { f.dispose(); }
});
