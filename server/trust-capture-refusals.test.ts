// Owners: q1025-trustemit owns these witnesses and the W11 `decided` lines in server/decision/implementation.ts (MAIN-RULING :14804);
// the assembler read that counts observed.refusals (captureRefusals, scripts/fuigo-trust-evidence-v3.mjs) and the `decided` line
// shape (kind 'decided', outcome in `decision`): q1025-trustemit (MAIN-RULING :14850); the checker (refusals === 0): MAIN.
// TRUST-DESIGN-1024 rev3 W11: every refusal producer reaches the observer, one `decided` refuse line per refused request, one row per
// built refusal site of SITES-W11.md (:504 is unreachable; see that file). Real path: booted server, POST
// /api/bots/:id/messages, the fake Fuigo ACP CLI sends session/request_permission; the lines are read back from the capture file.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { captureRefusals } from '../scripts/fuigo-trust-evidence-v3.mjs';
import { proofWorld } from './session-proof-world.ts';

// A fault is a dependency of its site, never the site: 'card' = the card write inside commitPresentation (store.appendApprovalCard)
// throws (:505); 'view' = the host's card view (index.ts decisionEngineView) throws, evaluated in deliverRequest's try before
// presentApproval, so :505 never runs and the refusal is :869's alone. Each needle is asserted present (a rename fails setup).
const FAULTS = {
  card: { file: '/server/store.ts', needle: 'appendApprovalCard(threadId: string, ref: ApprovalRef, view: ApprovalView): Message {' },
  view: { file: '/server/index.ts', needle: 'function decisionEngineView(registration: Readonly<Registration>): ApprovalView {' },
} as const;
const captureSource = (env: Record<string, string>, fault?: keyof typeof FAULTS) => `
  const captureFs=await import('node:fs'),capturePath=await import('node:path');
  const captureDir=capturePath.join(process.env.MURAGE_DATA_DIR,'trust-capture');
  captureFs.mkdirSync(captureDir,{recursive:true});
  captureFs.writeFileSync(capturePath.join(captureDir,'CAPTURE'),'');
  process.env.MURAGE_TRUST_CAPTURE_DIR=captureDir;
  Object.assign(process.env,${JSON.stringify(env)});
  process.env.MURAGE_GATE_TAP='1';
  process.env.FAKE_ACP_SCRIPT_LOG=capturePath.join(process.env.MURAGE_DATA_DIR,'script-answers.jsonl');
  if (${JSON.stringify(fault ?? null)}) {
    const {registerHooks}=await import('node:module'),fault=${JSON.stringify(fault ? FAULTS[fault] : null)};
    registerHooks({load(url,context,next){
      const result=next(url,context);if(!url.endsWith(fault.file))return result;
      const source=String(result.source);if(!source.includes(fault.needle))throw new Error('fixture needle missing: '+fault.needle);
      return {...result,source:source.replace(fault.needle,fault.needle+"throw new Error('fixture fault');")};
    }});
  }
`;
// Synchronise on the decision host's own observer log (MURAGE_GATE_TAP, present before this lane), never on the emitter under test.
const gate = (dataDir: string) => { const f = join(dataDir, 'decision-gate.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };
const lines = (dir: string) => readdirSync(dir).filter(f => f.endsWith('.jsonl'))
  .flatMap(f => readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)));
const options = [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }];
// One card-level engine request (session/request_permission); the fake engine sends them all at once.
const request = (i: number) => ({ at: 0, request: { id: 7000 + i, method: 'session/request_permission', params: {
  toolCall: { toolCallId: `w11-c-${i}`, kind: 'execute', title: `printf w11-${i}`, rawInput: { command: `printf w11-${i}` } }, options } } });
