// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: B2 recall-reader-crash. Native replay consumer owner: new3-g5; MAIN integrates.
import { childExit, selfKillExit } from "./testing/self-kill.ts";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { replyHiddenFromBots } from './memory/revoke-commit.ts';
import { proofWorld } from './session-proof-world.ts';

it('a killed dispatch captures no assistant output and excludes its input from the next retained native context', async () => {
  const killed = 'Private never submitted fixture input.';
  const w = await proofWorld('claude', 'none', `
    process.env.FAKE_CLAUDE_DUMP_LOG = (await import('node:path')).join(process.env.MURAGE_DATA_DIR,'fixture-prompts.jsonl');
    const {registerHooks:crashHooks}=await import('node:module');
    crashHooks({load(url,ctx,next){const result=next(url,ctx);
      if(!url.endsWith('/server/index.ts'))return result;
      // A proof commit can coalesce or run in background upkeep. Crash in this send's setup, before submission.
      const dispatch='await acquireDirectTurnSlot(run);';
      return {...result,source:String(result.source).replace(dispatch,
        'if(text===${JSON.stringify(killed)}) { process.getBuiltinModule("fs").writeFileSync(process.env.MURAGE_DATA_DIR+"/dispatch-cut",String(process.pid)); process.kill(process.pid,"SIGKILL"); }'+dispatch)};
    }});
  `);
  try {
    const bot = await w.bot();
    await w.acceptedTurn(bot, 'First accepted fixture input.');
    await w.acceptedTurn(bot, 'Second accepted fixture input.');
    const old = w.session(bot.threadId);
    const cursor = () => w.read(db => db.prepare('SELECT up_to FROM memory_session_checks WHERE thread_id=? AND native_session=?').get(bot.threadId, old)?.up_to);
    const before = cursor();
    expect(before).toBeGreaterThan(0);
    await w.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: killed });
    await expect.poll(() => childExit(w.fixture.child), { timeout: 15_000 }).toEqual(selfKillExit);
    expect(readFileSync(join(w.fixture.info.dataDir, 'dispatch-cut'), 'utf8')).toBe(String(w.fixture.child.pid));
    const input = w.read(db => db.prepare('SELECT id FROM messages WHERE thread_id=? AND text=?').get(bot.threadId, killed));
    expect(input).toBeTruthy();
    const next = 'Accepted fixture input after the crash.';
    const captures = () => w.read(db => Number(db.prepare(`SELECT count(*) AS n FROM memory_sources s
      JOIN messages m ON m.thread_id=s.thread_id AND m.id=s.message_id
      WHERE m.thread_id=? AND s.speaker!='owner'
      AND m.rowid>(SELECT rowid FROM messages WHERE thread_id=? AND id=?)
      AND m.rowid<COALESCE((SELECT rowid FROM messages WHERE thread_id=? AND text=?),9223372036854775807)`)
      .get(bot.threadId, bot.threadId, input!.id, bot.threadId, next)!.n));
    expect(captures()).toBe(0);
    expect(cursor()).toBe(before);
    await w.fixture.restart(); await w.login();
    await w.acceptedTurn(bot, next);
    expect(w.session(bot.threadId)).toBe(old);
    expect(captures()).toBe(0);
    const prompts = readFileSync(join(w.fixture.info.dataDir, 'fixture-prompts.jsonl'), 'utf8');
    expect(prompts).toContain('Accepted fixture input after the crash.');
    expect(prompts).not.toContain(killed);
    const kept = w.read(db => ({
      base: db.prepare('SELECT proof FROM send_replay_sessions WHERE thread_id=?').all(bot.threadId),
      delta: db.prepare('SELECT kind,node_key,json FROM send_replay_session_nodes WHERE thread_id=?').all(bot.threadId),
    }));
    expect(kept.base.length).toBeGreaterThan(0);
    expect(JSON.stringify(kept)).not.toContain(String(input!.id));
    // Even when recall has not caught up yet, this line must stay out of future replay.
    expect(w.read(db => replyHiddenFromBots(db, bot.threadId, String(input!.id)))).toBe(true);
  } finally { await w.fixture.close(); }
}, 180_000);
