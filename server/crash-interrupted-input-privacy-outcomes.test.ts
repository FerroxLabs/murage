// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-crashinput (H223). Producer of the interrupted input: the owner send route; consumer: the next retained turn's prompt.
// The server is killed (SIGKILL, a real crash) while the engine holds a turn whose input it was handed; after the restart the next owner
// message in the same kept engine session must not hand the engine that interrupted input again, by recall or otherwise.
// Owner: q1026-crashinput (H223). Producer of the interrupted input: the owner send route; consumer: the next retained turn's prompt.
// The server is killed (SIGKILL, a real crash) while the engine holds a turn whose input it was handed; after the restart the next owner
// message in the same kept engine session must not hand the engine that interrupted input again, by recall or otherwise.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { replyHiddenFromBots } from './memory/revoke-commit.ts';
import { proofWorld } from './session-proof-world.ts';
import { toolsLoadingRow } from './testing/tools-loading-row.ts';
import { TURN_INTERRUPTED_NOTE } from './turn-outcome.ts';
import { featureOffLine } from './feature-off.ts';
import { isMurageVoice } from './murage-voice.ts';

const FIXTURE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');

// r35 decision site send's undelivered line (server/decision/implementation.ts, the !accepted branch after the delivery loop): the engine
// cannot take an answer and Murage writes its own line while the engine still waits on the ask. At No limits a declined host-computer ask is
// refused (publishRefusal) and the deny itself is not taken (send, no card row), so the undelivered line follows the refusal line. Neither is
// an answer: a crash before the engine replies must still mark the turn and keep its input out of the next prompt. The test-only seam
// index.ts testDeliveryLost (the one undelivered-card-attention.test.ts uses) loses the engine side of every ask while the file exists;
// everything else is real: send, decision, refusal, SIGKILL, restart, next send.
// A later steer after a visible card is exercised separately below.
it('a server killed after the undelivered line of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('acp', 'none', `
    const lostPath=(await import('node:path')).join, lostFs=await import('node:fs');
    process.env.FAKE_ACP_MODE='permission';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId: 'host_computer_1', kind: 'host_computer', title: 'host_computer', rawInput: { command: 'printf fixture' } });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=lostPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=lostPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    globalThis[Symbol.for('murage.approvalAttention.testProbe')] = () => ({ deliveryLost: () => lostFs.existsSync(lostPath(process.env.MURAGE_DATA_DIR,'fixture-delivery-lost')) });
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate'), lost = join(dir, 'fixture-delivery-lost');
    // server/decision/implementation.ts REFUSAL and the undelivered line
    const refused = 'Murage could not confirm this request. Nothing was run.';
    const undelivered = 'The tool permission could not be delivered. Nothing was confirmed.';
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const busy = async (id: string) => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === id)?.busy;
    const { instances } = await w.api('GET', '/api/instances');
    const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { browser: false, composio: false, autoReview: 'off' });
      await w.api('PATCH', `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true });
      await w.api('PATCH', `/api/bots/${bot.id}`, { hostComputerConsent: 'declined', computer: null, acknowledgeLocalAuto: true });
      return bot as { id: string; threadId: string };
    };
    // the engine's own answer: not one of Murage's lines, by text and by the stored row
    const engineReply = (thread: string, row: Row) => row.role === 'bot' && row.kind === 'text' && Boolean(row.text) && ![refused, undelivered].includes(row.text!) && !isMurageVoice(JSON.parse(w.read(db => (db.prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(thread, row.id) as { json: string }).json)));
    const bot = await made('Undelivered fixture'), other = await made('Undelivered control');
    // the answered control: the same refused ask while the engine can take the deny, then the engine's actual reply and no undelivered line
    writeFileSync(gate, 'released');
    const control = 'Unrelated accepted fixture input.';
    await w.api('POST', `/api/bots/${other.id}/messages`, { threadId: other.threadId, text: control });
    await expect.poll(async () => (await page(other.threadId)).some(row => engineReply(other.threadId, row)), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => busy(other.id), { timeout: 15_000 }).not.toBe(true);
    const answered = await page(other.threadId), asked = answered.find(row => row.text === control)!;
    expect(answered.slice(answered.indexOf(asked) + 1).filter(row => row.kind === 'text' && !engineReply(other.threadId, row)).map(row => row.text)).toEqual([refused]);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    // the engine side of the ask is lost: the deny is not taken and Murage says so, while the engine still holds its reply
    writeFileSync(lost, 'lost');
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.text === undelivered), { timeout: 30_000 }).toBe(true);
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    expect(before.slice(before.indexOf(input) + 1).filter(row => row.kind === 'text').map(row => row.text)).toEqual([refused, undelivered]);
    expect(await busy(bot.id)).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    unlinkSync(lost);
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.tool?.name === TURN_INTERRUPTED_NOTE), { timeout: 30_000 }).toBe(true);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    // the answered control keeps its input and its reply, and gets no marker
    const others = await page(other.threadId);
    expect(others.some(row => engineReply(other.threadId, row))).toBe(true);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// arb-h223-r4 (MAIN :28231/:28232, Astra e0853ffc0d): hanging up a call during a live turn posts the call's note (index.ts call-note route),
// an owner row that is no turn's input. At e0853ffc0d it took the turn's tracking (message-db.ts writeActiveLeaf) and became the recovery head,
// so a crash hid the note and left the input in replay and recall; the note also repeated the words sent to the engine (call-note.ts said).
// Real send, real POST /call-note, SIGKILL and restart, then the next prompt. Rows: hang-up mid-turn, a live steer then hang-up, hang-up then
// a live steer (recovery's walk from the steer must step over the note, store.ts withholdInterruptedInputs), and the
// controls (the turn answers after the hang-up; no live turn, the note keeps every word).
it.each(['mid-turn', 'handed-down', 'steer', 'steer-after', 'answered', 'idle'])('a call ended during a turn not yet answered leaves the turn tracked and its words out of the note (%s)', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const notePath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=notePath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=notePath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    process.env.FAKE_ACP_INTERJECT='fallback';
    process.env.FAKE_ACP_LATE_ECHO_MS='60000';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=30`)).messages;
    const busy = async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy === true;
    const bot = await w.bot();
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    const killed = 'Interrupted private fixture input.', steer = 'Interrupted private fixture steer.', callOnly = 'Call-only fixture question.';
    const inputs = mode === 'idle' ? [] : mode === 'steer' || mode === 'steer-after' ? [killed, steer] : [killed];
    if (mode !== 'idle') {
      unlinkSync(gate);
      await send(killed);
      await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
      if (mode === 'steer') expect((await send(steer)).steered).toBe(true);
    }
    // each ask the call sent to the engine (CallView sendFromCall(said, said)) and one the host answered on the call
    const asked = mode === 'idle' ? ['Idle fixture call ask.'] : mode === 'steer-after' ? [killed] : inputs;
    // handed-down: the host handed the owner's exact words down (voice-host.ts hand_down request), and reworded another: mid-turn the note
    // leaves both out (laptop MAIN :28478 option A), checked after the crash so the reworded phrasing is proven out of recall
    const reworded = 'Reworded fixture call ask.';
    const log = mode === 'handed-down'
      ? [{ said: killed, outcome: 'handed_down', detail: killed }, { said: reworded, outcome: 'handed_down', detail: 'Fixture request as the host put it.' }, { said: callOnly, outcome: 'answered', detail: 'Fixture call answer.' }]
      : [...asked.map(said => ({ said, outcome: 'engine' })), { said: callOnly, outcome: 'answered', detail: 'Fixture call answer.' }];
    expect((await w.api('POST', `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: 60_000, log })).written).toBe(true);
    const note = (await page()).findLast(row => row.role === 'user' && row.text?.includes(callOnly))!;
    // while the turn runs the note leaves out the words already sent to the engine; with no live turn it keeps them all
    if (mode !== 'handed-down') expect(note.text).toBe(mode === 'idle' ? `Idle fixture call ask.\n${callOnly}` : callOnly);
    if (mode === 'steer-after') expect((await send(steer)).steered).toBe(true);
    if (mode === 'answered') {
      writeFileSync(gate, 'released');
      await expect.poll(async () => (await page()).at(-1)?.role === 'bot' && !(await busy()), { timeout: 45_000 }).toBe(true);
    }
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    const interrupted = mode !== 'answered' && mode !== 'idle';
    if (interrupted) await expect.poll(async () => (await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const rows = await page();
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE), JSON.stringify(rows.slice(-8))).toHaveLength(interrupted ? 1 : 0);
    // the turn's own inputs are withheld; the note (the owner's call words, no turn's input) never is
    expect(inputs.map(text => w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === text)!.id)))).toEqual(inputs.map(() => interrupted));
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, note.id))).toBe(false);
    // the owner's phrasing of a reworded hand-down is in no row recall can read after the crash, and the note keeps only the call's own words
    if (mode === 'handed-down') expect(rows.filter(row => row.role === 'user' && row.text?.includes(reworded) && !w.read(db => replyHiddenFromBots(db, bot.threadId, row.id))).map(row => row.text)).toEqual([]);
    if (mode === 'handed-down') expect(note.text).toBe(callOnly);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    if (interrupted) expect(after.filter(prompt => inputs.some(text => prompt.includes(text)))).toEqual([]);
    // a second restart marks nothing again
    await w.fixture.restart(); await w.login();
    await w.acceptedTurn(bot, 'Accepted fixture input after the second restart.');
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(interrupted ? 1 : 0);
  } finally { await w.fixture.close(); }
}, 240_000);

// arb-h223-r4 step 1, the other two non-turn owner rows (MAIN :28246): the intake answer (index.ts intake route) and the first-run setup
// echo (index.ts echoSetupAnswer, the Chief's thread) are owner lines written while a turn may be running and are no turn's input. Before
// they were marked they took the turn's tracking (message-db.ts writeActiveLeaf), so a crash withheld them and left the input in replay.
// Real send on a live gated turn, the real route, SIGKILL and restart, then the next prompt.
it.each(['intake', 'setup-echo'])('an owner row written by %s during a turn not yet answered leaves the turn tracked', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const rowPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=rowPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=rowPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string }; card?: { intake?: unknown; answered?: string; dismissed?: boolean } };
    let bot = await w.bot();
    if (mode === 'setup-echo') {
      const { chiefBotId } = await w.api('GET', '/api/setup');
      const { bots } = await w.api('GET', '/api/bots?messages=0');
      const chief = bots.find((row: { id: string }) => row.id === chiefBotId);
      const { instances } = await w.api('GET', '/api/instances');
      const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
      await w.api('PATCH', `/api/bots/${chief.id}`, { computer: 'off', browser: false, composio: false, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      bot = { id: chief.id, threadId: chief.threadId };
    }
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=60`)).messages;
    const card = (await page()).find(row => row.card?.intake && row.card.answered === undefined && !row.card.dismissed);
    if (mode === 'intake') expect(card, 'the new bot opens with its intake question').toBeTruthy();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    const killed = 'Interrupted private fixture input.', said = mode === 'intake' ? 'Fixture intake answer.' : 'Fixture Owner';
    unlinkSync(gate);
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    if (mode === 'intake') await w.api('POST', `/api/bots/${bot.id}/intake`, { messageId: card!.id, text: said });
    else await w.api('POST', '/api/setup/answer', { step: 'hello', answer: said });
    const row = (await page()).findLast(entry => entry.role === 'user' && entry.text === said);
    expect(row, `${mode} wrote the owner's line`).toBeTruthy();
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page()).filter(entry => entry.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const rows = await page();
    // the turn's input is withheld; the owner's line from the other route (no turn's input) never is
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(entry => entry.text === killed)!.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, row!.id))).toBe(false);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect(rows.filter(entry => entry.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
  } finally { await w.fixture.close(); }
}, 240_000);

