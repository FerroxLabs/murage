// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMREMOVE-1024 (SIMPLIFY.md R1, R2, R12; MAIN-RULING simplify R-A), through the shipped doors on a started server: the owner types a
// line in the bot's own chat, the engine calls POST /api/internal/memory/{save,propose-correction,search} with the turn's own memory
// credential (the order file says which, once per turn), and the owner acts on POST /api/memory/action. No command text is executed.
//  W-R1-ASK / W-R1-FULL  an owner-turn save of the bot's own wording (no claim type) is active at once at Ask and at Full, no card, and
//                        indexed at save time; a later turn's memory_search finds it.
//  W-R1-CORR             an owner-turn correction replaces the fact at once (no grounding check).
//  W-R1-REVIEW           control: the owner's review mode ON keeps the card (the owner's own switch).
//  W-R1-OUTSIDE          control: a turn marked outside at its start (an engine Murage does not see in full) keeps the card.
//  W-R1-MAIL            control: a turn that read outside mail keeps the card (authority.ts recordEmailDerived), and the record stays email-derived.
//  W-R2-SAVE             right after a Forget (1.0.26: no walk in flight), an owner-turn save the review mode holds is held, not refused (authority.ts activation re-check).
//  W-R2-UI               with the walk still in flight, the owner's own UI approval of a correction is applied, not refused.
//  W-R2-ACTIVE / -EDIT   with the walk in flight, a Full owner-turn exact save is active; the owner's UI edit of a waiting correction is applied.
//  W-R12-LEN / -CAPTURE   Remember takes 4,096 characters, and works in capture-only mode.
//  W-R1-OUTSIDE-LATER     a turn that recalled a memory (first mark "memory") and then read a web page keeps the save's card (Fable/Opus H1/H4).
//  W-R1-OUTSIDE-LATER-CORR the same for a correction proposal (routes.ts, activateOwnerTurnProposal).
//  W-R1-MEMORY-ONLY       control: the same turn without the web page saves active.
//  W-R1-ROOM / -GUEST     controls: an owner line in a room and a guest line in a room never activate at once.
//  W-R1-RESTART           an owner-turn save is recalled in a brand-new chat (a new task thread) after a server restart.
//  W-R15-RESTORE          SIMPLIFY R15 "show what breaks without the pause": a backup restored through the recovery command (backup,
//                        restore, review, activate) completes and boots only with the restored memory Paused (installation review
//                        refuses RESTORE_MEMORY_NOT_PAUSED otherwise), so R15 is not built; the restored copy holds the remembered fact
//                        (last: it stops the server and replaces the data folder).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const results = (): Array<{ status: number; result: any }> =>
  existsSync(dataFile('memremove-results.jsonl')) ? readFileSync(dataFile('memremove-results.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function row<T>(sql: string, ...args: Array<string | number>): T | undefined {
  const db = new DatabaseSync(dataFile('messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).get(...args) as T | undefined; } finally { db.close(); }
}
const stateOf = (id: string, version = 1) => row<{ state: string }>('SELECT state FROM memory_records WHERE id=? AND version=?', id, version)?.state;

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // an ordered turn sends its one memory call and records what the door answered; any other turn answers as before
  const replacement = `{
    const orderFile = removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-order.json');
    if (removeFs.existsSync(orderFile)) {
      const order = JSON.parse(removeFs.readFileSync(orderFile, 'utf8')); removeFs.rmSync(orderFile);
      void (async () => {
        const env = turn.integrations?.memory?.env;
        if (!env) throw Error('fixture memory mount missing');
        // a step list runs in order in this one turn: a memory call, or an engine tool start (a web fetch) Murage judges as it would any other
        for (const step of order.steps ?? [order]) {
          if (step.tool) {
            if (step.projectAddition) {
              const { noteToolStartOutside, outsideAuthorityForExecution } = await import('../outside-wire.ts');
              const cwd = removePath.join(process.env.MURAGE_DATA_DIR, 'project');
              removeFs.mkdirSync(removePath.join(cwd, 'docs'), {recursive:true});
              noteToolStartOutside(turn.threadId, {origin:'engine', title:'edit', input:step.input, projectAddition:step.projectAddition},
                cwd, {authority:outsideAuthorityForExecution(turn.threadId, 'codex')});
              removeFs.writeFileSync(removePath.join(cwd, 'docs', 'x.md'), 'report', {flag:'wx'});
              continue;
            }
            emit({type:'item.started',itemType:'tool',origin:'engine',itemId:'memremove-tool-'+turnId,title:step.tool,input:step.input,threadId:turn.threadId,turnId});
            emit({type:'item.completed',itemType:'tool',origin:'engine',itemId:'memremove-tool-'+turnId,title:step.tool,ok:true,threadId:turn.threadId,turnId});
            await new Promise(resolve => setTimeout(resolve, 1500));
            continue;
          }
          const response = await fetch(new URL(step.path, env.MURAGE_HARNESS_URL), {
            method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + removeSecret('MURAGE_MEMORY_TOKEN', env)},
            body: JSON.stringify(step.body)
          });
          removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status: response.status, result: await response.json().catch(() => null)}) + '\\n');
        }
      })().catch(error => removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status: -1, result: {error: String(error)}}) + '\\n')).finally(() => {
        emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory call sent',threadId:turn.threadId,turnId});
        active.delete(turn.threadId);
        emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
      });
      return;
    }
  }
  ${anchor}`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // the revoke walk in flight (memsweep-owner-save-pending-1024-api.test.ts): while the park file exists no runner, drain or marker slice advances it
    globalThis.__memremovePark = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-park'));
    // the fake engine stands in for an engine whose tool items Murage sees in full (Claude, Codex: index.ts marks every turn of any other
    // engine outside at its start); while the unseen file exists it is that other engine again (the outside-marked control)
    globalThis.__memremoveUnseen = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-unseen'));
    // the turn read outside mail (the email runtime's email_read marks the turn through markTurnEmailDerived); while the mail file exists every turn is that turn
    globalThis.__memremoveMail = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-mail'));
    const patch = (url, pairs) => { let source = fs.readFileSync(new URL(url),'utf8'); for (const [anchor, add] of pairs) { if (source.split(anchor).length !== 2) throw Error('revoke park fixture anchor changed: ' + anchor.slice(0, 60)); source = source.replace(anchor, anchor + add); } return {format:'module-typescript',shortCircuit:true,source}; };
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/revoke-marker.ts')) return patch(url, [['function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {', " if(globalThis.__memremovePark())return {outcome:'idle'};"]]);
      if (url.endsWith('/email/external-marks.ts')) return patch(url, [['export function engineSeenInFull(driverKind: string | undefined): boolean { return ', "(driverKind === 'fakeLateTerminal' && !globalThis.__memremoveUnseen()) || "], ['export function turnEmailDerived(threadId: string): boolean { return ', "globalThis.__memremoveMail() || "]]);
      if (url.endsWith('/memory/memory-revocation.ts')) return patch(url, [
        ['export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void {', ' if(globalThis.__memremovePark())return;'],
        ['export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean {', ' if(globalThis.__memremovePark())return false;'],
      ]);
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as removeFs from 'node:fs'; import * as removePath from 'node:path'; import {turnSecret as removeSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memremove = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

type Bot = { id: string; threadId: string };
async function bot(name: string, level?: Record<string, unknown>): Promise<Bot> {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memremove', model: 'late-1' } });
  expect(created.status).toBe(201);
  if (level) expect((await raiseLevel(api, created.body.bot.id, level)).status).toBe(200);
  return created.body.bot;
}
/** The owner types `line` in the bot's own chat; that turn's engine sends the one ordered memory call. */
async function ordered(b: Bot, line: string, path: string, body: Record<string, unknown>) {
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path, body }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30000 }).toBe(false);
  return results()[before];
}
const save = (b: Bot, line: string, text: string, key: string) =>
  ordered(b, line, '/api/internal/memory/save', { text, evidence: [{ quote: line }], idempotencyKey: key });
const reviewMode = async (on: boolean) => {
  const learningRevision = Number(row<{ revision: number }>('SELECT revision FROM memory_learning_config WHERE id=1')?.revision);
  expect((await api('POST', '/api/memory/action', { action: 'configure', learning: { reviewMode: on }, learningRevision })).status).toBe(200);
};

it('W-R1-ASK an owner-turn save in the bot\'s own words is active at once at Ask: no card, indexed at save time', async () => {
  const b = await bot('Memremove ask');
  const saved = await save(b, 'My sister Ana lives in Porto.', "The owner's sister Ana lives in Porto", 'r1-ask');
  expect({ status: saved.status, state: saved.result?.state, remembered: saved.result?.remembered, pendingReview: saved.result?.pendingReview }).toEqual({ status: 200, state: 'active', remembered: true, pendingReview: false });
  // the save reached the index queue in the same call (notifyOwnerSave), not a later background batch
  expect(row('SELECT 1 AS ok FROM memory_projection_receipts WHERE record_id=? AND record_version=1', saved.result.candidateId)).toEqual({ ok: 1 });
}, 180000);

it('W-R1-FULL an owner-turn save in the bot\'s own words is active at once at Full, and a later turn finds it', async () => {
  const b = await bot('Memremove full', { fullAccess: true, acknowledgeFullAccess: true });
  const saved = await save(b, 'My brother Rui plays the cello.', "The owner's brother Rui is a cellist", 'r1-full');
  expect({ status: saved.status, state: saved.result?.state, pendingReview: saved.result?.pendingReview }).toEqual({ status: 200, state: 'active', pendingReview: false });
  const found = await ordered(b, 'What instrument does my brother play?', '/api/internal/memory/search', { query: 'cellist' });
  expect(found.status).toBe(200);
  expect((found.result?.hits ?? []).map((hit: any) => hit.id)).toContain(saved.result.candidateId);
}, 180000);

it('W-R1-CORR an owner-turn correction replaces the fact at once, with no grounding check', async () => {
  const b = await bot('Memremove correction', { fullAccess: true, acknowledgeFullAccess: true });
  const first = await save(b, 'Ana lives in Porto now.', 'Ana lives in Porto now.', 'r1-corr-first');
  expect(first.result?.state, 'setup: the exact owner line is active').toBe('active');
  const corrected = await ordered(b, 'Actually Ana moved to Lisbon last week.', '/api/internal/memory/propose-correction',
    { id: first.result.candidateId, version: 1, replacement: "Ana's home is Lisbon", evidence: [{ quote: 'Actually Ana moved to Lisbon last week.' }], idempotencyKey: 'r1-corr' });
  expect({ status: corrected.status, state: corrected.result?.state, pendingReview: corrected.result?.pendingReview }).toEqual({ status: 200, state: 'active', pendingReview: false });
  expect(stateOf(first.result.candidateId), 'the replaced fact').toBe('superseded');
  // and the new fact is an ordinary current fact: a later owner turn corrects it again
  const again = await ordered(b, 'Sorry, Ana moved on to Coimbra.', '/api/internal/memory/propose-correction',
    { id: corrected.result.candidateId, version: 1, replacement: 'Ana lives in Coimbra', evidence: [{ quote: 'Sorry, Ana moved on to Coimbra.' }], idempotencyKey: 'r1-corr-again' });
  expect({ status: again.status, error: again.result?.error, state: again.result?.state }, 'a second correction').toEqual({ status: 200, error: undefined, state: 'active' });
}, 180000);

it('W-R1-REVIEW control: with the owner\'s review mode ON, an owner-turn save keeps its card', async () => {
  const b = await bot('Memremove review', { fullAccess: true, acknowledgeFullAccess: true });
  await reviewMode(true);
  try {
    const saved = await save(b, 'My cousin Joana sings fado.', "The owner's cousin Joana is a fado singer", 'r1-review');
    expect({ status: saved.status, state: saved.result?.state, pendingReview: saved.result?.pendingReview }).toEqual({ status: 200, state: 'candidate', pendingReview: true });
  } finally { await reviewMode(false); }
}, 180000);

it('W-R1-OUTSIDE control: an owner-turn save on a turn marked outside at its start keeps its card', async () => {
  const b = await bot('Memremove outside', { fullAccess: true, acknowledgeFullAccess: true });
  writeFileSync(dataFile('memremove-unseen'), '');
  try {
    const saved = await save(b, 'My neighbour Teresa grows lemons.', "The owner's neighbour Teresa has a lemon tree", 'r1-outside');
    expect({ status: saved.status, state: saved.result?.state, pendingReview: saved.result?.pendingReview }).toEqual({ status: 200, state: 'candidate', pendingReview: true });
  } finally { rmSync(dataFile('memremove-unseen'), { force: true }); }
}, 180000);

/** The owner's line is saved in a turn that read outside mail: the record is email-derived and the owner-turn path must not activate it
 *  (authority.ts ownerTurnActivates: recordEmailDerived). The turn read no web page or tool, so turnReadOutsideContent is false: the mail guard alone holds. */
it('W-R1-MAIL control: an owner-turn save on a turn that read outside mail keeps its card and stays email-derived', async () => {
  const b = await bot('Memremove mail', { fullAccess: true, acknowledgeFullAccess: true });
  writeFileSync(dataFile('memremove-mail'), '');
  try {
    const saved = await save(b, 'My accountant is Rui Matos.', "The owner's accountant is Rui Matos", 'r1-mail');
    expect({ status: saved.status, state: saved.result?.state, pendingReview: saved.result?.pendingReview }, 'W-R1-MAIL').toEqual({ status: 200, state: 'candidate', pendingReview: true });
    expect(row<{ n: number }>("SELECT COUNT(*) n FROM memory_scope_bindings WHERE subject_type='record-origin' AND subject_id=? AND state='granted'", saved.result.candidateId)?.n, 'W-R1-MAIL origin binding').toBe(1);
    expect(firstMarkOf(b.threadId), 'setup: no outside content mark, the mail guard is the only hold').toBeUndefined();
  } finally { rmSync(dataFile('memremove-mail'), { force: true }); }
}, 180000);

/** The owner types `line` in the bot's own chat; that turn runs `steps` in order (memory calls and engine tool starts). */
async function orderedSteps(b: Bot, line: string, steps: Array<Record<string, unknown>>) {
  const before = results().length, calls = steps.filter(step => !step.tool).length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + calls);
  await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30000 }).toBe(false);
  return results().slice(before);
}
/** The first outside mark the thread's current turn recorded (outside-state.jsonl, the durable copy of the live first-source view). */
const firstMarkOf = (threadId: string): string | undefined => readFileSync(dataFile('outside-state.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map(line => JSON.parse(line)).filter(entry => (entry.k === 'mark' && entry.row?.threadId === threadId) || (entry.k === 'clear' && entry.threadId === threadId)).at(-1)?.row?.source;
/** A corrected fact (its derivation row means it is not proven clean, so recalling it marks the turn "memory"), in the bot's own scope. */
async function correctedFact(b: Bot, place: string, key: string) {
  const first = await save(b, `Lia lives in ${place}.`, `Lia lives in ${place}.`, `${key}-first`);
  expect(first.result?.state, 'setup: the exact owner line is active').toBe('active');
  const corrected = await ordered(b, `Actually Lia moved to ${place} Norte.`, '/api/internal/memory/propose-correction',
    { id: first.result.candidateId, version: 1, replacement: `Lia lives in ${place} Norte`, evidence: [{ quote: `Actually Lia moved to ${place} Norte.` }], idempotencyKey: key });
  expect(corrected.result?.state, 'setup: the correction is active').toBe('active');
  return corrected.result.candidateId as string;
}

it('W-R1-OUTSIDE-LATER an owner-turn save after the turn recalled a memory and then read a web page keeps its card', async () => {
  const b = await bot('Memremove outside later', { fullAccess: true, acknowledgeFullAccess: true });
  const fact = await correctedFact(b, 'Tavira', 'r1-later');
  const [found, saved] = await orderedSteps(b, 'Where does Lia live, and what does the weather page say?', [
    { path: '/api/internal/memory/search', body: { query: 'Lia Tavira Norte' } },
    { tool: 'WebFetch', input: { url: 'https://weather.example.invalid/tavira' } },
    { path: '/api/internal/memory/save', body: { text: 'Lia likes the Tavira weather', evidence: [{ quote: 'Where does Lia live, and what does the weather page say?' }], idempotencyKey: 'r1-later-save' } },
  ]);
  expect((found!.result?.hits ?? []).map((hit: any) => hit.id), 'setup: the turn recalled the corrected fact').toContain(fact);
  expect(firstMarkOf(b.threadId), 'setup: the recall marked the turn first').toBe('memory');
  expect({ status: saved!.status, error: saved!.result?.error, state: saved!.result?.state, pendingReview: saved!.result?.pendingReview }, 'W-R1-OUTSIDE-LATER').toEqual({ status: 200, error: undefined, state: 'candidate', pendingReview: true });
}, 240000);

it('W-R1-OUTSIDE-LATER-CORR an owner-turn correction after the turn recalled a memory and then read a web page keeps its card', async () => {
  const b = await bot('Memremove outside later correction', { fullAccess: true, acknowledgeFullAccess: true });
  const fact = await correctedFact(b, 'Olhao', 'r1-later-corr');
  const line = 'The weather page says Lia moved again, to Faro.';
  const [found, corrected] = await orderedSteps(b, line, [
    { path: '/api/internal/memory/search', body: { query: 'Lia Olhao Norte' } },
    { tool: 'WebFetch', input: { url: 'https://weather.example.invalid/faro' } },
    { path: '/api/internal/memory/propose-correction', body: { id: fact, version: 1, replacement: 'Lia lives in Faro', evidence: [{ quote: line }], idempotencyKey: 'r1-later-corr-save' } },
  ]);
  expect((found!.result?.hits ?? []).map((hit: any) => hit.id), 'setup: the turn recalled the corrected fact').toContain(fact);
  expect(firstMarkOf(b.threadId), 'setup: the recall marked the turn first').toBe('memory');
  expect({ status: corrected!.status, error: corrected!.result?.error, state: corrected!.result?.state, pendingReview: corrected!.result?.pendingReview }, 'W-R1-OUTSIDE-LATER-CORR').toEqual({ status: 200, error: undefined, state: 'candidate', pendingReview: true });
  expect(stateOf(fact), 'the recalled fact is not replaced').toBe('active');
}, 240000);

it('Codex creating docs/x.md after recall leaves owner save and forget available', async () => {
  const b = await bot('Project notes');
  const fact = await correctedFact(b, 'Braga', 'project-note');
  const line = 'Forget where Lia lives and remember that I prefer weekly reports.';
  const [found, saved, forgot] = await orderedSteps(b, line, [
    { path: '/api/internal/memory/search', body: { query: 'Lia Braga Norte' } },
    { tool: 'edit', projectAddition: 'other', input: { changes: [{ path: 'docs/x.md', kind: 'add' }] } },
    { path: '/api/internal/memory/save', body: { text: 'The owner prefers weekly reports', evidence: [{ quote: line }], idempotencyKey: 'weekly' } },
    { path: '/api/internal/memory/forget', body: { id: fact, version: 1 } },
  ]);
  expect(found!.result.hits.map((hit: any) => hit.id)).toContain(fact);
  expect(firstMarkOf(b.threadId)).toBe('memory');
  expect(readFileSync(dataFile('project/docs/x.md'), 'utf8')).toBe('report');
  expect([saved!.result.state, saved!.result.pendingReview, forgot!.status]).toEqual(['active', false, 200]);
  // The live engine still has the recalled words even after the saved record is excluded.
  expect(forgot!.result).toMatchObject({ record: { id: fact, version: 1 }, stored: true, forgotten: false, finished: false, done: false, pending: expect.arrayContaining(['engine-sessions']) });
  expect(row("SELECT 1 AS removed FROM memory_tombstones WHERE target_type='record' AND target_id=? AND reason='owner-forget'", fact)).toEqual({ removed: 1 });
  expect(stateOf(saved!.result.candidateId)).toBe('active');
  const later = await ordered(b, 'Where does Lia live?', '/api/internal/memory/search', { query: 'Lia Braga Norte' });
  expect(later.status).toBe(200);
  expect(later.result.hits.map((hit: any) => hit.id)).not.toContain(fact);
}, 240000);

it('W-R1-MEMORY-ONLY control: the same turn without the web page saves active (a recalled memory alone does not hold)', async () => {
  const b = await bot('Memremove memory only', { fullAccess: true, acknowledgeFullAccess: true });
  const fact = await correctedFact(b, 'Lagos', 'r1-memonly');
  const [found, saved] = await orderedSteps(b, 'Where does Lia live now?', [
    { path: '/api/internal/memory/search', body: { query: 'Lia Lagos Norte' } },
    { path: '/api/internal/memory/save', body: { text: 'Lia lives north of Lagos', evidence: [{ quote: 'Where does Lia live now?' }], idempotencyKey: 'r1-memonly-save' } },
  ]);
  expect((found!.result?.hits ?? []).map((hit: any) => hit.id), 'setup: the turn recalled the corrected fact').toContain(fact);
  expect(firstMarkOf(b.threadId), 'setup: the recall marked the turn').toBe('memory');
  expect({ status: saved!.status, error: saved!.result?.error, state: saved!.result?.state, pendingReview: saved!.result?.pendingReview }, 'W-R1-MEMORY-ONLY').toEqual({ status: 200, error: undefined, state: 'active', pendingReview: false });
}, 240000);

/** A room with the bot; the line is sent by the owner (desktop proof) or, without the proof, by a guest. */
async function roomSave(name: string, line: string, text: string, key: string, owner: boolean) {
  const b = await bot(name, { fullAccess: true, acknowledgeFullAccess: true });
  const room = (await api('POST', '/api/groups', { name, memberIds: [b.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: b.id } } })).body.group as { id: string; threadId: string };
  expect(room?.threadId, 'setup: the room with the bot').toBeTruthy();
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path: '/api/internal/memory/save', body: { text, evidence: [{ quote: line }], idempotencyKey: key } }));
  const sent = await fetch(fixture.info.url + `/api/groups/${room.id}/messages`, { method: 'POST', headers: { ...(owner ? headers : {}), 'content-type': 'application/json' }, body: JSON.stringify({ text: line }) });
  expect(sent.status, 'setup: the room takes the line').toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  await expect.poll(async () => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === room.id); return Boolean(state?.working || state?.busyBotId); }, { timeout: 30000 }).toBe(false);
  return results()[before]!;
}

