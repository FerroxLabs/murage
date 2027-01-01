/** Why a scheduled backup stopped, in words a person can act on.
 *
 * A backup runs with the workspace closed. It carries a finite stage and code,
 * and can also name an item inside the data folder or a database object.
 *
 * Shared because the same sentence has to appear in three places that cannot
 * import each other: the desktop main process (the Backup mode page), the
 * recovery window's renderer, and the workspace's Backups page.
 *
 * 0.1.60 (audit A-01): when a refusal is about one item in the data folder,
 * the sentence also names that item, as a path inside the data folder
 * (captureFailurePath). The person can't fix a file they can't find. Nothing
 * outside the data folder is ever named. */

/** The step the backup was on. Anything else reads as "unknown". */
export const BACKUP_CAPTURE_STAGES = Object.freeze([
  "precondition", "references", "claim", "capture", "artifact-readback", "receipt-commit", "return",
]);

/** Every refusal the backup path is allowed to name. A code outside this set
 * is reported as UNKNOWN_CAPTURE_FAILURE rather than passed through, because
 * an engine's own error text is not ours to publish. */
export const BACKUP_CAPTURE_CODES = Object.freeze([
  // handoff and references
  "BACKUP_HANDOFF_REJECTED", "BACKUP_UNAVAILABLE", "BACKUP_TOOL_UNCHECKED", "BACKUP_WORKSPACE_CLOSING", "BACKUP_REFERENCE_CHANGED", "BACKUP_FOLDER_MISSING", "BACKUP_RECOVERY_KEY_MISSING",
  "BACKUP_BINDINGS_INVALID", "BACKUP_BINDINGS_UNAVAILABLE", "BACKUP_RECEIPT_MISMATCH",
  // the recovery worker
  "RECOVERY_WORKER_TIMEOUT", "INVALID_RECOVERY_INPUT", "INVALID_RECOVERY_RESULT", "RECOVERY_INPUT_TIMEOUT",
  "RECOVERY_OPERATION_FAILED", "RECOVERY_OWNERSHIP_REQUIRED", "INVALID_BACKUP_BUDGET",
  // budgets
  "BACKUP_LIMIT_EXCEEDED", "BACKUP_MANIFEST_TOO_LARGE", "ARCHIVE_LIMIT_EXCEEDED", "INVALID_BACKUP_LIMITS", "INVALID_ARCHIVE_LIMITS", "SNAPSHOT_LIMIT_EXCEEDED", "BACKUP_WINDOWS_SIZE_LIMIT",
  // encryption
  "SNAPSHOT_CANCELLED", "AGE_TOOL_TIMEOUT", "AGE_PROCESS_FAILED", "AGE_PROCESS_CLOSE_UNCONFIRMED", "AGE_TOOL_UNVERIFIED",
  "ENCRYPTED_BACKUP_FAILED", "BACKUP_DISK_FULL", "BACKUP_FOLDER_NOT_WRITABLE", "BACKUP_FILE_IN_USE", "BACKUP_FOLDER_UNUSABLE", "BACKUP_FOLDER_TOO_LONG", "BACKUP_STARTED_AS_ADMINISTRATOR",
  // what was captured
  "FIDELITY_READBACK_MISMATCH", "FIDELITY_RECOVERY_MISMATCH", "INVALID_FIDELITY_MANIFEST", "ARCHIVE_CHANGED", "UNSAFE_ARCHIVE_FILE",
  // the snapshot's own refusals (server/installation-fidelity-snapshot.ts).
  // These were missing, so the single most common real cause — a file in the
  // data folder that Murage does not recognise — reached the user as
  // "UNKNOWN_CAPTURE_FAILURE" and told them nothing.
  "BACKUP_UNCLASSIFIED_COMPONENT", "BACKUP_REQUIRED_COMPONENT_MISSING", "BACKUP_SELECTED_COMPONENT_UNAVAILABLE",
  "NONPORTABLE_SNAPSHOT_PATH", "SOURCE_CHANGED", "UNSAFE_ARCHIVE_PATH", "UNSAFE_SNAPSHOT_ENTRY", "VM_WORKSPACE_BACKUP_UNSUPPORTED",
  // Murage's own records refused while they were copied (audit A-04: these
  // reached the page as "Murage couldn't say why").
  "INVALID_INSTALLATION_RECORDS", "INVALID_CONFIG_COMPONENT", "INVALID_JSON_COMPONENT", "INVALID_ROSTER_COMPONENT",
  "INVALID_WEBHOOK_COMPONENT", "JSON_COMPONENT_TOO_LARGE", "STATE_SNAPSHOT_FAILED", "INSTALLATION_MISSING", "INVALID_SNAPSHOT_LIMITS",
  // the conversation database's consistent copy
  "DATABASE_SNAPSHOT_FAILED", "DATABASE_INTEGRITY_FAILED", "DATABASE_SCHEMA_UNSUPPORTED", "DATABASE_UNREADABLE",
  "UNSAFE_DATABASE_FILE", "UNSUPPORTED_DATABASE_SIZE", "INVALID_MESSAGE_IDENTITY", "INVALID_MESSAGE_JSON", "INVALID_ACTIVE_BRANCH",
  // the conversation check's own refusals (server/installation-transcript-graph.ts), which reached
  // the page as "Murage couldn't say why" (1.0.7)
  "INVALID_MESSAGE_PARENT", "CYCLIC_MESSAGE_BRANCH", "INVALID_RESTORE_MESSAGE", "RESTORE_TRANSCRIPT_LIMIT",
  // reading the finished file back
  "ARCHIVE_WRITE_FAILED", "INVALID_ARCHIVE_MANIFEST", "ARCHIVE_HASH_MISMATCH", "ARCHIVE_SIZE_MISMATCH", "ARCHIVE_ENTRY_COUNT_MISMATCH",
  "MISSING_ARCHIVE_ENTRY", "UNDECLARED_ARCHIVE_ENTRY", "UNSAFE_ARCHIVE_ENTRY", "MANIFEST_MUST_BE_FIRST", "ARCHIVE_INSPECTION_FAILED",
  "INVALID_DATABASE_MANIFEST", "SNAPSHOT_EPOCH_CLOSED",
  // the encryption tool on this computer
  "AGE_TOOL_PLATFORM_UNQUALIFIED", "INVALID_AGE_PROCESS_LIMITS", "AGE_NATIVE_IDENTITY_REQUIRED", "AGE_NATIVE_RECIPIENT_REQUIRED",
  // the destination
  "INVALID_DESTINATION", "DESTINATION_EXISTS", "DESTINATION_INSIDE_INSTALLATION",
]);

