import { createBackupWork, removeBackupWork } from "./backup-local-work.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { botNames } from "./backup-skipped-summary.ts";
import { inspectInstallationArchive, writeInstallationArchive, type InstallationArchiveManifest } from "./installation-archive.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { restoreInstallation, rollbackInstallationRestore } from "./installation-restore.ts";
import { reviewInstallation, activateInstallation } from "./installation-activation.ts";
import { writeInstallationDamagedExport } from "./installation-damaged-export.ts";
import { writeEncryptedInstallationBackup, inspectEncryptedInstallationBackup, restoreEncryptedInstallationNew, skippedSummary } from "./installation-encrypted-backup.ts";
import { resolveWindowsBackupRuntime } from "./installation-backup-encryption.ts";
import { downgradeInstallationMemorySchema, MEMORY_DOWNGRADE_TARGETS, endSweptPasses, refuseStepBefore102, stepBackMemoryFormatTo15, stepBackTo1026 } from "./installation-memory-downgrade.ts";
import { refuseOwedStepBack, refuseUnexportableStepBackNotes, stepBackMemcoreTo1024 } from "./memcore/step-back.ts";
import { memcoreFile } from "./memcore/door.ts";
import { acquireDataDirLeaseForProcess, dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { MAX_BACKUP_BYTES } from "../shared/backup-limits.ts";
import { MAX_BACKUP_DURATION_MS } from "../shared/backup-budget.mjs";
import type { BackupProgressReport } from "../shared/backup-progress.mjs";

export const usage = "Usage: installation-recovery backup --data-dir <stopped-installation> --output <new-backup.zip> | export-damaged --data-dir <stopped-installation> --output <private-preservation.zip> | inspect --archive <backup.zip> | plan-restore --archive <backup.zip> | restore --data-dir <stopped-installation> --archive <backup.zip> --sha256 <inspected-hash> [--target new] | rollback --data-dir <installation> | memory-downgrade --data-dir <stopped-installation> --to 7|8|9|10|11|12|13|14 | backup-encrypted --data-dir <stopped-installation> --output <new-backup.age> --age-tool <verified-age> --recipient <age-recipient> --credential-policy preserve-in-encrypted-fidelity | inspect-encrypted --archive <backup.age> --age-tool <verified-age> | restore-encrypted-new --data-dir <new-installation> --archive <backup.age> --sha256 <inspected-hash> --age-tool <verified-age>. Encrypted commands read the recovery identity from stdin.";

async function identityFromStdin(): Promise<string> {
  let identity="";
  for await(const chunk of process.stdin){identity+=chunk.toString();if(identity.length>4096)throw new Error("AGE_NATIVE_IDENTITY_REQUIRED");}
  return identity;
}

export async function installationRecoveryCommand(args: string[], input: { readIdentity?: () => Promise<string>; onProgress?: BackupProgressReport; forgetsCarried?: true } = {}): Promise<Record<string, unknown>> {
  const command = args[0];
  const options = new Map<string, string>();
  for (let index = 1; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!key?.startsWith("--") || !value || value.startsWith("--") || options.has(key)) throw new Error(usage);
    options.set(key, value);
  }
  const encryptedRequired=["--data-dir","--output","--age-tool","--recipient","--credential-policy"];
  if(command==="backup-encrypted"&&encryptedRequired.every(key=>options.has(key))&&[...options.keys()].every(key=>[...encryptedRequired,"--max-bytes","--max-duration-ms"].includes(key))){
    if(options.get("--credential-policy")!=="preserve-in-encrypted-fidelity")throw new Error("BACKUP_CREDENTIAL_POLICY_REQUIRED");
    const numeric=(key:string,min:number,max:number)=>{const raw=options.get(key);if(raw===undefined)return undefined;const value=Number(raw);if(!/^[1-9][0-9]*$/.test(raw)||!Number.isSafeInteger(value)||value<min||value>max)throw new Error("INVALID_BACKUP_BUDGET");return value;};
    const maxBytes=numeric("--max-bytes",1,MAX_BACKUP_BYTES),timeoutMs=numeric("--max-duration-ms",1000,MAX_BACKUP_DURATION_MS);
    if(process.platform==="win32")await resolveWindowsBackupRuntime(options.get("--age-tool")!);
    const result=await writeEncryptedInstallationBackup(options.get("--data-dir")!,options.get("--output")!,{ageExecutable:options.get("--age-tool")!,recipient:options.get("--recipient")!,identity:await(input.readIdentity??identityFromStdin)(),selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},...(maxBytes===undefined?{}:{maxBytes}),...(timeoutMs===undefined?{}:{timeoutMs,signal:AbortSignal.timeout(timeoutMs)}),...(input.onProgress?{onProgress:input.onProgress}:{})});
    return{ok:true,operation:command,...result};
  }
  if(command==="inspect-encrypted"&&options.has("--archive")&&options.has("--age-tool")&&(options.size===2||(options.size===3&&options.has("--data-dir")))){
    if(process.platform==="win32")await resolveWindowsBackupRuntime(options.get("--age-tool")!);
    // The CLI can check a copy without an installation. Keep its scratch under the owner's home.
    const scratch=createBackupWork(options.get("--data-dir")??join(homedir(),"Murage"));
    let retain=false;
    try{
      const result=await inspectEncryptedInstallationBackup(options.get("--archive")!,scratch,{extract:"roster",onProgress:input.onProgress,ageExecutable:options.get("--age-tool")!,identity:await(input.readIdentity??identityFromStdin)()});
      const recovery=result.manifest.recovery as InstallationArchiveManifest;
      return{ok:true,operation:command,sha256:result.sha256,snapshotId:result.manifest.snapshotId,...skippedSummary(recovery,recovery.skippedCount?botNames(join(result.stateDirectory,"recovery","bots.json")):{}),coverage:result.manifest.coverage,restorePolicy:result.manifest.restorePolicy,activationAvailable:false};
    }catch(error){
      const failure=error as {code?:string;helperClosed?:boolean};
      retain=failure?.code==="AGE_PROCESS_CLOSE_UNCONFIRMED"||failure?.helperClosed===false;
      throw error;
    }finally{if(!retain)try{removeBackupWork(scratch);}catch{/* swept at the next start */}}
  }
  if(command==="restore-encrypted-new"&&options.size===4&&["--data-dir","--archive","--sha256","--age-tool"].every(key=>options.has(key))){
    if(process.platform==="win32")await resolveWindowsBackupRuntime(options.get("--age-tool")!);
    return{ok:true,operation:command,...await restoreEncryptedInstallationNew(options.get("--data-dir")!,options.get("--archive")!,options.get("--sha256")!,{onProgress:input.onProgress,ageExecutable:options.get("--age-tool")!,identity:await(input.readIdentity??identityFromStdin)()})};
  }
  if (command === "backup" && options.size === 2 && options.has("--data-dir") && options.has("--output")) {
    const result = await writeInstallationArchive(options.get("--data-dir")!, options.get("--output")!);
    return { ok: true, operation: "backup", path: result.path, sha256: result.sha256, snapshotId: result.manifest.snapshotId, files: result.manifest.files.length + (result.manifest.packedFiles ?? 1) - 1, omitted: result.manifest.omitted, missing: result.manifest.missing, restorePolicy: result.manifest.restorePolicy, ...skippedSummary(result.manifest, result.bots) };
  }
  if (command === "export-damaged" && options.size === 2 && options.has("--data-dir") && options.has("--output")) {
    const result = await writeInstallationDamagedExport(options.get("--data-dir")!, options.get("--output")!);
    return { ok: true, operation: "export-damaged", path: result.path, sha256: result.sha256,
      snapshotId: result.manifest.snapshotId, files: result.manifest.files.length,
      omitted: result.manifest.omitted, missing: result.manifest.missing,
      restorePolicy: result.manifest.restorePolicy, complete: false, activationAvailable: false,
      warning: "Private preservation only: raw files may contain credentials and personal data. Do not share this archive. It is not a complete backup and cannot be restored automatically." };
  }
  if (command === "inspect" && options.size === 1 && options.has("--archive")) {
    const scratch = mkdtempSync(join(tmpdir(), "murage-backup-inspect-command-"));
    try {
      const result = await inspectInstallationArchive(options.get("--archive")!, scratch);
      return { ok: true, operation: "inspect", ...skippedSummary(result.manifest), sha256: result.sha256, snapshotId: result.manifest.snapshotId, createdAt: result.manifest.createdAt, files: result.manifest.files.length + (result.manifest.packedFiles ?? 1) - 1, database: result.manifest.database, omitted: result.manifest.omitted, missing: result.manifest.missing, restorePolicy: result.manifest.restorePolicy, activationAvailable: false };
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
  if (command === "plan-restore" && options.size === 1 && options.has("--archive")) {
    const scratch = mkdtempSync(join(tmpdir(), "murage-restore-plan-command-"));
    try {
      const result = await prepareInstallationRestore(options.get("--archive")!, scratch);
      return { ok: true, operation: "plan-restore", sha256: result.sha256, snapshotId: result.manifest.snapshotId, restorePolicy: "paused-review-required", modifications: result.modifications, quarantined: result.quarantined, omitted: result.manifest.omitted, missing: result.manifest.missing, activationAvailable: false,
        ...skippedSummary(result.manifest, result.manifest.skippedCount ? botNames(join(result.stateDirectory, "bots.json")) : {}) };
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
  if (command === "restore" && (options.size === 3 || (options.size === 4 && options.has("--target"))) && options.has("--data-dir") && options.has("--archive") && options.has("--sha256")) {
    const target = options.get("--target");
    if (target !== undefined && target !== "new" && !/^\d+:\d+$/.test(target)) throw new Error(usage);
    return { ok: true, operation: "restore", ...await restoreInstallation(options.get("--data-dir")!, options.get("--archive")!, options.get("--sha256")!,
      target === "new" ? { requireNew: true } : { originalIdentity: target }) };
  }
  if (command === "rollback" && options.size === 1 && options.has("--data-dir")) {
    // forgetsCarried comes only from the desktop's Undo worker after its carry, never from argv: run by hand, the command refuses to undo a
    // restore into a separate installation (installation-restore.ts), or a memory forgotten there would come back when the original opens.
    return { ok: true, operation: "rollback", ...rollbackInstallationRestore(options.get("--data-dir")!, input.forgetsCarried === true ? { forgetsCarried: true } : {}) };
  }
  // --to 14: the step back from 1.0.25 to 1.0.24 (14 names the release, not a memory format: 1.0.24 = rc/1024-rc14b writes format 15, as
  // 1.0.25 does, so nothing is converted; DESIGN-MEMRAW-1025 section 9): the 1.0.25 core's notes go to
  // the bots' notebooks and its file leaves. An older target while the core file is here is refused: step back to 1.0.24 first.
  // --to 15: the step back from 1.0.26 to 1.0.25 (memory format 16 -> 15, stepBackMemoryFormatTo15). --to 14 takes it first too (1.0.24 reads 15).
  // --to 16: the step back from 1.0.27 to 1.0.26, which reads the same format (stepBackTo1026).
  if (command === "memory-downgrade" && options.size === 2 && options.has("--data-dir") && options.get("--to") === "16") {
    const root = dataDirLeasePaths(options.get("--data-dir")!).canonicalDataDir, lease = acquireDataDirLeaseForProcess(root);
    try {
      refuseUnexportableStepBackNotes(root, true);
      return { ok: true, operation: "memory-step-back", ...stepBackTo1026(root) };
    } finally { lease.release(); }
  }
  if (command === "memory-downgrade" && options.size === 2 && options.has("--data-dir") && options.get("--to") === "15") {
    const root = dataDirLeasePaths(options.get("--data-dir")!).canonicalDataDir, lease = acquireDataDirLeaseForProcess(root);
    try {
      refuseUnexportableStepBackNotes(root, true);
      const format = stepBackMemoryFormatTo15(root);
      endSweptPasses(root);
      return { ok: true, operation: "memory-step-back", ...format };
    } finally { lease.release(); }
  }
  if (command === "memory-downgrade" && options.size === 2 && options.has("--data-dir") && options.get("--to") === "14") {
    const root = dataDirLeasePaths(options.get("--data-dir")!).canonicalDataDir, lease = acquireDataDirLeaseForProcess(root);
    try {
      refuseUnexportableStepBackNotes(root);
      refuseOwedStepBack(root);
      const format = stepBackMemoryFormatTo15(root);
      const core = stepBackMemcoreTo1024(root);
      endSweptPasses(root);
      return { ok: true, operation: "memory-step-back", ...core, ...format };
    } finally { lease.release(); }
  }
  if (command === "memory-downgrade" && options.has("--data-dir") && existsSync(memcoreFile(dataDirLeasePaths(options.get("--data-dir")!).canonicalDataDir)))
    throw Object.assign(new Error("MEMORY_STEP_BACK_TO_1024_FIRST"), { code: "MEMORY_STEP_BACK_TO_1024_FIRST" });
  if (command === "memory-downgrade" && options.has("--data-dir") && (options.size === 1 || options.size === 2 && MEMORY_DOWNGRADE_TARGETS.some(to => String(to) === options.get("--to")))) {
    const to = MEMORY_DOWNGRADE_TARGETS.find(target => String(target) === options.get("--to"));
    // no target used to mean 1: a step to 1.0.1's shape or older, which belongs to 1.0.2's own command. The only caller that leaves it out is a hand-run one.
    if (to === undefined) refuseStepBefore102();
    return { ok: true, operation: "memory-downgrade", ...await downgradeInstallationMemorySchema(options.get("--data-dir")!, to) };
  }
  if (command === "review" && options.size === 1 && options.has("--data-dir")) {
    return { ok: true, operation: "review", ...reviewInstallation(options.get("--data-dir")!) };
  }
  if (command === "activate" && (options.size === 2 || options.size === 3 && options.get("--acknowledge-notice") === "yes") && options.has("--data-dir") && options.has("--review-hash")) {
    return { ok: true, operation: "activate", ...activateInstallation(options.get("--data-dir")!, options.get("--review-hash")!, { acknowledgedNotice: options.get("--acknowledge-notice") === "yes" }) };
  }
  throw new Error(usage);
}