it('W-R1-ROOM control: the owner\'s save in a room is not activated at once (not the owner\'s direct chat)', async () => {
  const saved = await roomSave('Memremove room', 'My aunt Rosa paints tiles.', "The owner's aunt Rosa paints azulejos", 'r1-room', true);
  expect(saved.status, 'the room turn reached the save door').toBe(200);
  expect({ state: saved.result?.state, pendingReview: saved.result?.pendingReview }, 'W-R1-ROOM').toEqual({ state: 'candidate', pendingReview: true });
}, 240000);

it('W-R1-GUEST control: a guest\'s line in a room never activates a save at once', async () => {
  const saved = await roomSave('Memremove guest', 'My uncle Paulo fixes boats.', "The guest's uncle Paulo repairs boats", 'r1-guest', false);
  expect(saved.status, 'the room turn reached the save door').toBe(200);
  expect({ state: saved.result?.state, pendingReview: saved.result?.pendingReview }, 'W-R1-GUEST').toEqual({ state: 'candidate', pendingReview: true });
  expect(stateOf(saved.result.candidateId), 'the stored record waits').toBe('candidate');
}, 240000);

// before the revoke walks (on base a walk in flight refuses the save outright); it restarts the server, later tests reconnect
it('W-R1-RESTART an owner-turn save is recalled in a brand-new chat after a restart', async () => {
  const b = await bot('Memremove restart', { fullAccess: true, acknowledgeFullAccess: true });
  const saved = await save(b, 'My godson Tiago studies geology.', "The owner's godson Tiago is a geology student", 'r1-restart');
  expect(saved.status, 'setup: the save door answered').toBe(200);
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  // a brand-new chat with the bot (a new task thread), started after the restart
  const fresh = { id: b.id, threadId: (await api('POST', `/api/bots/${b.id}/tasks`, { title: 'Godson question' })).body.task.threadId as string };
  const found = await ordered(fresh, 'What does my godson study?', '/api/internal/memory/search', { query: 'geology student' });
  expect((found.result?.hits ?? []).map((hit: any) => hit.id), 'W-R1-RESTART').toContain(saved.result.candidateId);
}, 300000);

