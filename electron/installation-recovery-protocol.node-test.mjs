import assert from "node:assert/strict";
import test from "node:test";
import { recoveryDesktopSummary } from "./installation-recovery-protocol.mjs";

test("desktop summary bounds large manifests and drops private/unknown payloads", () => {
  const summary = recoveryDesktopSummary({ ok: true, operation: "plan-restore", sha256: "a".repeat(64), snapshotId: "12345678-1234-1234-1234-123456789abc", activationAvailable: false, omitted: Array.from({ length: 100_000 }, () => ({ path: "private-content-canary" })), credentials: "private-secret-canary" });
  assert.equal(summary.omittedCount, 100_000);
  assert.equal(JSON.stringify(summary).includes("canary"), false);
  assert.ok(JSON.stringify(summary).length < 1024);
});
test("desktop summary rejects activation, oversized fields and malformed operation results", () => {
  for (const value of [
    { ok: false, operation: "restore" },
    { ok: true, operation: "execute" },
    { ok: true, operation: "restore", activationAvailable: true },
    { ok: true, operation: "backup", path: "a".repeat(8193) },
    { ok: true, operation: "plan-restore", omitted: "invalid" },
    { ok: true, operation: "restore" },
    { ok: true, operation: "rollback", status: "rolled-back" },
    { ok: true, operation: "memory-downgrade" },
    { ok: true, operation: "memory-downgrade", status: "downgraded", from: 11, to: 9 },
    { ok: true, operation: "memory-downgrade", status: "downgraded", from: 10, to: 10 },
    { ok: true, operation: "memory-downgrade", status: "already-v10", from: 11, to: 10 },
    { ok: true, operation: "memory-downgrade", status: "already-v9", from: 9, to: 9 },
    { ok: true, operation: "memory-downgrade", status: "downgraded", from: "11", to: 10 },
    { ok: true, operation: "memory-downgrade", status: "downgraded", from: 7, to: 6 },
    { ok: true, operation: "memory-downgrade", status: "already-v6", from: 6, to: 6 },
  ]) assert.throws(() => recoveryDesktopSummary(value), /INVALID_RECOVERY_RESULT/);
});
test("revalidating a worker summary retains inspected counts and restore hash", () => {
  const first = recoveryDesktopSummary({ ok: true, operation: "restore", archiveSha256: "a".repeat(64), snapshotId: "12345678-1234-1234-1234-123456789abc", status: "restored-review-required", activationAvailable: false, previousDataDir: "/retained/old", receipt: "/retained/receipt", omittedCount: 12, missingCount: 3 });
  assert.deepEqual(recoveryDesktopSummary(first), first);
});
test("encrypted summaries keep coverage bounded and preserve both encrypted and projected hashes",()=>{
  const value={ok:true,operation:"restore-encrypted-new",encryptedSha256:"a".repeat(64),archiveSha256:"b".repeat(64),snapshotId:"12345678-1234-1234-1234-123456789abc",status:"restored-review-required",previousDataDir:null,receipt:"/receipt",activationAvailable:false,rawFidelityActivated:false,identity:"PRIVATE",coverage:{scope:"application-data",fullInstallation:false,components:[{path:"secret-name",status:"included"},{path:"native",status:"excluded"}]}};
  const result=recoveryDesktopSummary(value);assert.equal(JSON.stringify(result).includes("PRIVATE"),false);assert.equal(JSON.stringify(result).includes("secret-name"),false);
  assert.deepEqual(result.coverage,{scope:"application-data",fullInstallation:false,includedCount:1,excludedCount:1});assert.equal(result.archiveSha256,"b".repeat(64));assert.equal(result.encryptedSha256,"a".repeat(64));
  assert.deepEqual(recoveryDesktopSummary(result),result);
  assert.throws(()=>recoveryDesktopSummary({...value,rawFidelityActivated:true}));
});
test("memory-downgrade results for the 1.0.2 prepare (--to 10) are accepted only for the 11 to 10 step", () => {
  assert.deepEqual(recoveryDesktopSummary({ ok: true, operation: "memory-downgrade", status: "downgraded", from: 11, to: 10, extra: "private" }), { ok: true, operation: "memory-downgrade", status: "downgraded", from: 11, to: 10, omittedCount: 0, missingCount: 0, quarantinedCount: 0, modificationsCount: 0 });
  assert.deepEqual(recoveryDesktopSummary({ ok: true, operation: "memory-downgrade", status: "already-v10", from: 10, to: 10 }), { ok: true, operation: "memory-downgrade", status: "already-v10", from: 10, to: 10, omittedCount: 0, missingCount: 0, quarantinedCount: 0, modificationsCount: 0 });
});

test("memory-downgrade results for the 1.0.18 prepare (--to 13) are accepted only from v13 or deeper", () => {
  assert.deepEqual(recoveryDesktopSummary({ ok: true, operation: "memory-downgrade", status: "downgraded", from: 14, to: 13 }), { ok: true, operation: "memory-downgrade", status: "downgraded", from: 14, to: 13, omittedCount: 0, missingCount: 0, quarantinedCount: 0, modificationsCount: 0 });
  assert.deepEqual(recoveryDesktopSummary({ ok: true, operation: "memory-downgrade", status: "already-v13", from: 13, to: 13 }).status, "already-v13");
  for (const value of [{ status: "downgraded", from: 12, to: 13 }, { status: "already-v13", from: 14, to: 13 }, { status: "already-v10", from: 13, to: 13 }, { status: "downgraded", from: "14", to: 13 }, { status: "downgraded", from: 14, to: 12 }]) assert.throws(() => recoveryDesktopSummary({ ok: true, operation: "memory-downgrade", ...value }), /INVALID_RECOVERY_RESULT/);
});
test("the downgrade summary retains only a valid preserved phone history path", () => {
  const result = { ok: true, operation: "memory-downgrade", status: "downgraded", from: 11, to: 10, phoneCallsPreservedAt: "/fixture/phone-history" };
  assert.equal(recoveryDesktopSummary(result).phoneCallsPreservedAt, result.phoneCallsPreservedAt);
  assert.throws(() => recoveryDesktopSummary({ ...result, phoneCallsPreservedAt: 42 }), /INVALID_RECOVERY_RESULT/);
});

test("the downgrade summary retains only a valid preserved request and archive path", () => {
  const result = { ok: true, operation: "memory-downgrade", status: "downgraded", from: 11, to: 10, applicationDataPreservedAt: "/fixture/request-data" };
  assert.equal(recoveryDesktopSummary(result).applicationDataPreservedAt, result.applicationDataPreservedAt);
  assert.throws(() => recoveryDesktopSummary({ ...result, applicationDataPreservedAt: 42 }), /INVALID_RECOVERY_RESULT/);
});
