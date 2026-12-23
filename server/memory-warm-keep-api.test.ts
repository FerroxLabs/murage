// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: warm-keep owns continuation decisions and the original matrix;
// recall-s1s2d owns recovery; afix-warm-capture-b applies MAIN's sequencing ruling.
import { it } from 'vitest';
import { beginIntegrityPass } from './memory/integrity-state.ts';
import { world } from './testing/memory-warm-keep-fixture.ts';

for (const engine of ['claude', 'acp'] as const) {
  it.concurrent(`${engine}: capture setup completes owner and reply jobs`, async ({ expect, onTestFailed }) => {
    const w = await world({ expect, onTestFailed }, engine);
    try {
      await w.turn(await w.bot(), 'The fixture garden gate is green.', true);
    } finally { await w.fixture.close(); }
  }, 180_000);
  for (const scenario of ['ordinary', 'restart', 'old-pending', 'verifying', 'readiness-recovery', 'checking-recovery'] as const) {
    // Both matrices: the captured one drains capture between turns; the overlapping one (MAIN RULING 1115-WARM-MATRIX)
    // holds capture so every immediate ingress enters with the previous reply capture owed.
    const overlaps = ['ordinary', 'restart', 'readiness-recovery', 'checking-recovery'].includes(scenario);
    for (const capturedSetup of overlaps ? [true, false] : [true]) {
    it.concurrent(`${engine}: ten ${capturedSetup ? 'captured' : 'overlapping'} owner turns stay warm (${scenario})`, async ({ expect, onTestFailed }) => {
      const immediate = !capturedSetup;
      const w = await world({ expect, onTestFailed }, engine, scenario === 'readiness-recovery' ? 'readiness' : scenario === 'checking-recovery' ? 'checking' : 'none', immediate);
      try {
        const bot = await w.bot();
        if (scenario === 'restart') {
          if (capturedSetup) await w.turn(bot, 'Before the app restart', true);
          else {
            await w.acceptedTurn(bot, 'Before the app restart');
            expect(w.pendingReply(bot.threadId)).toBeTruthy();
          }
          await w.restart();
        }
        if (scenario === 'old-pending') w.write(db => {
          // An old, still unfinished marker, as on 1.0.18. Its cap predates this session.
          // Publish the unreadable frontier with the job so the runner cannot settle it as empty.
          db.exec("BEGIN IMMEDIATE");
          db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(700001,'line',?,1,1,'mark','','active')")
            .run(JSON.stringify({ kind: 'line', threadId: 'unrelated-fixture-thread', lines: 1, cause: 'edit' }));
          db.exec("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,700001); INSERT INTO memory_revoke_frontier VALUES(700001,1,'{unreadable'); COMMIT");
        });
        const start = w.log().length;
        const sessionIds: string[] = [];
        let rpcAfterFirst = 0;
        for (let n = 0; n < 10; n++) {
          if (scenario === 'verifying') w.write(db => beginIntegrityPass(db));
          // MAIN RULING 1115-WARM-MATRIX: old-pending/verifying drain; all other warm rows overlap.
          if (immediate && (n || scenario === 'restart')) expect(w.pendingReply(bot.threadId), `turn ${n + 1} enters with the previous reply capture owed`).toBeTruthy();
          if (immediate) await w.acceptedTurn(bot, `Owner turn ${n + 1}: the fixture garden gate is green.`);
          else await w.turn(bot, `Owner turn ${n + 1}: the fixture garden gate is green.`, true);
          if (immediate) expect(w.pendingReply(bot.threadId), 'MAIN RULING 1115-WARM-MATRIX: terminal reply capture remains owed until the next ingress').toBeTruthy();
          sessionIds.push(w.session(bot.threadId));
          if (n === 0) rpcAfterFirst = w.rpc().length;
        }
        expect(sessionIds.every(Boolean)).toBe(true);
        // MAIN RULING 1115-RECALL-DESIGN-GROK: forced held/checking turns replace recalled sessions; every subsequent full turn stays warm.
        const forced=scenario==='readiness-recovery'||scenario==='checking-recovery';
        for(let n=1;n<10;n++) {
          if(forced&&[2,5,8].includes(n))expect(sessionIds[n]).not.toBe(sessionIds[n-1]);
          else expect(sessionIds[n]).toBe(sessionIds[n-1]);
        }
        const log = w.log().slice(start);
        // MAIN RULING 1115-RECALL-DESIGN-GROK: the three forced unavailable turns each make exactly one replacement.
        if(forced)expect(log.split('\n').filter(line=>line.includes('memory continuation reset'))).toHaveLength(3);
        else expect(log).not.toContain('memory continuation reset');
        if (scenario === 'readiness-recovery' || scenario === 'checking-recovery') expect(log.match(/fixture forced recall (readiness|checking)/g)).toHaveLength(3);
        expect(log).not.toContain('starting turn without recalled memory');
        if (engine === 'claude') {
          const timings = log.split('\n').filter(line => line.includes(`claude first-token thread=${bot.threadId} `));
          expect(timings).toHaveLength(10);
          // MAIN RULING 1115-RECALL-DESIGN-GROK: only forced held/checking turns start a replacement process.
          for (let n=1;n<timings.length;n++) if(!forced||![2,5,8].includes(n))expect(timings[n]).toMatch(/process=reused|resumed=true/);
        } else {
          const calls = w.rpc().slice(rpcAfterFirst);
          // MAIN RULING 1115-RECALL-DESIGN-GROK.
          expect(calls.filter(row => row.method === 'session/new')).toHaveLength(forced?3:0);
        }
        if (scenario === 'old-pending') expect(w.read(db => db.prepare('SELECT 1 FROM memory_deny_pending WHERE revoke_id=700001').get())).toBeTruthy();
        if (capturedSetup) await w.capture(bot);
      } finally { await w.fixture.close(); }
    }, capturedSetup ? 240_000 : 2_400_000);
    }
  }
}