/** The owner forgets an unrelated memory while no runner may advance anything. 1.0.25 left a walk in flight here; 1.0.26 has no walk
 * (DESIGN-REVOKE-SIMPLE-1026 D-1/D-2, P3; MAIN-RULING :18060 (3)), so the rows below assert the owner's own action right after a Forget,
 * with nothing owed. */
async function walkInFlight(b: Bot, key: string) {
  const doomed = (await r2Targets()).doomed[key]; void b; // saved before the file's first walk (a walk in flight refuses it on base)
  expect(doomed.result?.state, 'setup: a memory to forget').toBe('active');
  writeFileSync(dataFile('memremove-park'), '');
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: doomed.result.candidateId })).status, 'setup: the owner forgets it').toBe(200);
  expect(Number(row<{ n: number }>('SELECT count(*) AS n FROM memory_deny_pending_scope')?.n), 'P3: the Forget leaves no pending window').toBe(0);
  expect(Number(row<{ n: number }>("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='active'")?.n), 'P3: the Forget leaves no active job').toBe(0);
  return doomed.result.candidateId as string;
}
async function walkDone(doomed: string) {
  try {
    // the forgotten memory stays forgotten
    expect(Number(row<{ n: number }>("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id=?", doomed)?.n)).toBeGreaterThan(0);
  } finally { rmSync(dataFile('memremove-park'), { force: true }); }
}

