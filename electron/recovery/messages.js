// SPDX-License-Identifier: AGPL-3.0-or-later
// What the Backup mode / recovery page says when an operation is refused.
// Every code the recovery worker, the controller or the restore can answer
// maps to one plain sentence that says what happened and what to do next.
// Codes are never shown: they stay in the diagnostics log. A classic script
// (the page's CSP allows only its own files), read by renderer.js and by
// installation-recovery-messages.node-test.mjs.
(function (root) {
  // age reports a wrong key and a damaged file the same way, so this names both.
  const KEY_WRONG = "Murage couldn't open this backup with that recovery key, so nothing was restored. Either the key isn't the one made with this backup, or the backup file is damaged. Try your copy of the key, or choose another backup.";
  const KEY_NOT_A_KEY = "That file isn't a Murage recovery key. Choose murage-recovery-key.txt, or the copy of it you saved.";
  const KEY_INSIDE = "Keep the recovery key outside Murage's own data folder, then choose it from there.";
  const KEY_NEEDS_ORIGINAL = "To make a backup here, choose the original recovery key file Murage made, not a copy that was edited.";
  const DAMAGED = "This backup file is damaged or incomplete, so nothing was restored. Choose another backup, or download the off-site copy again.";
  // The one name a restore refuses (installation-restore-preparation.ts): its own review notes,
  // connection profile or quarantine folder. A backup Murage makes never holds one.
  const RESTORE_RECORD = "This file holds Murage's own restore notes, which a backup Murage makes never contains, so nothing was restored and nothing on this computer changed. Choose a backup file Murage made, such as the newest one on the Backups page.";
  const CHANGED = "The backup file changed while Murage was checking it. Choose it again, then try once more.";
  const REVIEW_CHANGED = "The restored copy changed after it was checked. Choose Review restored installation again.";
  const TOOL = "Murage couldn't check its own backup tool on this computer. Try again here. If the check keeps failing, reinstall Murage.";
  const BUSY = "Murage is still finishing something else. Wait a moment, then try again.";
  // The button that retries reads "Return to workspace" in Backup mode and
  // "Retry startup" in the ordinary recovery window (renderer.js), so the
  // sentence names the one on screen (audit IPC-L3).
  const OWNER = "Another copy of Murage may still be open. Quit every other Murage window, then choose Retry startup.";
  const OWNER_BACKUP_MODE = "Another copy of Murage may still be open. Quit every other Murage window, then choose Return to workspace.";
  // "This is my computer, continue" found a record it could not rule out (lock files untouched).
  const SET_ASIDE_REFUSED = "Murage couldn't confirm that nothing else is using this data folder, so it left the lock files as they are. Quit Murage on any other computer that uses this folder, restart this computer, then try again.";
  const SLOW = "That took too long, so Murage stopped it and nothing was changed. Try again; a large backup can take several minutes.";
  const TOO_BIG = "This backup is larger than Murage can restore in one go. Contact support with the diagnostics folder.";
  const PLACE = "That location can't be used. Choose a new file name in a folder outside Murage's data folder.";
  const PAUSED = "A restored copy is waiting for your review. Choose Review restored installation, then Approve and open.";
  const NOT_PAUSED = "Some work in the restored copy is still switched on, so it can't be opened yet. Open the diagnostics folder and contact support.";
  const NOTHING_TO_UNDO = "There is no restore on this computer to undo.";
  const UNDO_FIRST = "An earlier restore didn't finish. Choose Undo a restore first, then restore again.";
  const UNDO_RETRY = "Murage couldn't finish undoing the restore because it couldn't update its conversations file, and nothing was changed. Close every other Murage window and anything else using Murage's data folder, then choose Undo a restore again.";
  // rv-memgate1o item 4: the restore could not read the installation's memory records for a moment (antivirus, a sync app) and refused
  const RESTORE_RETRY = "Murage couldn't read its memory records to carry your forgotten memories into the restored copy, so nothing was restored and nothing was changed. Close anything else using Murage's data folder, such as antivirus or a sync app, then try again.";
  // MC63 (rv-restoreforget1 note 1): a memory file a newer Murage wrote is refused, and the way out is to update, never antivirus
  const BACKUP_NEWER = "This backup was made by a newer version of Murage, so nothing was restored and nothing on this computer changed. Update Murage to the latest version first, then restore this backup again.";
  const DATA_NEWER = "Murage's data on this computer was last opened by a newer version of Murage, so this version can't use it and nothing was changed. Update Murage to the latest version first, then try again.";
  const DATA_NEWER_UNDO = "Some of Murage's data was last opened by a newer version of Murage, so this version can't undo the restore without bringing back memories you forgot, and nothing was changed. Update Murage to the latest version first, then choose Undo a restore again.";
  // MC63 (rv-restoreforget1 note 2): the memory records an Undo needs are damaged. Undoing without them would bring forgotten memories
  // back, so it is refused for good, with the one safe way out: keep the restored copy, which holds every Forget.
  const UNDO_MEMORY_DAMAGED = "Murage can't undo this restore: records it needs to keep forgotten memories forgotten, or app actions from running twice, are damaged, and undoing without them could bring those back. Nothing was changed. Keep using the restored copy; if it is still waiting for review, choose Review restored installation, then Approve and open.";
  // MC63 notes round 2 task 4: an Undo refused for good removes the original the restore set aside, which still held the words forgotten
  // in the restored copy; the person is told it is gone and that the restored copy is the way on
  const UNDO_ORIGINAL_REMOVED = "Murage can't undo this restore: records it needs to keep forgotten memories forgotten, or app actions from running twice, are damaged. So that nothing you forgot is kept, Murage removed the installation you had before this restore, and it can't be brought back. Keep using the restored copy; if it is still waiting for review, choose Review restored installation, then Approve and open.";
  // MC63 notes round 2 task 5: a restore still waiting for review, over an original whose conversations file is damaged. Trying again
  // cannot help; the restored copy can still be approved.
  // MC63 restore lane final round, item 5: records of connected app actions may already have been carried into that installation, so
  // the sentence no longer says nothing was changed; the restored copy is only read
  const UNDO_ORIGINAL_DAMAGED = "Murage can't undo this restore because the conversations file of the installation you had before it is damaged, so that installation can't be put back. The restored copy was not changed: choose Review restored installation, then Approve and open.";
  // MC63 restore lane final round, item 1: the restored copy's own records are damaged. The installation from before is the person's
  // intact data: it is kept exactly as it was, and the way on is support, never a removal
  const UNDO_COPY_DAMAGED = "Murage can't undo this restore because records in the restored copy are damaged, so what you forgot or did there can't be carried back. The installation you had before this restore is kept exactly as it was, and nothing was changed. Open the diagnostics folder and contact support.";
  const UNDO_RETRY_APPS = "Murage couldn't finish undoing the restore because it couldn't update its record of connected app actions, and nothing was changed. Close every other Murage window and anything else using Murage's data folder, then choose Undo a restore again.";
  const UNDO_FAILED = "The restore couldn't be undone, and your files were kept as they are. Open the diagnostics folder and contact support.";
  const VM = "Backups can't include a local VM's files yet, so the backup was not made. Open the diagnostics folder and contact support.";
  const PARTS = "Part of your workspace couldn't be read, so the backup was not made. Close anything else using Murage's data folder, then try again.";
  const UNKNOWN_PART = "There is something in Murage's data folder that Murage doesn't recognise, so the backup was not made. Move anything you put in that folder somewhere else, then try again.";
  const CANCELLED = "Stopped. Nothing was changed.";
  const EXPIRED = "Choose the backup again before restoring.";
  const CAPTURE_WINDOWS = "This way of recovering is only available on Windows. Restore from a backup file instead.";
  // SE05: the recovery copy was tried on Windows and failed; the platform sentence above would tell a Windows owner it needs Windows.
  const CAPTURE_FAILED = "Murage couldn't make the recovery copy, and nothing was changed. Try again; if it fails again, restore from a backup file, or open the diagnostics folder and send the newest log to support.";
  const LIMITS = "The size or time limit for backups can't be used. Check both under Backups, Advanced, then try again.";
  const DEFAULT = "That didn't work, and nothing was changed. Open the diagnostics folder and send the newest log to support.";
  // A plain file error while the backup file was written (W-D1): about the
  // backup folder or the drive, never the recovery key.
  const WRITE_FAILED = "Murage couldn't finish writing the backup file, and nothing in your workspace was changed. Try again; if it happens again, open the diagnostics folder and send the newest log to support.";
  const DISK_FULL = "There isn't enough free space to finish. Free up space on this computer's drive and on the drive that holds your backup folder, then try again.";
  const NOT_WRITABLE = "Murage can't write a file the backup needs. Choose a backup folder you can write to, or fix the permissions on that folder and on the folder that holds Murage's data.";
  const IN_USE = "Another program was holding a file the backup needed, often antivirus or a sync app. Wait a few minutes, then try again.";
  const FOLDER_UNUSABLE = "Murage couldn't make its private working folder inside your backup folder. Choose a folder on this computer's own drive that you can create files in, then try again.";
  const ADMINISTRATOR = "Murage is running as administrator, and backups only run when it is opened normally, so quit Murage and open it again without Run as administrator, then try again.";
  const groups = [
    [KEY_WRONG, ["AGE_PROCESS_FAILED"]],
    [KEY_NOT_A_KEY, ["BACKUP_IDENTITY_INVALID", "AGE_NATIVE_IDENTITY_REQUIRED", "AGE_NATIVE_RECIPIENT_REQUIRED", "INVALID_RECOVERY_INPUT"]],
    [KEY_INSIDE, ["BACKUP_IDENTITY_MUST_BE_INDEPENDENT"]],
    ["Choose a recovery key outside your backup folder.", ["BACKUP_RECOVERY_KEY_INSIDE_DESTINATION"]],
    [KEY_NEEDS_ORIGINAL, ["BACKUP_IDENTITY_HEADER_REQUIRED"]],
    [DAMAGED, ["ARCHIVE_COMPRESSION_RATIO_EXCEEDED", "ARCHIVE_ENTRY_COUNT_MISMATCH", "ARCHIVE_HASH_MISMATCH", "ARCHIVE_HASH_REQUIRED", "ARCHIVE_INSPECTION_FAILED", "ARCHIVE_SIZE_MISMATCH",
      "INVALID_ARCHIVE_MANIFEST", "MANIFEST_MUST_BE_FIRST", "MISSING_ARCHIVE_ENTRY", "UNDECLARED_ARCHIVE_ENTRY", "UNSAFE_ARCHIVE_ENTRY", "UNSAFE_ARCHIVE_FILE", "UNSAFE_ARCHIVE_PATH",
      "FIDELITY_READBACK_MISMATCH", "FIDELITY_RECOVERY_MISMATCH", "INVALID_FIDELITY_MANIFEST", "INVALID_DATABASE_MANIFEST", "DATABASE_INTEGRITY_FAILED", "DATABASE_SCHEMA_UNSUPPORTED",
      "DATABASE_UNREADABLE", "UNSAFE_DATABASE_FILE", "UNSUPPORTED_DATABASE_SIZE", "UNSAFE_MEMORY_LEDGER", "MEMORY_DATABASE_MISSING", "CYCLIC_MESSAGE_BRANCH", "DUPLICATE_RESTORE_THREAD",
      "INVALID_ACTIVE_BRANCH", "INVALID_MESSAGE_IDENTITY", "INVALID_MESSAGE_JSON", "INVALID_MESSAGE_PARENT", "INVALID_RESTORE_CALENDAR", "INVALID_RESTORE_COMPONENT", "INVALID_RESTORE_CONFIG",
      "INVALID_RESTORE_MEMBERSHIP", "INVALID_RESTORE_MEMORY_REVIEW", "INVALID_RESTORE_MESSAGE", "INVALID_RESTORE_ROSTER", "INVALID_RESTORE_ROUTINES", "INVALID_RESTORE_SKILLS",
      "INVALID_RESTORE_WEBHOOKS", "INVALID_ROSTER_COMPONENT", "INVALID_WEBHOOK_COMPONENT", "INVALID_CONFIG_COMPONENT", "INVALID_JSON_COMPONENT", "JSON_COMPONENT_TOO_LARGE",
      "RESERVED_RESTORE_ID", "RESTORE_COMPONENT_TOO_LARGE", "RESTORE_TRANSCRIPT_LIMIT", "INVALID_INSTALLATION_RECORDS", "INVALID_RECOVERY_PREVIEW", "INVALID_REVIEW_FILE",
      "INVALID_REVIEW_MESSAGE", "INVALID_REVIEW_RECORDS", "NONPORTABLE_SNAPSHOT_PATH", "UNSAFE_SNAPSHOT_ENTRY"]],
    [RESTORE_RECORD, ["RESERVED_RESTORE_COMPONENT"]],
    [CHANGED, ["ARCHIVE_CHANGED", "ARCHIVE_HASH_CHANGED", "SOURCE_CHANGED"]],
    [REVIEW_CHANGED, ["REVIEW_STATE_CHANGED", "RESTORE_CANDIDATE_IDENTITY_CHANGED", "RESTORE_ORIGINAL_IDENTITY_CHANGED"]],
    [TOOL, ["BACKUP_UNAVAILABLE", "AGE_TOOL_PLATFORM_UNQUALIFIED", "AGE_TOOL_UNVERIFIED", "AGE_PROCESS_CLOSE_UNCONFIRMED"]],
    [BUSY, ["RECOVERY_BUSY", "SNAPSHOT_EPOCH_CLOSED", "BACKUP_BUSY", "BACKUP_WORK_ACTIVE", "BACKUP_ACTIVITY_UNAVAILABLE", "BACKUP_RELEASE_UNCONFIRMED", "BACKUP_PREPARE_UNCONFIRMED"]],
    ["Murage can't find your data folder. Reconnect the drive and try again.", ["RESTORE_DATA_FOLDER_MISSING"]],
    [OWNER, ["RECOVERY_OWNERSHIP_REQUIRED", "LEASE_FOREIGN_HOST", "LEASE_BUSY", "LEASE_CHILD_BUSY", "UNTRUSTED_RECOVERY_SENDER", "RESTORE_ORIGINAL_UNAVAILABLE"]],
    [SET_ASIDE_REFUSED, ["LEASE_TAKEOVER_REFUSED", "LEASE_RECOVERY_BUSY", "LEASE_INVALID", "LEASE_UNREADABLE", "LEASE_OWNER_UNVERIFIED", "LEASE_IO"]],
    [SLOW, ["AGE_TOOL_TIMEOUT", "RECOVERY_WORKER_TIMEOUT", "RECOVERY_INPUT_TIMEOUT", "RECOVERY_CAPTURE_TIMEOUT"]],
    [LIMITS, ["INVALID_ARCHIVE_LIMITS", "INVALID_AGE_PROCESS_LIMITS", "INVALID_SNAPSHOT_LIMITS", "INVALID_BACKUP_LIMITS", "INVALID_BACKUP_BUDGET"]],
    [DEFAULT, ["BACKUP_CREDENTIAL_POLICY_REQUIRED", "INVALID_RECOVERY_REQUEST", "INVALID_RECOVERY_RESULT", "RECOVERY_OPERATION_FAILED"]],
    ["The backup contents list is too long, so no backup was made. Shorten long file and folder names or move some files out of your bots' folders, then try again.", ["BACKUP_MANIFEST_TOO_LARGE"]],
    [TOO_BIG, ["BACKUP_LIMIT_EXCEEDED", "SNAPSHOT_LIMIT_EXCEEDED", "ARCHIVE_LIMIT_EXCEEDED", "REVIEW_LIMIT_EXCEEDED"]],
    ["On Windows Murage can open a backup of up to 20 GB, and this one is bigger, so nothing was restored. Restore it on a Mac or a Linux computer instead.", ["BACKUP_WINDOWS_SIZE_LIMIT"]],
    ["That location can't be used. Choose another folder; nothing was saved.", ["BACKUP_RECOVERY_KEY_LOCATION_INVALID"]],
    ["The backup path is too long. Choose a shorter file name or a folder closer to the top of the drive.", ["BACKUP_PATH_TOO_LONG"]],
    [PLACE, ["DESTINATION_EXISTS", "DESTINATION_INSIDE_INSTALLATION", "INVALID_DESTINATION", "RESTORE_PATH_ALREADY_EXISTS", "BROAD_RESTORE_TARGET_REFUSED", "RESTORE_SOURCE_TARGET_REFUSED",
      "UNSAFE_RESTORE_DIRECTORY", "UNSAFE_RESTORE_TARGET", "INVALID_PRIVATE_RESTORE_PARENT", "RESTORE_NEW_TARGET_REQUIRED", "INSTALLATION_SELECTION_INVALID"]],
    [PAUSED, ["RESTORE_REVIEW_REQUIRED", "RESTORE_ALREADY_REQUIRES_REVIEW"]],
    ["This restored copy has a note to read before it opens. Choose Review restored installation, read the note, then Approve and open.", ["RESTORE_NOTICE_UNACKNOWLEDGED"]],
    [NOT_PAUSED, ["RESTORE_WORK_NOT_PAUSED", "RESTORE_MEMORY_NOT_PAUSED", "INVALID_RESTORE_REVIEW", "REVIEW_HASH_REQUIRED"]],
    [NOTHING_TO_UNDO, ["NO_RESTORE_TO_ROLL_BACK"]],
    ["This restore went into a separate folder, and Murage can't tell which installation to go back to, so nothing was changed.", ["SEPARATE_RESTORE_UNDO_IN_MURAGE"]],
    [UNDO_FIRST, ["INTERRUPTED_RESTORE_REQUIRES_ROLLBACK", "INVALID_RESTORE_JOURNAL"]],
    ["Windows still wouldn't let Murage move a folder after 2 seconds. Your original files are intact. Close any windows or apps using the folder, then try again.", ["RESTORE_FOLDER_BUSY"]],
    ["Windows still wouldn't let Murage move a folder after 2 seconds. Your original files are intact. Close any windows or apps using the folder, then choose Undo a restore.", ["RESTORE_FOLDER_BUSY_UNDO"]],
    [UNDO_FAILED, ["RESTORE_ROLLBACK_FAILED", "RESTORE_PREPARATION_FAILED"]],
    [BACKUP_NEWER, ["BACKUP_FROM_NEWER_MURAGE"]],
    [DATA_NEWER, ["MEMORY_SCHEMA_NEWER"]],
    [UNDO_MEMORY_DAMAGED, ["RESTORE_UNDO_MEMORY_DAMAGED"]],
    ["This installation's older memory file is damaged, so Murage cannot keep a forgotten memory forgotten in it. Contact support to fix this file.", ["RESTORE_CORE_FORGETS_SUPPORT"]],
    [UNDO_ORIGINAL_REMOVED, ["RESTORE_UNDO_ORIGINAL_REMOVED"]],
    ["Murage can't undo this restore. It couldn't finish removing the installation you had before the restore. Keep using the restored copy. Murage will try to finish the removal the next time it opens.", ["RESTORE_UNDO_ORIGINAL_REMOVAL_PENDING"]],
    [UNDO_ORIGINAL_DAMAGED, ["RESTORE_UNDO_ORIGINAL_DAMAGED"]],
    ["Murage can't go back to the older version because it would lose the list of memories you asked it to forget. Nothing was changed. Contact support.", ["MEMORY_FORGOTTEN_IDS_UNKEPT", "MEMORY_PROJECT_FORGET_CUT_UNKEPT"]],
    [UNDO_COPY_DAMAGED, ["RESTORE_UNDO_COPY_DAMAGED"]],
    [VM, ["VM_WORKSPACE_BACKUP_UNSUPPORTED"]],
    [PARTS, ["BACKUP_SELECTED_COMPONENT_UNAVAILABLE", "BACKUP_REQUIRED_COMPONENT_MISSING", "INSTALLATION_MISSING", "STATE_SNAPSHOT_FAILED"]],
    [UNKNOWN_PART, ["BACKUP_UNCLASSIFIED_COMPONENT"]],
    [WRITE_FAILED, ["ENCRYPTED_BACKUP_FAILED"]],
    ["Murage could not save its backup state. Check available disk space and folder permissions, then choose Return to workspace again.", ["BACKUP_STATE_SAVE_FAILED"]],
    [DISK_FULL, ["BACKUP_DISK_FULL"]],
    [NOT_WRITABLE, ["BACKUP_FOLDER_NOT_WRITABLE"]],
    [IN_USE, ["BACKUP_FILE_IN_USE"]],
    ["The full name of your backup folder is too long for Windows to create its working folder there. Choose a folder with a shorter path, closer to the top of the drive, then try again.", ["BACKUP_FOLDER_TOO_LONG"]],
    [FOLDER_UNUSABLE, ["BACKUP_FOLDER_UNUSABLE"]],
    [ADMINISTRATOR, ["BACKUP_STARTED_AS_ADMINISTRATOR"]],
    ["Some phone calls are unfinished or their status is unknown. Reopen this version of Murage, finish or cancel them in Phone calls settings, then try again.", ["PHONE_CALLS_PENDING"]],
    ["Murage could not read your phone call history. Keep this version installed and repair or restore the data before trying again.", ["PHONE_CALLS_UNREADABLE"]],
    ["Murage could not read the saved list of phone permissions you removed. Keep this version installed and repair or restore the data before trying again.", ["PHONE_REVOCATIONS_UNREADABLE"]],
    ["Murage could not read the record of what it already delivered to your chat apps. Keep this version installed and repair or restore the data before trying again.", ["CHANNEL_RECEIPTS_UNREADABLE"]],
    ["This memory file was made by a newer version of Murage. Keep this version installed, open the newer Murage to use it, or restore a backup made before the update.", ["MEMORY_SCHEMA_UNSUPPORTED"]],
    // The same code refuses for messages and restore holds, a held or posting bot Post (296e04a04), a teammate's reply still
    // on its way and an edited conversation still being finished, so the sentence names every way out: act on it, or let it finish.
    ["Some messages, bot posts or other work are still waiting. Open Murage, send, post or decline what is waiting, let the rest finish, then try again.", ["DOWNGRADE_WORK_PENDING"]],
    ["Murage stopped before removing your newer data. Your newer data is still in place. Keep using this version and keep any preserved copies before trying again.", ["DOWNGRADE_PRESERVATION_FAILED"]],
    ["Some hand-offs are waiting for you. Send again or dismiss them, then try going back to the earlier version.", ["DOWNGRADE_HANDOFFS_HELD"]],
    ["Murage could not finish clearing deleted conversations from search before going back to the earlier version. Your conversations are kept. Try going back to the earlier version again.", ["SEARCH_INDEX_NOT_SETTLED"]],
    // main.mjs's Prepare-to-reinstall refusal shows the same sentence for this code (PREPARE_WAITING).
    ["This version keeps saved notes in a file that earlier versions cannot read. Choose Help > Prepare to reinstall Murage 1.0.24 first and install 1.0.24, then go back further from there.", ["MEMORY_STEP_BACK_TO_1024_FIRST"]],
    // main.mjs's Prepare-to-reinstall refusal shows the same sentence for this code (PREPARE_WAITING).
    ["A forget is not finished yet. Open this version of Murage again so it finishes, then try again. If Settings > Memory shows Try again, choose it.", ["MEMORY_FORGET_UNFINISHED"]],
    ["Murage could not finish writing your conversations database before going back to the earlier version. Your conversations are kept. Close anything else using Murage's data, then try going back to the earlier version again.", ["WAL_CHECKPOINT_INCOMPLETE"]],
    [CANCELLED, ["RECOVERY_CAPTURE_CANCELLED", "SNAPSHOT_CANCELLED"]],
    [EXPIRED, ["RECOVERY_SELECTION_EXPIRED"]],
    [CAPTURE_WINDOWS, ["RECOVERY_CAPTURE_UNAVAILABLE"]],
    [CAPTURE_FAILED, ["RECOVERY_CAPTURE_FAILED", "INVALID_RECOVERY_CAPTURE", "INVALID_RECOVERY_CAPTURE_RESULT"]],
  ];
  const messages = {
  "BACKUP_UPGRADE_STAGED": "Murage is still installing the update. If this takes more than a few minutes, quit Murage, open Activity Monitor, select the process named ShipIt for Murage, and choose Force Quit. Then open Murage again. Your backup is kept.",
  "BACKUP_UPGRADE_REVIEW_REQUIRED": "This check stopped without changing anything, because the update may still be installing. Quit Murage and open it again. If this page comes back, open the diagnostics folder and contact support. Your backup is kept.",
  "landed-not-running": "The updated app is on disk, but this copy is still running the older version. Choose Return to workspace to try opening the updated app once more, or quit and open the updated copy. Your backup is kept.",
  "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage could not finish closing its background work. Your backup is kept. Try again, or open the diagnostics folder for help.",
  "return-unconfirmed": "The update was set aside and your backup was kept. Choose Return to workspace to try opening your workspace again.",
  "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "This update is paused. Choose Return to workspace or open diagnostics. Your backup is kept.",
  "return-revoked": "Try Quit again, then open Murage. Your backup is kept.",
  "installer-wait": "Murage is installing the update. Please wait. Your backup is kept."
};
  for (const [sentence, codes] of groups) for (const code of codes) messages[code] = sentence;

  // Making a backup (Save an older-style .zip recovery file, Make a backup
  // now) can stop with codes the restore side uses too. The restore wording
  // ("damaged", "nothing was restored", "choose another backup") is wrong
  // there and sent people the wrong way (audit A-03), so a capture gets its
  // own sentence.
  const CAPTURE_ITEM = "Something where Murage keeps its own files can't be copied into a backup, so no backup was made. Move it out of Murage's data folder, then try again.";
  const CAPTURE_RECORD = "One of Murage's own records couldn't be read the way a backup needs, so no backup was made. Open Murage normally once, then try again. If it happens again, open the diagnostics folder and send the newest log to support.";
  const CAPTURE_DATABASE = "Murage couldn't make a consistent copy of your conversations, so no backup was made. Nothing was changed. Open the diagnostics folder and send the newest log to support.";
  const CAPTURE_TOO_BIG = "Your workspace is bigger than one backup can hold, so no backup was made. Move large files out of your bots' folders, then try again.";
  const CAPTURE_CHANGED = "Your workspace changed while the backup was being taken, so no backup was made. Close anything else using Murage's data folder, then try again.";
  const CAPTURE_READBACK = "Murage read the new backup file back and it didn't match what it wrote, so it wasn't kept. Check that nothing else writes to that folder, then try again.";
  const CAPTURE_KEY = "The tool that encrypts your backup couldn't finish, so no backup was made. Check that you chose your recovery key file, then try again.";
  const captureGroups = [
    [CAPTURE_ITEM, ["UNSAFE_SNAPSHOT_ENTRY", "NONPORTABLE_SNAPSHOT_PATH", "UNSAFE_ARCHIVE_PATH"]],
    [CAPTURE_RECORD, ["INVALID_INSTALLATION_RECORDS", "INVALID_CONFIG_COMPONENT", "INVALID_JSON_COMPONENT", "INVALID_ROSTER_COMPONENT", "INVALID_WEBHOOK_COMPONENT", "JSON_COMPONENT_TOO_LARGE"]],
    [CAPTURE_DATABASE, ["DATABASE_INTEGRITY_FAILED", "DATABASE_SCHEMA_UNSUPPORTED", "DATABASE_UNREADABLE", "UNSAFE_DATABASE_FILE", "UNSUPPORTED_DATABASE_SIZE", "INVALID_MESSAGE_IDENTITY", "INVALID_MESSAGE_JSON", "INVALID_ACTIVE_BRANCH", "CYCLIC_MESSAGE_BRANCH", "INVALID_MESSAGE_PARENT", "INVALID_RESTORE_MESSAGE", "RESTORE_TRANSCRIPT_LIMIT", "UNSAFE_MEMORY_LEDGER", "MEMORY_DATABASE_MISSING"]],
    [CAPTURE_TOO_BIG, ["BACKUP_LIMIT_EXCEEDED", "SNAPSHOT_LIMIT_EXCEEDED", "ARCHIVE_LIMIT_EXCEEDED"]],
    [CAPTURE_CHANGED, ["SOURCE_CHANGED"]],
    [CAPTURE_READBACK, ["ARCHIVE_COMPRESSION_RATIO_EXCEEDED", "ARCHIVE_ENTRY_COUNT_MISMATCH", "ARCHIVE_HASH_MISMATCH", "ARCHIVE_INSPECTION_FAILED", "ARCHIVE_SIZE_MISMATCH", "ARCHIVE_CHANGED",
      "INVALID_ARCHIVE_MANIFEST", "MANIFEST_MUST_BE_FIRST", "MISSING_ARCHIVE_ENTRY", "UNDECLARED_ARCHIVE_ENTRY", "UNSAFE_ARCHIVE_ENTRY", "UNSAFE_ARCHIVE_FILE",
      "FIDELITY_READBACK_MISMATCH", "FIDELITY_RECOVERY_MISMATCH", "INVALID_FIDELITY_MANIFEST", "INVALID_DATABASE_MANIFEST"]],
    [CAPTURE_KEY, ["AGE_PROCESS_FAILED"]],
    ["On Windows one backup can hold up to 20 GB, and your workspace is bigger than that, so no backup was made. Move large files out of your bots' folders, then try again.", ["BACKUP_WINDOWS_SIZE_LIMIT"]],
  ];
  const captureMessages = {};
  for (const [sentence, codes] of captureGroups) for (const code of codes) captureMessages[code] = sentence;
  const CAPTURE_ACTIONS = new Set(["backup", "backup-encrypted"]);
  const RESTORE_ACTIONS = new Set(["restore", "restore-separate", "restore-encrypted-new"]);
  const CAPTURE_FAILED_CODES = new Set(["RECOVERY_CAPTURE_FAILED", "INVALID_RECOVERY_CAPTURE", "INVALID_RECOVERY_CAPTURE_RESULT"]);
  /** Plain, bounded path inside the data folder, or null. */
  const item = path => typeof path === "string" && path.length <= 1024 && !/[\x00-\x1f\x7f]/.test(path) && !/^(?:[\\/~]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).some(part => !part || part === "." || part === "..") ? path : null;
  /** The sentence for `code`. `context.action` is the button that failed,
   * `context.backupMode` whether this is the Backup mode page, and
   * `context.path` the item inside the data folder it was about, and
   * `context.object` the database object. */
  const sentence = (code, context = {}) => {
    // a voice reply still finishing (prepare-voice-finishing.mjs): the minutes left ride in the code
    const voice = typeof code === "string" ? /^DOWNGRADE_VOICE_FINISHING_([1-9][0-9]?)$/.exec(code) : null;
    if (voice) return `Murage is finishing a voice reply. Try again in about ${voice[1]} min. Your chats and memories are as they were.`;
    if (code === "RESTORE_ROLLBACK_FAILED" && context.action === "rollback" && context.path === "messages.db") return UNDO_RETRY;
    if (code === "RESTORE_ROLLBACK_FAILED" && context.action === "rollback" && context.path === "connected-app-ledger.db") return UNDO_RETRY_APPS;
    if ((code === "RESTORE_ROLLBACK_FAILED" || code === "RESTORE_PREPARATION_FAILED") && context.path === "memcore.db") return "Murage couldn't carry the list of forgotten memories. Nothing was moved. Close any other Murage windows and try again. If this keeps happening, contact support.";
    if (code === "MEMORY_SCHEMA_NEWER") return context.action === "rollback" ? DATA_NEWER_UNDO : DATA_NEWER;
    if (code === "RESTORE_UNDO_MEMORY_DAMAGED") return UNDO_MEMORY_DAMAGED;
    if (code === "RESTORE_CORE_FORGETS_SUPPORT" && context.action === "rollback") return `${messages[code]} Keep using the restored copy.`;
    if (code === "RESTORE_CORE_FORGETS_SUPPORT" && RESTORE_ACTIONS.has(context.action)) return "The backup's older memory file is damaged, so Murage cannot keep a forgotten memory forgotten in it. Contact support to fix this file.";
    if (code === "RESTORE_UNDO_ORIGINAL_REMOVED") return UNDO_ORIGINAL_REMOVED;
    if (code === "RESTORE_UNDO_ORIGINAL_DAMAGED") return UNDO_ORIGINAL_DAMAGED;
    if (code === "RESTORE_UNDO_COPY_DAMAGED") return UNDO_COPY_DAMAGED;
    if (code === "RESTORE_PREPARATION_FAILED" && RESTORE_ACTIONS.has(context.action) && context.path === "messages.db") return RESTORE_RETRY;
    if (code === "RESTORE_FOLDER_BUSY_UNDO" && (context.action === "restore-separate" || context.action === "restore-encrypted-new")) return messages.RESTORE_FOLDER_BUSY;
    const capture = CAPTURE_ACTIONS.has(context.action);
    let text = (capture && captureMessages[code]) || messages[code] || DEFAULT;
    // GitHub #50: the database object a backup refused, in the backup notice's words (captureFailureObject checked its kind)
    if (capture && code === "DATABASE_SCHEMA_UNSUPPORTED" && typeof context.object?.name === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(context.object.name)) text = `Murage couldn't back up the ${context.object.type} ${context.object.name} in your conversation database. Open the diagnostics folder from Backups and contact support.`;
    if (code === "RECOVERY_OWNERSHIP_REQUIRED" && context.backupMode) text = OWNER_BACKUP_MODE;
    // SE05: a recovery copy that ran and failed names its code, so support can tell the three failures apart
    if (CAPTURE_FAILED_CODES.has(code)) text = `${text} Reference: ${code}.`;
    const named = item(context.path);
    return named ? `${text} The item is ${named} in Murage's data folder.` : text;
  };
  // What a backup made here left out (audit A-01), worded exactly as the
  // Backups page does (shared/backup-skipped.mjs; recovery-messages.node-test
  // keeps the two the same). This page can only load its own classic scripts.
  const SKIP_REASONS = {
    rebuildable: "installed packages or a cache, reinstall them after a restore",
    "file-limit": "over the item limit for one backup",
    unreadable: "couldn't be read",
    "vm-workspace": "keep a separate copy of documents saved only there",
    special: "not a regular file",
    "too-deep": "too many folders deep",
    "linked-folder": "a shortcut to a folder outside Murage's data folder, so its contents aren't in the backup",
    "path-too-long": "its path is too long for another computer to hold",
    unrecognised: "not recognised by Murage, so the backup leaves it out; it stays where it is, so move it somewhere you keep your files if it matters",
  };
  const skippedLines = (skipped, preview = false) => {
    if (!skipped || typeof skipped !== "object" || !Number.isSafeInteger(skipped.count) || skipped.count < 1 || !Array.isArray(skipped.items)) return [];
    const bots = skipped.bots && typeof skipped.bots === "object" ? skipped.bots : {};
    const groups = new Map();
    let recovered = 0;
    for (const entry of skipped.items) {
      if (entry?.reason === "recovered-rows") { recovered = 1; continue; }
      if (!entry || typeof entry.path !== "string" || !Object.hasOwn(SKIP_REASONS, entry.reason)) continue;
      const bot = /^workspaces\/([^/]+)\/(.+)$/.exec(entry.path);
      const where = bot ? (typeof bots[bot[1]] === "string" ? `${bots[bot[1]]}'s folder` : "a bot's folder") : "Murage's data folder";
      const shown = bot ? bot[2] : entry.path;
      if (!groups.has(where)) groups.set(where, []);
      const reason = entry.reason === "unrecognised" && entry.path === "notify-origin.json" ? "notification defaults"
        : entry.reason === "unrecognised" && entry.path === "notify-surfaces.json" ? "your notification settings"
        : preview && entry.reason === "rebuildable" ? "marked as installed packages or a cache when backed up" : SKIP_REASONS[entry.reason];
      groups.get(where).push(`${shown} (${reason})`);
    }
    const lines = [...groups].map(([where, entries]) => `Skipped ${entries.length} ${entries.length === 1 ? "item" : "items"} in ${where}: ${entries.join(", ")}.`);
    const listed = [...groups.values()].reduce((total, entries) => total + entries.length, recovered);
    if (recovered) lines.unshift("Recovered database fragments were not included. They are still on this computer.");
    if (skipped.count > listed) lines.push(`${lines.length ? "And" : "Skipped"} ${skipped.count - listed} more ${skipped.count - listed === 1 ? "item" : "items"}. Murage has no reason listed for ${skipped.count - listed === 1 ? "it" : "them"}.`);
    if (!preview && lines.length) lines.push("Backups exclude documents saved only inside a Local VM.");
    return lines;
  };
  function incompleteBackup(skipped) {
    if (!Number.isSafeInteger(skipped?.count) || !skipped.count) return null;
    const items = Array.isArray(skipped.items) ? skipped.items : [];
    const work = items.filter(item => item?.reason !== "rebuildable");
    const count = Number.isSafeInteger(skipped.ownerCount) && skipped.ownerCount >= work.length && skipped.ownerCount <= skipped.count
      ? skipped.ownerCount : skipped.count - items.length + work.length;
    if (!count) return null;
    // Keep the all-messages warning in step with shared/backup-skipped.mjs.
    if (count === work.length && items.length <= skipped.count &&
        items.every(item => typeof item?.path === "string") &&
        work.every(item => item.reason === "unreadable" && /^messages\.db\/conversation (.+)\/message /.test(item.path))) {
      return `This backup is not complete. It was made without ${count.toLocaleString("en")} ${count === 1 ? "message" : "messages"}.`;
    }
    const path = work.find(item => item?.reason === "unreadable")?.path ?? work[0]?.path;
    const example = typeof path === "string" && path.includes("/") && !path.startsWith("messages.db/") ? path : "Murage's data folder";
    return `This backup is not complete. ${count.toLocaleString("en")} ${count === 1 ? "item was" : "items were"} left out${count > 1 ? ", including" : " from"} ${example}.`;
  }
  root.murageRecoveryMessages = { incompleteBackup, messages, captureMessages, fallback: DEFAULT, sentence, skippedLines, undoRetry: UNDO_RETRY, restoreRetry: RESTORE_RETRY };
})(globalThis);
