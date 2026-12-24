// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: warm-keep owns continuation decisions and the original matrix;
// recall-s1s2d owns recovery; afix-warm-capture-b applies MAIN's sequencing ruling.
import { it } from 'vitest';
import { world } from './testing/memory-warm-keep-fixture.ts';

for (const engine of ['claude', 'acp'] as const) {
  for (const change of ['forget', 'edit', 'access', 'roster', 'deny'] as const) {
    it.concurrent(`${engine}: a real ${change} resets a retained session`, async ({ expect, onTestFailed }) => {
      const w = await world({ expect, onTestFailed }, engine);
      try {
        const bot = await w.bot();
        let withdrawnThread = bot.threadId;
        if (change === 'access') {
          // MAIN RULING 1114-RECALL-S1-TYPED-AVAILABILITY: withdraw actual
          // shown access while this conversation's original capture checks stay
          // meaningful. Excluding the current chat also forbids its new captures.
          const { task } = await w.api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Fixture earlier conversation' });
          withdrawnThread = task.threadId;
          await w.acceptedTurn({ ...bot, threadId: withdrawnThread }, 'The fixture garden gate is green.');
          const earlier = w.read(db => db.prepare("SELECT s.id,s.scope_id,s.revision,json_extract(v.payload,'$.text') AS text FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND s.speaker='owner' AND s.kind='text' ORDER BY s.rowid LIMIT 1").get(withdrawnThread));
          expect(earlier).toBeTruthy();
          w.write(db => {
            db.prepare("INSERT INTO memory_records VALUES('fixture-access-record',1,?,'constraint','The fixture garden gate is green.','owner-statement','active',1,1,NULL,NULL,1)").run(String(earlier!.scope_id));
            db.prepare("INSERT INTO memory_evidence VALUES('fixture-access-record',1,?,?,0,?)").run(String(earlier!.id), Number(earlier!.revision), Buffer.byteLength(String(earlier!.text)));
          });
        }
        await w.turn(bot, 'The fixture garden gate is green.', true);
        const established = w.session(bot.threadId);
        expect(established).toBeTruthy();
        await w.turn(bot, 'The fixture shed is blue.', true);
        const before = w.session(bot.threadId), start = w.log().length;
        expect(before).toBe(established);
        const source = w.read(db => {
          const row = db.prepare("SELECT source_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' ORDER BY rowid DESC LIMIT 1").get(bot.threadId)!;
          return (JSON.parse(String(row.source_versions)) as Array<{ id: string }>)[0]?.id;
        });
        if (change === 'forget') {
          expect(source).toBeTruthy();
          await w.api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: source });
        } else if (change === 'edit') {
          const record = w.read(db => {
            const row = db.prepare("SELECT record_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' ORDER BY rowid DESC LIMIT 1").get(bot.threadId)!;
            const cited = (JSON.parse(String(row.record_versions)) as Array<{ id: string; version: number }>)[0];
            return cited && db.prepare('SELECT id,version FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1').get(cited.id);
          });
          expect(record).toBeTruthy();
          await w.api('POST', '/api/memory/action', { action: 'correct', ...record, text: 'The fixture garden gate is red.' });
        } else if (change === 'access') {
          expect(w.read(db => JSON.parse(String(db.prepare("SELECT record_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' ORDER BY rowid DESC LIMIT 1").get(bot.threadId)!.record_versions)))).toContainEqual({ id: 'fixture-access-record', version: 1 });
          await w.api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [withdrawnThread] });
        } else if (change === 'roster') {
          await w.api('PATCH', `/api/bots/${bot.id}`, { section: 'Fixture changed team' });
        } else {
          w.write(db => {
            db.prepare('INSERT INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES(?,?,?,700002)').run(bot.threadId, 'verification', before);
            db.exec("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'");
          });
        }
        // MAIN RULING 1115-WARM-MATRIX: establish successful capture above, then send immediately after the real change.
        await w.acceptedTurn(bot, 'Continue after the owner change.');
        expect(w.session(bot.threadId)).not.toBe(before);
        expect(w.log().slice(start)).toContain('memory continuation reset');
        expect(w.log().slice(start).split('\n').filter(line => line.includes(`memory continuation reset thread=${bot.threadId} `))).toHaveLength(1);
      } finally { await w.fixture.close(); }
    }, 600_000);
  }
}