const STAGES = new Set(BACKUP_CAPTURE_STAGES);
const CODES = new Set(BACKUP_CAPTURE_CODES);

/** Why backups can't run from this window right now, and what to do. Said
 * on the Backups page, in the Inbox and in one notification, so daily
 * backups never just stop (0.1.60 Windows final D1). */
export const BACKUP_UNAVAILABLE_SENTENCES = Object.freeze({
  tool: "Backups can't run right now because Murage couldn't check its backup tool. Murage keeps checking by itself. If this is still here in a few minutes, quit Murage and open it again, then back up. If it comes back after that, reinstall Murage.",
  closing: "Backups can't run from this window because Murage started closing for a backup and couldn't finish. Quit Murage and open it again, then back up. Your data is preserved.",
});
/** The code the Inbox gets for an unavailable reason, or null. */
export function backupUnavailableCode(reason) {
  return reason === "tool" ? "BACKUP_TOOL_UNCHECKED" : reason === "closing" ? "BACKUP_WORKSPACE_CLOSING" : null;
}
/** Codes that say backups can't run now, rather than how one backup ended. */
export const BACKUP_UNAVAILABLE_CODES = Object.freeze(["BACKUP_TOOL_UNCHECKED", "BACKUP_WORKSPACE_CLOSING"]);

const STAGE_WORDS = {
  precondition: "before it started",
  references: "while checking your backup folder and recovery key",
  claim: "while starting the backup",
  capture: "while copying your workspace",
  "artifact-readback": "while checking the file it had just written",
  "receipt-commit": "while recording the finished backup",
  return: "while reopening Murage",
};

