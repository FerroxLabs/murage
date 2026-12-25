// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-crashinput (H223). Producer of the interrupted input: the owner send route; consumer: the next retained turn's prompt.
// The server is killed (SIGKILL, a real crash) while the engine holds a turn whose input it was handed; after the restart the next owner
// message in the same kept engine session must not hand the engine that interrupted input again, by recall or otherwise.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BROWSER_CHECKING_REASON, BROWSER_UNAVAILABLE_PREFIX, browserUnavailableActivityName } from '../shared/browser-unavailable.ts';
import { replyHiddenFromBots } from './memory/revoke-commit.ts';
import { proofWorld } from './session-proof-world.ts';
import { TURN_INTERRUPTED_NOTE } from './turn-outcome.ts';
import { engineLimitLine } from '../shared/web-read-routing.ts';
import { imagesLeftOutCount } from '../shared/images-left-out.ts';
import { featureOffLine } from './feature-off.ts';
import { isMurageVoice } from './murage-voice.ts';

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
        const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=10`);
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
    const page = await w.api('GET', `/api/threads/${bot.threadId}/messages?limit=10`);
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
    expect(before.slice(before.indexOf(input) + 1).every(browserNote)).toBe(true);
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


// Settled control: a steer joins a held turn whose engine then rejects the prompt (FAKE_ACP_MODE gated-result:error); Murage writes the
// failure line and runs the steered line again as its own turn, which fails the same way. Both runs are given back. A later restart is no crash
// of either: no marker, and neither line is withheld. (Not a witness of the live-steer input fix, index.ts directRunInputs: these fixture
// engines always run a steer again after a failed prompt, so the steer's own run ends its tracking; that fix has no runtime witness yet.)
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

// arb-h223-r3 (MAIN 16:07:34Z): a steer the engine refused late is queued again on its own line (steer-late.ts reconcileLateSteer -> requeue) and a
// drain runs that line again as a new turn without writing a new one (steer-queue.ts drain, existingMessageId). The fixture parks that turn's
// start (index.ts drainSteeredMessages start, the one drained line is the reused steer) and the server is killed there, before any output. The
// restart must mark it once and withhold that line from replay and recall: by the after-listen sweep (sweep), or by a send that reaches the thread
// before the sweep runs (early send: the sweep is held for the whole restart). After output: the held turn showed a running tool once the steer
// was on the page, so the engine's line stands between the reused steer and the end of the thread and the head walk (message-db.ts
// inflightDirectTurn) finds no input: only the tracked row of the reused line (store.ts reconcileInterruptedDirectTurn) is left to see it.
it.each(['sweep', 'early send', 'early send after output'])('a server killed while a late-refused steer runs again as its own turn excludes that line after a restart (%s)', async when => {
  const w = await proofWorld('fuigo', 'none', `
    const lateFs=await import('node:fs'), lateJoin=(await import('node:path')).join;
    process.env.FAKE_ACP_MODE='gated-result:error';
    process.env.FAKE_ACP_PROMPT_GATE=lateJoin(process.env.MURAGE_DATA_DIR,'fixture-reply-gate');
    process.env.FAKE_ACP_INTERJECT='fallback';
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
    expect((await send(late)).steered).toBe(true);
    // the engine rejects the held prompt: Murage writes the failure line, the steer it never took is refused late and queued again on its line,
    // and the drain runs that line as its own turn, parked before the engine is handed anything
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
    if (when !== 'sweep') writeFileSync(join(dir, 'fixture-hold-sweep'), 'hold');
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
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
    // the same line stays withheld after the second start (nothing restores it)
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, line.id))).toBe(true);
  } finally { await w.fixture.close(); }
}, 240_000);

// Astra r31 High (precheck on 6d2f704484): the engine refuses a steer after the desk's wait (FAKE_ACP_INTERJECT=late-error, core.ts interject
// -> project-card-executor.ts steerBusyDesk onLate -> steer-late.ts requeue) while the turn it joined is still held, so the steer waits in the
// queue on its own line. The server is killed there. That queued line is no kept turn: the restart must mark the interrupted turn once and
// withhold the input the engine was handed, before the boot drain runs the queued line (index.ts drain busy check, store.ts sweep).
// (before requeue: Astra r32 High, the crash lands inside the refusal itself, after the cleared steer mark commits and before the requeue,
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
      expect(read[1]!.steered, 'the refusal cleared the steer mark before the crash').not.toBe(1);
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
    expect(prompts().filter(prompt => prompt.includes(late))).toEqual([]);
    w.fixture.child.kill('SIGKILL');
    await expect.poll(() => w.fixture.child.signalCode, { timeout: 15_000 }).toBe('SIGKILL');
    await w.fixture.restart(); await w.login();
    const marks = async () => (await page(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE);
    await expect.poll(async () => (await marks()).length, { timeout: 30_000 }).toBe(1);
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, held.id))).toBe(true);
    // the queued line still runs on its own after the restart, and its prompt never carries the interrupted input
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
    expect(rows.slice(rows.indexOf(input)+1).map(row => row.text)).toEqual([OWNER_PERMISSION_REPLY_TOO_LARGE]);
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
    (await import('node:module')).registerHooks({load(url,ctx,next){const result=next(url,ctx);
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
      writeFileSync(arm, 'hold');
      expect((await send(input)).queued).toBe(true);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, resetsAt - Date.now() + 1)));
      writeFileSync(gate, 'release blocker');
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