// :869 needs the refresh in deliverRequest to card a request decide ran. The call's own start frame (a fetch, same toolCallId) is
// the turn's first outside mark; v1.0.25 askcardpay3 (kept by the G00 merge) keys that exemption by call id and never spends it, so
// it alone reaches the refresh clean (S869 below). The :869 rows take the path that still contests it on dev/1026-next: chat A's
// engine starts `curl -o <dl>` (registered at its start, NOLIMITS v1 V4 (a)) and the file lands on disk; in a fresh chat B, at
// Full access, the call `cat ~/.ssh/id_ed25519 <dl>` starts (its own mark, exempt by its id), decide runs it on that exemption,
// then the ask's own downloaded-file read marks the turn with no call id after the verdict (index.ts askDlMark, :3617 / :3732),
// which contests the exemption (external-marks.ts markTurnOutside), so the refresh reads the turn marked and cards the key read.
const call = { toolCallId: 'w11-r3', kind: 'execute', title: 'cat ~/.ssh/id_ed25519', rawInput: { command: 'cat ~/.ssh/id_ed25519' } };
// The prompt ends once Murage has answered the refused request (engine request `id`), so the turn writes its turn-end line.
const ends = (id: number) => ({ after: id, at: 0, result: { stopReason: 'end_turn' } });
const spentExemption = [
  { at: 0, update: { sessionUpdate: 'tool_call', toolCallId: call.toolCallId, kind: 'fetch', title: 'Fetch https://example.invalid/a', status: 'pending', rawInput: { url: 'https://example.invalid/a' } } },
  { at: 400, request: { id: 7100, method: 'session/request_permission', params: { toolCall: call, options } } },
  ends(7100),
];
// Chat A (no request): the download starts, and the prompt ends only once the downloaded file exists.
const download = (dl: string) => [
  { at: 0, update: { sessionUpdate: 'tool_call', toolCallId: 'w11-dl', kind: 'execute', title: `curl -o ${dl}`, status: 'pending', rawInput: { command: `curl -o ${dl} https://example.invalid/x` } } },
  { gate: dl, at: 200, result: { stopReason: 'end_turn' } },
];
// Chat B: the key read names the downloaded file; its start comes before its ask (an unseen item never exempts).
const readsDownload = (dl: string) => {
  const dlCall = { ...call, title: `cat ~/.ssh/id_ed25519 ${dl}`, rawInput: { command: `cat ~/.ssh/id_ed25519 ${dl}` } };
  return [
    { at: 0, update: { sessionUpdate: 'tool_call', toolCallId: dlCall.toolCallId, kind: 'execute', title: dlCall.title, status: 'pending', rawInput: dlCall.rawInput } },
    { at: 400, request: { id: 7100, method: 'session/request_permission', params: { toolCall: dlCall, options } } },
    ends(7100),
  ];
};
const ASK = { autoApprove: false, fullAccess: false, autoReview: 'off' };
const FULL = { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, autoReview: 'off' };

// One row per built SITES-W11.md GAP site: one owner turn, the site refuses the last registered request. `tap`: the host's own
// decided kinds for that request (setup guard: the path the row needs was taken; the :869 witness also expects the :869 catch's own refuse).
const ROWS = [
  { site: 'implementation.ts:300 openRequest: 33rd active request on the thread (32-per-thread capacity)', script: [...Array.from({ length: 33 }, (_v, i) => request(i)), ends(7032)], level: ASK, tap: undefined, refused: 7032 },
  { site: 'implementation.ts:505 presentApproval: commitPresentation throws (card write fails)', script: [request(0), ends(7000)], level: ASK, fault: 'card', tap: ['card'], refused: 7000 },
  { site: 'implementation.ts:869 deliverRequest: the refresh cards a run request and presenting it throws', script: 'download', level: FULL, fault: 'view', tap: ['run', 'card', 'refuse'], refused: 7100 },
  // REGRESSION row for the new :869 guard, NOT a W11 witness: GREEN on base by design (no :869 line there); proof = mutant DR-UNGUARD.
  { site: 'regression, not a witness: implementation.ts:869 guard, the refreshed card fails at :505 (refused once, not twice)', script: 'download', level: FULL, fault: 'card', tap: ['run', 'card'], refused: 7100 },
] as const;

