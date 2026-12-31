// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-crashinput (H223). Producer of the interrupted input: the owner send route; consumer: the next retained turn's prompt.
// The server is killed (SIGKILL, a real crash) while the engine holds a turn whose input it was handed; after the restart the next owner
// message in the same kept engine session must not hand the engine that interrupted input again, by recall or otherwise.
// Owner: q1026-crashinput (H223). Producer of the interrupted input: the owner send route; consumer: the next retained turn's prompt.
// The server is killed (SIGKILL, a real crash) while the engine holds a turn whose input it was handed; after the restart the next owner
// message in the same kept engine session must not hand the engine that interrupted input again, by recall or otherwise.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BROWSER_CHECKING_REASON, BROWSER_UNAVAILABLE_PREFIX, browserUnavailableActivityName } from '../shared/browser-unavailable.ts';
import { replyHiddenFromBots } from './memory/revoke-commit.ts';
import { proofWorld } from './session-proof-world.ts';
import { toolsLoadingRow } from './testing/tools-loading-row.ts';
import { TURN_INTERRUPTED_NOTE } from './turn-outcome.ts';
import { engineLimitLine } from '../shared/web-read-routing.ts';
import { imagesLeftOutCount } from '../shared/images-left-out.ts';
import { featureOffLine } from './feature-off.ts';
import { isMurageVoice } from './murage-voice.ts';
import { BriefTracker, ending, intro } from './brief-tracker.ts';

const FIXTURE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');

it.each(['before', 'after', 'queued', 'batch', 'prebind'])('a server killed while the engine holds a turn excludes its input on the next send (%s)', async timing => {
  const w = await proofWorld('claude', 'none', `
    const crashPath=(await import('node:path')).join;
    process.env.FAKE_CLAUDE_DUMP_LOG = crashPath(process.env.MURAGE_DATA_DIR,'fixture-prompts.jsonl');
    process.env.FAKE_CLAUDE_HOLD_MARKER = 'Interrupted private fixture input.';
    process.env.FAKE_CLAUDE_HOLD_GATE = crashPath(process.env.MURAGE_DATA_DIR,'fixture-hold-gate');
    process.env.FAKE_CLAUDE_HOLD_SEEN = crashPath(process.env.MURAGE_DATA_DIR,'fixture-hold-seen');
    if (${timing === 'batch' || timing === 'prebind'}) {
      process.env.FAKE_CLAUDE_MODE = 'slow';
      process.env.FAKE_CLAUDE_REPLY_GATE = crashPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    }
    if (${timing === 'prebind'}) {
      // The crash lands after the drain wrote the batch lines and before startTurn binds them (steer-queue.ts drain, index.ts bindDirectAttempts).
      // Only a drain of several lines is parked: the isolated blocker turn starts through the same callback.
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,ctx,next){const result=next(url,ctx);
        if(!url.endsWith('/server/index.ts'))return result;
        const wait='if (forgetGateState(botId) !== "open") await forgetGateWait(botId);';
        return {...result,source:String(result.source).replace(wait,'if (excludeIds.length > 1) await new Promise(()=>{}); '+wait)};
      }});
    } else if (${timing !== 'after'}) {
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,ctx,next){const result=next(url,ctx);
        if(!url.endsWith('/server/store.ts'))return result;
        const sweep='async reconcileInterruptedDirectTurnsInBackground(';
        const source=String(result.source), start=source.indexOf('\\n',source.indexOf(sweep));
        return {...result,source:source.slice(0,start)+'await new Promise(()=>{});'+source.slice(start)};
      }});
    }
  `);
  try {
    const dir = w.fixture.info.dataDir, promptLog = join(dir, 'fixture-prompts.jsonl');
    const prompts = () => existsSync(promptLog) ? readFileSync(promptLog, 'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt)) : [];
    const bot = await w.bot();
    const gate = join(dir, 'fixture-reply-gate');
    const batched = timing === 'batch' || timing === 'prebind';
    if (batched) writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'First accepted fixture input.');
    await w.acceptedTurn(bot, 'Second accepted fixture input.');
    const old = w.session(bot.threadId);
    expect(old).not.toBe('');
    const killed = 'Interrupted private fixture input.';
    const inputs = batched ? ['Earlier private fixture input.', 'Middle private fixture input.', killed] : [killed];
    const send = (text: string, noSteer = false) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer });
    if (batched) {
      // Hold an isolated turn so the ordinary sends behind it drain together.
      unlinkSync(gate);
      const blocker = 'Finish this fixture turn before the batch.';
      await send(blocker, true);
      await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(blocker);
      for (const text of inputs) expect((await send(text)).queued).toBe(true);
      writeFileSync(gate, 'released');
    } else await send(killed);
    if (timing === 'prebind') {
      // every line is in the transcript and the engine has none of them: the drain is parked before its start binds the batch
      await expect.poll(async () => {
        const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=20`);
        return inputs.every(text => page.messages.some((m: { text?: string }) => m.text === text));
      }, { timeout: 30_000 }).toBe(true);
      expect(prompts().filter(prompt => inputs.some(text => prompt.includes(text)))).toEqual([]);
    } else {
      // the engine was handed the input and holds the turn: the crash lands mid-dispatch, before any reply
      await expect.poll(() => existsSync(join(dir, 'fixture-hold-seen')), { timeout: 30_000 }).toBe(true);
      for (const text of inputs) expect(prompts().at(-1)).toContain(text);
    }
    const next = 'Accepted fixture input after the crash.';
    if (timing === 'queued') {
      const queued = await send(next, true);
      expect(queued.queued).toBe(true);
    }
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    // the held engine is its own process and outlives the server: end it (its exact pids) so it never plays or logs the held turn again
    if (timing !== 'prebind') for (const pid of readFileSync(join(dir, 'fixture-hold-seen'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ } }
    const seen = prompts().length;
    // released before the restart: a later prompt that carries the marker plays through instead of holding, so the check below is reached
    writeFileSync(join(dir, 'fixture-hold-gate'), 'released');
    await w.fixture.restart(); await w.login();
    const recovered = () => w.read(db => !db.prepare('SELECT 1 FROM direct_turn_inflight WHERE thread_id=?').get(bot.threadId));
    if (timing === 'after') await expect.poll(recovered, { timeout: 15_000 }).toBe(true);
    if (timing === 'before') expect(recovered()).toBe(false);
    if (timing === 'queued') {
      await expect.poll(async () => {
        const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=200`);
        const index = page.messages.findIndex((m: { text?: string }) => m.text === next);
        return index >= 0 && page.messages.slice(index + 1).some((m: { role: string; kind: string }) => m.role === 'bot' && m.kind === 'text');
      }, { timeout: 45_000 }).toBe(true);
    } else await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.some(prompt => prompt.includes('Second accepted fixture input.'))).toBe(true);
    expect(after.filter(prompt => inputs.some(text => prompt.includes(text)))).toEqual([]);
    // An isolated queued send can reset its native session at boot and replay the transcript.
    if (timing !== 'queued') expect(w.session(bot.threadId)).toBe(old);
    // The whole chat: every engine start adds its own row, so a short newest page can end after the first typed line.
    const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=200`);
    expect(page.hasMore).toBeFalsy();
    for (const text of inputs) {
      const original = page.messages.find((m: { text?: string }) => m.text === text);
      expect(original).toBeTruthy();
      expect(w.read(db => replyHiddenFromBots(db, bot.threadId, original.id))).toBe(true);
    }
  } finally { await w.fixture.close(); }
}, 180_000);

it.each(['fallback', 'silent'])('a live steer does not leave the original interrupted input in the next prompt (%s)', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const steerPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=steerPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=steerPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    process.env.FAKE_ACP_INTERJECT=${JSON.stringify(mode)};
    process.env.FAKE_ACP_LATE_ECHO_MS='60000';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    const bot = await w.bot();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    unlinkSync(gate);
    const original = 'Original private fixture input.', steer = 'Interjected private fixture input.';
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    await send(original);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(original);
    const sent = await send(steer);
    expect(sent.steered).toBe(true);
    expect(Boolean(sent.message.steerUnconfirmed)).toBe(mode === 'silent');
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    const next = 'Continue the fixture after restart.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.some(prompt => prompt.includes('Accepted fixture history.'))).toBe(true);
    expect(after.filter(prompt => prompt.includes(original) || prompt.includes(steer))).toEqual([]);
    const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=20`);
    for (const text of [original, steer]) {
      const row = page.messages.find((m: { text?: string }) => m.text === text);
      expect(row).toBeTruthy();
      expect(w.read(db => replyHiddenFromBots(db, bot.threadId, row.id))).toBe(true);
    }
  } finally { await w.fixture.close(); }
}, 180_000);

