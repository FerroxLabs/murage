// SPDX-License-Identifier: AGPL-3.0-or-later
// H206: a wipe card answered Allow whose release the final writer refuses stays open with why=wipe and its new target.
// A refused release is not a delivery failure; an ordinary failed delivery still ends through the one failed-card path.
// Payloads are inert; only links in the isolated scratch directory change.
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempDir } from '../testing/cleanup.ts';
import { guardEngineRelease, holdEnginePermissionReply } from './provider-release.ts';
import { PERMISSION_REPLY_TOO_LARGE } from '../permission-reply.ts';
import { fixture, d, baseCard, card } from './fixture.ts';
import { installWipeContextReader } from '../wipe/context.ts';
// Two protected folders a link is moved between. Windows has no /etc or /usr: there it is a home folder and Murage's data folder,
// both made here, reached through a junction. On Mac the /etc alias is resolved before the links are added.
const WIN = process.platform === 'win32';
const places = WIN ? realpathSync.native(mkdtempSync(join(tmpdir(), 'release-places-'))) : '';
const FIRST = WIN ? join(places, 'a', 'spot') : realpathSync('/etc'), SECOND = WIN ? join(places, 'b', 'spot') : '/usr';
let restore = () => {};
if (WIN) {
  mkdirSync(FIRST, { recursive: true }); mkdirSync(SECOND, { recursive: true });
  beforeAll(() => { restore = installWipeContextReader(() => ({ home: FIRST, dataDir: SECOND })); });
  afterAll(async () => { restore(); await removeTempDir(places); });
}
const linkTo = (target: string, link: string) => symlinkSync(target, link, WIN ? 'junction' : 'dir');
// A file delete of `notes/` follows the link on Mac and Linux. On Windows it takes away only the junction itself, so there the
// junction stands one folder higher and the protected folder is named below it.
const linkAbove = (target: string, link: string) => linkTo(WIN ? dirname(target) : target, link);
const DELETED = WIN ? 'notes/spot' : 'notes/';
const FAILED = 'The tool permission could not be delivered. Nothing was confirmed.';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await removeTempDir(root); });
const failedRows = (f: ReturnType<typeof fixture>) => f.store.messagesFor('t').filter(m => m.kind === 'text' && m.text === FAILED);
/** deliveryEnded is called only by endFailed, the one failed-card terminal. */
const endedSpy = (f: ReturnType<typeof fixture>) => { const deliveryEnded = vi.fn(); d.installDecisionHost({ store: f.store, view: () => ({ title: 'Action', subtitle: 'Fixture' }), deliveryEnded });
  d.installEngineApprovalBuilder(r => ({ options: r.snapshot?.event.choices ?? ['Allow', 'Deny'] })); return deliveryEnded; };

it('H206 a refused wipe release keeps the card open with its new target and is not a delivery failure', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-reopen-')); roots.push(cwd);
  const link = join(cwd, 'notes'); linkAbove(FIRST, link);
  const input = { path: DELETED, cwd }, f = fixture(); let released: boolean | undefined, native: Parameters<typeof guardEngineRelease>[0] | undefined;
  try {
    const ref = card(d.decide(f.open('reopen', input, { tool: 'delete_file', toolCall: { name: 'delete_file', input } }), baseCard));
    await d.presentApproval(ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    f.respond.mockImplementation(async target => {
      unlinkSync(link); linkAbove(SECOND, link);
      native = target; released = guardEngineRelease(target);
      return { state: 'failed' };
    });
    await expect(d.answerApproval(ref, { behavior: 'allow' })).resolves.toBeUndefined();
    expect(released).toBe(false);
    const open = d.openApprovals('t'); expect(open).toHaveLength(1);
    expect(open[0].why).toBe('wipe');
    const held = JSON.parse((f.db.prepare('SELECT evidence FROM approval_records WHERE id=?').get(open[0].ref.approvalId) as { evidence: string }).evidence).releaseEvidence;
    expect(held.inspection.wipes[0].resolvedTargets).toEqual([SECOND]);
    expect(d.readApprovalExecution(open[0].ref).delivery).toBe('none');
    const shown = f.store.messageById('t', open[0].chatMessageId)?.card;
    expect(shown?.answered).toBeUndefined(); expect(shown?.dismissed).toBeFalsy();
    // MAIN :25867: the renewed card itself names the new target the owner is now approving.
    expect(shown?.held).toContain(SECOND);
    expect(failedRows(f)).toEqual([]); expect(f.interrupt).not.toHaveBeenCalled();
    // The refused answer leaves no release approval on the entry (the hold clears it), so a native recheck before the new card is answered gets no release.
    expect(guardEngineRelease(native!)).toBe(false);
  } finally { f.dispose(); }
});

it('H206 a refused wipe release through a link to a link keeps the card open with its new target', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-reopen-chain-')); roots.push(cwd);
  const hop = join(cwd, 'hop'); linkAbove(FIRST, hop); linkTo(hop, join(cwd, 'notes'));
  const input = { path: DELETED, cwd }, f = fixture(); let released: boolean | undefined;
  try {
    const outcome = d.decide(f.open('chain', input, { tool: 'delete_file', toolCall: { name: 'delete_file', input } }), baseCard);
    const ref = card(outcome);
    await d.presentApproval(ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    f.respond.mockImplementation(async target => {
      unlinkSync(hop); linkAbove(SECOND, hop);
      released = guardEngineRelease(target);
      return { state: 'failed' };
    });
    await expect(d.answerApproval(ref, { behavior: 'allow' })).resolves.toBeUndefined();
    expect(released).toBe(false);
    const open = d.openApprovals('t'); expect(open).toHaveLength(1);
    expect(f.store.messageById('t', open[0].chatMessageId)?.card?.held).toContain(SECOND);
    expect(failedRows(f)).toEqual([]);
  } finally { f.dispose(); }
});