// MAIN RULING 1115-WARM-MATRIX: retain the additional recovery/privacy witnesses,
// with a real previous-reply capture job pending at every immediate ingress.
for (const engine of ['claude', 'acp'] as const) {
  for (const force of ['readiness', 'checking'] as const) {
    it.concurrent(`${engine}: forced ${force} keeps ten accepted owner turns warm without capture drain`, async ({ expect, onTestFailed }) => {
      const w = await world({ expect, onTestFailed }, engine, force, true);
      try {
        const bot = await w.bot(), start = w.log().length, sessions: string[] = [];
        let rpcAfterFirst = 0;
        for (let n = 1; n <= 10; n++) {
          if (n > 1) expect(w.pendingReply(bot.threadId), `turn ${n} enters with capture owed`).toBeTruthy();
          await w.acceptedTurn(bot, `Owner turn ${n}: the fixture garden gate is green.`);
          sessions.push(w.session(bot.threadId));
          if (n === 1) rpcAfterFirst = w.rpc().length;
        }
        expect(sessions.every(Boolean)).toBe(true);
        // MAIN RULING 1115-RECALL-DESIGN-GROK: each forced held/checking turn replaces recall, then full turns keep the replacement.
        for(let n=1;n<10;n++) {
          if([2,5,8].includes(n))expect(sessions[n]).not.toBe(sessions[n-1]);else expect(sessions[n]).toBe(sessions[n-1]);
        }
        const log = w.log().slice(start);
        expect(log.match(/fixture forced recall (readiness|checking)/g)).toHaveLength(3);
        // MAIN RULING 1115-RECALL-DESIGN-GROK.
        expect(log.split('\n').filter(line=>line.includes('memory continuation reset'))).toHaveLength(3);
        expect(log).not.toContain('starting turn without recalled memory');
        if (engine === 'claude') {
          const timings = log.split('\n').filter(line => line.includes(`claude first-token thread=${bot.threadId} `));
          expect(timings).toHaveLength(10);
          // MAIN RULING 1115-RECALL-DESIGN-GROK.
          for(let n=1;n<timings.length;n++)if(![2,5,8].includes(n))expect(timings[n]).toMatch(/process=reused|resumed=true/);
        // MAIN RULING 1115-RECALL-DESIGN-GROK.
        } else expect(w.rpc().slice(rpcAfterFirst).filter(row => row.method === 'session/new')).toHaveLength(3);
      } finally { await w.fixture.close(); }
    }, 240_000);
  }
  for (const change of ['forget', 'edit', 'access', 'roster', 'deny'] as const) {
    it.concurrent(`${engine}: a real ${change} replaces the session with captured evidence`, async ({ expect, onTestFailed }) => {
      const w = await world({ expect, onTestFailed }, engine);
      try {
        const bot = await w.bot();
        await w.acceptedTurn(bot, 'The fixture garden gate is green.');
        const established = w.session(bot.threadId);
        expect(established).toBeTruthy();
        // Actual owner message capture, not a completed-job stand-in. A fixed
        // active record makes extraction independent of the background worker.
        // It stays unpinned so a later real change tests session recovery rather
        // than the separate mandatory-pin refusal contract.
        const source = w.read(db => db.prepare("SELECT s.id,s.scope_id,s.revision,json_extract(v.payload,'$.text') AS text FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND s.speaker='owner' AND s.kind='text' ORDER BY s.rowid LIMIT 1").get(bot.threadId));
        expect(source).toBeTruthy();
        const section = change === 'roster' ? (await w.api('GET', '/api/bots?messages=0')).bots.find((b: any) => b.id === bot.id).section?.trim() ?? '' : '';
        const scope = change === 'roster'
          ? w.read(db => db.prepare("SELECT id FROM memory_scopes WHERE kind='team' AND owner_key=?").get(section)!.id)
          : source!.scope_id;
        w.write(db => {
          db.prepare("INSERT INTO memory_records VALUES('fixture-warm-record',1,?,'constraint','The fixture garden gate is green.','owner-statement','active',0,1,NULL,NULL,1)").run(String(scope));
          db.prepare("INSERT INTO memory_evidence VALUES('fixture-warm-record',1,?,?,0,?)").run(String(source!.id), Number(source!.revision), Buffer.byteLength(String(source!.text)));
          db.prepare("INSERT INTO memory_projection_receipts VALUES('fixture-warm-record',1,0,'pending','pending',NULL)").run();
        });
        w.fixture.child.send({ fixtureWake: 'projection' });
        // Wait only for projection of this explicit fixture record; capture jobs
        // and their original matrix deadline are untouched. No verdict is seeded.
        await expect.poll(() => w.read(db => Number(db.prepare("SELECT count(*) AS n FROM memory_projection_receipts p JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version WHERE r.id='fixture-warm-record' AND r.version=1 AND r.state='active' AND p.lexical_status='indexed'").get()!.n)), { timeout: 15_000 }).toBeGreaterThan(0);
        await w.acceptedTurn(bot, 'The fixture garden gate is green. Use the garden gate constraint.');
        const before = w.session(bot.threadId);
        expect(before).toBe(established);
        const delivered = w.read(db => db.prepare("SELECT record_versions,source_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' ORDER BY rowid DESC LIMIT 1").get(bot.threadId)!);
        expect(JSON.parse(String(delivered.record_versions))).toContainEqual({ id: 'fixture-warm-record', version: 1 });
        expect(JSON.parse(String(delivered.source_versions))).toContainEqual({ id: String(source!.id), revision: Number(source!.revision) });
        const start = w.log().length;
        if (change === 'forget') await w.api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id: String(source!.id) });
        else if (change === 'edit') await w.api('POST', '/api/memory/action', { action: 'correct', id: 'fixture-warm-record', version: 1, text: 'The fixture garden gate is red.' });
        else if (change === 'access') await w.api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [bot.threadId] });
        else if (change === 'roster') await w.api('PATCH', `/api/bots/${bot.id}`, { section: 'Fixture changed team' });
        else w.write(db => {
          db.prepare('INSERT INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES(?,?,?,700002)').run(bot.threadId, 'verification', before);
          db.exec("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'");
        });
        await w.acceptedTurn(bot, 'Continue after the owner change.', change === 'access' ? 'excluded' : 'expected');
        expect(w.session(bot.threadId)).not.toBe(before);
        expect(w.log().slice(start).split('\n').filter(line => line.includes(`memory continuation reset thread=${bot.threadId} `))).toHaveLength(1);
        const after = w.read(db => db.prepare("SELECT record_versions,source_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' ORDER BY rowid DESC LIMIT 1").get(bot.threadId)!);
        if (change !== 'deny') expect(JSON.parse(String(after.record_versions))).not.toContainEqual({ id: 'fixture-warm-record', version: 1 });
        if (change === 'forget' || change === 'access') expect(JSON.parse(String(after.source_versions))).not.toContainEqual({ id: String(source!.id), revision: Number(source!.revision) });
      } finally { await w.fixture.close(); }
    }, 180_000);
  }
}

// MAIN RULING 1115-WARM-MATRIX: superseded revisions are not owed; a failed
// or cancelled current revision must never satisfy a capture-wait row.
for (const status of ['failed', 'cancelled'] as const) {
  it.concurrent(`claude: matrix capture gate refuses a current ${status} job`, async ({ expect, onTestFailed }) => {
    const w = await world({ expect, onTestFailed }, 'claude', 'none', true);
    try {
      const bot = await w.bot();
      await w.acceptedTurn(bot, 'The fixture garden gate is green.');
      w.write(db => db.prepare("UPDATE memory_jobs SET status=? WHERE id IN (SELECT j.id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE s.thread_id=? AND j.stage='capture')").run(status, bot.threadId));
      await expect(w.waitCapture(bot.threadId, 1000)).rejects.toThrow();
    } finally { await w.fixture.close(); }
  }, 90_000);
}