// :27495/:27499: with the browser on, the route writes a browser note before the engine answers (index.ts noteBrowserUnavailable, or the
// "Checking the browser" note of a check still running); the turn is still in flight. note: the engine holds the input; checking: the check never ends.
it.each(['note', 'checking'])('a server killed after a browser note of a turn not yet answered excludes its input on the next send (%s)', async mode => {
  const w = await proofWorld('claude', 'none', `
    const crashPath=(await import('node:path')).join;
    process.env.FAKE_CLAUDE_DUMP_LOG = crashPath(process.env.MURAGE_DATA_DIR,'fixture-prompts.jsonl');
    process.env.FAKE_CLAUDE_HOLD_MARKER = 'Interrupted private fixture input.';
    process.env.FAKE_CLAUDE_HOLD_GATE = crashPath(process.env.MURAGE_DATA_DIR,'fixture-hold-gate');
    process.env.FAKE_CLAUDE_HOLD_SEEN = crashPath(process.env.MURAGE_DATA_DIR,'fixture-hold-seen');
    // While this file exists, the bundled browser reads as still being checked and the check never ends (browser-engine.ts settledBrowserEngineStatus).
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/browser-engine.ts'))return result;
      const head='settle: SettleOptions = {}): Promise<BrowserEngineStatus> {';
      return {...result,source:String(result.source).replace(head,head+"if(process.getBuiltinModule('node:fs').existsSync(process.env.MURAGE_DATA_DIR+'/fixture-browser-checking')){settle.onChecking?.(BROWSER_CHECKING_REASON);await new Promise(()=>{});}")};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, promptLog = join(dir, 'fixture-prompts.jsonl'), checking = join(dir, 'fixture-browser-checking');
    const prompts = () => existsSync(promptLog) ? readFileSync(promptLog, 'utf8').trim().split('\n').map(line => String(JSON.parse(line).prompt)) : [];
    type Row = { id: string; parentId?: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const browserNote = (row?: Row) => row?.role === 'bot' && row.kind === 'activity' && Boolean(row.tool?.name.startsWith(BROWSER_UNAVAILABLE_PREFIX));
    const browserOn = async () => { const made = await w.bot(); await w.api('PATCH', `/api/bots/${made.id}`, { browser: true }); return made; };
    const bot = await browserOn(), other = await browserOn();
    await w.acceptedTurn(bot, 'First accepted fixture input.');
    await w.acceptedTurn(bot, 'Second accepted fixture input.');
    await w.acceptedTurn(other, 'Unrelated accepted fixture input.');
    // the answered controls ran the same browser setup before their answers
    expect((await page(bot.threadId)).some(browserNote)).toBe(true);
    const old = w.session(bot.threadId);
    expect(old).not.toBe('');
    const killed = 'Interrupted private fixture input.';
    if (mode === 'checking') writeFileSync(checking, 'held');
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    const checkingName = browserUnavailableActivityName(BROWSER_CHECKING_REASON);
    if (mode === 'note') {
      await expect.poll(() => existsSync(join(dir, 'fixture-hold-seen')), { timeout: 30_000 }).toBe(true);
      expect(prompts().at(-1)).toContain(killed);
    } else await expect.poll(async () => (await page(bot.threadId)).at(-1)?.tool?.name, { timeout: 30_000 }).toBe(checkingName);
    // no answer yet: the end of the thread is the browser note written after the input
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    expect(browserNote(before.find(row => row.parentId === input.id))).toBe(true);
    expect(before.slice(before.indexOf(input) + 1).filter(row => !toolsLoadingRow(row)).every(browserNote)).toBe(true);
    if (mode === 'checking') expect(prompts().filter(prompt => prompt.includes(killed))).toEqual([]);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    if (mode === 'note') for (const pid of readFileSync(join(dir, 'fixture-hold-seen'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ } }
    else unlinkSync(checking);
    const seen = prompts().length;
    writeFileSync(join(dir, 'fixture-hold-gate'), 'released');
    await w.fixture.restart(); await w.login();
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.some(prompt => prompt.includes('Second accepted fixture input.'))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect(w.session(bot.threadId)).toBe(old);
    const rows = await page(bot.threadId);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(rows.some(row => row.tool?.name === checkingName)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    // answered and unrelated controls keep their lines and get no marker
    for (const text of ['First accepted fixture input.', 'Second accepted fixture input.']) expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === text)!.id))).toBe(false);
    const others = await page(other.threadId);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === 'Unrelated accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 180_000);

// H223 :27719/:27720/:27748 class proof: a Murage line the start path writes with no stamp (index.ts sendProjectUsageTurn, the "engine limit:
// web-read" line on a conversation's first turn with an engine that has a web-read limitation, unstamped at b8302758f6) stands between the input
// and its answer. The engine holds the input, the server is killed: the restart marks the turn once and the input is never handed out again.
it('a server killed after the engine-limit line of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('acp', 'none', `
    const limitPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=limitPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=limitPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    // the fixture engine as a custom ACP agent (shared/web-read-routing.ts: a web-read limitation, so a conversation's first turn gets the line),
    // on every start: the fixture writes its config at each launch
    const limitFs=(await import('node:fs')).default, limitWrite=limitFs.writeFileSync;
    limitFs.writeFileSync=(file,data,...rest)=>limitWrite(file,String(file).endsWith('config.json')&&typeof data==='string'?data.replace('"driver":"grokAgent"','"driver":"customAcp"'):data,...rest);
    (await import('node:module')).syncBuiltinESMExports();
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; parentId?: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const { instances } = await w.api('GET', '/api/instances');
    const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const bot = await made('Limit fixture'), other = await made('Limit control');
    // the answered control: same engine, its first turn also got the line before its answer
    writeFileSync(gate, 'released');
    await w.acceptedTurn(other, 'Unrelated accepted fixture input.');
    expect((await page(other.threadId)).some(row => row.tool?.name === engineLimitLine('customAcp'))).toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: the end of the thread is the engine-limit line written after the input
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.some(row => row.tool?.name === engineLimitLine('customAcp'))).toBe(true);
    expect(tail.every(row => row.role === 'bot' && row.kind === 'activity')).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.tool?.name === TURN_INTERRUPTED_NOTE), { timeout: 30_000 }).toBe(true);
    // a second start before any send marks nothing again: recovery ended the turn's tracking in the transaction of its marker
    await w.fixture.restart(); await w.login();
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    const rows = await page(bot.threadId);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    // the answered control keeps its line and gets no marker
    const others = await page(other.threadId);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === 'Unrelated accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

