import { createHash } from 'node:crypto';
import { fuigoTargetFromPackage } from './prepare-fuigo.mjs';
import { describe, expect, it } from 'vitest';
import { captureRefusals, checkTrustV3, TRUST_V3_CASES, REQUIRED_CASES, TRUST_SOURCE_AREAS } from './fuigo-trust-evidence-v3.mjs';
import { trustV3Fixture, clauseFixture, sealFixture } from './fuigo-trust-evidence-v3.fixture.mjs';
const edit = (fixture, file, change) => {
  const value = JSON.parse(fixture.folder.get(file)); change(value); fixture.folder.set(file, Buffer.from(JSON.stringify(value)));
};
const primary = f => f.row.trustV3.cases['picked-primary'].processes[0];
describe('schema 3 semantic clauses', () => {
  it('a schema-2 header cannot make a complete schema-3 packet ready', () => {
    const f = trustV3Fixture();
    expect(() => checkTrustV3({ ...f.row, schema: 2 }, f.folder, f.expected)).toThrow(/clause:schema/);
  });
  it('accepts complete synthetic semantic controls (never a real qualification packet)', () => {
    const f = trustV3Fixture(); expect(checkTrustV3(f.row, f.folder, f.expected).cases).toBe(TRUST_V3_CASES.length);
  });
  it('T-TRUST-F06-artifact-identity: internally consistent artifacts cannot select the release SHA they certify', () => {
    const f = trustV3Fixture();
    expect(() => checkTrustV3(f.row, f.folder, { ...f.expected, murageSha: 'd'.repeat(40) })).toThrow(/expected release identity differs/);
  });
  it('a governed Ask row acknowledges the exact supplied policy', () => {
    const f = trustV3Fixture(), p = f.row.trustV3.cases['lower-ask'].processes[1];
    p.policySha256 = 'd'.repeat(64);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/policy acknowledgement/);
  });
  it('a recorded Stop may leave its pending prompt unanswered without waiving other RPCs', () => {
    const f = trustV3Fixture(), p = f.row.trustV3.cases.stop.processes[0];
    const lines = f.folder.get(p.transcript).toString().trim().split('\n'); lines.pop();
    f.folder.set(p.transcript, Buffer.from(lines.join('\n')));
    sealFixture(f.row, f.folder, f.expected); // an honest packet captured this way is sealed as captured
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).not.toThrow();
  });
  it('malformed structured evidence fails with a clause instead of a parser crash', () => {
    const f = trustV3Fixture(); f.folder.set(f.row.trustV3.artifacts, Buffer.from('null'));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/artifact manifest: object required/);
  });
  it.each(TRUST_V3_CASES)('requires case %s', id => {
    const f = trustV3Fixture(); delete f.row.trustV3.cases[id]; expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(id);
  });
  it.each(['package', 'binary', 'policy', 'capture-driver', 'source-review', 'source-bundle'])('recomputes actual %s artifact bytes', role => {
    const f = trustV3Fixture(); f.folder.set(`artifact-${role}`, Buffer.from('replaced artifact')); expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(`${role}: actual artifact digest differs`);
  });
  it.each([
    ['duration', (f, p) => { const lines = f.folder.get(p.transcript).toString().trim().split('\n').map(JSON.parse); delete lines[3].msg.result.duration; f.folder.set(p.transcript, Buffer.from(lines.map(JSON.stringify).join('\n'))); }, /process-duration/],
    ['write order', (f, p) => edit(f, p.observation, o => { o.replyWrittenAt = '2035-01-01T00:00:00Z'; }), /write callback/],
    ['origin', (f, p) => edit(f, p.authority, a => { a.origin = 'webhook'; }), /owner proof/],
    ['actor', (f, p) => edit(f, p.authority, a => { a.actor = 'other'; }), /owner proof/],
    ['level label', (f, p) => edit(f, p.authority, a => { a.generation = 'another-generation'; }), /actor\/level receipt/],
    ['picked key', (f, p) => { for (const file of [p.stores.murage.before, p.stores.murage.after]) edit(f, file, s => { s.folders['/fixture/other'] = s.folders['/fixture/workspace']; delete s.folders['/fixture/workspace']; }); }, /picked record/],
    ['persistence', (f, p) => { f.folder.set(p.stores.seed.after, Buffer.from('a new grant')); }, /seed store changed/],
    ['store home', (f, p) => { p.stores.own.home = '/fixture/another-home'; }, /home\/read window/],
    ['after next invocation', (f, p) => edit(f, p.observation, o => { o.nextInvocationAt = o.createdAt; }), /home\/read window/],
    ['missing marker', (f, p) => edit(f, p.modelInputs, m => { m.bytes = 'ordinary input'; }), /first-turn marker absent/],
    ['hidden partial RPC', (f, p) => { const lines = f.folder.get(p.transcript).toString().trim().split('\n'); lines.pop(); f.folder.set(p.transcript, Buffer.from(lines.join('\n'))); }, /partial or duplicate RPC/],
    ['model input process', (f, p) => edit(f, p.modelInputs, m => { m.processId = 'another-process'; }), /another process\/turn/],
    ['non-wipe output', (f, p) => { f.row.trustV3.cases['picked-primary'].commandMarker = 'unobserved-command-marker'; }, /command output/],
  ])('rejects %s with a named clause', (_name, change, clause) => {
    const f = trustV3Fixture(); change(f, primary(f)); expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(clause);
  });
  it('rejects configuration bytes in an unpicked row', () => {
    const f = trustV3Fixture(), p = f.row.trustV3.cases.unpicked.processes[0]; edit(f, p.modelInputs, m => { m.bytes = p.marker; });
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/rejected configuration marker/);
  });
  it('rejects a process grant for an unpicked request', () => {
    const f = trustV3Fixture(), p = f.row.trustV3.cases.unpicked.processes[0];
    const lines = f.folder.get(p.transcript).toString().trim().split('\n').map(JSON.parse); lines[3].msg.result = { outcome: 'trust', scope: 'configAndCommands', duration: 'process' };
    f.folder.set(p.transcript, Buffer.from(lines.map(JSON.stringify).join('\n')));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/configuration must be rejected/);
  });
});

