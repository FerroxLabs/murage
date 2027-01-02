import { beginRestoreOpening } from "./installation-selection.mjs";
import { randomUUID } from "node:crypto";
import { captureFailureObject } from "../shared/backup-capture-failure.mjs";

const updateActions = ["retry-backup","update-without-backup"];
const actions = new Set(["state", "choose-backup", "choose-separate-backup", "restore-separate", "capture-separate", "backup", "restore", "rollback", "retry", "diagnostics", "review-installation", "activate", "backup-encrypted", "choose-encrypted-backup", "restore-encrypted-new", "set-aside-foreign"]);
const code = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,100}$/.test(value) ? value : "RECOVERY_OPERATION_FAILED";
const controllerErrors = new Set(["BACKUP_UNAVAILABLE", "UNTRUSTED_RECOVERY_SENDER", "INVALID_RECOVERY_REQUEST", "INVALID_RECOVERY_PREVIEW", "RECOVERY_SELECTION_EXPIRED", "RECOVERY_OWNERSHIP_REQUIRED", "BACKUP_IDENTITY_INVALID", "BACKUP_IDENTITY_MUST_BE_INDEPENDENT"]);

/** The recovery page a refused start opens with. A data-folder lock still
 * held by another copy reads "Another copy of Murage may still be open", not
 * the generic "couldn't finish starting". A lease that could not be written for
 * lack of space (LOWDISK-DESIGN rev3a DESIGN 7, after the reserve was given back)
 * reads as the disk-full page. */
export function startupRecoveryReason(code, ioErrno) {
  return code === "RESTORE_DATA_FOLDER_MISSING" || code === "RESTORE_REVIEW_REQUIRED" || code === "LEASE_FOREIGN_HOST" || code === "LEASE_INVALID" ? code
    : code === "LEASE_UNREADABLE" ? "LEASE_INVALID"
    : code === "LEASE_BUSY" || code === "LEASE_CHILD_BUSY" ? "LEASE_BUSY"
    : code === "LEASE_IO" && ioErrno === "ENOSPC" ? "DISK_FULL" : "STARTUP_FAILED";
}

export function startupDisplayCode(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(value) ? value : "STARTUP_FAILED";
}

/** The startup page for a failure no other sentence names (SE08): the code to quote and where the details are, and no restore advice, because
 * a restore cannot fix a server that does not start (a missing module, an unwritable folder). Only a short code from a closed shape is printed. */
export function startupFailedSentence({ code, logPath }) {
  const shown = startupDisplayCode(code);
  return `Murage couldn't finish starting (code ${shown}). Your data is kept as it is. Choose Retry startup. If it stops the same way, the details are in ${logPath}.`;
}

/** Failure-window-only controller. Renderer input never supplies a path,
 * command or hash. The host owns dialogs, selection and process authority. */