it.each(['before any output', 'after a steer', 'after a tool step'])('a server killed after a paper report reached a turn not yet answered still treats the turn as interrupted (%s)', async mode => {
  const w = await proofWorld('fuigo', 'none', `
    const reportPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    if (${JSON.stringify(mode)} === 'after a tool step') process.env.FAKE_ACP_GATED_TOOL='1';
    process.env.FAKE_ACP_GATE_FILE=reportPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=reportPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    process.env.FAKE_ACP_INTERJECT='fallback';
    process.env.FAKE_ACP_LATE_ECHO_MS='60000';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const bot = await w.bot();
    await w.api('PATCH', `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: 'workspace' });
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=60`)).messages;
    const paper = new BriefTracker(dir, bot.id);
    paper.save('today', { cards: [{ id: 'kiln', code: '1', title: 'Kiln', names: [], facts: 'Late', grade: 'verified', checked: 'ledger', recommendation: 'Check today.' }] }, paper.revision());
    paper.close();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    const killed = 'Interrupted private fixture input.';
    unlinkSync(gate);
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    if (mode === 'after a tool step') await expect.poll(async () => (await page()).at(-1)?.tool?.name, { timeout: 30_000 }).toBeTruthy();
    const steer = 'Interjected private fixture input.', inputs = mode === 'after a steer' ? [killed, steer] : [killed];
    if (mode === 'after a steer') expect((await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: steer })).steered).toBe(true);
    const { report } = await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: [intro, 'Build: today', 'CARRY OVER', '- 1. Kiln [kiln]', ending].join('\n') });
    expect((await page()).at(-1)).toMatchObject({ role: 'bot', kind: 'text', text: report });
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
    const hidden = (text: string) => w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === text)!.id));
    // A turn that already showed output keeps its input, as before.
    const withheld = mode !== 'after a tool step';
    expect([inputs.map(hidden), hidden('Accepted fixture history.'), hidden(report)]).toEqual([inputs.map(() => withheld), false, false]);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    if (withheld) expect(after.filter(prompt => inputs.some(text => prompt.includes(text)))).toEqual([]);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
  } finally { await w.fixture.close(); }
}, 240_000);

// Settled control (arbiter H223 r2): a turn its engine ended with an error result and no words of its own, Murage's error line the end of its
// thread, its run given back (index.ts directRuns.onReleased). A later restart is no crash of it: the next send's check (index.ts startTurn,
// store.ts reconcileInterruptedDirectTurn) and the boot sweep add no marker, and the input is not withheld.
it('a turn that ended on its error line before a restart gets no marker and keeps its input', async () => {
  const w = await proofWorld('claude', 'none', `process.env.FAKE_CLAUDE_MODE = 'result-error';`);
  try {
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const busy = async (id: string) => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === id)?.busy === true;
    const bot = await w.bot();
    const failed = 'Errored fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: failed });
    // the turn ended: the bot is idle and only Murage's lines follow the input
    await expect.poll(async () => (await page(bot.threadId)).at(-1)?.role === 'bot' && !(await busy(bot.id)), { timeout: 45_000 }).toBe(true);
    const ended = await page(bot.threadId), input = ended.find(row => row.text === failed)!;
    const tail = ended.slice(ended.indexOf(input) + 1);
    expect(tail.length).toBeGreaterThan(0);
    expect(w.read(db => tail.every(row => db.prepare(`SELECT 1 FROM messages WHERE thread_id=? AND id=? AND (json_extract(json,'$.murageLine')=1 OR json_extract(json,'$.actorKind')='murage')`).get(bot.threadId, row.id) !== undefined)),
      JSON.stringify(w.read(db => tail.map(row => db.prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(bot.threadId, row.id))))).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    const next = 'Fixture input after the restart.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: next });
    await expect.poll(async () => { const rows = await page(bot.threadId); return rows.at(-1)?.role === 'bot' && rows.some(row => row.text === next) && !(await busy(bot.id)); }, { timeout: 45_000 }).toBe(true);
    expect((await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toEqual([]);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// Arbiter H223 r2 crash row "images left out for a text-only model" (index.ts noteImagesLeftOut, written by the direct turn before its engine
// is handed the turn): a person's picture to a bot whose model cannot see gets Murage's "images left out" line between the input and its
// answer. The engine holds the input, the server is killed: the restart marks the turn once and the input is never handed out again.
it('a server killed after the images-left-out line of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const imagePath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=imagePath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=imagePath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; parentId?: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const leftOut = (row?: Row) => row?.role === 'bot' && row.kind === 'activity' && imagesLeftOutCount(row.tool?.name) !== undefined;
    // a model that cannot see (text only in every listing, as images-left-out-api.test.ts)
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: 'deepseek-v4-pro' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const picture = async (threadId: string) => {
      const { secret } = await (await fetch(`${w.fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      const response = await fetch(`${w.fixture.info.url}/api/attachments?threadId=${encodeURIComponent(threadId)}`, { method: 'POST', headers: { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret, 'content-type': 'image/png' }, body: FIXTURE_PNG });
      expect(response.status).toBe(201);
      return `<attached-image path="${((await response.json()) as { path: string }).path}" />`;
    };
    const bot = await made('Unsighted fixture'), other = await made('Unsighted control');
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'First accepted fixture input.');
    // the answered control: same model, its picture also got the line before its answer
    await w.acceptedTurn(other, `Unrelated accepted fixture input.\n\n${await picture(other.threadId)}`);
    expect((await page(other.threadId)).some(leftOut)).toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${killed}\n\n${await picture(bot.threadId)}` });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: the end of the thread is Murage's images-left-out line written after the input
    const before = await page(bot.threadId), input = before.find(row => row.text?.startsWith(killed))!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.some(leftOut)).toBe(true);
    expect(tail.every(row => row.role === 'bot' && row.kind === 'activity')).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.tool?.name === TURN_INTERRUPTED_NOTE), { timeout: 30_000 }).toBe(true);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    const rows = await page(bot.threadId);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    // the answered controls keep their lines and get no marker
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === 'First accepted fixture input.')!.id))).toBe(false);
    const others = await page(other.threadId);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text?.startsWith('Unrelated accepted fixture input.'))!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// Settled control (Astra r29 pass 2, index.ts directRuns.onReleased -> message-db.ts endDirectTurnTracking): a direct turn whose background
// setup fails gives its run back first and writes Murage's failure line after (admitted-turn.ts giveBackAdmitted, phase "setup": release, then
// report). The release finds the person's line still ending the thread, so the row stays until that failure line ends the turn. A later
// restart is no crash of it: no marker, and the input is not withheld.
it('a turn given back before its failure line gets no marker after a restart and keeps its input', async () => {
  const w = await proofWorld('claude', 'none', `
    // the background setup of a turn for this one fixture line throws before its own failure handling (startTurnAdmitting -> startAdmittedTurn)
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const head='  recordAutomationAncestry(threadId, turnPhoneAncestry);';
      return {...result,source:String(result.source).replace(head,"if(text.includes('Given-back fixture input.'))throw new Error('fixture setup failure');"+head)};
    }});
  `);
  try {
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const busy = async (id: string) => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === id)?.busy === true;
    const bot = await w.bot();
    await w.acceptedTurn(bot, 'First accepted fixture input.');
    const failed = 'Given-back fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: failed });
    // the turn ended on Murage's failure line: the bot is idle and only Murage's lines follow the input
    await expect.poll(async () => (await page(bot.threadId)).at(-1)?.role === 'bot' && !(await busy(bot.id)), { timeout: 45_000 }).toBe(true);
    expect(w.log()).toContain('a started turn failed after admission and gave its thread back: fixture setup failure');
    const ended = await page(bot.threadId), input = ended.find(row => row.text === failed)!;
    const tail = ended.slice(ended.indexOf(input) + 1);
    expect(tail.length).toBeGreaterThan(0);
    expect(w.read(db => tail.every(row => db.prepare(`SELECT 1 FROM messages WHERE thread_id=? AND id=? AND (json_extract(json,'$.murageLine')=1 OR json_extract(json,'$.actorKind')='murage')`).get(bot.threadId, row.id) !== undefined)),
      JSON.stringify(tail)).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    const next = 'Fixture input after the restart.';
    await w.acceptedTurn(bot, next);
    const rows = await page(bot.threadId);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE), JSON.stringify(rows.slice(-8))).toEqual([]);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// A failed prompt without a refusal ends in review. Neither input was interrupted.
it('a turn joined by a live steer that ended on its failure line gets no marker after a restart', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const steerPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='gated-result:error';
    process.env.FAKE_ACP_PROMPT_GATE=steerPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_INTERJECT='fallback';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const busy = async (id: string) => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === id)?.busy === true;
    const bot = await w.bot();
    const original = 'Original fixture input.', steer = 'Steered fixture input.';
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    await send(original);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(original);
    expect((await send(steer)).steered).toBe(true);
    expect((await page(bot.threadId)).at(-1)?.text).toBe(steer);
    // the engine rejects the held prompt: the turn ends on Murage's failure line, with no words of the engine
    writeFileSync(gate, 'released');
    await expect.poll(async () => (await page(bot.threadId)).at(-1)?.role === 'bot' && !(await busy(bot.id)), { timeout: 45_000 }).toBe(true);
    const ended = await page(bot.threadId), line = ended.find(row => row.text === steer)!;
    const tail = ended.slice(ended.indexOf(line) + 1);
    expect(tail.length).toBeGreaterThan(0);
    expect(w.read(db => tail.every(row => db.prepare(`SELECT 1 FROM messages WHERE thread_id=? AND id=? AND (json_extract(json,'$.murageLine')=1 OR json_extract(json,'$.actorKind')='murage')`).get(bot.threadId, row.id) !== undefined)),
      JSON.stringify(tail)).toBe(true);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    // the next send's check (index.ts startTurn, store.ts reconcileInterruptedDirectTurn) runs before its turn, which ends on its error line
    const next = 'Fixture input after the restart.';
    await send(next);
    await expect.poll(async () => { const rows = await page(bot.threadId); return rows.at(-1)?.role === 'bot' && rows.some(row => row.text === next) && !(await busy(bot.id)); }, { timeout: 45_000 }).toBe(true);
    const rows = await page(bot.threadId);
    expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE), JSON.stringify(rows.slice(-8))).toEqual([]);
    for (const text of [original, steer]) expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === text)!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// Crash the reused line first before delivery and then while the engine holds it. Only the second crash
// withholds the input. Cover both the sweep and a send that beats it, including intervening tool output.
it.each(['sweep', 'early send', 'early send after output'])('a server killed while a late-refused steer runs again as its own turn excludes that line after a restart (%s)', async when => {
  const w = await proofWorld('fuigo', 'none', `
    const lateFs=await import('node:fs'), lateJoin=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='gated-result:error';
    process.env.FAKE_ACP_PROMPT_GATE=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_INTERJECT='late-error';
    process.env.FAKE_ACP_LATE_ECHO_MS='9500';
    if (${JSON.stringify(when)} === 'early send after output') process.env.FAKE_ACP_GATED_TOOL='1';
    const park=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-park-reused'), holdSweep=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-hold-sweep');
    globalThis.__fixtureParkReused=(text)=>{ if(text!=='Late refused fixture input.'||!lateFs.existsSync(park))return null; console.log('fixture parked the reused line'); return new Promise(()=>{}); };
    globalThis.__fixtureHoldSweep=()=>lateFs.existsSync(holdSweep)?new Promise(()=>{}):null;
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(url.endsWith('/server/index.ts')){
        const wait='if (forgetGateState(botId) !== "open") await forgetGateWait(botId);';
        return {...result,source:String(result.source).replace(wait,'if (excludeIds.length === 1) await globalThis.__fixtureParkReused(userMessage.text); '+wait)};
      }
      if(url.endsWith('/server/store.ts')){
        const sweep='async reconcileInterruptedDirectTurnsInBackground(';
        const source=String(result.source), start=source.indexOf('\\n',source.indexOf(sweep));
        return {...result,source:source.slice(0,start)+'await globalThis.__fixtureHoldSweep();'+source.slice(start)};
      }
      return result;
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate'), park = join(dir, 'fixture-park-reused');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const bot = await w.bot();
    const original = 'Original fixture input.', late = 'Late refused fixture input.';
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    writeFileSync(park, 'park');
    await send(original);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(original);
    const sent = await send(late);
    expect(sent.steered).toBe(true);
    // A failed prompt alone cannot rule out tool effects. Wait for the engine's explicit refusal of this steer.
    await expect.poll(() => w.read(db => db.prepare("SELECT existing_message_id AS id FROM owner_sends WHERE thread_id=? AND status='queued'").get(bot.threadId)), { timeout: 45_000 }).toEqual({ id: sent.message.id });
    writeFileSync(gate, 'released');
    await expect.poll(() => w.log(), { timeout: 45_000 }).toContain('fixture parked the reused line');
    const before = await page(bot.threadId), line = before.find(row => row.text === late)!;
    expect(before.filter(row => row.text === late)).toHaveLength(1);
    expect(before.at(-1)?.id, JSON.stringify(before.slice(-4))).not.toBe(line.id);
    expect(prompts().filter(prompt => prompt.includes(late) && !prompt.includes(original))).toEqual([]);
    if (when === 'early send after output') {
      // the engine's running tool follows the steer on the page
      expect(before.slice(before.indexOf(line) + 1).some(row => row.kind === 'activity' && row.tool?.name !== TURN_INTERRUPTED_NOTE && !isMurageVoice(JSON.parse(w.read(db => (db.prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(bot.threadId, row.id) as { json: string }).json)))),
        JSON.stringify(before.slice(-4))).toBe(true);
    }
    unlinkSync(park);
    unlinkSync(gate);
    // The receipt proves this start never reached the engine. Recovery hands it back once.
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    await expect.poll(() => prompts().filter(prompt => prompt.includes(late)).length, { timeout: 45_000 }).toBe(1);
    expect((await page(bot.threadId)).filter(row => row.text === late).map(row => row.id)).toEqual([line.id]);
    // Now the engine holds the same line. A crash here must withhold it and never retry it.
    if (when !== 'sweep') writeFileSync(join(dir, 'fixture-hold-sweep'), 'hold');
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    writeFileSync(gate, 'released');
    const marks = async () => (await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE);
    if (when !== 'sweep') {
      // the sweep is held: only the send's own check (index.ts drain busy check -> store.ts reconcileInterruptedDirectTurn) can see the line
      await send('Fixture input after the restart.');
      await expect.poll(async () => (await page(bot.threadId)).some(row => row.text === 'Fixture input after the restart.'), { timeout: 30_000 }).toBe(true);
    }
    await expect.poll(async () => (await marks()).length, { timeout: 30_000 }).toBe(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, line.id))).toBe(true);
    expect(w.read(db => db.prepare('SELECT 1 FROM direct_turn_inflight WHERE thread_id=? AND turn_id=?').get(bot.threadId, line.id))).toBeUndefined();
    // a second start marks nothing more
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await marks()).toHaveLength(1);
    expect(prompts().filter(prompt => prompt.includes(late))).toHaveLength(1);
    // the same line stays withheld after the second start (nothing restores it)
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, line.id))).toBe(true);
  } finally { await w.fixture.close(); }
}, 240_000);