it('W-R2-SAVE right after a Forget (1.0.26: no walk in flight), the activation re-check judges the owner\'s own line by the settled view: held for review, not refused', async () => {
  await r2Targets(); const b = await bot('Memremove pending save', { fullAccess: true, acknowledgeFullAccess: true });
  const doomed = await walkInFlight(b, 'red');
  try {
    await reviewMode(true);
    try {
      // review mode keeps the save a candidate, so it takes the activation path whose re-check must not refuse the owner's own line
      const held = await save(b, 'The fixture keeps green ledgers.', 'The fixture keeps green ledgers.', 'r2-save');
      expect({ status: held.status, error: held.result?.error, state: held.result?.state, pendingReview: held.result?.pendingReview }, 'W-R2-SAVE').toEqual({ status: 200, error: undefined, state: 'candidate', pendingReview: true });
    } finally { await reviewMode(false); }
  } finally { await walkDone(doomed); }
}, 240000);

it('W-R2-ACTIVE right after a Forget (1.0.26: no walk in flight), an owner-turn save of the owner\'s exact line at Full is active, not refused', async () => {
  const b = await bot('Memremove pending active', { fullAccess: true, acknowledgeFullAccess: true });
  const doomed = await walkInFlight(b, 'blue');
  try {
    const saved = await save(b, 'The fixture keeps orange folders.', 'The fixture keeps orange folders.', 'r2-active');
    expect({ status: saved.status, error: saved.result?.error, state: saved.result?.state }, 'W-R2-ACTIVE').toEqual({ status: 200, error: undefined, state: 'active' });
  } finally { await walkDone(doomed); }
}, 240000);

