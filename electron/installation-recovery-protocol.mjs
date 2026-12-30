import { skippedDisplayPath } from "../shared/backup-capture-failure.mjs";
const skipReasons = new Set(["rebuildable", "file-limit", "unreadable", "special", "too-deep", "linked-folder", "path-too-long", "unrecognised", "recovered-rows", "vm-workspace"]);
/** A backup's list of left-out items, cleaned for display: odd names are
 * shown safely, unknown entries dropped, and only a broken count makes it
 * null. It never makes a good result invalid (Kimi audit #1). */
export function backupSkippedSummary(value) {
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.count) || value.count < 0) return null;
  // Nothing left out is an answer of its own, and only when the whole answer says so.
  if (value.count === 0) return Array.isArray(value.items) && !value.items.length && value.bots && typeof value.bots === "object" ? { count: 0, items: [], bots: {} } : null;
  const items = [];
  for (const item of Array.isArray(value.items) ? value.items.slice(0, 50) : []) {
    const path = skippedDisplayPath(item?.path);
    if (path && skipReasons.has(item.reason)) items.push({ path, reason: item.reason });
  }
  const bots = {};
  if (value.bots && typeof value.bots === "object" && !Array.isArray(value.bots)) {
    for (const [id, name] of Object.entries(value.bots).slice(0, 50)) {
      const shown = typeof name === "string" ? name.replace(/[\x00-\x1f\x7f]/g, "?").trim().slice(0, 80) : "";
      if (/^[\w-]{1,160}$/.test(id) && shown) bots[id] = shown;
    }
  }
  const ownerCount = value.ownerCount;
  return { count: value.count, items, bots, ...(Number.isSafeInteger(ownerCount) && ownerCount >= 0 && ownerCount <= value.count ? {ownerCount} : {}) };
}
const operations = new Set(["backup", "inspect", "plan-restore", "restore", "rollback", "memory-downgrade", "memory-step-back", "review", "activate", "backup-encrypted", "inspect-encrypted", "restore-encrypted-new"]);
const fields = ["path", "sha256", "snapshotId", "status", "previousDataDir", "receipt", "retainedCandidate", "activationAvailable", "reviewHash", "activationId", "connectionProfileId", "engines", "schedules", "pendingWork", "notice"];

/** The desktop never receives archive content or an unbounded omissions list.
 * Full receipts remain on disk; the recovery screen gets a bounded summary. */