// Astra r31 High (precheck on 6d2f704484): the engine refuses a steer after the desk's wait (FAKE_ACP_INTERJECT=late-error, core.ts interject
// -> project-card-executor.ts steerBusyDesk onLate -> steer-late.ts requeue) while the turn it joined is still held, so the steer waits in the
// queue on its own line. The server is killed there. That queued line is no kept turn: the restart must mark the interrupted turn once and
// withhold the input the engine was handed, before the boot drain runs the queued line (index.ts drain busy check, store.ts sweep).
// (before requeue: Astra r32 High, the crash lands inside the refusal itself, after clearing the steer mark but before requeue commits with it,
// steer-late.ts; the server kills itself there.)
it.each(['queued', 'before requeue'])('a server killed while a late-refused steer waits in the queue behind its held turn excludes the interrupted input after a restart (%s)', async when => {
  const w = await proofWorld('fuigo', 'none', `
    const lateJoin=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='gated-result:error';
    process.env.FAKE_ACP_PROMPT_GATE=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_INTERJECT='late-error';
    process.env.FAKE_ACP_LATE_ECHO_MS='9500';
    const crashFs=await import('node:fs'), crash=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-crash-before-requeue');
    globalThis.__fixtureCrashBeforeRequeue=()=>{ if(!crashFs.existsSync(crash))return; crashFs.unlinkSync(crash); process.kill(process.pid,'SIGKILL'); };
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/steer-late.ts'))return result;
      const requeue='deps.requeue(input.seq, input.messageId);';
      return {...result,source:String(result.source).replace(requeue,'globalThis.__fixtureCrashBeforeRequeue(); '+requeue)};
    }});
  `);
  try {
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const bot = await w.bot();
    const original = 'Original fixture input.', late = 'Late refused fixture input.';
    const send = (text: string) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    if (when === 'before requeue') writeFileSync(join(w.fixture.info.dataDir, 'fixture-crash-before-requeue'), 'crash');
    await send(original);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(original);
    await send(late);
    if (when === 'before requeue') {
      // the server kills itself; Windows has no signals, so there that is exit code 1. The crash file it took first says it was this kill.
      await expect.poll(() => w.fixture.child.signalCode ?? w.fixture.child.exitCode, { timeout: 45_000 }).toBe(process.platform === 'win32' ? 1 : 'SIGKILL');
      expect(existsSync(join(w.fixture.info.dataDir, 'fixture-crash-before-requeue'))).toBe(false);
      const read = w.read(db => db.prepare("SELECT id, json_extract(json,'$.steered') AS steered FROM messages WHERE thread_id=? AND json_extract(json,'$.text') IN (?, ?) ORDER BY seq").all(bot.threadId, original, late) as Array<{ id: string; steered: number | null }>);
      expect(read).toHaveLength(2);
      expect(read[1]!.steered, 'the crash rolled back the steer patch together with the requeue').toBe(1);
      expect(w.read(db => db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND status='queued' AND existing_message_id=?").get(bot.threadId, read[1]!.id))).toBeUndefined();
      await w.fixture.restart(); await w.login();
      const marks = async () => (await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE);
      await expect.poll(async () => (await marks()).length, { timeout: 30_000 }).toBe(1);
      expect(w.read(db => replyHiddenFromBots(db, bot.threadId, read[0]!.id))).toBe(true);
      return;
    }
    // the refusal lands after the desk's wait: the steer's row waits again on its own line while the original turn is still held (the gate is never released)
    const queued = () => w.read(db => db.prepare("SELECT o.existing_message_id AS id FROM owner_sends o WHERE o.thread_id=? AND o.status='queued' AND o.existing_message_id IS NOT NULL").get(bot.threadId) as { id: string } | undefined);
    await expect.poll(queued, { timeout: 45_000 }).toBeDefined();
    const before = await page(bot.threadId);
    const held = before.find(row => row.text === original)!, line = before.find(row => row.text === late)!;
    expect(queued()?.id).toBe(line.id);
    expect(w.read(db => db.prepare("SELECT json_extract(json,'$.steered') AS steered FROM messages WHERE thread_id=? AND id=?").get(bot.threadId, line.id)?.steered),
      'the refusal cleared the steer mark when the requeue committed').toBe(0);
    expect(prompts().filter(prompt => prompt.includes(late))).toEqual([]);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    const marks = async () => (await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE);
    await expect.poll(async () => (await marks()).length, { timeout: 30_000 }).toBe(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, held.id))).toBe(true);
    // the queued line still runs on its own after the restart, and its prompt never carries the interrupted input
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, line.id)), "queued line was never interrupted").toBe(false);
    await expect.poll(() => prompts().some(prompt => prompt.includes(late)), { timeout: 45_000 }).toBe(true);
    expect(prompts().filter(prompt => prompt.includes(late) && prompt.includes(original))).toEqual([]);
  } finally { await w.fixture.close(); }
}, 240_000);