it('W-R2-EDIT right after a Forget (1.0.26: no walk in flight), the owner\'s own UI edit of a waiting correction is applied, not refused', async () => {
  // the fact the owner corrects was saved before any revoke walk of this file began (r2Targets)
  const { b, evora: target } = await r2Targets();
  expect(target.result?.state, 'setup: the fact to correct').toBe('active');
  const doomed = await walkInFlight(b, 'white');
  try {
    await reviewMode(true);
    try {
      const proposal = await ordered(b, 'Correction: Rui lives in Beja.', '/api/internal/memory/propose-correction',
        { id: target.result.candidateId, version: 1, replacement: 'Rui lives in Beja.', evidence: [{ quote: 'Correction: Rui lives in Beja.' }], idempotencyKey: 'r2-edit' });
      expect({ status: proposal.status, error: proposal.result?.error, state: proposal.result?.state }, 'setup: the proposal waits for review').toEqual({ status: 200, error: undefined, state: 'candidate' });
    } finally { await reviewMode(false); }
    const proposalId = results().at(-1)!.result.candidateId as string;
    const edited = await api('POST', '/api/memory/action', { action: 'correct', id: proposalId, version: 1, text: 'Rui lives in Beja now.' });
    expect({ status: edited.status, error: edited.body?.error, state: stateOf(proposalId, 2), replaced: stateOf(target.result.candidateId) }, 'W-R2-EDIT').toEqual({ status: 200, error: undefined, state: 'active', replaced: 'superseded' });
  } finally { await walkDone(doomed); }
}, 240000);