export function createInstallationRecoveryController(host) {
  let busy = false;
  let selection = null;
  let activationReview = null;
  let result = null;
  let error = null;
  /** Which button failed, and the item in the data folder it was about, so
   * the page can word a failed backup as a backup, not a restore. */
  let errorAction = null, errorPath = null, errorObject = null;
  const authorize = event => {
    if (!host.isTrustedSender(event)) throw new Error("UNTRUSTED_RECOVERY_SENDER");
  };
  const requireEncrypted = async event => {
    authorize(event);
    if (!host.isAvailable()) throw Error("RECOVERY_OWNERSHIP_REQUIRED");
    if (host.encryptedAvailable?.() === true) return;
    try { await host.verifyEncrypted?.(); }
    catch { throw Error("BACKUP_UNAVAILABLE"); }
    authorize(event);
    if (!host.isAvailable()) throw Error("RECOVERY_OWNERSHIP_REQUIRED");
    if (host.encryptedAvailable?.() !== true) throw Error("BACKUP_UNAVAILABLE");
  };
  // The page can offer a check even before there is a verified tool.
  const canTryEncrypted = () => host.isAvailable() && (typeof host.verifyEncrypted === "function" || host.encryptedAvailable?.() === true);
  const canSeparate = () => host.canRestoreSeparate?.() === true;
  const canCapture = () => canSeparate() && host.canCaptureSeparate?.() === true;
  const canSetAside = () => host.canSetAsideForeign?.() === true;
  const allowed = () => host.updatePause?.() ? ["state", "diagnostics", ...(host.returnRevoked?.() ? [] : ["retry", ...(host.updateBackup ? updateActions : [])])] : [...actions];
  const state = () => ({ allowedActions:allowed(), busy, available: host.isAvailable(), encryptedAvailable:canTryEncrypted(), separateAvailable: canSeparate(), captureAvailable: canCapture(), setAsideAvailable: canSetAside(), retainedDataDirectory: host.retainedDestination?.() ?? null, selection: selection ? { id: selection.id, name: selection.name, encrypted:!!selection.encrypted, coverage:selection.preview.coverage, separate: !!selection.plan, destination: selection.plan?.dataDirectory, snapshotId: selection.preview.snapshotId, sha256: selection.preview.sha256, skipped: selection.preview.skipped, omittedCount: selection.preview.omittedCount, missingCount: selection.preview.missingCount } : null, review: activationReview ? { id: activationReview.id, snapshotId: activationReview.report.snapshotId, files: activationReview.report.files, bytes: activationReview.report.bytes, ...(activationReview.report.notice ? { notice: activationReview.report.notice } : {}) } : null, result, error, errorAction: error ? errorAction : null, errorPath: error ? errorPath : null, errorObject: error ? errorObject : null, activationAvailable: !!activationReview });

  // A backup made here takes the Backups page's green sign away before it starts, and so does one that is refused.
  const backupActions = new Set(["backup", "backup-encrypted"]);
  const runBackup = async (operation, parameters) => { await host.noteBackup?.(); return host.run(operation, parameters); };
  const controller = {
    async handle(event, input) {
      const answer = await controller.act(event, input);
      if (answer.error && backupActions.has(input.action)) await host.noteBackup?.();
      return answer;
    },
    async act(event, input) {
      authorize(event);
      if (!input || typeof input !== "object" || Array.isArray(input) || (!actions.has(input.action) && !updateActions.includes(input.action)) || Object.keys(input).some(key => key !== "action" && !(["restore", "restore-separate", "restore-encrypted-new"].includes(input.action) && key === "selectionId") && !(input.action === "activate" && key === "reviewId"))) throw new Error("INVALID_RECOVERY_REQUEST");
      if (!allowed().includes(input.action)) return {...state(),error:"BACKUP_UPGRADE_ACTION_UNAVAILABLE"};
      if (input.action === "state") return state();
      if (busy) return { ...state(), error: "RECOVERY_BUSY" };
      if (input.action === "capture-separate" ? !canCapture() : input.action === "set-aside-foreign" ? !canSetAside() : ["choose-separate-backup", "restore-separate"].includes(input.action) ? !canSeparate() : !host.isAvailable() && !["diagnostics", "retry"].includes(input.action)) return { ...state(), error: "RECOVERY_OWNERSHIP_REQUIRED" };
      let finishOpening;
      busy = true; error = null; result = null; errorAction = input.action; errorPath = null; errorObject = null;
      if (input.action !== "activate") activationReview = null;
      try {
        if(updateActions.includes(input.action)){
          const proceed=input.action==="update-without-backup";
          if(!proceed||await host.confirmUpdate()===true){
            authorize(event);
            if(!host.isAvailable()||!allowed().includes(input.action))throw Error("RECOVERY_OWNERSHIP_REQUIRED");
            await host.updateBackup(proceed);
          }
        }else if(input.action === "backup-encrypted"){
          await requireEncrypted(event);
          const destination=await host.chooseEncryptedDestination(event);authorize(event);
          if(destination){
            const key=await host.chooseRecoveryIdentity(event);authorize(event);
            if(key){
              if(!key.recipient)throw Object.assign(new Error("BACKUP_IDENTITY_HEADER_REQUIRED"),{code:"BACKUP_IDENTITY_HEADER_REQUIRED"});
              if(await host.confirm(event,"backup-encrypted","",destination)){
                await requireEncrypted(event);
                result=await runBackup("backup-encrypted",{output:destination,recipient:key.recipient,readIdentity:key.readIdentity});
              }
            }
          }
        }else if(input.action === "choose-encrypted-backup"){
          await requireEncrypted(event);
          selection=null;const chosen=await host.chooseEncryptedBackup(event);authorize(event);
          if(chosen){const key=await host.chooseRecoveryIdentity(event);authorize(event);if(key){
            await requireEncrypted(event);
            const preview=await host.run("inspect-encrypted",{archive:chosen.path,readIdentity:key.readIdentity});
            await requireEncrypted(event);
            if(preview.operation!=="inspect-encrypted"||preview.activationAvailable!==false||!/^[a-f0-9]{64}$/.test(preview.sha256))throw new Error("INVALID_RECOVERY_PREVIEW");
            selection={id:randomUUID(),name:chosen.name,path:chosen.path,preview,plan:host.planSeparate(),encrypted:true,readIdentity:key.readIdentity};
          }}
        }else if(input.action === "restore-encrypted-new"){
          if(!selection?.encrypted||input.selectionId!==selection.id)throw new Error("RECOVERY_SELECTION_EXPIRED");
          const chosen=selection;
          await requireEncrypted(event);
          if(await host.confirm(event,"restore-encrypted-new",chosen.name,chosen.plan.dataDirectory)){
            await requireEncrypted(event);
            finishOpening = beginRestoreOpening(host);
            selection=null;result=await host.runEncryptedSeparate({archive:chosen.path,sha256:chosen.preview.sha256,readIdentity:chosen.readIdentity},chosen.plan);
            if(result?.status!=="restored-review-required"||result.activationAvailable!==false)throw new Error("INVALID_RECOVERY_PREVIEW");
            await host.relaunchAfterRestore();
          }
        }else if (input.action === "capture-separate") {
          selection = null;
          result = await host.runCaptureSeparate(async preview => {
            authorize(event);
            if (!canCapture()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            const approved = await host.confirm(event, "capture-separate", "", preview.destination, preview.installation);
            authorize(event);
            return approved && canCapture();
          });
          authorize(event);
          if (result?.status !== "restored-review-required" || result.activationAvailable !== false) throw new Error("INVALID_RECOVERY_PREVIEW");
          await host.relaunchAfterRestore();
        } else if (input.action === "review-installation") {
          const report = await host.run("review", {});
          authorize(event);
          if (report.operation !== "review" || report.activationAvailable !== true || !/^[a-f0-9]{64}$/.test(report.reviewHash)) throw new Error("INVALID_RECOVERY_PREVIEW");
          activationReview = { id: randomUUID(), report };
          selection = null;
        } else if (input.action === "activate") {
          if (!activationReview || input.reviewId !== activationReview.id) throw new Error("RECOVERY_SELECTION_EXPIRED");
          const chosen = activationReview;
          if (await host.confirm(event, "activate", "", undefined, undefined, chosen.report.notice)) {
            authorize(event);
            if (!host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            activationReview = null;
            result = await host.run("activate", { reviewHash: chosen.report.reviewHash, ...(chosen.report.notice ? { acknowledgedNotice: true } : {}) });
            if (result.status !== "reviewed-engines-disabled") throw new Error("INVALID_RECOVERY_PREVIEW");
            await host.relaunchAfterRestore();
          }
        } else if (["choose-backup", "choose-separate-backup"].includes(input.action)) {
          const separate = input.action === "choose-separate-backup";
          selection = null;
          const chosen = await host.chooseBackup(event);
          authorize(event);
          if (chosen) {
            if (separate ? !canSeparate() : !host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            const preview = await host.run("plan-restore", { archive: chosen.path });
            authorize(event);
            if (!preview.ok || preview.operation !== "plan-restore" || !/^[a-f0-9]{64}$/.test(preview.sha256) || typeof preview.snapshotId !== "string" || preview.activationAvailable !== false) throw new Error("INVALID_RECOVERY_PREVIEW");
            if (separate ? !canSeparate() : !host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            selection = { id: randomUUID(), path: chosen.path, name: chosen.name, preview, ...(separate ? { plan: host.planSeparate() } : {}) };
          }
        } else if (input.action === "backup") {
          const destination = await host.chooseDestination(event);
          authorize(event);
          if (destination) {
            if (!host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            result = await runBackup("backup", { output: destination });
          }
        } else if (["restore", "restore-separate"].includes(input.action)) {
          const separate = input.action === "restore-separate";
          if (!selection || selection.encrypted || input.selectionId !== selection.id || !!selection.plan !== separate) throw new Error("RECOVERY_SELECTION_EXPIRED");
          const chosen = selection;
          const confirmation = !separate && chosen.preview.originalIdentity === "new" ? "setup" : input.action;
          if (await host.confirm(event, confirmation, chosen.name, chosen.plan?.dataDirectory)) {
            authorize(event);
            if (separate ? !canSeparate() : !host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            selection = null;
            finishOpening = beginRestoreOpening(host);
            result = separate ? await host.runSeparate({ archive: chosen.path, sha256: chosen.preview.sha256 }, chosen.plan)
              : await host.run("restore", { archive: chosen.path, sha256: chosen.preview.sha256, originalIdentity: chosen.preview.originalIdentity });
            if (separate) { authorize(event); await host.relaunchAfterRestore(); }
          }
        } else if (input.action === "rollback") {
          if (await host.confirm(event, "rollback")) {
            authorize(event);
            if (!host.isAvailable()) throw new Error("RECOVERY_OWNERSHIP_REQUIRED");
            selection = null;
            result = await host.run("rollback", {});
          }
        } else if (input.action === "set-aside-foreign") {
          // The button names the owner's answer ("This is my computer,
          // continue"); the host re-checks every lock record before renaming.
          await host.setAsideForeign();
        } else if (input.action === "retry") {
          await host.retry();
        } else if (input.action === "diagnostics") {
          await host.openDiagnostics();
        }
      } catch (failure) {
        error = failure?.code ? code(failure.code) : controllerErrors.has(failure?.message) ? failure.message : "RECOVERY_OPERATION_FAILED";
        errorPath = typeof failure?.path === "string" && failure.path.length <= 1024 && !/[\x00-\x1f\x7f]/.test(failure.path) ? failure.path : null;
        errorObject = captureFailureObject(error, failure?.object) ?? null;
      } finally {
        if (error !== "INVALID_RECOVERY_RESULT" && error !== "RECOVERY_WORKER_TIMEOUT") finishOpening?.();
        busy = false;
      }
      return state();
    },
  };
  return { handle: controller.handle };
}