describe('K15 section 2.10 frozen Q1–Q5 clause manifest', () => {
  it('every-clause-has-valid-and-invalid-fixture', () => {
    const clauses = ['rpc-order', 'key-binding', 'process-identity', 'authority-receipt', 'command-effect',
      'primary-positive', 'unpicked-negative', 'restart', 'version-fallback', 'level-drop',
      'withheld', 'stop', 'retained', 'artifact', 'release-identity'];
    expect(Object.isFrozen(REQUIRED_CASES)).toBe(true);
    expect(REQUIRED_CASES.map(entry => entry.clause)).toEqual(clauses);
    expect(REQUIRED_CASES.map(entry => entry.schema2Origin)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5', ...Array(10).fill(null)]);
    for (const entry of REQUIRED_CASES) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.keys(entry).sort()).toEqual(['clause', 'schema2Origin', 'validFixture', 'invalidFixture', 'test'].sort());
      expect(entry.test).toBe('every-clause-has-valid-and-invalid-fixture');
      const valid = clauseFixture(entry.validFixture), invalid = clauseFixture(entry.invalidFixture);
      expect(() => checkTrustV3(valid.row, valid.folder, valid.expected), entry.validFixture).not.toThrow();
      expect(() => checkTrustV3(invalid.row, invalid.folder, invalid.expected), entry.invalidFixture)
        .toThrow(new RegExp(`clause:${entry.clause}(?::|$)`));
    }
  });
});