// MAIN :28449 (arb-h223-r4 empty note): a call hung up mid-turn whose every ask went to the engine leaves no owner words in its note, so
// the route writes no owner row, only Murage's call-ended line, and the live turn keeps its tracking: a crash withholds the input once.
it('a call ended during a turn whose every ask went to the engine writes no owner words and leaves the turn tracked (empty note)', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const emptyPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=emptyPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=emptyPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const bot = await w.bot();
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=60`)).messages;
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    const killed = 'Interrupted private fixture input.';
    unlinkSync(gate);
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    const owners = (await page()).filter(row => row.role === 'user').length;
    expect((await w.api('POST', `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: 60_000, log: [{ said: killed, outcome: 'engine' }] })).written).toBe(true);
    // the note's only words are the turn's own input: no owner row repeats them
    expect((await page()).filter(row => row.role === 'user')).toHaveLength(owners);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const rows = await page();
    expect(rows.filter(row => row.text?.includes(killed)).map(row => w.read(db => replyHiddenFromBots(db, bot.threadId, row.id)))).toEqual([true]);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
  } finally { await w.fixture.close(); }
}, 240_000);

// arb-h223-r4 rows after the hang-up (MAIN :28449/:28602). after-output: the engine has already shown output for the live turn (a running tool,
// FAKE_ACP_GATED_TOOL) when the call ends, so the turn's input no longer carries the tracking; before the note was stamped it took the tracking
// as the only tracked row, and the crash marked the call interrupted and withheld the owner's call words. stopped (control): the owner's Stop is
// confirmed (the bot is idle again) after the hang-up and before the crash. stopped before output (control, MAIN :28686): the same confirmed Stop
// while the engine has shown nothing yet. Either way the restart marks nothing and withholds nothing.
it.each(['after-output', 'stopped', 'stopped before output'])('a call ended during a turn, then %s before a crash, leaves no marker and the note visible', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const outPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    if (${JSON.stringify(mode)} !== 'stopped before output') process.env.FAKE_ACP_GATED_TOOL='1';
    process.env.FAKE_ACP_GATE_FILE=outPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=outPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const bot = await w.bot();
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=60`)).messages;
    const busy = async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy === true;
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    const killed = 'Interrupted private fixture input.', callOnly = 'Call-only fixture question.';
    unlinkSync(gate);
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // the engine's running tool is on the page after the input while the turn is still live
    const output = async () => { const rows = await page(); return rows.slice(rows.findIndex(row => row.text === killed) + 1).filter(row => row.role === 'bot' && row.tool && row.tool.name !== TURN_INTERRUPTED_NOTE).length; };
    if (mode === 'stopped before output') expect(await output()).toBe(0);
    else await expect.poll(output, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(await busy()).toBe(true);
    // the host answered the call's one ask itself (the engine-word filter has its own row, W:918)
    const log = [{ said: callOnly, outcome: 'answered', detail: 'Fixture call answer.' }];
    expect((await w.api('POST', `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: 60_000, log })).written).toBe(true);
    const note = (await page()).findLast(row => row.role === 'user' && row.text?.includes(callOnly))!;
    expect(note.text).toBe(callOnly);
    if (mode !== 'after-output') {
      await w.api('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    }
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await w.acceptedTurn(bot, 'Accepted fixture input after the crash.');
    const rows = await page();
    // the owner's call words stay visible to recall and the call is not marked interrupted
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, note.id))).toBe(false);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE), JSON.stringify(rows.slice(-8))).toHaveLength(0);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === killed)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A permission card is engine output. A steer accepted after it is new input that Murage's delivery status cannot answer.
it.each(['failed card', 'failed record'])('a server killed after a %s keeps the later steer out of recall', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const lostPath=(await import('node:path')).join, lostFs=await import('node:fs');
    process.env.FAKE_ACP_MODE=lostFs.existsSync(lostPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate'))?'happy':'permission';
    process.env.FAKE_ACP_INTERJECT='fallback';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId: 'fixture_1', kind: 'execute', title: 'Run fixture', rawInput: { command: 'touch fixture.txt' } });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=lostPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=lostPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    globalThis[Symbol.for('murage.approvalAttention.testProbe')] = () => ({ deliveryLost: () => lostFs.existsSync(lostPath(process.env.MURAGE_DATA_DIR,'fixture-delivery-lost')) });
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate'), lost = join(dir, 'fixture-delivery-lost');
    const cardFailure = mode === 'failed card';
    const notice = cardFailure ? 'The tool permission could not be delivered. Nothing was confirmed.' : 'Murage could not confirm this request. Nothing was run.';
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string }; card?: { requestHandle?: string } };
    const bot = await w.bot(), thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}/tasks/${thread}`, { autoApprove: false, fullAccess: false, noLimits: false });
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text });
    const other = await w.bot();
    await w.api('PATCH', `/api/bots/${other.id}/tasks/${other.threadId}`, { noLimits: true, acknowledgeNoLimits: true });
    writeFileSync(gate, 'released');
    const control = 'Completed fixture input.';
    await w.acceptedTurn(other, control);
    const answered = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${other.threadId}/messages?limit=30`)).messages;
    expect((await answered()).some(row => row.text === 'hello from fake acp')).toBe(true);
    unlinkSync(gate);
    const first = 'Fixture request before a card.', killed = 'Interrupted private steer.';
    await send(first);
    await expect.poll(async () => (await page()).some(row => row.card?.requestHandle), {timeout: 30_000}).toBe(true);
    const card = (await page()).find(row => row.card?.requestHandle)!;
    expect((await send(killed)).steered).toBe(true);
    const input = (await page()).find(row => row.text === killed)!;
    expect(w.read(db => !!db.prepare('SELECT 1 FROM direct_turn_inflight WHERE thread_id=? AND turn_id=?').get(thread, input.id))).toBe(true);
    if (cardFailure) writeFileSync(lost, 'lost');
    else w.write(db => db.exec("CREATE TRIGGER fixture_fail BEFORE UPDATE OF answer_id ON approval_records WHEN NEW.delivery='pending' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"));
    const proof = await (await fetch(w.fixture.info.url+'/api/desktop-secret')).json() as {secret:string};
    const result = await fetch(w.fixture.info.url+`/api/bots/${bot.id}/respond`, { method: 'POST', headers: { 'content-type':'application/json', 'x-murage-surface':'desktop', 'x-murage-surface-secret':proof.secret }, body: JSON.stringify({ requestHandle: card.card!.requestHandle, action: 'allow' }) });
    expect(result.status).toBe(cardFailure ? 503 : 500);
    expect(await result.json()).toMatchObject(cardFailure ? { code: 'delivery_failed_terminal' } : { error: 'fixture failure' });
    if (cardFailure) unlinkSync(lost);
    else w.write(db => db.exec('DROP TRIGGER fixture_fail'));
    const rows = await page();
    expect(rows.slice(rows.findIndex(row => row.id === input.id) + 1).filter(row => row.kind === 'text').map(row => row.text)).toEqual([notice]);
    expect(w.rpc().some(row => row.method === '_fuigo/interject' && row.params.text.includes(killed))).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect((await page()).some(row => row.text === 'hello from fake acp')).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, input.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, thread, rows.find(row => row.text === first)!.id))).toBe(true);
    expect(after.filter(prompt => prompt.includes(first))).toEqual([]);
    const others = await answered();
    expect(others.some(row => row.text === 'hello from fake acp')).toBe(true);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A small managed permission reply limit denies just this ask. The engine is still working when Murage explains it.