export function recoveryDesktopSummary(result) {
  if (!result || result.ok !== true || !operations.has(result.operation)) throw new Error("INVALID_RECOVERY_RESULT");
  const invalid = () => { throw new Error("INVALID_RECOVERY_RESULT"); };
  const file = value => typeof value === "string" && value.length > 0 && value.length <= 8192;
  if(result.operation.includes("encrypted")){
    const sha=result.operation==="restore-encrypted-new"?result.encryptedSha256:result.sha256;
    if(!/^[a-f0-9]{64}$/.test(sha)||!/^[a-f0-9-]{36}$/.test(result.snapshotId))invalid();
    if(result.operation==="backup-encrypted"&&!file(result.path))invalid();
    if(result.operation==="inspect-encrypted"&&result.activationAvailable!==false)invalid();
    if(result.operation==="restore-encrypted-new"&&(result.activationAvailable!==false||result.rawFidelityActivated!==false||result.previousDataDir!==null||result.status!=="restored-review-required"||!file(result.receipt)||!/^[a-f0-9]{64}$/.test(result.archiveSha256)))invalid();
  }
  if (["backup", "inspect", "plan-restore", "restore"].includes(result.operation) && (!/^[a-f0-9]{64}$/.test(result.sha256 ?? result.archiveSha256) || !/^[a-f0-9-]{36}$/.test(result.snapshotId))) invalid();
  if (["review", "activate"].includes(result.operation) && (!/^[a-f0-9-]{36}$/.test(result.snapshotId) || !/^[a-f0-9-]{36}$/.test(result.connectionProfileId) || result.engines !== "disabled" || result.schedules !== "paused")) invalid();
  if (result.operation === "review" && (result.status !== "ready-for-review" || !/^[a-f0-9]{64}$/.test(result.reviewHash) || result.activationAvailable !== true)) invalid();
  if (result.operation === "activate" && (result.status !== "reviewed-engines-disabled" || !/^[a-f0-9-]{36}$/.test(result.activationId) || result.activationAvailable !== false)) invalid();
  if (result.operation === "backup" && !file(result.path)) invalid();
  if (["inspect", "plan-restore", "restore"].includes(result.operation) && result.activationAvailable !== false) invalid();
  if (result.operation === "restore" && (result.status !== "restored-review-required" || !file(result.receipt) || !(result.previousDataDir === null || file(result.previousDataDir)))) invalid();
  if (result.operation === "rollback" && (result.status !== "rolled-back" || !file(result.receipt) || !(result.retainedCandidate === null || file(result.retainedCandidate)))) invalid();
  // the desktop asks for --to 10 (1.0.2) or --to 13 (1.0.18 prepare, memory/schema.ts downgradeMemorySchema: v13 -> v13 answers
  // downgraded or already-v13, from 13; a deeper file answers downgraded, from > 13)
  if (result.operation === "memory-downgrade" && result.to === 13 ? (!["downgraded", "already-v13"].includes(result.status) || !Number.isSafeInteger(result.from) || result.from < 13 || result.from > 64 || (result.status === "already-v13" && result.from !== 13)) : result.operation === "memory-downgrade" && (!["downgraded", "already-v10"].includes(result.status) || result.to !== 10 || !Number.isSafeInteger(result.from) || result.from < 1 || result.from > 64 || (result.status === "downgraded" ? result.from <= 10 : result.from > 10))) invalid();
  // the 1.0.25 step back to 1.0.24 (memcore/step-back.ts StepBack): how many notes each bot's notebook got, never their text. The
  // worker and the runner both pass a result through here, so the summary has the same shape it accepts.
  // the 1.0.26 step back to 1.0.25 (memory-downgrade --to 15, stepBackMemoryFormatTo15) answers memory-step-back with the memory format
  // alone: none of the 1.0.24 fields, and a format 1.0.25 reads (15 or older), or no messages.db at all. The runner says which ask it answers.
  if (result.operation === "memory-step-back" && result.exported === undefined) {
    const format = result.memoryFormat, version = value => Number.isSafeInteger(value) && value >= 1 && value <= 64;
    // --to 16 (1.0.27 to 1.0.26, stepBackTo1026) answers the same way, with the format as it was: 16, which 1.0.26 reads, or older
    if (!format || typeof format !== "object" || ["purged", "removed", "excluded"].some(key => result[key] !== undefined)
      || !(format.from === null && format.to === null || version(format.from) && version(format.to) && format.to <= 16 && (format.from === format.to || format.from === 16 && format.to === 15))) invalid();
    return { ok: true, operation: "memory-step-back", memoryFormat: { from: format.from, to: format.to } };
  }
  if (result.operation === "memory-step-back") {
    const entries = result.exported && typeof result.exported === "object" && !Array.isArray(result.exported) ? Object.entries(result.exported) : null;
    if (!entries || entries.length > 1000 || entries.some(([bot, count]) => !/^[\w-]{1,160}$/.test(bot) || !Number.isSafeInteger(count) || count < 0) || typeof result.purged !== "boolean" || typeof result.removed !== "boolean" || !Number.isSafeInteger(result.excluded) || result.excluded < 0) invalid();
    return { ok: true, operation: "memory-step-back", exported: Object.fromEntries(entries), purged: result.purged, removed: result.removed, excluded: result.excluded };
  }
  const summary = { ok: true, operation: result.operation };
  if(result.operation.includes("encrypted")){
    const coverage=result.coverage;
    if(coverage?.scope!=="application-data"||coverage.fullInstallation!==false)invalid();
    const components=coverage.components;
    if(components!==undefined&&(!Array.isArray(components)||components.length>100000))invalid();
    const included=components?components.filter(item=>item.status==="included").length:coverage.includedCount;
    const excluded=components?components.filter(item=>item.status!=="included").length:coverage.excludedCount;
    if(!Number.isSafeInteger(included)||included<0||!Number.isSafeInteger(excluded)||excluded<0||included+excluded>100000)invalid();
    summary.coverage={scope:"application-data",fullInstallation:false,includedCount:included,excludedCount:excluded};
    if(result.operation==="restore-encrypted-new"){summary.rawFidelityActivated=false;summary.archiveSha256=result.archiveSha256;summary.encryptedSha256=result.encryptedSha256;}
  }
  // What a backup left out of a bot's folder (audit A-01): a bounded list of
  // paths inside the data folder, so the page can list them in plain words.
  if(result.skipped!==undefined&&["backup","backup-encrypted","inspect","inspect-encrypted","plan-restore"].includes(result.operation)){
    const skipped=backupSkippedSummary(result.skipped);if(skipped)summary.skipped=skipped;
  }
  for (const key of fields) {
    const value = result[key];
    if (value === undefined) continue;
    if (key === "activationAvailable") {
      if (value !== false && !(result.operation === "review" && value === true)) throw new Error("INVALID_RECOVERY_RESULT");
    } else if (value !== null && (typeof value !== "string" || value.length > 8192)) throw new Error("INVALID_RECOVERY_RESULT");
    summary[key] = value;
  }
  if (result.operation === "memory-downgrade") {
    summary.from = result.from; summary.to = result.to;
    if (result.phoneCallsPreservedAt !== undefined) {
      if (!file(result.phoneCallsPreservedAt)) invalid();
      summary.phoneCallsPreservedAt = result.phoneCallsPreservedAt;
    }
    if (result.applicationDataPreservedAt !== undefined) {
      if (!file(result.applicationDataPreservedAt)) invalid();
      summary.applicationDataPreservedAt = result.applicationDataPreservedAt;
    }
  }
  if (result.operation === "restore") summary.sha256 = result.sha256 ?? result.archiveSha256;
  for (const key of ["files", "bytes"]) if (result[key] !== undefined) {
    if (!Number.isSafeInteger(result[key]) || result[key] < 0) invalid();
    summary[key] = result[key];
  }
  for (const key of ["omitted", "missing", "quarantined", "modifications"]) {
    if (result[key] !== undefined && !Array.isArray(result[key])) throw new Error("INVALID_RECOVERY_RESULT");
    const count = result[key]?.length ?? result[key + "Count"] ?? 0;
    if (!Number.isSafeInteger(count) || count < 0 || count > 100_000) invalid();
    summary[key + "Count"] = count;
  }
  if (JSON.stringify(summary).length > 64 * 1024) throw new Error("INVALID_RECOVERY_RESULT");
  return summary;
}
