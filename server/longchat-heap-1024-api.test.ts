// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-longoom: one long owner chat on a started server must not grow the server heap per turn (MEMEXP-1024 S6/S9: the server died of
// heap out-of-memory near turn 247, first reply 3.1 s -> 9.2 s). Real server, real claudeAgent driver and turn route, the fixture engine
// CLI. The server reports its own heap after a full GC, and the size of every module-level Map/Set in server/index.ts (the per-turn
// registries: one that keeps an entry per turn keeps that turn's whole graph), through count-control.json. Nothing is stubbed.
// Owners: this witness = q1024-longoom; the registries it reads = server/index.ts owners (read only here).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { countControlSource, sendCountCommand } from './testing/bounded-reads.ts';

const TURNS = Number(process.env.LC_TURNS || 600);
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) as any };
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// In the server: index.ts gets one appended read-only accessor for the sizes of its module-level Map/Set registries; on each command a
// full GC, then heapUsed and those sizes are written to heap-<seq>.json.
const instrumentation = `
const fs=await import('node:fs'), path=await import('node:path'), v8=await import('node:v8'), vm=await import('node:vm');
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){const r=next(url,context);if(!url.endsWith('/server/index.ts'))return r;let src=String(r.source);
 const names=[...src.matchAll(/^const ([A-Za-z_]+) = new (?:Map|Set)\\b/gm)].map(m=>m[1]);
 if(names.length<100)throw Error('index.ts registry anchor changed: '+names.length);
 src+='\\n;(globalThis as any).__indexRegistries=()=>({'+names.map(n=>n+':'+n+'.size').join(',')+'});';return {...r,source:src};}});
v8.setFlagsFromString('--expose-gc'); const gc=vm.runInNewContext('gc');
${countControlSource(`command=>{ gc(); gc();
  fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'heap-'+command.seq+'.json'),JSON.stringify({heapUsed:process.memoryUsage().heapUsed,registries:globalThis.__indexRegistries()}));}`)}
`;
async function heap(): Promise<{ heapUsed: number; registries: Record<string, number> }> {
  const files = () => readdirSync(fixture.info.dataDir).filter(f => f.startsWith('heap-'));
  const before = new Set(files());
  sendCountCommand(fixture.info.dataDir, {});
  for (const end = Date.now() + 120000; Date.now() < end; await sleep(100)) {
    const fresh = files().filter(f => !before.has(f));
    if (fresh.length) { await sleep(50); return JSON.parse(readFileSync(join(fixture.info.dataDir, fresh[0]!), 'utf8')); }
  }
  throw new Error('setup: the server never reported its heap');
}
/** MC63 ruling 12-05: the leak is judged on the settled heap. After a turn goes idle the server still lets that turn's working set go
 * for a few seconds (flakes2: about 10 MB a second, up to 40 MB above the settled heap), so one read after a full GC caught a varying
 * share of it. Full-GC reads 1 s apart until two agree within 1 MB; the lowest read is the settled heap. */
async function settledHeap(): Promise<{ heapUsed: number; registries: Record<string, number> }> {
  let low = await heap(), last = low;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const next = await heap();
    if (next.heapUsed < low.heapUsed) low = next;
    if (Math.abs(next.heapUsed - last.heapUsed) < 1048576) break;
    last = next;
  }
  return low;
}
const median = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]!; };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