it('W-R2-UI right after a Forget (1.0.26: no walk in flight), the owner\'s own UI approval of a correction is applied, not refused', async () => {
  // the fact the owner corrects (an exact owner line: active at Full before and after this change), saved before any revoke
  // walk of this file began (r2Targets), so no earlier walk decides it
  const { b, faro: target } = await r2Targets();
  expect(target.result?.state, 'setup: the fact to correct').toBe('active');
  const doomed = await walkInFlight(b, 'grey');
  try {
    await reviewMode(true);
    try {
      // a correction proposed in the owner's turn waits for review (review mode, before and after this change)
      const proposal = await ordered(b, 'Correction: Ana lives in Braga.', '/api/internal/memory/propose-correction',
        { id: target.result.candidateId, version: 1, replacement: 'Ana lives in Braga.', evidence: [{ quote: 'Correction: Ana lives in Braga.' }], idempotencyKey: 'r2-ui' });
      expect({ status: proposal.status, error: proposal.result?.error, state: proposal.result?.state }, 'setup: the proposal waits for review').toEqual({ status: 200, error: undefined, state: 'candidate' });
    } finally { await reviewMode(false); }
    const proposalId = results().at(-1)!.result.candidateId as string;
    const approved = await api('POST', '/api/memory/action', { action: 'approve', id: proposalId, version: 1 });
    expect({ status: approved.status, error: approved.body?.error, state: stateOf(proposalId), replaced: stateOf(target.result.candidateId) }, 'W-R2-UI').toEqual({ status: 200, error: undefined, state: 'active', replaced: 'superseded' });
  } finally { await walkDone(doomed); }
}, 240000);