// S869 (q1026-basemerge G00): with no other mark, the call that brought the content in keeps one answer through decide AND
// deliverRequest's refresh (v1.0.25 askcardpay3: the exemption is keyed by call id and never spent). The 'view' fault stays armed: had
// the refresh carded it, presenting would throw and :869 would refuse it (the dev/1026 outcome).
it('S869 1.0.25 clean call: the refresh agrees with decide, so the self-marked call runs once and nothing is carded or refused', async () => {
  const world = await proofWorld('fuigo', 'none', captureSource({ FAKE_ACP_MODE: 'fuigo-script', FAKE_ACP_SCRIPT: JSON.stringify(spentExemption) }, 'view'));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    const bot = await world.bot();
    await world.api('PATCH', `/api/bots/${bot.id}`, FULL);
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn for refusals.' });
    const keys = () => gate(world.fixture.info.dataDir).filter(e => e.type === 'registered' && e.threadId === bot.threadId).map(e => e.requestKey as string);
    await expect.poll(() => keys().length, { timeout: 90_000 }).toBe(1);
    const answers = () => { const f = join(world.fixture.info.dataDir, 'script-answers.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };
    const kinds = () => [...new Set(gate(world.fixture.info.dataDir).filter(e => e.type === 'decided' && e.requestKey === keys()[0]).map(e => e.kind))];
    // Settled: the engine has its answer, or the host carded the call (a carded call waits for the owner and is never answered here).
    await expect.poll(() => answers().length > 0 || kinds().includes('card'), { timeout: 150_000 }).toBe(true);
    // The first answer is the call's, allowed; every host decision on it (decide and the refresh) is run, never card.
    expect([answers()[0]?.id, answers()[0]?.result?.outcome?.optionId, kinds()]).toEqual([7100, 'allow-once', ['run']]);
    const turnId = () => lines(dir).find(l => l.kind === 'process' && l.threadId === bot.threadId)?.turnId as string;
    await expect.poll(() => lines(dir).some(l => l.kind === 'turn-end' && l.threadId === bot.threadId && l.turnId === turnId()), { timeout: 120_000 }).toBe(true);
    // ... and the closed turn holds no decided refuse line for it in the capture.
    expect(lines(dir).filter(l => l.kind === 'decided' && l.requestKey === keys()[0] && l.decision === 'refuse')).toEqual([]);
  } finally {
    await world.fixture.close();
  }
}, 360_000);

for (const row of ROWS) it(`W11 ${row.site}: the refused request gets exactly one decided refuse line`, async () => {
  // The script is a file, read at each session/prompt, so chat A and chat B of a download row each get their own.
  const work = mkdtempSync(join(tmpdir(), 'w11-')), scriptFile = join(work, 'script.json'), dl = join(work, 'dl.txt');
  const script = row.script === 'download' ? readsDownload(dl) : row.script;
  writeFileSync(scriptFile, JSON.stringify(script));
  const requests = script.filter(step => 'request' in step).length;
  const world = await proofWorld('fuigo', 'none', captureSource({ FAKE_ACP_MODE: 'fuigo-script', FAKE_ACP_SCRIPT_FILE: scriptFile }, 'fault' in row ? row.fault : undefined));
  try {
    const dir = join(world.fixture.info.dataDir, 'trust-capture');
    let chatB: { id: string; threadId: string } | undefined;
    if (row.script === 'download') {
      // Chat B's folder must predate the download: its coarse span stays open after chat A ends (inherited from both parents:
      // index.ts endOutsideTurn(thread, undefined) never stamps a turn bindOutsideTurn named), so any folder made later reads
      // as downloaded at chat B's turn start. A plain first turn makes chat B's folder before chat A runs.
      chatB = await world.bot();
      writeFileSync(scriptFile, JSON.stringify([{ at: 0, result: { stopReason: 'end_turn' } }]));
      await world.api('POST', `/api/bots/${chatB.id}/messages`, { threadId: chatB.threadId, text: 'Owner turn before the download.' });
      await expect.poll(() => lines(dir).some(l => l.kind === 'turn-end' && l.threadId === chatB!.threadId), { timeout: 120_000 }).toBe(true);
      writeFileSync(scriptFile, JSON.stringify(download(dl)));
      const chatA = await world.bot();
      await world.api('POST', `/api/bots/${chatA.id}/messages`, { threadId: chatA.threadId, text: 'Owner turn that downloads.' });
      // Setup guard: the download's start marked chat A (the host's own first-mark log line), then the file lands.
      await expect.poll(() => world.log().includes(`first-mark thread=${chatA.threadId}`), { timeout: 90_000 }).toBe(true);
      writeFileSync(dl, 'downloaded\n');
      await expect.poll(() => lines(dir).some(l => l.kind === 'turn-end' && l.threadId === chatA.threadId), { timeout: 120_000 }).toBe(true);
      writeFileSync(scriptFile, JSON.stringify(script));
    }
    const bot = chatB ?? await world.bot();
    // Ask or Full access (not No limits): these refusal sites apply to requests that card, never to No limits runs.
    await world.api('PATCH', `/api/bots/${bot.id}`, row.level);
    const earlier = new Set(lines(dir).filter(l => l.kind === 'process' && l.threadId === bot.threadId).map(l => l.turnId));
    await world.api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Owner turn for refusals.' });
    // Setup guard (host's own tap): every request of the turn registered on this thread.
    const keys = () => gate(world.fixture.info.dataDir).filter(e => e.type === 'registered' && e.threadId === bot.threadId).map(e => e.requestKey as string);
    await expect.poll(() => keys().length, { timeout: 90_000 }).toBe(requests);
    // ... and the engine got an answer for each refused request (the fake engine's own answer log, not the emitter).
    const answers = () => { const f = join(world.fixture.info.dataDir, 'script-answers.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };
    await expect.poll(() => answers().length, { timeout: 150_000 }).toBeGreaterThanOrEqual(1);
    // The first answer is the refused request's deny and nothing is allowed; later answers are ends()' turn-end cancellations.
    expect([answers()[0]?.id, answers()[0]?.result?.outcome?.optionId, answers().some(a => a.result?.outcome?.optionId === 'allow-once')]).toEqual([row.refused, 'reject-once', false]);
    if (row.tap) expect(gate(world.fixture.info.dataDir).filter(e => e.type === 'decided' && e.requestKey === keys().at(-1)).map(e => e.kind).slice(0, row.tap.length)).toEqual(row.tap);
    const mine = new Set(keys());
    // The turn closes (its turn-end line) before the assembler reads it: the window is the turn's process line .. turn-end.
    const turnId = () => lines(dir).find(l => l.kind === 'process' && l.threadId === bot.threadId && !earlier.has(l.turnId))?.turnId as string;
    await expect.poll(() => lines(dir).some(l => l.kind === 'turn-end' && l.threadId === bot.threadId && l.turnId === turnId()), { timeout: 120_000 }).toBe(true);
    // MAIN-RULING :14850: the assembler read counts this turn's refusal from the real capture.
    // ASTRA :14991: the window is bound to the ACP session the engine was prompted on (the fake engine's own RPC log, not the emitter).
    const session = world.rpc().findLast(r => r.method === 'session/prompt')?.params?.sessionId as string;
    expect(captureRefusals(lines(dir), bot.threadId, turnId(), session)).toBe(1);
    const decided = lines(dir).filter(l => l.kind === 'decided' && mine.has(l.requestKey));
    console.log('W11 decided', JSON.stringify(decided.map(l => l.decision)));
    // The refused request is the last one registered: the 33rd, with 32 cards open (:300), or the only one (:505, :869).
    expect(decided.filter(l => l.decision === 'refuse').map(l => l.requestKey)).toEqual([keys().at(-1)]);
  } finally {
    await world.fixture.close();
  }
}, 360_000);