it('W-LONGCHAT-HEAP one 600-turn owner chat does not leak server heap per turn, keeps its per-turn registries and the first reply flat', async () => {
  const model = (await api('GET', '/api/instances')).body.instances.find((engine: any) => engine.instanceId === 'verification').models.options[0].id;
  const bot = (await api('POST', '/api/bots', { name: 'Long chat', modelSelection: { instanceId: 'verification', model } })).body.bot;
  expect((await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false })).status, 'setup: bot settings').toBe(200);
  const rowsOf = async () => (await api('GET', `/api/threads/${bot.threadId}/messages?limit=20`)).body.messages ?? [];
  const firstMs: number[] = [];
  const samples = new Map<number, { heapUsed: number; registries: Record<string, number> }>();
  for (let n = 1; n <= TURNS; n++) {
    const seen = new Set((await rowsOf()).map((m: any) => String(m.id)));
    const t0 = Date.now();
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Turn ${n}: I keep notes about kettles number ${n}. Please reply briefly.` })).status, `setup: turn ${n} accepted`).toBe(202);
    let first: number | null = null;
    for (const end = t0 + 60000; Date.now() < end; await sleep(100)) {
      if (first === null && (await rowsOf()).some((m: any) => !seen.has(String(m.id)) && m.role === 'bot' && m.kind === 'text')) first = Date.now() - t0;
      if (first !== null && (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy !== true) break;
    }
    expect(first, `setup: turn ${n} answered`).not.toBeNull();
    firstMs.push(first!);
    if (n === 25 || n % 50 === 0) {
      const prevN = n === 50 ? 25 : n - 50, prev = samples.get(prevN);
      const h = n <= 200 || n === 400 || n === 600 ? await settledHeap() : await heap(); samples.set(n, h);
      console.log(`[longchat] turn ${n} heapUsedMB=${(h.heapUsed / 1048576).toFixed(1)} firstMsMedian25=${median(firstMs.slice(-25))}`);
      // (1) at every sample, every module-level registry is back to its turn-25 size: none keeps an entry per turn. Soft, so the
      // heap row below is still checked on a build that fails this one.
      const early = samples.get(25)!;
      const grown = Object.entries(h.registries).filter(([name, size]) => size > (early.registries[name] ?? 0) + 2).map(([name, size]) => `${name} ${early.registries[name]}->${size}`);
      expect.soft(grown, `index.ts registries that grew with the turns (turn 25 -> ${n})`).toEqual([]);
      // (2) while the replay window (320 lines) fills, up to turn 200, heap after a full GC grows at most 2 MB per turn per 50-turn
      // segment. Measured: fixed 0.9-1.2 MB/turn up to turn 150; the leak 2.8 MB/turn by turn 50 and 5.2 by turn 100. After turn 200
      // the heap is not flat sample to sample (it still steps toward its plateau and churns about 25 MB), so rows (3) and (3b) judge it.
      if (prev && n <= 200) {
        const perTurnMB = (h.heapUsed - prev.heapUsed) / 1048576 / (n - prevN);
        expect.soft(perTurnMB, `server heap growth per turn, turns ${prevN} -> ${n} (MB/turn)`).toBeLessThan(2);
      }
    }
  }
  expect(samples.size, 'setup: every sample taken').toBe(1 + Math.floor(TURNS / 50));
  // (3) MC63 ruling 12-05: the test asserts no LEAK, not a flat heap. After warm-up (turn 400; the plateau is reached by then), the
  // settled heap grows under 0.5 MB/turn from turn 400 to turn 600, and (3b) stays under 600 MB. Measured, 800 turns, fixed build
  // (flakes2): 400->800 0.053 MB/turn, plateau 347-377 MB; the leak 2.8-5.2 MB/turn (out of memory near turn 247).
  if (TURNS >= 600) {
    const at400 = samples.get(400)!.heapUsed / 1048576, at600 = samples.get(600)!.heapUsed / 1048576, slope = (at600 - at400) / 200;
    console.log(`[longchat] settled heap turn 400 ${at400.toFixed(1)} MB, turn 600 ${at600.toFixed(1)} MB: ${slope.toFixed(3)} MB/turn`);
    expect.soft(slope, 'settled server heap growth per turn, turns 400 -> 600 (MB/turn)').toBeLessThan(0.5);
    expect(Math.max(at400, at600), 'settled server heap at turns 400 and 600 (MB)').toBeLessThan(600);
  }
  // (4) GUARD, not a witness of the binding leak: the first reply does not slow down with the chat's length (MEMEXP S9: 3.1 s ->
  // 9.2 s). Before turn 200 the leaking build answers as fast as the fixed one, so this row has no base RED; it is kept for the S9
  // symptom. Median over 50 turns (one 25-turn median reached 3.1 s on a loaded box) and a 2x bound that the S9 3x slow-down breaks.
  const head = median(firstMs.slice(25, 75)), tail = median(firstMs.slice(-50));
  console.log(`[longchat] first reply median turns 26-75 ${head} ms, last 50 ${tail} ms`);
  expect(tail, 'first reply median, last 50 turns vs turns 26-75 (ms)').toBeLessThan(head * 2 + 500);
}, 5_400_000);