describe('artifact and source-review boundaries', () => {
  it('G10: the actual pinned source review is mandatory', () => {
    const f = trustV3Fixture(); f.folder.delete('artifact-source-review');
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:artifact/);
  });
  it.each(TRUST_SOURCE_AREAS)('requires source review area %s on the actual revision', area => {
    const f = trustV3Fixture();
    edit(f, 'artifact-source-review', review => { delete review.areas[area]; });
    const digest = createHash('sha256').update(f.folder.get('artifact-source-review')).digest('hex');
    f.expected.targets[f.row.target]['source-review'] = digest;
    edit(f, f.row.trustV3.artifacts, manifest => { manifest.artifacts['source-review'].sha256 = digest; });
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:artifact: source review omits/);
  });
  it.each(['linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64'])('uses the exact package mapping for %s', target => {
    const f = trustV3Fixture(target);
    expect(fuigoTargetFromPackage(`@fuigo/${target}`)).toBe(target);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).not.toThrow();
    edit(f, f.row.trustV3.artifacts, manifest => { manifest.fuigoPackage += '-extra'; });
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:artifact/);
  });
  it('binds signing transformations to both exact binaries', () => {
    const f = trustV3Fixture(), transformation = { upstreamSha256: 'e'.repeat(64), packagedSha256: f.row.binarySha256, kind: 'fixture-signing' };
    f.expected.targets[f.row.target].binaryTransformation = transformation;
    f.row.upstreamBinarySha256 = transformation.upstreamSha256;
    edit(f, f.row.trustV3.artifacts, manifest => { manifest.artifacts.binary.transformation = transformation; });
    sealFixture(f.row, f.folder, f.expected); // an honest packet captured this way is sealed as captured
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).not.toThrow();
    f.row.upstreamBinarySha256 = 'f'.repeat(64);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:artifact/);
  });
  it('does not promote a partial or runaway process into a required step', () => {
    const f = trustV3Fixture(), p = primary(f);
    f.row.modelFailures = [{ file: p.transcript, reason: 'open-at-close' }];
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:primary-positive.*model failure/);
  });
  it('a same PID with a new creation identity is a fresh process', () => {
    const f = trustV3Fixture(), [old, fresh] = f.row.trustV3.cases.restart.processes;
    const previous = JSON.parse(f.folder.get(old.observation)), next = JSON.parse(f.folder.get(fresh.observation));
    edit(f, fresh.observation, o => { o.pid = previous.pid; });
    edit(f, fresh.modelInputs, model => { model.processId = `${previous.pid}:${next.createdAt}`; });
    for (const pair of Object.values(fresh.stores)) pair.processId = `${previous.pid}:${next.createdAt}`;
    sealFixture(f.row, f.folder, f.expected); // an honest packet captured this way is sealed as captured
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).not.toThrow();
    edit(f, old.observation, o => { o.exitedAt = next.exitedAt; });
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:process-identity.*old process survives/);
  });
});

it('malformed raw records and process clocks fail their named clauses', () => {
  const rpc = trustV3Fixture(), clock = trustV3Fixture(), output = trustV3Fixture();
  rpc.folder.set(primary(rpc).transcript, Buffer.from('null\n'));
  expect(() => checkTrustV3(rpc.row, rpc.folder, rpc.expected)).toThrow(/clause:rpc-order/);
  edit(clock, primary(clock).observation, observed => { observed.createdAt = { toString: null }; });
  expect(() => checkTrustV3(clock.row, clock.folder, clock.expected)).toThrow(/clause:process-identity/);
  const p = primary(output), records = output.folder.get(p.transcript).toString().trim().split('\n').map(JSON.parse);
  for (const record of records) if (record.msg.params?.update?.status === 'completed') delete record.msg.params.update.content;
  output.folder.set(p.transcript, Buffer.from(records.map(JSON.stringify).join('\n')));
  expect(() => checkTrustV3(output.row, output.folder, output.expected)).toThrow(/clause:command-effect/);
});

it('an incomplete projection count alone cannot replace the raw saved declines', () => {
  const f = trustV3Fixture(), p = f.row.trustV3.cases['incomplete-seed'].processes[0];
  for (const file of [p.stores.murage.before, p.stores.murage.after]) edit(f, file, saved => {
    saved.folders = Object.fromEntries(Object.entries(saved.folders).filter(([, record]) => record.decision !== 'reject'));
  });
  expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:withheld.*incomplete decline projection/);
});
it.each(['lower-ask', 'lower-ask-reject'])('%s has no surviving configuration marker after lowering to Ask', id => {
  const f = trustV3Fixture(), p = f.row.trustV3.cases[id].processes[1];
  edit(f, p.modelInputs, model => { model.bytes = p.marker; });
  expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:level-drop.*rejected configuration marker/);
});

