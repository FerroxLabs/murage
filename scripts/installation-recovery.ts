import "../shared/win-hide-child-process.mjs";
import "./installation-recovery-stderr.ts";
import { SignalDowngradeError } from "../server/channels/signal/park-downgrade.ts";
import { updateRecoveryWords } from "../electron/update-recovery-copy.mjs";
import { downgradeWorkPendingMessage, stepBackReason } from "../electron/prepare-work-pending.mjs";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installationRecoveryCommand, usage } from "../server/installation-recovery-command.ts";
import { MEMORY_DOWNGRADE_GO_THROUGH_102, MEMORY_DOWNGRADE_GO_THROUGH_102_LINE, STEP_BACK_NOT_SENT, STEP_BACK_SKILL_CARD_OPEN, STEP_BACK_SKILL_CHANGE_UNCONFIRMED, STEP_BACK_SKILL_RECORD_UNSAVED } from "../server/installation-memory-downgrade.ts";
import { notebooksCleaned } from "../server/memory/kept-passes.ts";
import { setPathWalkNotice } from "../server/link-removal.ts";
import { RESTORE_OPEN_LINE } from "../server/installation-app-schema-downgrade.ts";
import { SEPARATE_RESTORE_UNDO_LINE } from "../server/installation-restore.ts";
import { DOWNGRADE_MEMORY_CHECKPOINTS, MEMORY_CHECKPOINTS_LINE } from "../server/memory/checkpoint-schema.ts";
export { installationRecoveryCommand };

function invokedAsMain(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedAsMain()) {
  // stdout carries the result and stderr the one JSON error line its callers parse: the link-removal path-walk note (no native
  // removeTree here) is left out of both. The server says it in its own log at every start.
  setPathWalkNotice(() => {});
  try {
    process.stdout.write(JSON.stringify(await installationRecoveryCommand(process.argv.slice(2))) + "\n");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "RECOVERY_COMMAND_FAILED";
    const component = error && typeof error === "object" && "component" in error && ["routines.json", "calendar-calls.json", "webhooks.json", "delegation-receipts.json"].includes(String(error.component)) ? String(error.component) : undefined;
    // an open limit card and a reviewed change still applying each name their own way out (electron/prepare-work-pending.mjs)
    const reason = error && typeof error === "object" && "reason" in error ? stepBackReason(code, error.reason) : undefined;
    const message = code === "VM_WORKSPACE_BACKUP_UNSUPPORTED"
      ? "Backup cannot include persistent VM workspaces yet. Stop the VM and preserve its workspace separately; browser profiles need credential-safe handling. No backup was created and original data is unchanged."
      : error instanceof SignalDowngradeError ? error.message
      : code === "DOWNGRADE_WORK_PENDING" ? downgradeWorkPendingMessage("en", reason)
      : code === MEMORY_DOWNGRADE_GO_THROUGH_102 ? MEMORY_DOWNGRADE_GO_THROUGH_102_LINE
      : code === "DOWNGRADE_RESTORE_OPEN" ? RESTORE_OPEN_LINE
      : code === "RESTORE_DATA_FOLDER_MISSING" ? updateRecoveryWords(Intl.DateTimeFormat().resolvedOptions().locale)["restore-missing-cli"]
      : code === "INTERRUPTED_RESTORE_REQUIRES_ROLLBACK" ? updateRecoveryWords(Intl.DateTimeFormat().resolvedOptions().locale)["restore-undo-cli"]
      : code === "SEPARATE_RESTORE_UNDO_IN_MURAGE" ? SEPARATE_RESTORE_UNDO_LINE
      : code === DOWNGRADE_MEMORY_CHECKPOINTS ? MEMORY_CHECKPOINTS_LINE
      : ["DOWNGRADE_PRESERVATION_FAILED", STEP_BACK_NOT_SENT, STEP_BACK_SKILL_CARD_OPEN, STEP_BACK_SKILL_CHANGE_UNCONFIRMED, STEP_BACK_SKILL_RECORD_UNSAVED].includes(code) && error instanceof Error ? error.message
      : reason === "notebook-unreachable" && error instanceof Error ? error.message
      : error instanceof Error && error.message === usage ? usage : "The recovery operation could not complete. Preserve the installation, retained copies and recovery receipts; an interrupted restore may require rollback.";
    const retainedDirectory = (process.platform === "win32" || code === "AGE_PROCESS_CLOSE_UNCONFIRMED") && error && typeof error === "object" && "retainedDirectory" in error && typeof error.retainedDirectory === "string" && error.retainedDirectory.length <= 8192 ? error.retainedDirectory : undefined;
    process.stderr.write(JSON.stringify({ ok: false, error: code, ...(reason ? { reason } : {}), ...(notebooksCleaned() ? { notebooksCleaned: true } : {}), ...(component ? { component } : {}), ...(retainedDirectory ? { retainedDirectory } : {}), message }) + "\n");
    process.exitCode = 1;
  }
}