const REASONS = {
  BACKUP_UNCLASSIFIED_COMPONENT:
    "There is something in Murage's data folder that Murage doesn't recognise, so it couldn't promise the backup held everything. Move anything you put in that folder somewhere else, then back up again.",
  BACKUP_REQUIRED_COMPONENT_MISSING:
    "Part of your workspace was missing, so the backup would not have been complete. Open Murage normally once, then back up again.",
  BACKUP_SELECTED_COMPONENT_UNAVAILABLE:
    "Murage keeps its own files in part of its data folder, and there is a shortcut there instead of a file, so the backup couldn't copy it. Move the shortcut out of Murage's data folder, then back up again.",
  SOURCE_CHANGED:
    "Your workspace changed while the backup was being taken, so the copy wouldn't have matched. Try again once nothing else is running.",
  NONPORTABLE_SNAPSHOT_PATH:
    "One of Murage's own files has a name a backup can't hold. Move it out of Murage's data folder, then back up again.",
  UNSAFE_ARCHIVE_PATH:
    "One of Murage's own files has a name a backup can't hold. Move it out of Murage's data folder, then back up again.",
  UNSAFE_SNAPSHOT_ENTRY:
    "Something where Murage keeps its own files isn't a plain file, so the backup couldn't copy it. Move it out of Murage's data folder, then back up again.",
  UNSAFE_ARCHIVE_FILE:
    "Murage couldn't check the backup file it had just written, so it won't call it a backup. Check that nothing else writes to your backup folder, then try again.",
  VM_WORKSPACE_BACKUP_UNSUPPORTED:
    "A bot's virtual-machine workspace can't be included in this backup. Turn that computer off for the bot, then back up again.",
  // Only the size can pass its limit now: items past the file limit in a
  // folder of owner work are left out and listed, never a failure.
  BACKUP_LIMIT_EXCEEDED:
    "Your workspace is bigger than the size limit set for backups. Raise the size limit under Backups, Advanced, or clear out large files, then try again.",
  BACKUP_MANIFEST_TOO_LARGE:
    "The backup contents list is too long, so no backup was made. Shorten long file and folder names or move some files out of your bots' folders, then try again.",
  ARCHIVE_LIMIT_EXCEEDED:
    "Your workspace is bigger than the size limit set for backups. Raise the size limit under Backups, Advanced, or clear out large files, then try again.",
  SNAPSHOT_LIMIT_EXCEEDED:
    "Your workspace is bigger than the size limit set for backups. Raise the size limit under Backups, Advanced, or clear out large files, then try again.",
  BACKUP_WINDOWS_SIZE_LIMIT:
    "On Windows one backup can hold up to 20 GB, and your workspace is bigger than that. Move large files out of your bots' folders, then back up again.",
  INVALID_INSTALLATION_RECORDS:
    "One of Murage's own records couldn't be read the way a backup needs, so the backup wasn't made. Open Murage normally once so it tidies the record, then back up again. If it happens again, open the diagnostics folder from Backups.",
  INVALID_CONFIG_COMPONENT:
    "Murage's settings file couldn't be read the way a backup needs, so the backup wasn't made. Open Murage normally once, then back up again. If it happens again, open the diagnostics folder from Backups.",
  INVALID_JSON_COMPONENT:
    "One of Murage's own records is damaged, so the backup wasn't made. Open Murage normally once, then back up again. If it happens again, open the diagnostics folder from Backups.",
  INVALID_ROSTER_COMPONENT:
    "Murage's list of bots couldn't be read the way a backup needs, so the backup wasn't made. Open Murage normally once, then back up again. If it happens again, open the diagnostics folder from Backups.",
  INVALID_WEBHOOK_COMPONENT:
    "Murage's list of webhooks couldn't be read the way a backup needs, so the backup wasn't made. Open Murage normally once, then back up again. If it happens again, open the diagnostics folder from Backups.",
  JSON_COMPONENT_TOO_LARGE:
    "One of Murage's own records has grown too large to back up. Open the diagnostics folder from Backups and send the newest log to support.",
  STATE_SNAPSHOT_FAILED:
    "Murage couldn't copy part of your workspace. Close anything else that might be using Murage's data folder, then back up again.",
  INSTALLATION_MISSING:
    "Murage couldn't find its data folder when the backup started. Open Murage normally once, then back up again.",
  INVALID_SNAPSHOT_LIMITS:
    "The size or time limit set for backups isn't usable. Check both in Backups, then try again.",
  DATABASE_SNAPSHOT_FAILED:
    "Murage couldn't make a consistent copy of your conversations, so no backup was made. Back up again. If it stops here again, part of that data may be damaged: save a diagnostics file in Settings, About and updates, and send it to support.",
  DATABASE_INTEGRITY_FAILED:
    "Murage's conversation database failed its own check, so it wasn't copied into a backup. Open the diagnostics folder from Backups and contact support; your data was not changed.",
  DATABASE_SCHEMA_UNSUPPORTED:
    "Murage's conversation database is from a different version of Murage. Open this version of Murage normally once, then back up again.",
  DATABASE_UNREADABLE:
    "Murage couldn't read its conversation database. Close anything else that might be using Murage's data folder, then back up again.",
  UNSAFE_DATABASE_FILE:
    "Murage's conversation database isn't a plain file, so it wasn't copied. Open the diagnostics folder from Backups and contact support.",
  UNSUPPORTED_DATABASE_SIZE:
    "Murage's conversation database is too large to back up. Open the diagnostics folder from Backups and contact support.",
  INVALID_MESSAGE_IDENTITY:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  INVALID_MESSAGE_JSON:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  INVALID_ACTIVE_BRANCH:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  INVALID_MESSAGE_PARENT:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  CYCLIC_MESSAGE_BRANCH:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  INVALID_RESTORE_MESSAGE:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  RESTORE_TRANSCRIPT_LIMIT:
    "A conversation in Murage's database couldn't be read the way a backup needs, so the backup wasn't made. Open the diagnostics folder from Backups and contact support.",
  ARCHIVE_WRITE_FAILED:
    "Murage couldn't finish writing the backup file. Nothing in your workspace was changed. Back up again, and if it happens again, open the diagnostics folder from Backups.",
  INVALID_ARCHIVE_MANIFEST:
    "The backup's own contents list couldn't be read back, so the backup wasn't accepted. Try again.",
  ARCHIVE_HASH_MISMATCH:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  ARCHIVE_SIZE_MISMATCH:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  ARCHIVE_ENTRY_COUNT_MISMATCH:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  MISSING_ARCHIVE_ENTRY:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  UNDECLARED_ARCHIVE_ENTRY:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  UNSAFE_ARCHIVE_ENTRY:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  MANIFEST_MUST_BE_FIRST:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  ARCHIVE_INSPECTION_FAILED:
    "Murage couldn't read the finished backup back to check it, so it won't call it a backup. Check that nothing else writes to your backup folder, then try again.",
  INVALID_DATABASE_MANIFEST:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  SNAPSHOT_EPOCH_CLOSED:
    "Murage was still finishing something else when the backup started. Try again in a moment.",
  AGE_TOOL_PLATFORM_UNQUALIFIED:
    "Murage's backup encryption tool isn't available for this kind of computer. Reinstalling Murage usually fixes this.",
  INVALID_AGE_PROCESS_LIMITS:
    "The size or time limit set for backups isn't usable. Check both in Backups, then try again.",
  AGE_NATIVE_IDENTITY_REQUIRED:
    "That file isn't a Murage recovery key. Choose your backup folder and key again in Backups.",
  AGE_NATIVE_RECIPIENT_REQUIRED:
    "That file isn't a Murage recovery key. Choose your backup folder and key again in Backups.",
  SNAPSHOT_CANCELLED:
    "The backup ran out of the time it was given. Raise the time limit in Backups, or try again when the computer is less busy.",
  AGE_TOOL_TIMEOUT:
    "The tool that encrypts your backup didn't finish in time. Try again when the computer is less busy.",
  AGE_PROCESS_FAILED:
    "The tool that encrypts your backup couldn't finish. Check that your recovery key file is still where you chose it, then try again.",
  AGE_PROCESS_CLOSE_UNCONFIRMED:
    "The tool that encrypts your backup didn't confirm it had stopped. Nothing was changed; check the diagnostics folder before trying again.",
  AGE_TOOL_UNVERIFIED:
    "Murage couldn't verify its own backup encryption tool, so it refused to use it. Reinstalling Murage usually fixes this.",
  // The catch-all for a plain file error while writing the backup. It never
  // involves the recovery key, which is only read afterwards to check the file.
  ENCRYPTED_BACKUP_FAILED:
    "Murage couldn't finish writing the backup file. Nothing in your workspace was changed. Back up again, and if it happens again, open the diagnostics folder from Backups.",
  BACKUP_DISK_FULL:
    "There isn't enough free space to finish this backup. Free up space on this computer's drive and on the drive that holds your backup folder, then back up again.",
  BACKUP_FOLDER_NOT_WRITABLE:
    "Murage can't write a file the backup needs. Choose a backup folder you can write to, or fix the permissions on that folder and on the folder that holds Murage's data.",
  BACKUP_FOLDER_TOO_LONG:
    "The full name of your backup folder is too long for Windows to create its working folder there. Choose a folder with a shorter path, closer to the top of the drive, then try again.",
  BACKUP_FOLDER_UNUSABLE:
    "Murage couldn't make its private working folder inside your backup folder. Choose a folder on this computer's own drive that you can create files in (not a network, removable or linked folder), then back up again.",
  // [COPY] src/locales/en.json carries the same line as backup.stopped.administrator; windows-backup-administrator.test.ts keeps them equal.
  BACKUP_STARTED_AS_ADMINISTRATOR:
    "Murage is running as administrator, and backups only run when it is opened normally, so quit Murage and open it again without Run as administrator, then try again.",
  BACKUP_FILE_IN_USE:
    "Another program was holding a file the backup needed, often antivirus or a sync app. Wait a few minutes, then back up again.",
  BACKUP_FOLDER_MISSING: backupFolderMissingReason(),
  BACKUP_RECOVERY_KEY_MISSING:
    "Murage couldn't find your recovery key file. Put it back where it was, or turn off daily backups and choose your key again. Then back up again.",
  BACKUP_REFERENCE_CHANGED:
    "Your backup folder, your recovery key file or Murage's data folder is not what it was when backups were set up. Murage can't tell which. In Backups, clear the stopped backup, turn daily backups off, then choose Use a key I already have and pick the same folder and key.",
  BACKUP_BINDINGS_INVALID:
    "Murage's record of your backup folder and key can no longer be read. Choose the folder and key again in Backups.",
  BACKUP_BINDINGS_UNAVAILABLE:
    "Murage couldn't open the private store holding your backup folder and key. Sign in to this computer normally, then try again.",
  BACKUP_RECEIPT_MISMATCH:
    "Murage couldn't confirm the backup file it had just written, so it won't call it a backup. Check that nothing else writes to your backup folder, then try again.",
  FIDELITY_READBACK_MISMATCH:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  FIDELITY_RECOVERY_MISMATCH:
    "Murage read the finished backup back and it didn't match what it had written. Check that nothing else writes to your backup folder, then try again.",
  INVALID_FIDELITY_MANIFEST:
    "The backup's own contents list couldn't be read back, so the backup wasn't accepted. Try again.",
  ARCHIVE_CHANGED:
    "The backup file changed while Murage was checking it. Check that nothing else writes to your backup folder, then try again.",
  INVALID_DESTINATION:
    "Your backup folder can't be used. Choose a different folder in Backups.",
  DESTINATION_EXISTS:
    "A file of that name is already in your backup folder. Murage never overwrites a backup; try again.",
  DESTINATION_INSIDE_INSTALLATION:
    "Your backup folder is inside Murage's own data folder. Choose a folder somewhere else in Backups.",
  RECOVERY_WORKER_TIMEOUT:
    "The part of Murage that takes the backup didn't finish in time. Try again when the computer is less busy.",
  RECOVERY_INPUT_TIMEOUT:
    "The part of Murage that takes the backup didn't start in time. Try again when the computer is less busy.",
  RECOVERY_OPERATION_FAILED:
    "The part of Murage that takes the backup stopped without finishing. Your workspace was not changed; try again.",
  RECOVERY_OWNERSHIP_REQUIRED:
    "Another copy of Murage may still be using this workspace. Close it, then try again.",
  INVALID_RECOVERY_INPUT:
    "Murage couldn't hand the backup its settings. Choose your backup folder and key again in Backups.",
  INVALID_RECOVERY_RESULT:
    "The backup didn't report a result Murage could trust, so it wasn't accepted. Try again.",
  INVALID_BACKUP_BUDGET:
    "The size or time limit set for backups isn't usable. Check both in Backups, then try again.",
  INVALID_BACKUP_LIMITS:
    "The size or time limit set for backups isn't usable. Check both in Backups, then try again.",
  INVALID_ARCHIVE_LIMITS:
    "The size or time limit set for backups isn't usable. Check both in Backups, then try again.",
  BACKUP_HANDOFF_REJECTED:
    "The backup request had already expired or been replaced by the time Murage reopened for it. Start the backup again.",
  BACKUP_UNAVAILABLE:
    "Backups aren't available in this copy of Murage. Reinstalling Murage usually fixes this.",
  BACKUP_TOOL_UNCHECKED: BACKUP_UNAVAILABLE_SENTENCES.tool,
  BACKUP_WORKSPACE_CLOSING: BACKUP_UNAVAILABLE_SENTENCES.closing,
  UNKNOWN_CAPTURE_FAILURE:
    "Murage couldn't say why. Nothing in your workspace was changed. Open the diagnostics folder from Backups if it happens again.",
};