// captureRefusals join rules (TRUST-DESIGN-1024 REFUSALS); the real-capture witness is server/trust-capture-refusals.test.ts.
describe('captureRefusals', () => {
  const turn = [{ kind: 'process', sessionId: 's', threadId: 't', turnId: 'u' }], end = [{ kind: 'turn-end', threadId: 't', turnId: 'u' }];
  const reg = (requestKey, threadId = 't') => ({ kind: 'registered', requestKey, threadId }), dec = (requestKey, decision) => ({ kind: 'decided', requestKey, decision });
  it.each([
    ['counts a request whose last decision is refuse', [...turn, reg('a'), dec('a', 'card'), dec('a', 'refuse'), ...end], 1],
    ['a later decision replaces an earlier refuse', [...turn, reg('a'), dec('a', 'refuse'), dec('a', 'run'), ...end], 0],
    ["another thread's refusal is not this turn's", [...turn, reg('a', 'other'), dec('a', 'refuse'), ...end], 0],
    ['a refusal registered outside the turn window is not counted', [reg('a'), dec('a', 'refuse'), ...turn, ...end], 0],
    ["an earlier turn's refusal on the same thread is not this turn's", [{ kind: 'process', sessionId: 'r', threadId: 't', turnId: 'v' }, reg('a'), dec('a', 'refuse'), { kind: 'turn-end', threadId: 't', turnId: 'v' }, ...turn, ...end], 0],
  ])('%s', (_name, lines, refusals) => { expect(captureRefusals(lines, 't', 'u', 's')).toBe(refusals); });
  it.each([
    ['a decided line with no registered request', [...turn, dec('a', 'refuse'), ...end], /decided line without a registered request/],
    ['no turn-end', [...turn, reg('a'), dec('a', 'refuse')], /capture turn window is missing/],
    ['the old outcome-as-kind line', [...turn, reg('a'), { kind: 'refuse', requestKey: 'a' }, ...end], /request line of unknown kind/],
    ['a registered line without a thread', [...turn, { kind: 'registered', requestKey: 'a' }, dec('a', 'refuse'), ...end], /registered line without a thread/],
    ['a request registered again after the turn', [...turn, reg('a'), dec('a', 'refuse'), ...end, reg('a')], /request registered twice/],
    ['a decided line with no decision', [...turn, reg('a'), { kind: 'decided', requestKey: 'a' }, ...end], /decided line without a known decision/],
    // ASTRA r16 (116a210e65): an early copy of the turn-end moved the window's end before the registration and hid the refusal.
    ['a turn-end written twice (early copy before the registration)', [...turn, ...end, reg('a'), dec('a', 'refuse'), ...end], /turn-end written twice/],
    ['a turn-end written before the process line too', [...end, ...turn, reg('a'), dec('a', 'refuse'), ...end], /turn-end written twice/],
    // ASTRA :14991 / MAIN-RULING :15001: the window is bound to the transcript's answered ACP session, one process per thread.
    ['a process line of another ACP session (substituted capture)', [{ ...turn[0], sessionId: 'other' }, ...end], /not the transcript's answered ACP session/],
    ['a process line without a session', [{ kind: 'process', threadId: 't', turnId: 'u' }, ...end], /not the transcript's answered ACP session/],
    ['a second process line for the turn', [...turn, reg('a'), dec('a', 'refuse'), ...turn, ...end], /process written twice for the turn/],
    ['a second process for the thread inside the turn window', [...turn, { kind: 'process', sessionId: 'r', threadId: 't', turnId: 'v' }, reg('a'), dec('a', 'refuse'), ...end], /a second process for the thread inside the turn window/],
  ])('refuses %s', (_name, lines, error) => { expect(() => captureRefusals(lines, 't', 'u', 's')).toThrow(error); });
});
// MAIN-RULING :14850 / ASTRA r15: the release checker counts refusals from the packet's trust capture, never from observed.refusals.
describe('checkTrustV3 reads refusals from the trust capture', () => {
  const withRefusal = f => {
    const p = primary(f), threadId = JSON.parse(f.folder.get(p.observation)).threadId, lines = f.folder.get(p.capture).toString().split('\n');
    lines.splice(1, 0, JSON.stringify({ kind: 'registered', requestKey: 'fixture-request', threadId }), JSON.stringify({ kind: 'decided', requestKey: 'fixture-request', decision: 'refuse' }));
    f.folder.set(p.capture, Buffer.from(lines.join('\n')));
  };
  it('a refusal in the capture fails the ordinary No limits command although the observation says 0', () => {
    const f = trustV3Fixture(); withRefusal(f);
    expect(JSON.parse(f.folder.get(primary(f).observation)).refusals).toBe(0);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: ordinary No limits command gained a card or refusal/);
  });
  it('an early copy of the turn-end in the capture cannot hide the refusal', () => {
    const f = trustV3Fixture(); withRefusal(f);
    const p = primary(f), lines = f.folder.get(p.capture).toString().split('\n'), end = lines.find(l => l.includes('"turn-end"'));
    lines.splice(1, 0, end);
    f.folder.set(p.capture, Buffer.from(lines.join('\n')));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/picked-primary: trust-v3: clause:command-effect: .*turn-end written twice/);
  });
  // ASTRA :14991 / MAIN-RULING :15001: a substituted capture (a refusal-free window from another run) cannot stand in for this process.
  const substitute = (f, p, session) => { const o = JSON.parse(f.folder.get(p.observation));
    return [{ at: o.createdAt, kind: 'process', sessionId: session, threadId: o.threadId, turnId: o.turnId }, { at: o.createdAt, kind: 'turn-end', threadId: o.threadId, turnId: o.turnId }].map(l => JSON.stringify(l)); };
  it.each([['picked-primary', 'session/new'], ['session-load', 'session/load']])('%s (%s): a refusal-free capture of another ACP session is refused', (id, _method) => {
    const f = trustV3Fixture(), p = f.row.trustV3.cases[id].processes[0];
    f.folder.set(p.capture, Buffer.from(substitute(f, p, 'substituted-session').join('\n')));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(new RegExp(`${id}: trust-v3: clause:command-effect: .*not the transcript's answered ACP session`));
  });
  it('a refusal-free window of the same session placed before the real one is refused (second process for the turn)', () => {
    const f = trustV3Fixture(); withRefusal(f);
    const p = primary(f);
    f.folder.set(p.capture, Buffer.from([...substitute(f, p, 'fixture-session'), f.folder.get(p.capture).toString()].join('\n')));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/picked-primary: trust-v3: clause:command-effect: .*process written twice for the turn/);
  });
  // ASTRA r17 (a3e64daec5): a clean session setup for A cannot vouch for a command run in session B.
  it.each([['session/prompt'], ['session/update']])('the command %s in another ACP session than the answered one is refused', method => {
    const f = trustV3Fixture(), p = primary(f);
    const records = f.folder.get(p.transcript).toString().trim().split('\n').map(l => JSON.parse(l));
    for (const r of records) if (r.msg.method === method) r.msg.params.sessionId = 'other-session';
    f.folder.set(p.transcript, Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n'));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: command ran outside the transcript's answered ACP session/);
  });
  // ASTRA r17 pass 2: the command output must be the engine's completion after the prompt.
  const output = r => r.msg.method === 'session/update' && r.msg.params?.update?.status === 'completed';
  it.each([
    ['sent to the engine (inbound)', records => { records.find(output).dir = 'in'; return records; }],
    ['recorded before the prompt', records => {
      const moved = records.splice(records.findIndex(output), 1)[0], at = records.findIndex(r => r.msg.method === 'session/prompt');
      records.splice(at, 0, { ...moved, t: records[at - 1].t });
      return records.map((r, i) => ({ ...r, seq: i + 1 }));
    }],
    // ASTRA r18 pass 3: a later prompt in the same session, after the capture window closed, cannot supply the command's output.
    ['recorded during a later prompt', records => {
      const moved = records.splice(records.findIndex(output), 1)[0], prompt = records.find(r => r.msg.method === 'session/prompt'), t = n => new Date(Date.parse(records.at(-1).t) + n).toISOString();
      records.push({ ...prompt, t: t(10), msg: { ...prompt.msg, id: 90 } }, { ...moved, t: t(20) }, { ...records.find(r => r.msg.id === prompt.msg.id && r.msg.result), t: t(30), msg: { id: 90, result: { stopReason: 'end_turn' } } });
      return records.map((r, i) => ({ ...r, seq: i + 1 }));
    }],
  ])('the only command output %s is refused', (_name, edit) => {
    const f = trustV3Fixture(), p = primary(f);
    const records = edit(f.folder.get(p.transcript).toString().trim().split('\n').map(l => JSON.parse(l)));
    f.folder.set(p.transcript, Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n'));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: actual non-wipe command output is missing/);
  });
  // ASTRA r19 pass 1: a second prompt in the same session sent while the bound prompt is pending; the only completion follows it.
  it('the only command output after a second prompt that overlaps the command turn is refused', () => {
    const f = trustV3Fixture(), p = primary(f);
    const records = f.folder.get(p.transcript).toString().trim().split('\n').map(l => JSON.parse(l));
    const prompt = records.find(r => r.msg.method === 'session/prompt'), out = records.findIndex(output);
    records.splice(out, 0, { ...prompt, t: records[out].t, msg: { ...prompt.msg, id: 90 } });
    const reply = records.findIndex(r => r.msg.id === prompt.msg.id && r.msg.result);
    records.splice(reply + 1, 0, { ...records[reply], msg: { id: 90, result: { stopReason: 'end_turn' } } });
    f.folder.set(p.transcript, Buffer.from(records.map((r, i) => JSON.stringify({ ...r, seq: i + 1 })).join('\n') + '\n'));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: another prompt overlaps the command turn/);
  });
  // ASTRA r17 pass 3: session/load reuses the ACP session id, so the earlier turn's clean capture relabelled with the fresh turn's id
  // (same thread, same session) cannot stand in for the fresh process; its window predates that process.
  it('session-load: the earlier turn\'s clean capture relabelled as the fresh turn is refused', () => {
    const f = trustV3Fixture(), [old, fresh] = f.row.trustV3.cases['session-load'].processes, o = JSON.parse(f.folder.get(fresh.observation));
    const relabelled = f.folder.get(old.capture).toString().split('\n').map(l => JSON.stringify({ ...JSON.parse(l), turnId: o.turnId }));
    f.folder.set(fresh.capture, Buffer.from(relabelled.join('\n')));
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: session-load: capture turn window is outside the observed process lifetime/);
  });
  // ASTRA r18 pass 1: the upper bound held only when the observation carried exitedAt; the tap always writes it (fuigo-trust-tap.mjs:73).
  const afterExit = (f, dropExit) => {
    const fresh = f.row.trustV3.cases['session-load'].processes[1], o = JSON.parse(f.folder.get(fresh.observation)), late = new Date(Date.parse(o.exitedAt) + 1000).toISOString();
    f.folder.set(fresh.capture, Buffer.from(f.folder.get(fresh.capture).toString().split('\n').map(l => JSON.stringify({ ...JSON.parse(l), at: late })).join('\n')));
    if (dropExit) edit(f, fresh.observation, observed => { delete observed.exitedAt; });
  };
  it('session-load: an observation without exitedAt cannot carry a capture window from after the process exited', () => {
    const f = trustV3Fixture(); afterExit(f, true);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:process-identity: session-load: capture is outside the observed process lifetime/);
  });
  it('session-load: a capture window after the observed exit is refused', () => {
    const f = trustV3Fixture(); afterExit(f, false);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: session-load: capture turn window is outside the observed process lifetime/);
  });
  // ASTRA :15050: a window that ends before the command's prompt (or opens after it) leaves the turn's refusal outside it, uncounted.
  const shifted = (f, side) => {
    const p = primary(f), o = JSON.parse(f.folder.get(p.observation)), t = JSON.parse(f.folder.get(p.transcript).toString().split('\n').find(l => l.includes('"session/prompt"'))).t;
    const [proc, end] = f.folder.get(p.capture).toString().split('\n').map(l => JSON.parse(l)), at = new Date(Date.parse(t) + (side === 'end' ? -1 : 1)).toISOString();
    const refusal = [{ at, kind: 'registered', requestKey: 'fixture-request', threadId: o.threadId }, { at, kind: 'decided', requestKey: 'fixture-request', decision: 'refuse' }];
    const lines = side === 'end' ? [proc, { ...end, at }, ...refusal] : [...refusal, { ...proc, at }, end];
    f.folder.set(p.capture, Buffer.from(lines.map(l => JSON.stringify(l)).join('\n')));
  };
  it('a turn-end written before the command prompt cannot leave the refusal after it uncounted', () => {
    const f = trustV3Fixture(); shifted(f, 'end');
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: capture turn window does not cover the command turn/);
  });
  it('a process line written after the command prompt cannot leave the refusal before it uncounted', () => {
    const f = trustV3Fixture(); shifted(f, 'start');
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: capture turn window does not cover the command turn/);
  });
  it('a packet without the trust capture is refused', () => {
    const f = trustV3Fixture(); f.folder.delete(primary(f).capture);
    expect(() => checkTrustV3(f.row, f.folder, f.expected)).toThrow(/clause:command-effect: picked-primary: trust capture: missing raw file/);
  });
});