it('a server killed after an oversized permission reply keeps the interrupted input out of recall', async () => {
  const w = await proofWorld('claude', 'none', `
    const capFs=await import('node:fs'), capPath=(await import('node:path')).join;
    const originalRead=capFs.default.readFileSync;
    capFs.default.readFileSync=function(file,...args){
      if(['/etc/claude-code/managed-settings.json','/Library/Application Support/ClaudeCode/managed-settings.json','C:\\\\Program Files\\\\ClaudeCode\\\\managed-settings.json'].includes(String(file)))return JSON.stringify({env:{MAX_MCP_OUTPUT_TOKENS:'1'}});
      return originalRead.call(this,file,...args);
    };
    (await import('node:module')).syncBuiltinESMExports();
    process.env.FAKE_CLAUDE_PERM_STEPS_FILE=capPath(process.env.MURAGE_DATA_DIR,'fixture-steps.json');
    process.env.FAKE_CLAUDE_PERM_STEPS_OUT=capPath(process.env.MURAGE_DATA_DIR,'fixture-out.jsonl');
    capFs.writeFileSync(process.env.FAKE_CLAUDE_PERM_STEPS_FILE, JSON.stringify({messages:[[{tool:'Bash',input:{command:'printf fixture'},ask:true,late:true}]]}));
    process.env.FAKE_CLAUDE_PERM_AFTER_GATE=capPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_CLAUDE_DUMP_LOG=capPath(process.env.MURAGE_DATA_DIR,'fixture-prompts.jsonl');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => readFileSync(join(dir,'fixture-prompts.jsonl'),'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const bot = await w.bot(), thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}/tasks/${thread}`, { noLimits: true, acknowledgeNoLimits: true });
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    writeFileSync(gate, 'released');
    const control = 'Completed fixture __fixture_permission_tool__';
    await w.acceptedTurn(bot, control);
    const answered = await page();
    expect(answered.some(row => row.text === 'permission: denied')).toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted fixture __fixture_permission_tool__';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: killed });
    const { OWNER_PERMISSION_REPLY_TOO_LARGE } = await import('./permission-reply.ts');
    await expect.poll(async () => (await page()).filter(row => row.text === OWNER_PERMISSION_REPLY_TOO_LARGE).length, { timeout: 15_000 }).toBe(2);
    const rows = await page(), input = rows.find(row => row.text === killed)!;
    expect(rows.slice(rows.indexOf(input)+1).filter(row => !toolsLoadingRow(row)).map(row => row.text)).toEqual([OWNER_PERMISSION_REPLY_TOO_LARGE]);
    expect(prompts().at(-1)).toContain(killed);
    const seen = prompts().length;
    const steps = () => readFileSync(join(dir,'fixture-out.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line));
    await expect.poll(() => steps().length, { timeout: 15_000 }).toBe(2);
    expect(steps().map(row => row.verdict)).toEqual(['denied', 'denied']);
    const pid = Number(steps()[1].id.split('_')[3]);
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    const next = 'Accepted input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, input.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, thread, answered.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A generation lookup can fail between deciding to run an ask and delivering it. The release refusal is still app copy.
it('a server killed after a release refusal keeps the unanswered input out of recall', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const io=await import('node:fs'), pathOf=(await import('node:path')).join;
    const gate=pathOf(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_MODE='permission';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId:'fixture_1',kind:'execute',title:'Fixture',rawInput:{command:'printf fixture'} });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=gate;
    process.env.FAKE_ACP_PID_FILE=pathOf(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    globalThis[Symbol.for('murage.approvalAttention.testProbe')] = () => ({ deliveryLost: () => !io.existsSync(gate) });
    (await import('node:module')).registerHooks({load(url,ctx,next){
      const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const arm="installDecisionObserver(event => {";
      const read="turnGenerationFor: threadId => decisionServiceContext.getStore()";
      const source=String(result.source).replace(arm,arm+"if(event.type==='decided' && event.kind==='run' && !existsSync(join(DATA_DIR,'fixture-reply-gate')))globalThis.fixtureReadFailed=true;")
        .replace(read,"turnGenerationFor: threadId => globalThis.fixtureReadFailed ? (()=>{throw Error('fixture read failure')})() : decisionServiceContext.getStore()");
      return {...result,source};
    }});
    process.env.MURAGE_GATE_TAP='1';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const bot = await w.bot(), thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}/tasks/${thread}`, { noLimits: true, acknowledgeNoLimits: true });
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    writeFileSync(gate, 'released');
    const control = 'Completed fixture input.';
    await w.acceptedTurn(bot, control);
    const answered = await page();
    expect(answered.some(row => row.text === 'hello from fake acp')).toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted fixture before release.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: killed });
    const refusal = 'Murage could not confirm this request. Nothing was run.';
    await expect.poll(async () => (await page()).some(row => row.text === refusal), { timeout: 15_000 }).toBe(true);
    const rows = await page(), input = rows.find(row => row.text === killed)!;
    expect(rows.slice(rows.indexOf(input)+1).filter(row => row.kind === 'text').map(row => row.text)).toEqual([refusal]);
    expect(prompts().at(-1)).toContain(killed);
    const seen = prompts().length;
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    const next = 'Accepted input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, input.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, thread, answered.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A missing skill queue and card cause a recovery notice before the interrupted-turn sweep.
it('a server killed after a skill settlement keeps the unanswered input out of recall', async () => {
  const w = await proofWorld('claude', 'none', `
    const skillPath=(await import('node:path')).join, skillFs=await import('node:fs');
    process.env.FAKE_CLAUDE_PERM_STEPS_FILE=skillPath(process.env.MURAGE_DATA_DIR,'fixture-steps.json');
    process.env.FAKE_CLAUDE_PERM_STEPS_OUT=skillPath(process.env.MURAGE_DATA_DIR,'fixture-out.jsonl');
    skillFs.writeFileSync(process.env.FAKE_CLAUDE_PERM_STEPS_FILE, JSON.stringify({messages:[[{via:'agents',tool:'mcp__agents__skill_switch',input:{action:'turn_off',skill_name:'sample-skill'}}]]}));
    process.env.FAKE_CLAUDE_DUMP_LOG=skillPath(process.env.MURAGE_DATA_DIR,'fixture-prompts.jsonl');
    process.env.FAKE_CLAUDE_HOLD_MARKER='Interrupted fixture before settlement.';
    process.env.FAKE_CLAUDE_HOLD_GATE=skillPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_CLAUDE_HOLD_SEEN=skillPath(process.env.MURAGE_DATA_DIR,'fixture-held');
  `);
  try {
    const dir = w.fixture.info.dataDir, held = join(dir, 'fixture-held');
    const prompts = () => readFileSync(join(dir,'fixture-prompts.jsonl'),'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt));
    await w.api('POST', '/api/skills/import', { files: [{ path: 'SKILL.md', content: '---\nname: sample-skill\ndescription: Fixture instructions\n---\nSort the samples.\n' }], kind: 'file' });
    const bot = await w.bot(), thread = bot.threadId;
    const task = `/api/bots/${bot.id}/tasks/${thread}`, skill = `/api/skills/collection:sample-skill/bots/${bot.id}`;
    await w.api('PATCH', task, { autoApprove: false, fullAccess: false, noLimits: false });
    await w.api('PUT', skill, { on: true });
    type Row = { id: string; kind: string; text?: string; tool?: { name: string }; card?: { tool?: string } };
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    await w.acceptedTurn(bot, 'Turn off the sample skill. __fixture_permission_tool__');
    expect(JSON.parse(readFileSync(join(dir, 'fixture-out.jsonl'), 'utf8')).verdict).toBe('via ran');
    const card = (await page()).find(row => row.card?.tool === 'switch_skill')!;
    expect(card).toBeDefined();
    const control = 'Completed fixture input.';
    await w.acceptedTurn(bot, control);
    const answered = await page();
    expect(answered.some(row => row.text === 'hello from fake claude')).toBe(true);
    const killed = 'Interrupted fixture before settlement.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: killed });
    await expect.poll(() => existsSync(held), { timeout: 30_000 }).toBe(true);
    expect(prompts().at(-1)).toContain(killed);
    const seen = prompts().length;
    const input = (await page()).find(row => row.text === killed)!;
    const pid = Number(readFileSync(held, 'utf8').trim());
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    // Lose only the earlier card and its producer file while the fixture is down.
    w.write(db => expect(db.prepare('DELETE FROM messages WHERE thread_id=? AND id=?').run(thread, card.id).changes).toBe(1));
    unlinkSync(join(dir, 'decision-queues', 'skill.json'));
    writeFileSync(join(dir, 'fixture-reply-gate'), 'released');
    await w.fixture.restart(); await w.login();
    const { UNCONFIRMED_SKILL_SWITCH } = await import('./skill-switch-settlement.ts');
    const recovered = await page();
    // a slow computer also shows the server's own "Loading ..." line of the held turn (drivers/mcp-readiness.ts) before the crash
    expect(recovered.slice(recovered.findIndex(row => row.id === input.id) + 1).filter(row => !row.tool?.name.startsWith('Loading '))[0]?.tool?.name).toBe(UNCONFIRMED_SKILL_SWITCH);
    const next = 'Accepted input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, input.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, thread, answered.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// The native request can follow its completed hook after the decision cache has shed that entry.
it('a server killed after a native feature-off notice keeps the unanswered input out of recall', async () => {
  const w = await proofWorld('claude', 'none', `
    const nativeFs=await import('node:fs'), nativePath=(await import('node:path')).join;
    const nativeDir=process.env.MURAGE_DATA_DIR, fileName=nativePath(nativeDir,'config.json');
    const configDoc=JSON.parse(nativeFs.readFileSync(fileName,'utf8'));
    const gate=nativePath(nativeDir,'fixture-replay');
    configDoc.instances.sample={driver:'codex',config:{cli:nativePath(process.cwd(),'server/testing/fake-codex-app-server.ts'),fullAuto:true},
      environment:{FAKE_CODEX_VERSION:'codex-cli 0.163.0',FAKE_CODEX_DUMP:nativePath(nativeDir,'fixture-engine.json'),
        FAKE_CODEX_TOOLS:JSON.stringify(nativeFs.existsSync(gate)?[]:[{kind:'mcp',server:'apps',tool:'list',id:'sample',input:{},replayGate:gate}])}};
    nativeFs.writeFileSync(fileName,JSON.stringify(configDoc));
    // Exercise normal eviction without needing hundreds of unrelated completed requests.
    (await import('node:module')).registerHooks({load(url,ctx,next){
      const result=next(url,ctx);
      if(!url.endsWith('/server/decision/implementation.ts'))return result;
      return {...result,source:String(result.source).replaceAll('entries.size<=512','entries.size<=0')};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-replay');
    const dump = () => JSON.parse(readFileSync(join(dir,'fixture-engine.json'),'utf8'));
    const prompt = () => JSON.stringify(dump().calls.filter((call: { method: string }) => call.method === 'turn/start').at(-1)?.params);
    const { bot } = await w.api('POST', '/api/bots', { name: 'Native fixture', modelSelection: { instanceId: 'sample', model: 'gpt-fake-default' } });
    const thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}`, { composio: true, computer: 'off', browser: false });
    await w.api('PATCH', `/api/bots/${bot.id}/tasks/${thread}`, { noLimits: true, acknowledgeNoLimits: true });
    type Row = { id: string; text?: string; tool?: { name: string } };
    const page = async (id: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${id}/messages?limit=30`)).messages;
    const other = await w.bot(), control = 'Completed fixture input.';
    await w.acceptedTurn(other, control);
    const answered = await page(other.threadId);
    expect(answered.some(row => row.text === 'hello from fake claude')).toBe(true);
    const killed = 'Interrupted fixture before native delivery.';
    // A persisted approval step is already engine output. Exercise a failed write of that step.
    w.write(db => db.exec("CREATE TRIGGER fixture_step BEFORE INSERT ON messages WHEN json_extract(NEW.json,'$.tool.stepCount')=1 BEGIN SELECT RAISE(ABORT,'fixture step write failed'); END"));
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: killed });
    await expect.poll(() => dump().hookLog.at(-1)?.verdict, { timeout: 30_000 }).toBe('allow');
    expect(prompt()).toContain(killed);
    w.write(db => db.exec('DROP TRIGGER fixture_step'));
    const live = (await page(thread)).find(row => row.text === killed)!;
    expect(w.read(db => !!db.prepare('SELECT 1 FROM direct_turn_inflight WHERE thread_id=? AND turn_id=?').get(thread, live.id))).toBe(true);
    await w.api('PATCH', `/api/bots/${bot.id}`, { composio: false });
    writeFileSync(gate, 'released');
    await expect.poll(() => dump().decision?.action, { timeout: 15_000 }).toBe('decline');
    const rows = await page(thread);
    expect(rows.slice(rows.findIndex(row => row.id === live.id) + 1).map(row => row.text)).toEqual([featureOffLine('mcp__apps__list', { composio: false })]);
    const pid = dump().pid;
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await w.fixture.restart(); await w.login();
    const next = 'Accepted input after the crash.';
    await w.acceptedTurn(bot, next);
    expect(prompt()).toContain(next);
    expect(prompt()).not.toContain(killed);
    expect((await page(thread)).some(row => row.text === 'done from fake codex')).toBe(true);
    expect((await page(thread)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, live.id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, answered.find(row => row.text === control)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A refused steer is queued on its original line behind the still-running turn. Once that turn answers,
// another send can join the same drain or steer the new run. Neither input may survive into later recall.
it.each(['mixed before binding', 'mixed after binding', 'newer steer', 'answered', 'setup failed'])('a reused input with a second send is withheld only if still running (%s)', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const {existsSync,unlinkSync}=await import('node:fs'), joinPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='gated-result:text';
    process.env.FAKE_ACP_PROMPT_GATE=joinPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=joinPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    process.env.FAKE_ACP_INTERJECT='late-error';
    process.env.FAKE_ACP_LATE_ECHO_MS='11000';
    globalThis.__holdDrain=(line)=>{
      const gate=process.env.FAKE_ACP_PROMPT_GATE;
      if(!existsSync(gate)||!line.startsWith('Private '))return;
      unlinkSync(gate);
      console.log('fixture reached the reused drain');
      if(${mode === 'mixed before binding'})return new Promise(()=>{});
    };
    // The restart already has a released gate and must not inject the first process's fault again.
    if (!existsSync(process.env.FAKE_ACP_PROMPT_GATE)) (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const wait='if (forgetGateState(botId) !== "open") await forgetGateWait(botId);';
      let source=String(result.source);
      if(${mode === 'setup failed'}) source=source.replace('  recordAutomationAncestry(threadId, turnPhoneAncestry);',
        "if(text.includes('Private reused request.'))throw new Error('fixture batch setup failed'); $&");
      return {...result,source:source.replace(wait,'if(excludeIds.length) await globalThis.__holdDrain(userMessage.text); '+wait)};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const bot = await w.bot(), thread = bot.threadId;
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text });
    const page = async (): Promise<{id: string; text?: string; tool?: {name: string}}[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    const hidden = (id: string) => w.read(db => replyHiddenFromBots(db, thread, id));
    const original = 'Completed fixture request.', late = 'Private reused request.', newer = 'Private second request.';
    await send(original);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(original);
    const steer = await send(late);
    expect(steer.steered).toBe(true);
    await expect.poll(() => w.read(db => !!db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND status='queued' AND existing_message_id=?").get(thread, steer.message.id)), { timeout: 30_000 }).toBe(true);
    if (mode !== 'newer steer') expect((await send(newer)).queued).toBe(true);
    writeFileSync(gate, 'release original');
    await expect.poll(() => w.log(), { timeout: 30_000 }).toContain('fixture reached the reused drain');
    expect((await page()).some(row => row.text === 'late reply')).toBe(true);
    if (mode === 'mixed before binding') expect(prompts().some(p => p.includes(late))).toBe(false);
    else if (mode === 'setup failed') {
      await expect.poll(() => w.log(), { timeout: 30_000 }).toContain('gave its thread back: fixture batch setup failed');
      expect(prompts().some(p => p.includes(late))).toBe(false);
    } else {
      await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(late);
      if (mode === 'newer steer') expect((await send(newer)).steered).toBe(true);
      else expect(prompts().at(-1)).toContain(newer);
    }
    const rows = await page(), first = rows.find(row => row.text === original)!, second = rows.find(row => row.text === newer)!;
    expect(rows.filter(row => row.text === late).map(row => row.id)).toEqual([steer.message.id]);
    expect(second.id).toBeTruthy();
    if (mode === 'answered') {
      writeFileSync(gate, 'release batch');
      await expect.poll(async () => (await page()).filter(row => row.text === 'late reply').length, { timeout: 30_000 }).toBe(2);
    }
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const interrupted = mode !== 'answered' && mode !== 'setup failed';
    // Bound attempts can also identify the batch. Check the independent durable row before recovery consumes it.
    const tracked = w.read(db => !!db.prepare('SELECT 1 FROM direct_turn_inflight WHERE thread_id=? AND turn_id=?').get(thread, steer.message.id));
    const seen = prompts().length, next = 'Continue the fixture after restart.';
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(p => p.includes(next))).toBe(true);
    expect(hidden(steer.message.id)).toBe(interrupted);
    expect(hidden(second.id)).toBe(interrupted);
    expect(hidden(first.id)).toBe(false);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(interrupted ? 1 : 0);
    expect(tracked).toBe(interrupted);
    if (interrupted) expect(after.filter(p => p.includes(late) || p.includes(newer))).toEqual([]);
    if (mode === 'mixed before binding') {
      const pending = async () => (await w.api('GET', '/api/bots?view=sidebar')).pendingSends?.[thread] ?? [];
      const [held] = await pending();
      expect(held).toMatchObject({ text: late, state: 'refused', sendId: expect.any(String) });
      const again = () => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: late, sendId: held.sendId, resend: true, actionId: 'again-after-restart' });
      await again();
      await again(); // same press, lost acknowledgement
      await expect.poll(() => prompts().slice(seen).filter(p => p.includes(late)).length, { timeout: 30_000 }).toBe(1);
      expect(prompts().slice(seen).filter(p => p.includes(newer))).toEqual([]);
      expect(await pending()).toEqual([]);
    }
  } finally { await w.fixture.close(); }
}, 180_000);

// The account crosses its limit before the queued turn is admitted. After the limit rises,
// the drain must reuse the held line. A crash before the reply must withhold that line alone.
it.each(['running', 'still queued'])('a reused input after a spend hold is withheld only if dispatched before the crash (%s)', async mode => {
  const w = await proofWorld('claude', 'none', `
    const spendFs=await import('node:fs'), spendPath=(await import('node:path')).join;
    const at=name=>spendPath(process.env.MURAGE_DATA_DIR,name);
    const configPath=at('config.json'), settings=JSON.parse(spendFs.readFileSync(configPath,'utf8'));
    settings.flux={apiKey:['sk','flux','fixture'].join('-')};
    settings.spend={monthlyLimitUsd:100};
    spendFs.writeFileSync(configPath,JSON.stringify(settings));
    process.env.FAKE_CLAUDE_MODE='slow';
    process.env.FAKE_CLAUDE_REPLY_GATE=at('fixture-reply-gate');
    process.env.FAKE_CLAUDE_HOLD_MARKER='Private held fixture input.';
    process.env.FAKE_CLAUDE_HOLD_GATE=at('fixture-hold-gate');
    process.env.FAKE_CLAUDE_HOLD_SEEN=at('fixture-hold-seen');
    process.env.FAKE_CLAUDE_DUMP_LOG=at('fixture-prompts.jsonl');
    const localFetch=globalThis.fetch;

    globalThis.fetch=async (input,init)=>{
      const url=new URL(input.url??input);
      if(url.hostname==='127.0.0.1'||url.hostname==='localhost')return localFetch(input,init);
      if(url.pathname.endsWith('/models'))return Response.json({data:[{id:'flux-fast',object:'model',owned_by:'fixture'}]});
      if(url.pathname!=='/v1/key/limits')return new Response(null,{status:404});
      const stamp=new Date().toISOString();
      return Response.json({key_id:'fixture',key_monthly_budget_usd:null,key_monthly_token_limit:null,
        spent_usd_this_month:1,tokens_this_month:0,spend_basis:'customer_billed_sale',as_of:stamp,resets_at:new Date(Date.now()+86400000).toISOString(),
        account_id:'fixture',month:stamp.slice(0,7),account_spent_usd_this_month:spendFs.existsSync(at('fixture-reply-gate'))?100:1,account_as_of:stamp});
    };
  `);
  try {
    const dir = w.fixture.info.dataDir, log = join(dir, 'fixture-prompts.jsonl'), held = join(dir, 'fixture-hold-seen');
    const prompts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt)) : [];
    expect((await w.api('POST', '/api/spend/check', {})).pause).toMatchObject({ capability: 'on', limitUsd: 100, held: [] });
    const { bot } = await w.api('POST', '/api/bots', { name: 'Spend fixture', modelSelection: { instanceId: 'verification', model: 'flux-fast' } });
    await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
    const send = (text: string, noSteer = false) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer });
    const page = async (): Promise<{id: string; text?: string; tool?: {name: string}}[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=30`)).messages;
    const blocker = 'Complete this fixture request.', input = 'Private held fixture input.';
    await send(blocker, true);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(blocker);
    expect((await send(input)).queued).toBe(true);
    writeFileSync(join(dir, 'fixture-reply-gate'), 'released');
    const queued = () => w.read(db => db.prepare("SELECT existing_message_id AS id FROM owner_sends WHERE thread_id=? AND status='queued' AND existing_message_id IS NOT NULL").get(bot.threadId) as {id: string} | undefined);
    await expect.poll(queued, { timeout: 45_000 }).toBeDefined();
    const id = queued()!.id;
    expect((await w.api('GET', '/api/spend')).pause.held).toContainEqual({ credentialId: 'account', holds: [{ kind: 'limit' }] });
    expect(prompts().some(p => p.includes(input))).toBe(false);
    await w.api('POST', `/api/threads/${bot.threadId}/continue`, { nonce: 'fixture-continue-waiting' });
    expect((await page()).at(-1)?.tool).toMatchObject({ continuation: true });
    if (mode === 'still queued') {
      w.fixture.child.kill('SIGKILL');
      await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
      await w.fixture.restart(); await w.login();
      await expect.poll(() => queued()?.id, { timeout: 30_000 }).toBe(id);
      expect(prompts().some(p => p.includes(input))).toBe(false);
    }
    await w.api('PUT', '/api/spend/limit', { monthlyLimitUsd: 200 });
    await expect.poll(() => existsSync(held), { timeout: 45_000 }).toBe(true);
    const before = await page();
    expect(before.filter(row => row.text === input).map(row => row.id)).toEqual([id]);
    expect(prompts().at(-1)).toContain(input);
    if (mode === 'still queued') {
      writeFileSync(join(dir, 'fixture-hold-gate'), 'released');
      await expect.poll(async () => (await page()).at(-1)?.text, { timeout: 30_000 }).toMatch(/^reply to: /);
      expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(0);
      expect(w.read(db => replyHiddenFromBots(db, bot.threadId, id))).toBe(false);
      return;
    }
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    for (const pid of readFileSync(held, 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ } }
    const seen = prompts().length, next = 'Continue after the held fixture.';
    writeFileSync(join(dir, 'fixture-hold-gate'), 'released');
    await w.fixture.restart(); await w.login();
    await w.api('PUT', '/api/spend/limit', { monthlyLimitUsd: 200 });
    await w.acceptedTurn(bot, next);
    expect(prompts().slice(seen).some(p => p.includes(next))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, id))).toBe(true);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, before.find(row => row.text === blocker)!.id))).toBe(false);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(prompts().slice(seen).filter(p => p.includes(input))).toEqual([]);
  } finally { await w.fixture.close(); }
}, 180_000);

// These are application notices. None of them is an answer to the owner's message.
it.each(['Codex Default', 'images not sent', 'engine held', 'stale model', 'dropped pin', 'folder wait'] as const)('a crash after the %s notice withholds the unanswered input', async mode => {
  const w = await proofWorld('claude', 'none', `
    const noticeFs=await import('node:fs'), noticePath=(await import('node:path')).join;
    const here=name=>noticePath(process.env.MURAGE_DATA_DIR,name);
    const noticeMode=${JSON.stringify(mode)};
    process.env.FAKE_CLAUDE_DUMP_LOG=here('fixture-prompts.jsonl');
    process.env.FAKE_CLAUDE_MODE='slow';
    process.env.FAKE_CLAUDE_REPLY_GATE=here('fixture-answered');
    if(noticeMode==='Codex Default'||noticeMode==='stale model'){
      const cfg=JSON.parse(noticeFs.readFileSync(here('config.json'),'utf8'));
      cfg.instances.sample={driver:'codex',config:{cli:noticePath(process.cwd(),'server/testing/fake-codex-app-server.ts'),fullAuto:true},
        environment:{FAKE_CODEX_MODE:'resume',FAKE_CODEX_DUMP:here('fixture-engine.json')}};
      noticeFs.writeFileSync(here('config.json'),JSON.stringify(cfg));
    }
    globalThis.__noticeArmed=()=>noticeFs.existsSync(here('fixture-armed'));
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(noticeMode==='folder wait'&&url.endsWith('/server/independent-thread-runs.ts'))
        return {...result,source:String(result.source).replace('RESOURCE_STILL_WAITING_MS = 60 * 60_000','RESOURCE_STILL_WAITING_MS = 100')};
      if(!url.endsWith('/server/index.ts'))return result;
      const dispatch='function dispatchSpendTurn(';
      const source=String(result.source), pos=source.indexOf('\\n',source.indexOf(dispatch));
      const pause=noticeMode==='engine held'?'registry.holds.holdNow(["verification"]);':'return new Promise(()=>{});';
      if(noticeMode!=='engine held'&&noticeMode!=='Codex Default'&&noticeMode!=='stale model')return result;
      return {...result,source:source.slice(0,pos)+'if(globalThis.__noticeArmed()){'+pause+'}'+source.slice(pos)};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-answered'), arm = join(dir, 'fixture-armed');
    const codex = mode === 'Codex Default';
    const { bot } = await w.api('POST', '/api/bots', { name: 'Notice fixture', ...(codex ? { modelSelection: { instanceId: 'sample', model: 'gpt-fake-default', effort: 'high' } } : {}) });
    const thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
    const page = async (): Promise<{id: string; text?: string; tool?: {name: string}}[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const send = (text: string, noSteer = false) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text, noSteer });
    const log = join(dir, 'fixture-prompts.jsonl');
    const prompt = () => codex
      ? JSON.stringify(JSON.parse(readFileSync(join(dir,'fixture-engine.json'),'utf8')).calls.filter((row: { method: string }) => row.method === 'turn/start').at(-1)?.params)
      : existsSync(log) ? String(JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!).prompt) : '';
    const original = 'Completed fixture before notice.', input = 'Private fixture during notice.';
    writeFileSync(gate, 'release');
    await w.acceptedTurn(bot, original);
    const control = (await page()).find(row => row.text === original)!;
    unlinkSync(gate);
    writeFileSync(arm, 'hold');
    if (codex) await w.api('PATCH', `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: 'sample', model: 'gpt-fake-default' } });
    if (mode === 'stale model') {
      // As in retired-models-api-1024, the old selection lives in a saved failover, beyond the roster migration.
      unlinkSync(arm);
      const resendSendId = w.read(db => db.prepare('SELECT send_id FROM owner_sends WHERE thread_id=? AND message_id=?').get(thread, control.id)!.send_id);
      expect(resendSendId).toBeTruthy();
      await w.fixture.stop();
      const roster = join(dir, 'bots.json'), records = JSON.parse(readFileSync(roster, 'utf8'));
      const task = records.find((row: {id: string}) => row.id === bot.id).tasks.find((row: {threadId: string}) => row.threadId === thread);
      const backup = { instanceId: 'verification', model: 'claude-sonnet-5-5' }, retired = { ...backup, model: 'claude-sonnet-4-5-20250929' };
      task.modelSelection = backup;
      task.limitFailover = 'row-retired-fixture';
      writeFileSync(roster, JSON.stringify(records));
      const now = Date.now(), resetsAt = now + 25_000;
      writeFileSync(join(dir, 'limit-failovers.json'), JSON.stringify([{
        rowId: task.limitFailover, state: 'applied', botId: bot.id, threadId: thread, from: { instanceId: 'sample', model: 'gpt-fake-default' }, was: retired, to: backup,
        resetsAt, at: now - 60_000, sourceMessageId: control.id, resendSendId, hop: 1, updatedAt: now, wasChecked: true,
      }]));
      await w.fixture.restart(); await w.login();
      await send('Answer before the queued fixture.', true);
      await expect.poll(prompt, { timeout: 30_000 }).toContain('Answer before the queued fixture.');
      writeFileSync(gate, 'release blocker');
      await expect.poll(async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 15_000 }).toBe(false);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, resetsAt - Date.now() + 1)));
      // Typed into the free chat: words that waited behind the backup would stay for the owner to send.
      writeFileSync(arm, 'hold');
      expect((await send(input, true)).queued).toBe(true);
    } else if (mode === 'folder wait') {
      const holder = (await w.api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Folder holder' })).task;
      const cwd = join(dir, 'shared-project');
      mkdirSync(cwd);
      for (const id of [thread, holder.threadId]) await w.api('PATCH', `/api/bots/${bot.id}/tasks/${id}`, { cwd });
      await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: holder.threadId, text: 'Hold this folder.' });
      await expect.poll(prompt, { timeout: 30_000 }).toContain('Hold this folder.');
      await send(input);
    } else if (mode === 'dropped pin') {
      // As in memtruth-pin-dispatch, a pre-upgrade library can already exceed the pin limit.
      const memory = join(dir, 'workspaces', bot.id, 'memory');
      mkdirSync(memory, { recursive: true });
      writeFileSync(join(memory, 'garden.md'), Array.from({ length: 60 }, (_, i) =>
        `- Garden note ${i}: the greenhouse bed ${i} is watered at ${i % 12 + 1} o'clock and fed every third day.`).join('\n'));
      const preview = await w.api('POST', '/api/memory/action', { action: 'import-preview', selections: [{ kind: 'bot', botId: bot.id, topic: 'garden.md' }] });
      const { recordIds } = await w.api('POST', '/api/memory/action', { action: 'import-commit', previewId: preview.previewId, track: false });
      w.write(db => {
        const pin = db.prepare('UPDATE memory_records SET owner_pinned=1 WHERE id=? AND version=1');
        for (const id of recordIds) pin.run(id);
      });
      await send(input);
    } else if (mode === 'images not sent') {
      const { secret } = await (await fetch(`${w.fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      const images = [];
      for (let i = 0; i < 12; i++) {
        const response = await fetch(`${w.fixture.info.url}/api/attachments?threadId=${encodeURIComponent(thread)}`, { method: 'POST', headers: { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret, 'content-type': 'image/png' }, body: Buffer.concat([FIXTURE_PNG, Buffer.from([i])]) });
        expect(response.status).toBe(201);
        images.push(`<attached-image path="${((await response.json()) as { path: string }).path}" />`);
      }
      await send([input, ...images].join('\n\n'));
    } else {
      await send(input);
    }
    const note = { 'Codex Default': 'Codex is back on Default for this chat', 'images not sent': 'images not sent:', 'engine held': 'Waiting while Murage finishes deleting a conversation.', 'stale model': 'Anthropic retired', 'folder wait': 'Still waiting for ', 'dropped pin': 'Murage left some pinned memories out of this reply' }[mode]!;
    await expect.poll(async () => {
      const rows = await page(), at = rows.findIndex(row => row.text?.startsWith(input));
      return at >= 0 && rows.slice(at + 1).some(row => (row.tool?.name ?? row.text)?.startsWith(note));
    }, { timeout: 30_000, interval: 30 }).toBe(true);
    const line = (await page()).find(row => row.text?.startsWith(input))!;
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    unlinkSync(arm);
    writeFileSync(gate, 'release');
    await w.fixture.restart(); await w.login();
    const next = 'Continue the fixture after the notice.';
    await w.acceptedTurn(bot, next);
    expect(prompt()).toContain(next);
    expect(w.read(db => replyHiddenFromBots(db, thread, line.id))).toBe(true);
    expect(prompt()).not.toContain(input);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, thread, control.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 180_000);

it.each(['crash', 'watchdog'])('a retry notice leaves the input private after a crash and visible after a confirmed stop (%s)', async mode => {
  const w = await proofWorld('claude', 'none', `
    const retryFs=await import('node:fs'), retryPath=(await import('node:path')).join;
    const here=name=>retryPath(process.env.MURAGE_DATA_DIR,name);
    const settings=JSON.parse(retryFs.readFileSync(here('config.json'),'utf8'));
    const environment={FAKE_PI_NO_SESSION:'1',FAKE_PI_COMMAND_LOG:here('pi-commands.jsonl')};
    if(!retryFs.existsSync(here('fixture-restart'))){
      environment.FAKE_PI_SCRIPT=here('fixture-retry.json');
      retryFs.writeFileSync(environment.FAKE_PI_SCRIPT,JSON.stringify([{type:'agent_start'},{type:'turn_start'},{type:'auto_retry_start',attempt:1,maxAttempts:2,delayMs:1000}]));
    }
    settings.instances.sample={driver:'piAgent',config:{cli:retryPath(process.cwd(),'server/testing/fake-pi-cli.ts'),fullAuto:true},environment};
    retryFs.writeFileSync(here('config.json'),JSON.stringify(settings));
    if(${mode === 'watchdog'}) (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      return {...result,source:String(result.source).replace('stallMs: TURN_STALL_MS,','stallMs: 3000,').replace('checkMs: 60_000,','checkMs: 200,')};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir;
    const model = (await w.api('GET', '/api/instances')).instances.find((row: {instanceId: string}) => row.instanceId === 'sample').models.options[0].id;
    const { bot } = await w.api('POST', '/api/bots', { name: 'Retry fixture', modelSelection: { instanceId: 'sample', model } });
    const thread = bot.threadId;
    await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
    const page = async (): Promise<{id: string; text?: string; tool?: {name: string}}[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const prompt = () => readFileSync(join(dir, 'pi-commands.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'prompt').at(-1).message;
    const input = 'Fixture input before retry.', next = 'Continue after retry.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text: input });
    await expect.poll(async () => (await page()).at(-1)?.tool?.name, { timeout: 30_000 }).toContain('The model is busy. Trying again');
    expect(prompt()).toContain(input);
    const line = (await page()).find(row => row.text === input)!;
    if (mode === 'watchdog') await expect.poll(async () => (await page()).some(row => row.tool?.name === 'error: inactive thread stopped'), { timeout: 30_000 }).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    writeFileSync(join(dir, 'fixture-restart'), 'restart');
    await w.fixture.restart(); await w.login();
    await w.acceptedTurn(bot, next);
    expect(prompt()).toContain(next);
    expect(w.read(db => replyHiddenFromBots(db, thread, line.id))).toBe(mode === 'crash');
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(mode === 'crash' ? 1 : 0);
    if (mode === 'crash') expect(prompt()).not.toContain(input);
  } finally { await w.fixture.close(); }
}, 180_000);

// A refused queued start has a line but no run to release. A closing server keeps its queued start for the next boot.
it.each(['refused', 'kept'])('a queued start %s before admission gets no interruption after restart', async mode => {
  const w = await proofWorld('claude', 'none', `
    const queueFs=await import('node:fs'), queuePath=(await import('node:path')).join;
    const here=name=>queuePath(process.env.MURAGE_DATA_DIR,name);
    process.env.FAKE_CLAUDE_MODE='slow';
    process.env.FAKE_CLAUDE_REPLY_GATE=here('fixture-gate');
    process.env.FAKE_CLAUDE_DUMP_LOG=here('fixture-prompts.jsonl');
    // Fail the queued thread preparation or hold it while the app closes.
    globalThis.__queuePrepare=()=>{
      if(!queueFs.existsSync(here('fixture-preparing')))return;
      queueFs.unlinkSync(here('fixture-preparing'));
      if(${mode === 'refused'})throw new Error('fixture thread unavailable');
      return new Promise(()=>{});
    };
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const prepare='prepare: () => store.prepareThread(threadId),';
      return {...result,source:String(result.source).replace(prepare,'prepare: () => globalThis.__queuePrepare() ?? store.prepareThread(threadId),')};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-gate'), log = join(dir, 'fixture-prompts.jsonl');
    const bot = await w.bot(), thread = bot.threadId;
    const page = async (): Promise<{id: string; text?: string; tool?: {name: string}}[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: thread, text, noSteer: true });
    const prompts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt)) : [];
    const first = 'Completed fixture before queue.', input = 'Waiting fixture request.';
    await send(first);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(first);
    expect((await send(input)).queued).toBe(true);
    const preparing = join(dir, 'fixture-preparing');
    writeFileSync(preparing, 'wait');
    writeFileSync(gate, 'release');
    await expect.poll(() => existsSync(preparing), { timeout: 30_000 }).toBe(false);
    const waiting = (await page()).find(row => row.text === input)!;
    expect(prompts().some(p => p.includes(input))).toBe(false);
    if (mode === 'refused') {
      expect((await page()).at(-1)?.tool?.name).toContain('queued message could not start: fixture thread unavailable');
      w.fixture.child.kill('SIGKILL');
      await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    } else await w.fixture.stop();
    await w.fixture.restart(); await w.login();
    if (mode === 'kept') {
      await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(input);
      await expect.poll(async () => (await page()).at(-1)?.text, { timeout: 30_000 }).toMatch(/^reply to: /);
    }
    const next = 'Continue the queued fixture.';
    await w.acceptedTurn(bot, next);
    expect(prompts().at(-1)).toContain(next);
    expect((await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(0);
    expect(w.read(db => replyHiddenFromBots(db, thread, waiting.id))).toBe(false);
    expect((await page()).filter(row => row.text === input).map(row => row.id)).toEqual([waiting.id]);
  } finally { await w.fixture.close(); }
}, 180_000);