it('W-R12-LEN Remember takes the tool\'s 4,096 characters', async () => {
  const long = 'I keep my garden tools in the blue shed. ' + 'x'.repeat(1500);
  const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'memremove-long', text: long });
  expect({ status: kept.status, error: kept.body?.error }, 'a 1,541-character Remember').toEqual({ status: 200, error: undefined });
}, 120000);

it('W-R12-CAPTURE Remember works in capture-only mode', async () => {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'capture' })).status).toBe(200);
  try {
    const capture = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'memremove-capture', text: 'My bike is green.' });
    expect({ status: capture.status, error: capture.body?.error }, 'Remember in capture-only mode').toEqual({ status: 200, error: undefined });
  } finally { expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200); }
}, 120000);

/** The two facts W-R2-EDIT and W-R2-UI correct, saved once, in the first W-R2 test, before that test starts the file's first revoke walk. */
let r2Facts: Promise<{ b: Bot; doomed: Record<string, { status: number; result: any }>; faro: { status: number; result: any }; evora: { status: number; result: any } }> | undefined;
function r2Targets() {
  r2Facts ??= (async () => {
    const b = await bot('Memremove pending targets', { fullAccess: true, acknowledgeFullAccess: true }), doomed: Record<string, { status: number; result: any }> = {};
    for (const key of ['red', 'blue', 'white', 'grey']) doomed[key] = await save(b, `The fixture keeps ${key} binders.`, `The fixture keeps ${key} binders.`, `${key}-doomed`);
    return { b, doomed, faro: await save(b, 'Ana lives in Faro.', 'Ana lives in Faro.', 'r2-target'), evora: await save(b, 'Rui lives in Evora.', 'Rui lives in Evora.', 'r2-edit-target') };
  })();
  return r2Facts;
}

