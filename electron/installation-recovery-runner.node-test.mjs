import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createServerChildLifecycle } from "./server-child-lifecycle.mjs";
import { runInstallationRecoveryWorker } from "./installation-recovery-runner.mjs";
const valid = { ok: true, operation: "backup", path: "/selected/日本語.zip", sha256: "a".repeat(64), snapshotId: "12345678-1234-1234-1234-123456789abc" };
function fixture(timeoutMs = 500, options = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
  const result = runInstallationRecoveryWorker({ fork: () => child, entry: "owned-worker", args: ["backup"], env: {}, track: createServerChildLifecycle, timeoutMs, ...options });
  return { child, result, finish(value, code = 0) { child.stdout.end(typeof value === "string" ? value : JSON.stringify(value)); child.emit("exit", code); } };
}
test("worker collection waits for output and preserves split Unicode", async () => {
  const f = fixture();
  const bytes = Buffer.from(JSON.stringify(valid));
  for (const byte of bytes) f.child.stdout.write(Buffer.from([byte]));
  f.child.emit("exit", 0);
  let done = false; void f.result.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  f.child.stdout.end();
  assert.equal((await f.result).path, valid.path);
});
test("wrong operation, incomplete success, malformed output and nonzero exit cannot report success", async () => {
  for (const [value, status] of [[{ ...valid, operation: "inspect", activationAvailable: false }, 0], [{ ok: true, operation: "backup" }, 0], ["not-json", 0], [valid, 1]]) {
    const f = fixture(); f.finish(value, status);
    await assert.rejects(f.result);
  }
});
test("timeout requests stop but remains behind actual child exit", async () => {
  const f = fixture(10); let killed = false, settled = false;
  f.child.kill = () => { killed = true; };
  const observed = f.result.catch(error => { settled = true; return error; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(killed, true); assert.equal(settled, false);
  f.finish(valid);
  assert.equal((await observed).code, "RECOVERY_WORKER_TIMEOUT");
});
test("private utility result is acknowledged but success still waits for exact exit without stdout end", async () => {
  const f = fixture(); let ack, settled = false;
  f.child.postMessage = message => { ack = message; };
  f.child.emit("message", { type: "murage:recovery-result", nonce: "12345678-1234-1234-1234-123456789abc", result: valid });
  void f.result.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(ack, { type: "murage:recovery-result-ack", nonce: "12345678-1234-1234-1234-123456789abc" });
  f.child.emit("exit", 0);
  assert.equal((await f.result).path, valid.path);
  f.child.stdout.destroy(); f.child.stderr.destroy();
});
test("encrypted worker receives one bounded private input only after its ready nonce",async()=>{
  let reads=0;const sent=[];
  const f=fixture(500,{args:["inspect-encrypted"],readIdentity:async()=>{reads++;return "PRIVATE-INPUT-CANARY";}});f.child.postMessage=value=>sent.push(value);
  const nonce="12345678-1234-1234-1234-123456789abc";
  assert.equal(reads,0);f.child.emit("message",{type:"murage:recovery-input-ready",nonce});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);assert.ok(sent[0].identity==="PRIVATE-INPUT-CANARY");assert.equal(sent[0].nonce,nonce);
  f.finish({...valid,operation:"inspect-encrypted",activationAvailable:false,coverage:{scope:"application-data",fullInstallation:false,includedCount:1,excludedCount:1}});
  assert.equal((await f.result).operation,"inspect-encrypted");
});
test("duplicate or malformed input requests cannot read a second identity",async()=>{
  for(const duplicate of [false,true]){
    let reads=0;const f=fixture(500,{args:["inspect-encrypted"],readIdentity:async()=>{reads++;return "private";}});f.child.postMessage=()=>{};
    const nonce="12345678-1234-1234-1234-123456789abc";
    if(duplicate){f.child.emit("message",{type:"murage:recovery-input-ready",nonce});await new Promise(resolve=>setImmediate(resolve));}
    f.child.emit("message",{type:"murage:recovery-input-ready",nonce:duplicate?nonce:"bad"});
    f.finish(valid);await assert.rejects(f.result,/INVALID_RECOVERY_RESULT/);assert.equal(reads,duplicate?1:0);
  }
});
test("Windows worker errors retain bounded private paths without changing POSIX retention rules",async()=>{
  const descriptor=Object.getOwnPropertyDescriptor(process,"platform");
  try{
    Object.defineProperty(process,"platform",{...descriptor,value:"win32"});
    for(const code of ["AGE_PROCESS_FAILED","SNAPSHOT_CANCELLED","AGE_PROCESS_CLOSE_UNCONFIRMED"]){
      const f=fixture(500,{args:["inspect-encrypted"]});f.finish({ok:false,error:code,retainedDirectory:"C:\\fixture\\private-stage"},1);
      await assert.rejects(f.result,error=>error.code===code&&error.retainedDirectory==="C:\\fixture\\private-stage");
    }
    const invalid=fixture();invalid.finish({ok:false,error:"AGE_PROCESS_FAILED",retainedDirectory:"x".repeat(8193)},1);
    await assert.rejects(invalid.result,error=>error.code==="AGE_PROCESS_FAILED"&&error.retainedDirectory===undefined);
    Object.defineProperty(process,"platform",{...descriptor,value:"darwin"});
    const posix=fixture();posix.finish({ok:false,error:"AGE_PROCESS_FAILED",retainedDirectory:"/private/fixture"},1);
    await assert.rejects(posix.result,error=>error.retainedDirectory===undefined);
  }finally{Object.defineProperty(process,"platform",descriptor);}
});

// 0.1.60 audit A-01: a refusal about one item in the data folder names it, so
// the page can tell the person which file to look at; nothing outside the
// data folder is ever carried.
test("a refusal carries the item inside the data folder it was about, and only such an item", async () => {
  for (const [path, expected] of [["workspaces/mira/report 10:30.md", "workspaces/mira/report 10:30.md"], ["/Users/sam/.ssh/id_rsa", undefined], ["../outside", undefined], ["C:\\Users\\sam", undefined]]) {
    const f = fixture(); f.finish({ ok: false, error: "UNSAFE_SNAPSHOT_ENTRY", path }, 1);
    const error = await f.result.then(() => null, caught => caught);
    assert.equal(error.code, "UNSAFE_SNAPSHOT_ENTRY");
    assert.equal(error.path, expected, path);
  }
});
test("a schema refusal carries only the SQLite object's kind and plain identifier", async () => {
  const valid = { type: "table", name: "fixture_table" };
  for (const [object, expected] of [
    [{ ...valid, sql: "private fixture value" }, valid],
    [{ ...valid, name: "a\nb" }, undefined],
    [{ ...valid, type: "statement" }, undefined],
  ]) {
    const f = fixture();
    f.finish({ ok: false, error: "DATABASE_SCHEMA_UNSUPPORTED", object }, 1);
    const error = await f.result.then(() => null, caught => caught);
    assert.equal(error.code, "DATABASE_SCHEMA_UNSUPPORTED");
    assert.deepEqual(error.object, expected);
  }
});
test("a backup's list of skipped items crosses bounded; malformed entries are dropped, never a failed result", async () => {
  const skipped = { count: 2, items: [{ path: "workspaces/mira/site/node_modules", reason: "rebuildable" }, { path: "workspaces/mira/a.txt", reason: "unreadable" }], bots: { mira: "Mira" } };
  const f = fixture(); f.finish({ ...valid, skipped });
  assert.deepEqual((await f.result).skipped, skipped);
  const r = fixture(); r.finish({ ...valid, skipped: { count: 1, items: [{ path: "messages.db", reason: "recovered-rows" }], bots: {} } });
  assert.deepEqual((await r.result).skipped.items, [{ path: "messages.db", reason: "recovered-rows" }]);
  const g = fixture(); g.finish({ ...valid, skipped: { ...skipped, items: [{ path: "a", reason: "because" }, { path: "\u0007x", reason: "special" }] } });
  assert.deepEqual((await g.result).skipped.items, [{ path: "?x", reason: "special" }]);
  const h = fixture(); h.finish({ ...valid, skipped: { count: 0, items: [] } });
  assert.equal((await h.result).skipped, undefined);
});

test("a backup that left nothing out says so, and only a whole answer counts", async () => {
  const none = { count: 0, items: [], bots: {} };
  const f = fixture(); f.finish({ ...valid, skipped: none });
  assert.deepEqual((await f.result).skipped, none);
  const g = fixture(); g.finish({ ...valid, skipped: { ...none, items: [{ path: "a", reason: "unreadable" }] } });
  assert.equal((await g.result).skipped, undefined);
});

// Kimi audit #1: a bad display name in the skipped list must never turn a
// published backup into a reported failure.
test("a malformed skipped list is reduced, never a failed result", async () => {
  const skipped = { count: 2, items: [{ path: "workspaces/b/..\\plug", reason: "special" }, { path: "a\\b", reason: "unreadable" }], bots: { b: "Be\u0007ll" } };
  const f = fixture(); f.finish({ ...valid, skipped });
  const result = await f.result;
  assert.equal(result.skipped.count, 2);
  assert.deepEqual(result.skipped.items.map(item => item.path), ["workspaces/b/..\\plug", "a\\b"]);
  assert.equal(result.skipped.bots.b, "Be?ll");
});

test("1.0.12: progress notes reach the desktop, malformed ones are dropped, and neither changes the result", async () => {
  const notes = [];
  const f = fixture(500, { args: ["backup-encrypted"], onProgress: note => notes.push(note) });
  for (const raw of [{ type: "murage:recovery-progress", step: "encrypt", elapsedMs: 5, done: 1, total: 2 }, { data: { type: "murage:recovery-progress", step: "readback", elapsedMs: 9 } }, { type: "murage:recovery-progress", step: "nonsense", elapsedMs: 1 }, { type: "murage:recovery-progress" }]) f.child.emit("message", raw);
  f.finish({ ok: false, error: "BACKUP_DISK_FULL" }, 1);
  await assert.rejects(f.result, error => error.code === "BACKUP_DISK_FULL");
  assert.deepEqual(notes, [{ step: "encrypt", elapsedMs: 5, done: 1, total: 2 }, { step: "readback", elapsedMs: 9 }]);
});
test("1.0.12: a desktop that throws on a note still gets the worker's result, and other operations take no notes", async () => {
  const f = fixture(500, { args: ["backup-encrypted"], onProgress: () => { throw new Error("window gone"); } });
  f.child.emit("message", { type: "murage:recovery-progress", step: "encrypt", elapsedMs: 5 });
  f.finish({ ok: false, error: "AGE_TOOL_TIMEOUT" }, 1);
  await assert.rejects(f.result, error => error.code === "AGE_TOOL_TIMEOUT");
  const notes = [];
  const other = fixture(500, { onProgress: note => notes.push(note) });
  other.child.emit("message", { type: "murage:recovery-progress", step: "encrypt", elapsedMs: 5 });
  other.finish(valid);
  assert.equal((await other.result).path, valid.path);
  assert.deepEqual(notes, []);
});
test("1.0.25: a memory-downgrade answer for another --to than the one asked is refused, the matching one is read", async () => {
  const downgrade = to => ["memory-downgrade", "--data-dir", "/data", "--to", to];
  for (const [to, answer, accepted] of [
    ["10", { ok: true, operation: "memory-downgrade", status: "downgraded", to: 13, from: 15 }, false],
    ["13", { ok: true, operation: "memory-downgrade", status: "downgraded", to: 10, from: 12 }, false],
    ["13", { ok: true, operation: "memory-downgrade", status: "downgraded", to: 13, from: 15 }, true],
    ["10", { ok: true, operation: "memory-downgrade", status: "downgraded", to: 10, from: 12 }, true],
  ]) {
    const f = fixture(500, { args: downgrade(to) }); f.finish(answer);
    const outcome = await f.result.then(value => ({ operation: value.operation, status: value.status }), error => ({ code: error.code }));
    assert.deepEqual(outcome, accepted ? { operation: "memory-downgrade", status: "downgraded" } : { code: "INVALID_RECOVERY_RESULT" }, `--to ${to} answered to:${answer.to}`);
  }
});

test("a step back answers for its own release: --to 16 reads the format 1.0.26 knows, --to 15 never one newer than 1.0.25's", async () => {
  const answer = (from, to) => ({ ok: true, operation: "memory-step-back", memoryFormat: { from, to } });
  for (const [to, from, left, accepted] of [["16", 16, 16, true], ["16", 15, 15, true], ["16", null, null, true], ["16", 17, 17, false], ["15", 16, 15, true], ["15", 16, 16, false], ["14", 16, 15, false]]) {
    const f = fixture(500, { args: ["memory-downgrade", "--data-dir", "/data", "--to", to] }); f.finish(answer(from, left));
    const outcome = await f.result.then(value => value.memoryFormat, error => error.code);
    assert.deepEqual(outcome, accepted ? { from, to: left } : "INVALID_RECOVERY_RESULT", `--to ${to} answered ${from} to ${left}`);
  }
});

test("a stopped step back says whether notebooks were already cleaned, and why a notebook held it", async () => {
  for (const [sent, expected] of [[{ notebooksCleaned: true }, { notebooksCleaned: true }], [{ notebooksCleaned: "yes" }, {}], [{ reason: "notebook-unreachable" }, { reason: "notebook-unreachable" }], [{ reason: "anything else" }, {}]]) {
    const f = fixture(); f.finish({ ok: false, error: "MEMORY_FORGET_UNFINISHED", ...sent }, 1);
    const { reason, notebooksCleaned } = await f.result.then(() => assert.fail("refused"), error => error);
    assert.deepEqual({ ...(reason ? { reason } : {}), ...(notebooksCleaned === undefined ? {} : { notebooksCleaned }) }, expected, JSON.stringify(sent));
  }
});

// r8 (MAIN): the work-pending reason reaches the step-back dialog, which names that refusal's own way out; an unknown reason is dropped
test("a work-pending refusal carries its known reason to the desktop, and only a known one", async () => {
  for (const [error, reason, expected] of [["DOWNGRADE_WORK_PENDING", "limit-card", "limit-card"], ["DOWNGRADE_WORK_PENDING", "write-applying", "write-applying"], ["DOWNGRADE_WORK_PENDING", "limit-failover", "limit-failover"], ["DOWNGRADE_WORK_PENDING", "anything else", undefined], ["DOWNGRADE_RESTORE_OPEN", "limit-card", undefined]]) {
    const f = fixture(); f.finish({ ok: false, error, reason }, 1);
    const caught = await f.result.then(() => null, value => value);
    assert.deepEqual({ code: caught.code, reason: caught.reason }, { code: error, reason: expected }, `RUNNER REASON ${error} ${reason}`);
  }
});