it('H206 the renewed card names the wipe destination in full and not an option value', async () => {
  // ASTRA r5 precheck: the fingerprint also probes option values; only the bound destination is the new target.
  const cwd = mkdtempSync(join(tmpdir(), 'release-reopen-dest-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out')); const link = join(cwd, 'out/notes'); linkTo(FIRST, link);
  writeFileSync(join(cwd, 'never'), 'inert');
  const input = { command: 'rm -rf --interactive=never out/notes/', cwd }, f = fixture();
  try {
    const outcome = d.decide(f.open('dest', input, { tool: 'Bash', toolCall: { name: 'Bash', input } }), baseCard);
    if (outcome.kind !== 'card') throw Error('wipe card required');
    await d.presentApproval(outcome.ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    unlinkSync(link); linkTo(SECOND, link);
    await d.answerApproval(outcome.ref, { behavior: 'allow' });
    expect(f.respond).not.toHaveBeenCalled();
    const open = d.openApprovals('t'); expect(open).toHaveLength(1); expect(open[0].why).toBe('wipe');
    const held = String(f.store.messageById('t', open[0].chatMessageId)?.card?.held);
    expect(held).toContain(`New target: ${SECOND}`);
    expect(held).not.toContain(join(cwd, 'never'));
  } finally { f.dispose(); }
});

it('H206 the renewed card lists every destination, the retargeted one after 21 ordinary ones included', async () => {
  // ASTRA r5 precheck pass 2: no count cap may hide the destination the owner must review.
  const cwd = mkdtempSync(join(tmpdir(), 'release-reopen-many-')); roots.push(cwd);
  mkdirSync(join(cwd, 'out')); const link = join(cwd, 'out/notes'); linkTo(FIRST, link);
  const plain = Array.from({ length: 21 }, (_, i) => `d${String(i).padStart(2, '0')}`); for (const dir of plain) mkdirSync(join(cwd, dir));
  const input = { command: `rm -rf ${plain.join(' ')} out/notes/`, cwd }, f = fixture();
  try {
    const outcome = d.decide(f.open('many', input, { tool: 'Bash', toolCall: { name: 'Bash', input } }), baseCard);
    if (outcome.kind !== 'card') throw Error('wipe card required');
    await d.presentApproval(outcome.ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    unlinkSync(link); linkTo(SECOND, link);
    await d.answerApproval(outcome.ref, { behavior: 'allow' });
    expect(f.respond).not.toHaveBeenCalled();
    const open = d.openApprovals('t'); expect(open).toHaveLength(1);
    const held = String(f.store.messageById('t', open[0].chatMessageId)?.card?.held);
    expect(held).toContain(SECOND);
  } finally { f.dispose(); }
});

it('H206 a reply-hold card whose transport then throws stays open as the deny-only card, with no failed line', async () => {
  const f = fixture('ask');
  try {
    const ref = card(d.decide(f.open('hold'), baseCard));
    await d.presentApproval(ref, { title: 'Action', subtitle: 'Fixture' });
    f.respond.mockImplementation(async target => {
      expect(holdEnginePermissionReply(target, PERMISSION_REPLY_TOO_LARGE)).toBe(true);
      throw Object.assign(new Error('transport closed'), { terminal: true });
    });
    await expect(d.answerApproval(ref, { behavior: 'allow' })).resolves.toBeUndefined();
    const open = d.openApprovals('t'); expect(open).toHaveLength(1); expect(open[0].action.options).toEqual(['Deny']);
    expect(failedRows(f)).toEqual([]); expect(f.interrupt).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it('H206 an ordinary failed delivery still ends through the failed-card path with its line', async () => {
  const f = fixture('ask'), deliveryEnded = endedSpy(f);
  try {
    const ref = card(d.decide(f.open('plain'), baseCard));
    await d.presentApproval(ref, { title: 'Action', subtitle: 'Fixture' });
    f.respond.mockResolvedValueOnce({ state: 'failed' });
    await expect(d.answerApproval(ref, { behavior: 'allow' })).resolves.toBeUndefined();
    expect(d.openApprovals('t')).toHaveLength(0);
    expect(d.readApprovalExecution(ref).delivery).toBe('failed');
    expect(f.store.messageById('t', d.readApproval(ref.approvalId)!.chatMessageId)?.card?.answered).toBe(FAILED);
    expect(failedRows(f)).toHaveLength(1); expect(deliveryEnded).toHaveBeenCalledOnce();
  } finally { f.dispose(); }
});

it('H206 a wipe release the guard lets through whose delivery fails still ends through the failed-card path', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-reopen-')); roots.push(cwd);
  linkAbove(FIRST, join(cwd, 'notes'));
  const input = { path: DELETED, cwd }, f = fixture(), deliveryEnded = endedSpy(f); let released: boolean | undefined;
  try {
    const ref = card(d.decide(f.open('released', input, { tool: 'delete_file', toolCall: { name: 'delete_file', input } }), baseCard));
    await d.presentApproval(ref, { title: 'Wipe', subtitle: 'Inert fixture' });
    f.respond.mockImplementation(async target => { released = guardEngineRelease(target); return { state: 'failed' }; });
    await expect(d.answerApproval(ref, { behavior: 'allow' })).resolves.toBeUndefined();
    expect(released).toBe(true);
    expect(d.openApprovals('t')).toHaveLength(0);
    expect(deliveryEnded).toHaveBeenCalledOnce(); expect(failedRows(f)).toHaveLength(1);
  } finally { f.dispose(); }
});