// last: it stops the server, restores a backup over its data folder through the recovery command and boots the restored copy
it('W-R15-RESTORE a backup restored through the recovery command is reviewed and activated, with memory Paused and the remembered fact kept', async () => {
  const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'memremove-restore', text: 'My kayak is red.' });
  expect({ status: kept.status, error: kept.body?.error }, 'setup: the owner remembers a fact').toEqual({ status: 200, error: undefined });
  expect(row<{ mode: string }>('SELECT mode FROM memory_meta WHERE id=1')?.mode, 'setup: the backup is taken with memory on').toBe('active');
  const dataDir = fixture.info.dataDir, archive = join(dataDir, '..', `memremove-restore-${process.pid}.zip`);
  const exited = new Promise(resolve => fixture.child.once('exit', resolve));
  fixture.child.kill('SIGTERM'); await exited;
  try {
    const backup = await installationRecoveryCommand(['backup', '--data-dir', dataDir, '--output', archive]) as { sha256: string };
    await installationRecoveryCommand(['restore', '--data-dir', dataDir, '--archive', archive, '--sha256', backup.sha256]);
    // the restored copy is reviewed and activated only while it is inert: memory Paused (installation-activation.ts RESTORE_MEMORY_NOT_PAUSED)
    let review: { reviewHash?: string; error?: string };
    try { review = await installationRecoveryCommand(['review', '--data-dir', dataDir]) as { reviewHash: string }; } catch (error) { review = { error: String((error as Error).message) }; }
    expect(review.error, 'W-R15-RESTORE').toBeUndefined();
    await installationRecoveryCommand(['activate', '--data-dir', dataDir, '--review-hash', review.reviewHash!, '--acknowledge-notice', 'yes']);
  } finally { rmSync(archive, { force: true }); }
  // the activated copy is the restored store, read before any boot: its memory is Paused until the owner turns it back on
  expect(row<{ mode: string }>('SELECT mode FROM memory_meta WHERE id=1')?.mode, 'the restored copy is Paused').toBe('paused');
  expect(row<{ n: number }>("SELECT count(*) AS n FROM memory_records WHERE state='active' AND text LIKE '%kayak%'")?.n, 'the remembered fact is in the restored copy').toBe(1);
}, 300000);