/** A path INSIDE Murage's data folder a refusal is about, or undefined.
 * Relative, "/"-separated, no "..", no control characters, bounded. Anything
 * else (an absolute path, a drive letter, a home folder) is dropped. */
export function captureFailurePath(value) {
  if (typeof value !== "string") return undefined;
  const path = value.replaceAll("\\", "/");
  if (!path || path.length > 1024 || /[\x00-\x1f\x7f]/.test(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.startsWith("~")) return undefined;
  if (path.split("/").some(part => !part || part === "." || part === "..")) return undefined;
  return path;
}

/** A path shown in a list of skipped items: display text only, never used to
 * reach a file. Kept as written (a backslash stays a backslash), control
 * characters shown as "?", bounded. Never refuses: an odd name must not turn
 * a good backup into a failure (Kimi audit #1). */
export function skippedDisplayPath(value) {
  if (typeof value !== "string" || !value) return undefined;
  const text = value.replace(/[\x00-\x1f\x7f]/g, "?");
  return text.length > 1024 ? text.slice(0, 1023) + "…" : text;
}

/** Only the kind and plain identifier from a schema refusal can reach an owner-facing notice. */
export function captureFailureObject(code, value) {
  if (code !== "DATABASE_SCHEMA_UNSUPPORTED" || !value || !["table", "index", "trigger", "view", "virtual", "schema"].includes(value.type)) return undefined;
  return typeof value.name === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(value.name) ? { type: value.type, name: value.name } : undefined;
}

/** Normalize whatever the failure path produced into the two closed sets,
 * plus the item inside the data folder when the refusal names one. */
export function normalizeCaptureFailure(input) {
  if (!input || typeof input !== "object") return null;
  const code = typeof input.code === "string" && (CODES.has(input.code) || input.code === "UNKNOWN_CAPTURE_FAILURE")
    ? input.code : "UNKNOWN_CAPTURE_FAILURE";
  const stage = typeof input.stage === "string" && STAGES.has(input.stage) ? input.stage : "unknown";
  const path = captureFailurePath(input.path);
  const object = captureFailureObject(code, input.object);
  return { stage, code, ...(path ? { path } : {}), ...(object ? { object } : {}) };
}

/** BACKUP-SILENT-STOP (1.0.13): a job can stop for review with no failure note,
 * because a crash writes nothing and a note can be lost between two commits.
 * Its finite job error still says enough to name the reason and the next step,
 * so every stopped job has words. Read only: nothing here is stored. */
const REVIEW_FAILURES = new Map([
  ["interrupted", { stage: "unknown", code: "RECOVERY_OPERATION_FAILED" }],
  ["capture-unconfirmed", { stage: "unknown", code: "RECOVERY_OPERATION_FAILED" }],
  ["idle-release-unconfirmed", { stage: "unknown", code: "RECOVERY_OPERATION_FAILED" }],
  ["cancelled", { stage: "unknown", code: "RECOVERY_OPERATION_FAILED" }],
  ["duration-exceeded", { stage: "capture", code: "RECOVERY_WORKER_TIMEOUT" }],
  ["receipt-mismatch", { stage: "artifact-readback", code: "BACKUP_RECEIPT_MISMATCH" }],
  ["references-unavailable", { stage: "references", code: "BACKUP_REFERENCE_CHANGED" }],
]);
export function reviewCaptureFailure(error) {
  return { ...(REVIEW_FAILURES.get(error) ?? { stage: "unknown", code: "UNKNOWN_CAPTURE_FAILURE" }) };
}

/** [COPY] WIN-BACKUP-RT-1018: what a person sees -> its locale key in src/locales/<locale>.json, which is
 * authoritative. Only these are translated in this round; every other backup sentence stays English until it has
 * translations. capture: whole-sentence capture codes. wait: each cause backupWaitSentence says ({size} only in space
 * and data). backup-wait-copy.test.ts and windows-backup-administrator.test.ts keep each key equal to the English
 * table here; electron/update-recovery-copy.mjs mirrors the capture keys for the Electron main process, checked. */
export const BACKUP_SENTENCE_KEYS = Object.freeze({
  capture: Object.freeze({ BACKUP_STARTED_AS_ADMINISTRATOR: "backup.stopped.administrator" }),
  wait: Object.freeze({
    space: "backup.waiting.space", data: "backup.waiting.data", dataUnknown: "backup.waiting.dataUnknown",
    recovery: "backup.waiting.recovery", spaceUnknown: "backup.waiting.spaceUnknown", drive: "backup.waiting.drive", busy: "backup.waiting.busy",
    interrupted: "backup.waiting.interrupted",
  }),
});
/** Capture codes whose sentence names the cause and the fix by itself: every surface shows exactly that sentence,
 * with no stage ("The last backup stopped ..."), no item and no Inbox step after it. */
export const BACKUP_WHOLE_SENTENCE_CODES = Object.freeze([...BACKUP_UNAVAILABLE_CODES, "BACKUP_STARTED_AS_ADMINISTRATOR"]);
/** The locale key of a translated whole-sentence capture code, or null. */
export function backupSentenceKey(code) {
  return typeof code === "string" && Object.hasOwn(BACKUP_SENTENCE_KEYS.capture, code) ? BACKUP_SENTENCE_KEYS.capture[code] : null;
}
/** The Inbox row for a stopped backup ({sentence, code} from /api/backup-failure-notice): a translated code says its
 * locale sentence, any other code the English sentence the server stored. */
export function backupNoticeSentence(notice, translate) {
  const key = backupSentenceKey(notice?.code);
  return key && typeof translate === "function" ? translate(key) : typeof notice?.sentence === "string" ? notice.sentence : "";
}

/** One or two sentences naming the step and the reason, and the item in the
 * data folder when there is one. With `translate(key, params)`, a code in
 * BACKUP_SENTENCE_KEYS says its locale sentence instead. */
export function captureFailureSentence(input, { folderName, translate } = {}) {
  const failure = normalizeCaptureFailure(input);
  if (!failure) return "";
  const key = backupSentenceKey(failure.code);
  if (key && typeof translate === "function") return translate(key);
  if (BACKUP_WHOLE_SENTENCE_CODES.includes(failure.code)) return REASONS[failure.code];
  const where = STAGE_WORDS[failure.stage];
  const item = failure.path ? ` The item is ${failure.path} in Murage's data folder.` : "";
  const reason = failure.object
    ? `Murage couldn't back up the ${failure.object.type} ${failure.object.name} in your conversation database. Open the diagnostics folder from Backups and contact support.`
    : failure.code === "BACKUP_FOLDER_MISSING" ? backupFolderMissingReason(folderName) : REASONS[failure.code] ?? REASONS.UNKNOWN_CAPTURE_FAILURE;
  return `The last backup stopped ${where ?? "before it could finish"}. ${reason}${item}`;
}

/** A backup folder that is simply gone, named the way the Backups page names
 * it ("Backup folder: Backups"): the folder's own name, never its path. A
 * surface with no name to give (a notification, Backup mode) says "your
 * backup folder" as before. */
export function backupFolderMissingReason(folderName) {
  // eslint-disable-next-line no-control-regex
  const name = typeof folderName === "string" ? folderName.replace(/[\u0000-\u001f\u007f-\u009f"]/g, "").trim().slice(0, 120) : "";
  return `Murage couldn't find your backup folder${name ? ` "${name}"` : ""}. If it's on a drive, connect the drive; if you moved or renamed the folder, put it back. Or turn off daily backups and choose a folder again. Then back up again.`;
}

/** The reason alone, for a page that says the step itself (Backup mode). */
export function captureFailureReason(code, path) {
  const reason = REASONS[typeof code === "string" && CODES.has(code) ? code : "UNKNOWN_CAPTURE_FAILURE"] ?? REASONS.UNKNOWN_CAPTURE_FAILURE;
  const item = captureFailurePath(path);
  return item ? `${reason} The item is ${item} in Murage's data folder.` : reason;
}

/* ------------------------------------------------------------------------
 * The underlying cause, for the log only.
 *
 * When a backup
 * fails for a reason the code alone can't name (a plain filesystem error,
 * the encryption tool exiting), the log also gets a small, redacted record
 * of what actually failed: the step inside the capture, the errno and
 * syscall, and for a tool its exit code and the start of its error output.
 * No path, file name, key or recipient survives the redaction, and the
 * record never reaches the window or the durable backup state.
 * --------------------------------------------------------------------- */

const CAUSE_STEPS = new Set([
  "tool", "private-stage", "offline-open", "stage", "inventory", "manifest", "encrypt",
  "readback", "flush", "publish", "worker",
]);
const CAUSE_TOOLS = new Set(["age", "murage-backup-age"]);

/** Strip anything that could name a place or carry a secret. */
export function redactCauseText(value, max = 200) {
  if (typeof value !== "string") return undefined;
  let text = value
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .replace(/AGE-SECRET-KEY-1[0-9A-Za-z]+/g, "<key>")
    .replace(/\bage1[0-9a-z]{8,}/g, "<recipient>")
    .replace(/(["'`])[^"'`\r\n]*[\\/][^"'`\r\n]*\1/g, "$1<path>$1")
    .replace(/\\\\[^"'<>|\r\n]*?(?=$|["'<>|\r\n]|:\s|,\s|\s\(|\)\s*$)/g, "<path>")
    .replace(/\b[A-Za-z]:[\\/][^"'<>|\r\n]*?(?=$|["'<>|\r\n]|:\s|,\s|\s\(|\)\s*$)/g, "<path>")
    .replace(/(^|[\s"'(=])\/[^\s"'<>|]+/g, "$1<path>")
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = text.slice(0, max);
  return text || undefined;
}

/** A plain, bounded, allow-listed record, or null. Re-redacts every string. */
export function normalizeCaptureCause(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const cause = {};
  if (typeof input.step === "string" && CAUSE_STEPS.has(input.step)) cause.step = input.step;
  if (typeof input.errno === "string" && /^E[A-Z0-9_]{1,30}$/.test(input.errno)) cause.errno = input.errno;
  if (typeof input.syscall === "string" && /^[a-z_]{1,20}$/.test(input.syscall)) cause.syscall = input.syscall;
  if (typeof input.code === "string" && /^[A-Z][A-Z0-9_]{0,60}$/.test(input.code)) cause.code = input.code;
  if (typeof input.innerCode === "string" && /^[A-Z][A-Z0-9_]{0,60}$/.test(input.innerCode)) cause.innerCode = input.innerCode;
  if (typeof input.tool === "string" && CAUSE_TOOLS.has(input.tool)) cause.tool = input.tool;
  if (Number.isSafeInteger(input.exitCode) && input.exitCode >= -(2 ** 31) && input.exitCode < 2 ** 32) cause.exitCode = input.exitCode;
  if (typeof input.signal === "string" && /^SIG[A-Z0-9]{1,10}$/.test(input.signal)) cause.signal = input.signal;
  if (typeof input.toolStep === "string" && /^[a-z][a-z-]{0,30}$/.test(input.toolStep)) cause.toolStep = input.toolStep;
  const stderr = redactCauseText(input.stderr);
  if (stderr) cause.stderr = stderr;
  const message = redactCauseText(input.message, 160);
  if (message) cause.message = message;
  if (typeof input.name === "string" && /^[A-Za-z]{1,40}$/.test(input.name)) cause.name = input.name;
  return Object.keys(cause).length ? cause : null;
}

/** What an error thrown inside the capture says about itself, redacted. */
export function describeCaptureError(error, step) {
  if (!error || typeof error !== "object") return normalizeCaptureCause({ step });
  const tool = error.toolDiagnostic && typeof error.toolDiagnostic === "object" ? error.toolDiagnostic : {};
  const inner = error.cause && typeof error.cause === "object" ? error.cause : null;
  const raw = inner ?? error;
  const io = raw.ioCause && typeof raw.ioCause === "object" ? raw.ioCause : raw;
  const errnoOf = value => typeof value === "string" && /^E[A-Z0-9]+$/.test(value) && !/_/.test(value) ? value : undefined;
  const ownCode = value => typeof value === "string" && !errnoOf(value) ? value : undefined;
  // Some refusals carry their code only as the message (Error("BACKUP_...")).
  const codeOf = value => ownCode(value?.code) ?? (typeof value?.message === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(value.message) ? value.message : undefined);
  // A coded error's message is only its code again; say it once.
  const coded = !inner && (typeof error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code) || /^[A-Z][A-Z0-9_]{2,60}$/.test(String(error.message)));
  return normalizeCaptureCause({
    step: error.captureStep ?? step,
    errno: errnoOf(io.code) ?? errnoOf(io.errno),
    syscall: io.syscall,
    code: codeOf(error),
    innerCode: inner ? codeOf(inner) : undefined,
    name: raw.name,
    message: coded || raw.message === codeOf(raw) ? undefined : raw.message,
    ...tool,
  });
}

// 1.0.18 BACKUP-WAIT-SPACE (designs/BACKUP-PRUNE-LOCATION-1104.md D7, D8).
// Every capture code has one class. A cause that passes by itself (a full disk,
// an unplugged drive, a busy file, an interrupted step) makes the backup WAIT and
// start again by itself; every other code stops for review with one reason and
// "Try again". A wait never deletes anything to make room.
export const BACKUP_WAIT_CAUSES = Object.freeze({
  BACKUP_DISK_FULL: "space",
  BACKUP_FOLDER_MISSING: "drive",
  BACKUP_RECOVERY_KEY_MISSING: "drive",
  BACKUP_FILE_IN_USE: "busy",
  BACKUP_WORKSPACE_CLOSING: "busy",
  SNAPSHOT_CANCELLED: "interrupted",
  AGE_TOOL_TIMEOUT: "interrupted",
});

/** "space" | "drive" | "busy" | "interrupted" for a code that waits, null for one that stops for review. */
export function backupWaitCause(code) {
  return typeof code === "string" && Object.hasOwn(BACKUP_WAIT_CAUSES, code) ? BACKUP_WAIT_CAUSES[code] : null;
}

/** "wait" or "review": the class of every capture code. */
export function backupFailureClass(code) {
  return backupWaitCause(code) ? "wait" : "review";
}

/** What starts a waiting backup again, by cause. Each one is checked on every scheduler tick. */
export const BACKUP_WAIT_TRIGGERS = Object.freeze({
  space: "space on the drives the backup uses reaches what the run needs",
  drive: "the backup folder is there again",
  busy: "the wait time passes",
  interrupted: "the wait time passes",
});

/** How long a run that stopped waits before it tries again: 15 minutes, then an hour, then every hour. */
export function backupWaitDelayMs(attempts) {
  const n = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 0;
  return n === 0 ? 15 * 60_000 : 60 * 60_000;
}

/** Bytes said as the size a person reads: "1.4 GB", "350 MB". */
export function backupSizeWords(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1e9) return `${(Math.ceil(bytes / 1e8) / 10).toFixed(1)} GB`;
  return `${Math.max(1, Math.ceil(bytes / 1e6))} MB`;
}

/** [COPY] The words for a waiting backup, on the Backups page, in the Inbox and in a notification.
 * src/locales/en.json carries the same lines under backup.waiting.*; a test keeps them equal. */
export const BACKUP_WAIT_SENTENCES = Object.freeze({
  space: "Backups are waiting for space. Murage needs about {size} more on the drive with your backup folder. Remove some files or choose a different folder. The backup starts by itself when there's room.",
  data: "Backups are waiting for space. Murage needs about {size} more on this computer's drive, where Murage keeps its data. Remove some files. The backup starts by itself when there's room.",
  dataUnknown: "Backups are waiting for space on this computer's drive, where Murage keeps its data. Remove some files. The backup starts by itself when there's room.",
  spaceUnknown: "Backups are waiting for space on the drive with your backup folder. Remove some files or choose a different folder. The backup starts by itself when there's room.",
  recovery: "Murage can't find your recovery key. Connect its drive or put the key back. The backup then starts by itself.",
  drive: "Murage can't find your backup folder. If it is on a drive, connect it. If it was moved or renamed, put it back. The backup then starts by itself.",
  busy: "Backups are waiting because a file Murage needs was in use. Murage tries again by itself soon.",
  interrupted: "Murage starts a new backup by itself soon, so your latest changes get backed up.",
});

/** One sentence for a waiting backup (the coordinator's `waiting`), or "" when it isn't one. */
export function backupWaitSentence(wait, translate) {
  const cause = wait && typeof wait === "object" ? wait.cause : null;
  const say = (key, size) => typeof translate === "function"
    ? translate(BACKUP_SENTENCE_KEYS.wait[key], size ? { size } : undefined)
    : size ? BACKUP_WAIT_SENTENCES[key].replace("{size}", size) : BACKUP_WAIT_SENTENCES[key];
  if (cause === "drive" && wait.code === "BACKUP_RECOVERY_KEY_MISSING") return say("recovery");
  if (cause === "space") {
    const size = backupSizeWords(wait.neededBytes);
    const key = wait.drive === "data" ? "data" : "space";
    return size ? say(key, size) : say(`${key}Unknown`);
  }
  return typeof cause === "string" && Object.hasOwn(BACKUP_WAIT_SENTENCES, cause) && cause !== "spaceUnknown" ? say(cause) : "";
}

/** Stored stop counts include the first stop; the carried helper takes an index. */
export const delayForStops = stops => backupWaitDelayMs(Math.max(0, stops - 1));