// H223 Astra r32 pass-2 High 1 (MAIN :28001/:28002): the continuation-unavailable line (index.ts F2 F-CONT-LATER) is written during the
// first turn of a continued chat, after its input and before the engine answers; at aee388261d it carried no Murage-voice marker, so
// writeActiveLeaf (message-db.ts) ended the turn's tracking. The chat is continued through the real route; then the bot's engine changes
// to one that cannot take the source's history (the fixture reports the antigravity engine to the pack checks only, index.ts F2 block),
// the engine holds the input, the server is killed: the restart marks the turn once and the input is never handed out again.
it('a server killed after the continuation-unavailable line of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const contPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=contPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=contPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const changed="(process.getBuiltinModule('node:fs').existsSync(process.env.MURAGE_DATA_DIR+'/fixture-engine-changed')?'antigravity':instance.driverKind)";
      const lend='turn: id => ({ generation: dispatchClaimId, driverKind: instance.driverKind,', fit='botId => (botId === bot.id ? instance.driverKind : undefined)';
      let source=String(result.source);
      if(!source.includes(lend)||!source.includes(fit))throw new Error('fixture: the continuation pack checks moved');
      source=source.replace(lend,lend.replace('instance.driverKind',changed)).replace(fit,fit.replace('instance.driverKind',changed));
      return {...result,source};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const unlent = (row: Row) => Boolean(row.tool?.name?.includes("can't be shared with this bot's current engine"));
    const bot = await w.bot();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Source accepted fixture input.');
    const { threadId } = await w.api('POST', `/api/threads/${bot.threadId}/continue`, { nonce: 'fixture-continue-one' });
    const continued = { id: bot.id, threadId: threadId as string };
    writeFileSync(join(dir, 'fixture-engine-changed'), 'antigravity');
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: the end of the continued chat is the continuation-unavailable line written after the input
    const before = await page(threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.some(unlent)).toBe(true);
    expect(tail.every(row => row.role === 'bot' && row.kind === 'activity')).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page(threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(continued, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page(threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, threadId, input.id))).toBe(true);
    // the answered source chat keeps its line and gets no marker
    const source = await page(bot.threadId);
    expect(source.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, source.find(row => row.text === 'Source accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// H223 Astra r34 High (OPEN B, MAIN :28071): Continue pressed while the source chat's own turn is still held (continuation.ts has no busy
// guard; TaskPicker offers it on a live chat) writes the cont-to anchor into the SOURCE chat after its input and before the engine answers.
// At accedd9667 that anchor carried no Murage-voice marker, so writeActiveLeaf (message-db.ts) ended the turn's tracking. Real Continue
// route on the live turn, then crash and restart: the source turn is marked once and its input is never handed to the engine again.
it('a server killed after Continue was pressed on a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('fuigo', 'none', `
    const livePath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=livePath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=livePath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string; continuation?: boolean } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const bot = await w.bot(), source = { id: bot.id, threadId: bot.threadId };
    writeFileSync(gate, 'released');
    await w.acceptedTurn(source, 'Source accepted fixture input.');
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // the turn is live (the engine holds its reply): the owner presses Continue on the source chat
    const { threadId } = await w.api('POST', `/api/threads/${bot.threadId}/continue`, { nonce: 'fixture-continue-live' });
    expect(typeof threadId).toBe('string');
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.map(row => [row.role, row.kind, row.tool?.continuation === true])).toEqual([['bot', 'activity', true]]);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(source, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect((await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    // the answered earlier input of the same chat keeps its line
    const rows = await page(bot.threadId);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, rows.find(row => row.text === 'Source accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// H223 Astra r32 pass-2 High 2 (MAIN :28001/:28002): a later line that replies to the interrupted input quotes it into the prompt
// (replies.ts promptWithReply) through replyForPrompt (index.ts), which at aee388261d returned a user-written target unchanged, whatever its
// hide mark. One row per reply site: the queued drain (index.ts drain start) and a live steer (index.ts steer and admission promptFor).
// After the crash and restart the reply reaches the engine; the interrupted words never do, in any engine call.
it.each(['queued', 'steer'])('a reply to an interrupted input after a restart never hands the engine its words (%s)', async via => {
  const w = await proofWorld('fuigo', 'none', `
    const replyPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=replyPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=replyPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    process.env.FAKE_ACP_INTERJECT='fallback';
    process.env.FAKE_ACP_LATE_ECHO_MS='60000';
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (): Promise<Row[]> => (await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=30`)).messages;
    const bot = await w.bot();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Accepted fixture history.');
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    const send = (text: string, extra: Record<string, unknown> = {}) => w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, ...extra });
    await send(killed);
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(killed);
    const input = (await page()).find(row => row.text === killed)!;
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await w.fixture.restart(); await w.login();
    await expect.poll(async () => (await page()).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, { timeout: 30_000 }).toBe(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    const seen = w.rpc().length;
    // a held turn runs; the reply goes in behind it (queued) or into it (steer)
    const blocker = 'Held fixture turn after the restart.';
    await send(blocker, { noSteer: true });
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(blocker);
    const reply = 'Reply fixture line quoting the interrupted input.';
    const sent = await send(reply, { replyToId: input.id, ...(via === 'queued' ? { noSteer: true } : {}) });
    if (via === 'queued') expect(sent.queued).toBe(true);
    writeFileSync(gate, 'released');
    const calls = () => w.rpc().slice(seen).map(row => JSON.stringify(row));
    await expect.poll(() => calls().some(call => call.includes(reply)), { timeout: 45_000 }).toBe(true);
    await expect.poll(async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy, { timeout: 45_000 }).not.toBe(true);
    const quoting = calls().filter(call => call.includes(reply));
    expect(quoting.join('\n')).toContain('quoted excerpt');
    expect(calls().filter(call => call.includes(killed))).toEqual([]);
  } finally { await w.fixture.close(); }
}, 240_000);

// Controls for the two r33 fixes (MAIN :28006): the same continued chat with its continuation-unavailable line, but the turn is answered,
// or the owner stops it and the Stop is confirmed (the bot is idle again), before the server is killed. Restart: no marker, the input is not
// hidden, and a later reply that quotes it still hands the engine its words (only a hidden line is withheld).
it.each(['answered', 'stopped'])('a continued chat turn %s before a restart gets no marker and a reply still quotes its input', async end => {
  const w = await proofWorld('fuigo', 'none', `
    const contPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='echo-gated';
    process.env.FAKE_ACP_GATE_FILE=contPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=contPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      const changed="(process.getBuiltinModule('node:fs').existsSync(process.env.MURAGE_DATA_DIR+'/fixture-engine-changed')?'antigravity':instance.driverKind)";
      const lend='turn: id => ({ generation: dispatchClaimId, driverKind: instance.driverKind,', fit='botId => (botId === bot.id ? instance.driverKind : undefined)';
      let source=String(result.source);
      if(!source.includes(lend)||!source.includes(fit))throw new Error('fixture: the continuation pack checks moved');
      source=source.replace(lend,lend.replace('instance.driverKind',changed)).replace(fit,fit.replace('instance.driverKind',changed));
      return {...result,source};
    }});
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const idle = async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === bot.id)?.busy;
    const bot = await w.bot();
    writeFileSync(gate, 'released');
    await w.acceptedTurn(bot, 'Source accepted fixture input.');
    const { threadId } = await w.api('POST', `/api/threads/${bot.threadId}/continue`, { nonce: `fixture-continue-${end}` });
    const continued = { id: bot.id, threadId: threadId as string };
    writeFileSync(join(dir, 'fixture-engine-changed'), 'antigravity');
    const kept = 'Settled fixture input.';
    if (end === 'answered') await w.acceptedTurn(continued, kept);
    else {
      unlinkSync(gate);
      await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId, text: kept });
      await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(kept);
      await w.api('POST', `/api/bots/${bot.id}/interrupt`, { threadId });
      await expect.poll(idle, { timeout: 30_000 }).not.toBe(true);
      writeFileSync(gate, 'released');
    }
    const rows = await page(threadId), input = rows.find(row => row.text === kept)!;
    expect(rows.slice(rows.indexOf(input) + 1).some(row => Boolean(row.tool?.name?.includes("can't be shared with this bot's current engine")))).toBe(true);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await w.fixture.restart(); await w.login();
    const seen = w.rpc().length;
    const reply = 'Reply fixture line quoting the settled input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId, text: reply, replyToId: input.id });
    const calls = () => w.rpc().slice(seen).map(row => JSON.stringify(row));
    await expect.poll(() => calls().some(call => call.includes(reply)), { timeout: 45_000 }).toBe(true);
    await expect.poll(idle, { timeout: 45_000 }).not.toBe(true);
    expect(calls().filter(call => call.includes(reply)).some(call => call.includes(kept))).toBe(true);
    expect((await page(threadId)).some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, threadId, input.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// r33 self-review High (same class as Astra r32 p2 High 1): the decision layer answers an engine's permission ask during the turn with
// Murage's own line (decision/implementation.ts publishRefusal -> explainFeatureOff, "Browser control is off"), unmarked at accedd9667, so the
// leaf moved to a row read as engine output and the turn's tracking ended before the engine answered. The engine asks for a browser tool on a
// bot with browser off, is refused, and holds its reply (FAKE_ACP_PERMISSION_HOLD_GATE); the server is killed: the restart marks the turn once
// and the input is never handed out again. The answered control gets the same line, then its engine's answer, and no marker.
it('a server killed after the decision layer refused a permission ask of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('acp', 'none', `
    const permPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='permission';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId: 'browser_open_1', kind: 'browser__agent_browser_open', title: 'browser__agent_browser_open', rawInput: { url: 'https://example.com' } });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=permPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=permPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const off = featureOffLine('browser__agent_browser_open', { browser: false })!;
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const { instances } = await w.api('GET', '/api/instances');
    const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const bot = await made('Refusal fixture'), other = await made('Refusal control');
    // the answered control: its ask got the same line, then its engine answered
    writeFileSync(gate, 'released');
    await w.acceptedTurn(other, 'Unrelated accepted fixture input.');
    await expect.poll(async () => (await page(other.threadId)).some(row => row.text === off), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === other.id)?.busy, { timeout: 15_000 }).not.toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: after the input only Murage's refusal line (and its chips), the engine holding its reply
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.text === off), { timeout: 30_000 }).toBe(true);
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.filter(row => row.kind === 'text').map(row => row.text)).toEqual([off]);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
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
    // the answered control keeps its input and gets no marker
    const others = await page(other.threadId);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === 'Unrelated accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// r35 decision sites, publishRefusal (server/decision/implementation.ts publishRefusal, the refusal that is not a feature-off line): at No limits a
// saved host-computer decline refuses a host_computer ask (decide, explicitHostDecline). The line is Murage's, not the engine's answer, so a crash
// before the engine replies must still mark the turn and keep its input out of the next prompt. Real send, real refusal, SIGKILL, restart, next send.
it('a server killed after the decision layer refused a declined host-computer ask of a turn not yet answered excludes its input on the next send', async () => {
  const w = await proofWorld('acp', 'none', `
    const permPath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='permission';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId: 'host_computer_1', kind: 'host_computer', title: 'host_computer', rawInput: { command: 'printf fixture' } });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=permPath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=permPath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    // server/decision/implementation.ts REFUSAL
    const refused = 'Murage could not confirm this request. Nothing was run.';
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const { instances } = await w.api('GET', '/api/instances');
    const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { browser: false, composio: false, autoReview: 'off' });
      await w.api('PATCH', `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true });
      await w.api('PATCH', `/api/bots/${bot.id}`, { hostComputerConsent: 'declined', computer: null, acknowledgeLocalAuto: true });
      return bot as { id: string; threadId: string };
    };
    const bot = await made('Declined fixture'), other = await made('Declined control');
    // the answered control: its ask got the same line, then its engine answered
    writeFileSync(gate, 'released');
    await w.acceptedTurn(other, 'Unrelated accepted fixture input.');
    await expect.poll(async () => (await page(other.threadId)).some(row => row.text === refused), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === other.id)?.busy, { timeout: 15_000 }).not.toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: after the input only Murage's refusal line, the engine holding its reply
    await expect.poll(async () => (await page(bot.threadId)).some(row => row.text === refused), { timeout: 30_000 }).toBe(true);
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.filter(row => row.kind === 'text').map(row => row.text)).toEqual([refused]);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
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
    // the answered control keeps its input and gets no marker
    const others = await page(other.threadId);
    expect(others.some(row => row.text === 'hello from fake acp')).toBe(true);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === 'Unrelated accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);

// r102 automatic-allow sites (ASTRA :30359 on 5cfc808a50): an ask the level allows gets Murage's lines before the engine answers: the
// "Approved 1 step" chip (index.ts automatic allow, push) and, at No limits, the owner's send to a recipient the bot never wrote to also
// gets one "Sending as you asked" line (server/decision/implementation.ts deliverRequest). Neither is the engine's answer, so a crash
// before the engine replies must still mark the turn and keep its input out of the next prompt. Real owner send, real allow, SIGKILL,
// restart, next send.
it.each([
  { level: 'No limits', task: { noLimits: true, acknowledgeNoLimits: true }, command: 'mail -s Notice first.contact@example.test', note: 'Sending as you asked: first message to first.contact@example.test.' },
  { level: 'Full access', task: { fullAccess: true, acknowledgeFullAccess: true }, command: 'printf fixture', note: undefined },
  { level: 'always allowed', task: { fullAccess: false }, grant: ['Bash:printf'], command: 'printf fixture', note: undefined },
])('a server killed after the $level allow lines of a turn not yet answered excludes its input on the next send', async ({ level, task, grant, command, note }: { level: string; task: object; grant?: string[]; command: string; note?: string }) => {
  const w = await proofWorld('acp', 'none', `
    const notePath=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='permission';
    process.env.FAKE_ACP_PERMISSION_SESSION='1';
    process.env.FAKE_ACP_TOOL_KIND='think';
    process.env.FAKE_ACP_PERMISSION_TOOLCALL=JSON.stringify({ toolCallId: 'tc-ask', kind: 'execute', title: ${JSON.stringify(command)}, rawInput: { command: ${JSON.stringify(command)} } });
    process.env.FAKE_ACP_PERMISSION_HOLD_GATE=notePath(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_PID_FILE=notePath(process.env.MURAGE_DATA_DIR,'fixture-engine-pid');
  `);
  try {
    const dir = w.fixture.info.dataDir, gate = join(dir, 'fixture-reply-gate');
    const prompts = () => w.rpc().filter(row => row.method === 'session/prompt').map(row => JSON.stringify(row.params));
    type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string } };
    const page = async (thread: string): Promise<Row[]> => (await w.api('GET', `/api/threads/${thread}/messages?limit=30`)).messages;
    const chip = (name = '') => grant ? name.startsWith('auto-approved ') : name === `Approved 1 step (${level})`;
    const lines = (rows: Row[]) => rows.some(row => chip(row.tool?.name)) && (!note || rows.some(row => row.text === note));
    const { instances } = await w.api('GET', '/api/instances');
    const instance = instances.find((row: { instanceId: string }) => row.instanceId === 'verification');
    const made = async (name: string) => {
      const { bot } = await w.api('POST', '/api/bots', { name, modelSelection: { instanceId: 'verification', model: instance.models.options[0]?.id || instance.models.default || 'fixture-model' } });
      await w.api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, ...(grant ? { fullAccess: false, alwaysAllow: grant } : {}) });
      await w.api('PATCH', `/api/bots/${bot.id}/tasks/${bot.threadId}`, task);
      return bot as { id: string; threadId: string };
    };
    const bot = await made('Allow lines fixture'), other = await made('Allow lines control');
    // the answered control: its ask got the same lines, then its engine answered
    writeFileSync(gate, 'released');
    await w.acceptedTurn(other, 'Unrelated accepted fixture input.');
    await expect.poll(async () => lines(await page(other.threadId)), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await w.api('GET', '/api/bots?messages=0')).bots.find((b: { id: string }) => b.id === other.id)?.busy, { timeout: 15_000 }).not.toBe(true);
    unlinkSync(gate);
    const killed = 'Interrupted private fixture input.';
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => prompts().at(-1), { timeout: 45_000 }).toContain(killed);
    // no answer yet: after the input only Murage's allow lines, the engine holding its reply
    await expect.poll(async () => lines(await page(bot.threadId)), { timeout: 30_000 }).toBe(true);
    const before = await page(bot.threadId), input = before.find(row => row.text === killed)!;
    const tail = before.slice(before.indexOf(input) + 1);
    expect(tail.filter(row => row.kind === 'text').map(row => row.text)).toEqual(note ? [note] : []);
    const pid = Number(readFileSync(join(dir, 'fixture-engine-pid'), 'utf8'));
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    const seen = prompts().length;
    writeFileSync(gate, 'released');
    await w.fixture.restart(); await w.login();
    // give the boot sweep its time to mark the turn (it does on the fix); the assertions below decide
    for (const end = Date.now() + 30_000; Date.now() < end && !(await page(bot.threadId)).some(row => row.tool?.name === TURN_INTERRUPTED_NOTE);) await new Promise(r => setTimeout(r, 250));
    const next = 'Accepted fixture input after the crash.';
    await w.acceptedTurn(bot, next);
    const after = prompts().slice(seen);
    expect(after.some(prompt => prompt.includes(next))).toBe(true);
    expect(after.filter(prompt => prompt.includes(killed))).toEqual([]);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, input.id))).toBe(true);
    expect((await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(1);
    // the answered control keeps its input and gets no marker
    const others = await page(other.threadId);
    expect(others.some(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toBe(false);
    expect(w.read(db => replyHiddenFromBots(db, other.threadId, others.find(row => row.text === 'Unrelated accepted fixture input.')!.id))).toBe(false);
  } finally { await w.fixture.close(); }
}, 240_000);
