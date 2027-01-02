// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every top-level name Murage writes in its data folder, and what a backup
// does with it. This is the ONE list: the restorable stage
// (installation-state-snapshot.ts), the fidelity inventory
// (installation-fidelity-snapshot.ts) and the damaged-installation export
// (installation-damaged-export.ts) all read it.
//
// Unknown names stay out and are reported. Classify owner work here or a
// successful backup can lose it. Until 0.1.60 the classification lived in three
// separate hand-kept lists, and each new feature that wrote a file at the
// root (setup.json, queued-messages.json, What's New, House Rules, then About
// me, the skill collection, the stop line, Telegram) paused every backup of
// every owner who used it. data-dir-inventory.test.ts now fails when code
// writes a root name this file does not classify.
//
// Kinds:
//   record       required JSON record, validated and projected into the
//                restorable stage; reported "missing" when absent
//   owner-file   optional owner file copied into the restorable stage
//   owner-folder folder of owner work copied into the restorable stage
//   database     messages.db, connected-app-ledger.db, phone-calls.db and memcore.db, captured through a consistent SQLite snapshot
//   sidecar      SQLite -wal/-shm files covered by their database's snapshot
//   retained     kept in the encrypted backup but never restored by itself
//   excluded     runtime, cache, rebuildable, trust or credential state;
//                never in a backup
//   refused      a state no backup may capture yet; the backup stops with
//                `code` until Murage itself clears it

export type DataDirBackup = "record" | "owner-file" | "owner-folder" | "database" | "sidecar" | "retained" | "excluded" | "refused";
export interface DataDirEntry {
  backup: DataDirBackup;
  /** Plain reason, shown in backup coverage for excluded and retained names. */
  why: string;
  /** Only for "refused": the backup's stop code. */
  code?: string;
  /** Listed to the person after the backup under this reason (shared/backup-limits.ts). */
  skip?: "unrecognised";
}

const APPLICATION = "Application data preserved in encrypted fidelity payload";
const DOWNLOADED = "Downloaded copy fetched again when needed; not restored";
const RUNTIME = "Outside application-data capture; native/credential/derived state is not restored";
const TRUST = "Host identity and folder execution authority require fresh trust; not restored";
const BOX_STATE = "Which bots have a cloud computer and the work one had not answered; kept so a restored installation never assumes a cloud computer is idle. Restored in its fail-closed form: an old \"no cloud computer\" is forgotten and unanswered work stays unconfirmed";
const CREDENTIAL = "Credential home re-added on the restored computer; not restored";
const LEFTOVER = "Temporary files left by an interrupted task; not restored";
const DERIVED_SKILLS = "Derived skill search index rebuilt from the skill library; not restored";
const RESTORE_MARKER = "Written by a restore into the installation it made; not restored";
const OS_METADATA = "Folder metadata the operating system writes; not restored";
const VM_WORKSPACE = "VM workspace: not quiesced, holds browser credentials; never in a backup";
const UNRECOGNISED_WHY = "Not recognised by Murage, so the backup leaves it out; it stays where it is in the data folder";

const record = (): DataDirEntry => ({ backup: "record", why: APPLICATION });
const ownerFile = (): DataDirEntry => ({ backup: "owner-file", why: APPLICATION });
const ownerFolder = (): DataDirEntry => ({ backup: "owner-folder", why: APPLICATION });
const excluded = (why: string): DataDirEntry => ({ backup: "excluded", why });

export const DATA_DIR_ENTRIES: Readonly<Record<string, DataDirEntry>> = Object.freeze({
  // Required records (store.ts, routines.ts, config.ts and friends).
  ".murage-root.json": record(),
  // Bot creates and revisions waiting for review live in bots.json (staged, pendingRevision, intended levels/model, heldWork and the pendingHeldWork transfer outbox).
  // messages.db cards retain asking origin, full spec/effective digests, and single-use passes. Old cards have none.
  // outside-state.jsonl retains the first mark's value-free site and why alongside its existing source.
  "config.json": record(), "bots.json": record(), "browser-modes.json": record(), "groups.json": record(), "routines.json": record(),
  "calendar-calls.json": record(), "webhooks.json": record(), "delegations.json": record(),
  "delegation-receipts.json": record(), "section-contexts.json": record(), "browser-cleanups.json": record(),
  // the 1.0.26 project update's per-project record (project-updates.ts): whether the owner chose Keep asking
  "project-updates.json": record(),
  // the words-Forget cut a step back saves for the next update (project-forget.ts, MAIN :32095): a version and a time, no words
  "project-forget-cut.json": ownerFile(),
  // the copy of the project data made before the 1.0.26 project update changed it (project-updates.ts backupProjects)
  "backups": excluded("A copy of the project data made before the 1.0.26 update changed it; it stays in the data folder and is not restored"),

  // Owner files present only in some installations. setup.json holds the
  // Chief of Staff and brief routine first run chose (setup.ts);
  // queued-messages.json the owner's words waiting behind a turn when Murage
  // closed (index.ts F7); whats-new.json the What's New pages already shown;
  // announcements.json the announcements seen or dismissed; house-rules.md and
  // house-rules.json the House Rules text and switch; about-me.md what the
  // owner wrote in Settings > About me (about-me.ts).
  // The key the standalone MCP server presents (mcp-access.ts); made again at
  // startup if missing, so it is never backed up or restored.
  // Hashes and scopes of the script-access grants the owner made (mcp-grants.ts).
  "mcp-grants.json": excluded("Script access grants, switched on again by the owner after a restore; not restored"),
  // The note that the owner was told once that this computer runs bots without the power block (host-power.ts hostPowerGapNoticeDue).
  "power-guard-notice.json": excluded("Start-up note saying the one-time line about this computer's protections was shown; not restored"),
  "last-boot.json": excluded("Start-up note naming the boot of this computer Murage last started on, so a chat a crash left held is freed only after a restart of the computer (owed-reboot.ts); a missing note holds it until the next restart, so it is not restored"),
  "running-engines.json": excluded("Start-up note naming the engine processes Murage started and has not seen end, so the next start can end what a crash left running (earlier-engines.ts); true only for this computer, this boot and this folder, so it is not restored"),
  "running-engines.json.tmp": excluded(LEFTOVER),
  "send-ledger.json": excluded("Retired: sends are rows of messages.db now (owner_sends). A leftover file is deleted at startup, not restored"),
  "sentinel-io": excluded("Authenticated Sentinel runtime receipts and host key; never restored"),
  // The ChatGPT plan models the plan refused for the current sign-in revision (model-signin.ts planRefusalsPath). Runtime state of this
  // installation tied to one sign-in: a restore never brings back a refusal for an account it did not see.
  "chatgpt-refused-models.json": excluded("ChatGPT plan models refused for the current sign-in, kept so a restart does not offer them again; runtime state, not restored"),
  "mcp-access.token": excluded("Local tool access key, created again at startup; not restored"),
  // CLOUD-COMPUTER-BOOT-105 (cloud-computer-turns.ts): the prompts this installation has handed to its bots' cloud computers until each is known to
  // be done there, and an unreadable copy of that record set aside. Runtime state of this installation: a restore never brings back stops for
  // computers it did not start.
  "cloud-computer-turns.json": excluded("Prompts handed to the bots' cloud computers until each is confirmed done there; runtime state, not restored"),
  "cloud-computer-turns.json.unreadable": excluded("An unreadable copy of the cloud computer prompt record, set aside; not restored"),
  // THRUST-BACKUP 1.0.19, box state (fprod3-b5-box2, cloud-computer-archive.ts): which bots this server gave a cloud computer (`had` or
  // `never`) and the relay calls that had no provider answer. A backup keeps it; restore preparation (restore-owner-state.ts) keeps
  // only what fails closed: `had` stays, `never` is dropped, every call comes back `lost`, an unreadable copy comes back incomplete.
  // Nothing in it is ever sent again (the prompts themselves, cloud-computer-turns.json above, never travel).
  "cloud-computer-archive.json": { backup: "owner-file", why: BOX_STATE },
  "cloud-computer-calls.json": { backup: "owner-file", why: BOX_STATE },
  "setup-job.json": ownerFile(), "morning-papers": ownerFolder(),
  "morning-brief.db": { backup: "database", why: APPLICATION },
  "morning-brief.db-wal": { backup: "sidecar", why: APPLICATION },
  "morning-brief.db-shm": { backup: "sidecar", why: APPLICATION },
  "morning-brief.db-journal": { backup: "sidecar", why: APPLICATION },
  "setup.json": ownerFile(), "queued-messages.json": ownerFile(), "whats-new.json": ownerFile(),
  "announcements.json": ownerFile(), "house-rules.md": ownerFile(), "house-rules.json": ownerFile(),
  "about-me.md": ownerFile(), "chief-transfer.json": ownerFile(), "remote-control.json": ownerFile(),
  // Bounded unread/month deltas, generation-bound to bots.json (bot-turn-state.ts).
  // Downgrade folds these into the checkpoint before removing the sidecar.
  "bot-turn-state.json": ownerFile(),
  "bot-task-state": { backup: "retained", why: "Task deltas retained encrypted only; durable task fields are projected into bots.json and native provider sessions are never restored" },
  // Local restore inputs already follow the unknown-name rule below. Keep its exact exclusion and report while classifying this reader.
  "restore-archives": { backup: "excluded", why: UNRECOGNISED_WHY, skip: "unrecognised" },
  // Keep the existing unknown-name backup and reporting behavior for this local alert marker.
  "restore-stuck-at": { backup: "excluded", why: UNRECOGNISED_WHY, skip: "unrecognised" },
  // NOLIMITS (outside-store.ts): the durable outside marks, session state and download registry. Restored, so a restored
  // installation still knows which threads and sessions read outside content; a backup without it starts a new
  // `outsideSince`, so every older row reads as an earlier session (marked). Unreadable lines leave the store not ready (marked).
  "outside-state.jsonl": ownerFile(),
  // The owner's own choices that follow them across the desktop and the phone, such as the Approve all caution
  // being turned off (owner-prefs.ts, APPROVE-ALL-1016 section 4). Restored, so a restore does not show it again.
  "owner-prefs.json": ownerFile(),
  // The trust file only vetoes banners after damaged preferences. Losing it would turn that veto into consent.
  "notify-origin.json": ownerFile(), "notify-surfaces.json": ownerFile(), "notify-trust.json": ownerFile(),
  // A downgrade can leave these denials as the only copy until the phone tables are initialized again.
  "phone-revocations.tombstone.json": ownerFile(), "phone-ask-revocations.tombstone.json": ownerFile(),
  "limit-state.json": excluded("Engine reset times belong to this sign-in and are checked again after restore"),
  // Whether the first-run news ask happened and how it ended (news-signup.ts). An address sits in it only while
  // its one delivery is still owed, so it never travels in a backup. A restore still never re-asks in the chat:
  // the hello step's own latch is the saved name in config.json and setup.json.
  "news-signup.json": excluded("Whether the news signup was asked and how it ended, plus an address only while its delivery is owed; never in a backup"),
  // The random per-install id sent in the connected-apps token mint label
  // (electron/install-id.mjs). Random, never derived from hardware or a name;
  // kept across a backup and restore so the installation stays one identity.
  "install-id.json": { backup: "owner-file", why: "Random per-install id for the connected-apps token label; kept by a backup and restore so the installation stays one identity" },
  // The sidebar's section order, the same on every device (sidebar-order.ts).
  "sidebar-order.json": ownerFile(),
  // 1.0.4 SL-K (thread-follow-model.ts): proof that the one-time drop of chat model copies already ran on THIS bots.json. It travels
  // with bots.json: a 1.0.4 backup restored without it would run the drop again and erase a model the owner picked in a chat since,
  // when that pick equals the bot's model. A backup from before 1.0.4 has none, so its restore still runs the drop once.
  ".threads-follow-model-v1": { backup: "owner-file", why: "Marks that the one-time chat model cleanup already ran on these bots; kept with bots.json so a restore never runs it again over the owner's later picks" },
  // Which Terms/Privacy version the owner accepted and when (terms.ts). A
  // per-install legal record meant to survive a reinstall and a second device,
  // so a backup keeps it and a restore brings it back.
  "terms-acceptance.json": ownerFile(),
  // The approval decision log (decision-log.ts) and its one rotated file.
  // It is the owner's own record of what each bot was allowed or denied,
  // with command lines already passed through redactSecrets. It is no more
  // sensitive than messages.db, which holds the full commands and is backed
  // up the same way, encrypted with the owner's recovery key. It grants
  // nothing: approvals are decided from bots.json and routines.json, never
  // from this log, so restoring it restores history, not authority. Deleting
  // a conversation redacts its rows here just as it removes its messages.
  "decisions.ndjson": ownerFile(), "decisions.ndjson.1": ownerFile(),

  // Folders of owner work. skill-collection holds the skills the owner
  // imported or wrote in Settings > Skills (skill-collection.ts).
  "attachments": ownerFolder(), "artifact-files": ownerFolder(), "workspaces": ownerFolder(),
  // events/ also holds events/routine-runs/, the routine run history moved out
  // of routines.json in 0.1.62 (routine-runs-journal.ts). It sits inside an
  // owner folder every shipped release knows, so 0.1.61 still backs up after a
  // downgrade; restore suspends any run that was still pending.
  "skills": ownerFolder(), "skill-state": ownerFolder(), "checkpoints": ownerFolder(), "events": ownerFolder(),
  "skill-collection": ownerFolder(),
  // Reference-pack images, each stored once under its own sha256
  // (image-library.ts); the packs that name them live in messages.db.
  "image-reference-packs": ownerFolder(),

  "messages.db": { backup: "database", why: APPLICATION },
  "search.db": excluded("Derived message search index rebuilt from messages.db; holds trigrams of deleted messages until merged; never backed up or restored; deleted by restore and erase"),
  "search.db-wal": excluded("Derived message search index rebuilt from messages.db; holds trigrams of deleted messages until merged; never backed up or restored; deleted by restore and erase"),
  "search.db-shm": excluded("Derived message search index rebuilt from messages.db; holds trigrams of deleted messages until merged; never backed up or restored; deleted by restore and erase"),

  "messages.db-wal": { backup: "sidecar", why: APPLICATION },
  "messages.db-shm": { backup: "sidecar", why: APPLICATION },
  // The connected-app operation ledger (connected-app-journal.ts): records of
  // actions whose outcome may be unknown. An action that reached its app
  // stays done whichever computer asks next, so the records travel through a
  // consistent snapshot and a restore keeps them as unknown, still blocking
  // an equivalent request until the bot checks the app.
  "connected-app-ledger.db": { backup: "database", why: "Records of connected-app actions whose outcome may be unknown; kept so a restored computer does not repeat an action that already reached its app. A restore marks them not known to have finished, and the check tool can clear any that no longer apply" },
  "connected-app-ledger.db-wal": { backup: "sidecar", why: APPLICATION },
  "connected-app-ledger.db-shm": { backup: "sidecar", why: APPLICATION },
  "connected-app-ledger.db-journal": { backup: "sidecar", why: APPLICATION },
  // Bot phone calls (BOT-CALLS-1020 item 4): the owner's call history, owner-only transcripts and the caller settings revisions. Kept
  // in its own file so messages.db's schema stays as it is; captured through the same consistent SQLite snapshot.
  "phone-calls.db": { backup: "database", why: "The owner's phone call history, call transcripts and caller settings, so a restored computer keeps them" },
  "phone-calls.db-wal": { backup: "sidecar", why: APPLICATION },
  "phone-calls.db-shm": { backup: "sidecar", why: APPLICATION },
  "phone-calls.db-journal": { backup: "sidecar", why: APPLICATION },
  // The 1.0.26 memory core (server/memcore/door.ts memcoreFile): the owner's saved notes, the 1.0.24 bring-over row and what a forget still
  // owes. Captured through the same consistent SQLite snapshot and restored whole (MAIN-RULING :12105, the phone-calls.db precedent).
  "memcore.db": { backup: "database", why: "The bots' saved notes and what a forget still owes, so a restored computer keeps them and brings older memory over only once" },
  "memcore.db-wal": { backup: "sidecar", why: APPLICATION },
  "memcore.db-shm": { backup: "sidecar", why: APPLICATION },
  "memcore.db-journal": { backup: "sidecar", why: APPLICATION },
  // SR07 (DESIGN-MEMHOLD-1026 section 2): the rows the owner's Set aside button moved out of messages.db, kept whole. Captured through the same
  // consistent SQLite snapshot and restored whole, as memcore.db: a backup taken after the press holds the only copy of those rows.
  "memory-set-aside.db": { backup: "database", why: "The damaged memory rows the owner set aside, kept whole so a restored computer still has them" },
  "memory-set-aside.db-wal": { backup: "sidecar", why: APPLICATION },
  "memory-set-aside.db-shm": { backup: "sidecar", why: APPLICATION },
  "memory-set-aside.db-journal": { backup: "sidecar", why: APPLICATION },
  "memory-index.db-wal": { backup: "sidecar", why: APPLICATION },
  "memory-index.db-shm": { backup: "sidecar", why: APPLICATION },
  // Local worker open/reset markers travel with the disposable index, never
  // with restored authority. The index itself is retained encrypted only.
  "memory-index.db-walstop": excluded("Memory search worker stop marker; the index is rebuilt after restore review"),
  "memory-index.db-walok": excluded("Memory search worker seal marker; the index is rebuilt after restore review"),
  "memory-index.db-walattempt": excluded("Memory search worker open attempt marker; the index is rebuilt after restore review"),

  // Retained encrypted, never restored by themselves.
  "memory-index.db": { backup: "retained", why: "Consistent memory search projection retained encrypted only; rebuild from paused messages.db authority after review" },
  "decision-gate.jsonl": excluded("Release gate diagnostic observations; not restored"),
  "decision-queues": { backup: "retained", why: "Durable approval source data retained encrypted only; requests from the prior installation never resume after restore" },
  "library-proposals": { backup: "retained", why: "Library approval pins, owner taps and import journals retained encrypted only; restoring a backup never resumes a proposal" },
  "channels": { backup: "retained", why: "Channel bindings and receipt history retained encrypted only; re-pairing required before use" },
  "highlevel": excluded("HighLevel connection record (ids, location name and a token fingerprint, never the token) and change journal; not in a backup: the token is added again and the location checked again on the restored computer"),
  // MAIN 20:09Z: this formerly unclassified owner file must survive backup plus restore.
  "composio-admission.json": ownerFile(),
  "startup-background.json": { backup: "retained", why: "Startup preferences retained encrypted only; automatic startup is not restored" },
  "owner.json": { backup: "retained", why: "Cloud owner timezone preferences retained encrypted; review and apply them on the restored home" },
  "cloud-browser-profile-usage.json": excluded(TRUST),

  // Runtime and derived state.
  // PHONEAUD: which recent turns descended from a routine (automation-ancestry.ts). Never restored: a restored home starts without it, and every
  // reader treats a missing record as automation (no phone tools on that continuation or hop), so nothing is widened.
  "automation-ancestry.json": excluded("Per-turn automation ancestry for owner-only mounts; not restored, a missing record fails closed"),
  // Hand-offs of a stopped turn whose removal messages.db refused, until it is written (delegations.ts). A restore removes every queued hand-off itself.
  "handoff-removals.json": excluded("Hand-offs of a stopped turn still to be removed from the queue; a restore starts with an empty queue, so it is not restored"),
  "pip-tmp": excluded("Temporary reflection prompts, engine homes and logs; not restored. Durable continuity and reflection state is preserved in messages.db"),
  "messages.pre-memory-v2.db": excluded("Pre-upgrade copy of messages.db kept for manual 0.1.x rollback only; the live messages.db is the backed-up authority"),
  "messages.pre-memory-v4.db": excluded("Pre-upgrade memory v3 copy for manual reinstall; messages.db remains authoritative"),
  "messages.pre-memory-v3.db": excluded("Pre-upgrade copy of messages.db (memory v2) kept for a manual 0.1.60 reinstall only; the live messages.db is the backed-up authority"),
  "memory-upgrade-copies.json": excluded("Start-up note counting clean opens since each pre-upgrade copy appeared, so the copy is removed after 2 launches and 7 days; a missing note starts the count again"),
  "memory-upgrade-copies.json.tmp": excluded(LEFTOVER),
  "memory-upgrade-overall.json": excluded("Start-up note holding how far the memory upgrade got, so a restart's progress bar never moves back; removed when the upgrade finishes"),
  "memory-repairs.json": excluded("Start-up note naming the one-time memory repairs already run on this memory file (by its installation id); a missing note runs them again, and they change nothing a second time"),
  "memory-repairs.json.tmp": excluded(LEFTOVER),
  "memory-repairs-selfheal.json": excluded("Progress of the 1.0.21 memory repair, kept here only while memory-repairs.json cannot be read; a missing note walks the repair again, and it changes nothing a second time"),
  // 1.0.3 names the static scan found unclassified (each one stopped every backup once written):
  "env": excluded("Kept copy of the owner's login-shell environment (env-path.ts), used only when a fresh capture fails; the next capture writes it again, and it can hold secrets, so it is not restored"),
  "pending-grants.json": excluded("Remembered approvals still waiting for their answer to land (pending-grants.ts); no reader treats a row as a grant, and an unanswered one is simply asked again, so it is not restored"),
  "day-watch.json": excluded("Whether this install had its first run before \"Keep an eye on my day\" shipped (day-watch.ts); a missing record is decided again from setup.json, so it is not restored"),
  "setup-backup.json": excluded("The harness's record of the first-run backup step (setup-backup.ts); a missing record means the step is not owed, and a restored folder already has backups, so it is not restored"),
  "memory-upgrade-counts.json": excluded("Cache of the exact message counts the upgrade screen shows, keyed on messages.db's write revision; recounted when absent or stale"),
  // How far the start-up recovery of delegated replies an earlier build froze as withheld has read messages.db (frozen-replies.ts). Written
  // on every start. The recovery is idempotent (a restored reply is found by its id and left alone), so a missing note reads the file again
  // from the start and changes nothing a second time; it is keyed on rowids a restored copy need not keep, so it never travels.
  "frozen-replies-recovery.json": excluded("Start-up note saying how far the recovery of earlier withheld delegated replies has read; read again from the start when absent, changing nothing a second time"),
  "boot-progress.json": excluded("Start-up note naming the step before listen this start is in (server/boot-progress.ts); removed at listen, read by the next start when left behind"),
  // The newest Murage version that opened this data (shared/data-version-marker.mjs), so an older build can say which version to install.
  // It describes this folder only: a restore leaves the destination's own.
  "data-version.json": excluded("Which Murage version last wrote this data folder at the newest; written again by each start; not restored"),
  "memory-rescue.json.next": excluded(LEFTOVER),
  "memory-rescue.json": excluded("Start-up note naming the one rescue copy made when memory could not be read (1.0.22); local to this computer"),
  // P09 Export (project-export-folder.ts): one <project>.json per project naming the hidden folder an export is writing in the owner's work
  // folder, by path and this disk's device and inode numbers, so the next export removes only that folder. Those numbers mean nothing on
  // another computer and the folder is not in the data folder, so it never travels.
  "project-exports": excluded("Which unfinished export folder the next project export removes, by this computer's disk identity; local to this computer, not restored"),
  "memory-upgrade-status.json": excluded("Start-up note written while the memory upgrade runs (progress, or why it could not run); removed when the upgrade finishes"),
  // Installation-local recovery notice obligations must not replay in a restored installation.
  "fence-notices": excluded(RUNTIME),
  "native": excluded(RUNTIME), "decider-log": excluded("Decision-model call log (no message text); regenerates and expires after 180 days"), "pending-deletions.json": excluded(RUNTIME), "engine-index-pass-1026": excluded(RUNTIME), "memory-index": excluded(RUNTIME),
  // The settings overlays of running Claude turns (claude-private.ts): restated values, removed at turn end and at startup.
  "claude-private": excluded("Settings of a running Claude turn, removed when it ends and at startup; not restored"),
  // The owner's remembered answers to the Claude sign-in card (drivers/claude-signin-answers.ts): HMACs keyed by a per-install secret salt, so a
  // restored copy would match nothing and carry a salt that belongs to the old install. Never restored; the card asks again.
  // The empty working folder of each draft-only Claude turn (drivers/claude.ts claudeDraftOnlyCwd): one per thread, emptied before every
  // launch so no workspace settings load. Holds nothing of the owner's.
  "draft-only-cwd": excluded("Empty working folders of draft-only Claude turns, emptied before each launch; not restored"),
  "claude-signin-answers.json": excluded("Remembered answers to the Claude sign-in card, keyed by this install's own secret salt; not restored, the card asks again"),
  "models": excluded(RUNTIME), "logs": excluded(RUNTIME), "tmp": excluded(RUNTIME), "connector-tools-cache": excluded(DOWNLOADED), "browser-profiles": excluded(RUNTIME),
  "browser-engine": excluded(RUNTIME),
  "flux-memory-choice": excluded(RUNTIME),
  // The owner's press and "Not now" on the Grok plan card (grok-plan-move.ts). Each names one sign-in on this computer by its revision, and a
  // restore brings no sign-in back, so the card asks again there.
  "grok-plan-move.json": excluded(RUNTIME), "grok-plan-later": excluded(RUNTIME),
  "run": excluded(RUNTIME), "engine-compaction-marks.json": excluded(RUNTIME), "hosted-custody.jsonl": excluded(RUNTIME),
  "skills-bulk": excluded(RUNTIME), "skill-first-seen.db": excluded(RUNTIME), "backup-runs.json": excluded(RUNTIME),
  "model-catalogs": excluded("Cached engine model and thinking discovery per engine environment, refreshed from the installed engine at startup; never restored"),
  "browser-window": excluded("Downloaded Chrome and machine-bound package verification evidence; downloaded and verified again when needed, not restored"),
  "engine-redo": excluded("Crash journal of a coding-engine history rewrite (offsets and fill kinds, never any text); finished at the next start and removed; not restored"),
  "mailbox-sealed-media": excluded(RUNTIME), "settings-journal.json": excluded(RUNTIME), "no-limits-move.json": excluded(RUNTIME),
  // Handoff budgets that expire after 24 hours (coordination-budget.ts) and
  // who holds each native browser session (browser-control.ts).
  "coordination-roots.json": excluded(RUNTIME), "browser-control.json": excluded(RUNTIME),
  // Routine ceilings of queued shared requests (shared-work.ts). A restore
  // expires every queued request, so there is nothing for these to cap.
  "shared-routine-authority.json": excluded("Routine ceilings for queued shared requests; a restore expires those requests, so not restored"),
  // The last complete connected-apps catalog (app-catalog.ts): public app
  // names, blurbs and logo links, served at first paint and fetched again
  // when stale. Holds no account and no credential (plan 4.3).
  "connected-apps-catalog.json": excluded(RUNTIME),
  // The last few Claude CLI running-cost states per session
  // (drivers/claude.ts, upstream #1891), so the first turn after a --resume
  // is booked at its own cost. Losing it only books that turn whole.
  "claude-cost-history.json": excluded(RUNTIME),
  // The last known connected-accounts list (connected-inventory.ts): slugs,
  // account ids, aliases and statuses for one credential. Refetched on the
  // restored computer, and never shown to another account.
  "connected-apps-inventory.json": excluded(RUNTIME),
  // Reconnect observations, probe cooldowns and notification receipts belong to
  // this installation's credentials and incident IDs. A restored installation
  // checks its own connections instead of replaying stale incidents or pages.
  "connector-health.json": excluded("Installation-local connector health, probe state and reconnect incidents; checked again after restore"),
  "connector-notice-receipts.json": excluded("Installation-local connector notification receipts and retry attempts; not restored"),
  "bus-spill": excluded("Over-bound events parked by an earlier build; removed at start, never restored"),
  "skill-index.db": excluded(DERIVED_SKILLS), "skill-index.db-wal": excluded(DERIVED_SKILLS),
  "skill-index.db-shm": excluded(DERIVED_SKILLS), "skill-index.db-journal": excluded(DERIVED_SKILLS),
  // Downloads Murage fetches again on demand: model catalogs, managed engine
  // binaries, the team-library catalog copy, the memory embedding model, the
  // pinned agent-browser binary, the signed announcements feed and each bot's
  // engine "/" commands as last reported.
  "provider-catalogs": excluded(DOWNLOADED), "managed-engines": excluded(DOWNLOADED), "team-library": excluded(DOWNLOADED),
  "memory-model": excluded(DOWNLOADED), "tools": excluded(DOWNLOADED), "announcements-cache": excluded(DOWNLOADED),
  "engine-commands.json": excluded(DOWNLOADED),
  // The engine the last start chose (default-engine.ts): a start-up speed cache that the probe rewrites on every start, so a restore has nothing to bring back.
  "default-engine.json": excluded(RUNTIME),
  // The last definitive bot email capability answer for the saved Flux key (email/caps-file.ts, keyed by a fingerprint, never the key): a
  // start-up cache the probe rewrites on every definitive read; it describes the key, not the data, so a restore has nothing to bring back.
  "email-capabilities.json": excluded(RUNTIME), "email-capabilities.json.tmp": excluded(LEFTOVER),
  // When the bundled memory model first verifies, records indexed without a model are re-queued once (memory/model-adoption.ts);
  // this marker records that it finished. The memory index is not restored, so a restored computer runs the catch-up again.
  "memory-model-adopted.json": excluded("Marker that the memory model's one-time catch-up finished; run again on the restored computer, so not restored"),
  // Its temp file before the rename (writeMarker); a crash between the two leaves it behind.
  "memory-model-adopted.json.tmp": excluded(LEFTOVER),
  // "Leave paused" on the learning-paused Inbox item (inbox-learning-paused.ts): the one month it was set aside for. It clears
  // itself when the month changes; after a restore the item is simply asked again.
  "cloud-signin-offers.json": excluded("Which \"sign this bot in and use it\" offers the owner dismissed on a Cloud home (cloud-home/signin-offers.ts); names only, and an offer that comes back is simply dismissed again, so it is not restored"),
  "cloud-signin-offers.json.tmp": excluded(LEFTOVER),
  "learning-paused-left.json": excluded("This month's Leave paused choice on the learning-paused item; clears itself when the month changes, so not restored"),

  // Trust Murage asks for again on a restored computer: the host identity,
  // folders the owner trusted, and the stop line's remembered recipients
  // (stop-line-state.ts), which decide when a send needs no card.
  "door-identity": excluded(TRUST), "folder-trust.json": excluded(TRUST), "stop-line": excluded(TRUST),
  // The random id tester feedback carries (feedback-relay.ts), so the team can tell one install's notes from another's.
  // Not a credential; a restored computer simply makes a new one.
  "feedback-install-id": excluded("Random feedback id, made again when missing; not restored"),

  // Credentials and pairings, made again on the restored computer: Claude
  // account config dirs, the Hermes engine home, the dev harness broker token,
  // local model servers with their keys, the browser engine's encryption key
  // (browser-engine.ts; it only opens browser state that is not restored
  // either), the Telegram pairing (telegram-service.ts; the token itself is
  // in the credential store) and restored connection profiles.
  "credentials.bin": excluded(CREDENTIAL), "companion": excluded(CREDENTIAL), "connection-profiles": excluded(CREDENTIAL),
  "providers": excluded(CREDENTIAL), "flux-hermes-home": excluded(CREDENTIAL), "flux-composio-broker-token.json": excluded(CREDENTIAL),
  "local-models": excluded(CREDENTIAL), "browser-engine-key": excluded(CREDENTIAL), "telegram": excluded(CREDENTIAL),
  // Plan-lock hold release record (flux-model-access.ts, H145 I1): the newest successful start per Flux connection, key revision and
  // model. Its keys name connections in "providers", which is not restored either, so a restored hold waits for fresh proof on its route.
  "flux-model-access.json": excluded("Which Flux routes last answered on this computer, keyed by connections that are added again; not restored"),
  // WhatsApp linked-device session (channels/whatsapp/bridge.ts): the encrypted auth records, the inbound and outbound
  // journals and the media cache. The records are useless without the key in the desktop credential store, which
  // does not travel either, so a restored installation relinks (channels/ stays retained: it holds no secret).
  "whatsapp": excluded(CREDENTIAL),
  // Signal device keys, ingress, logs and temporary files stay on this computer; restored installations relink.
  "signal": excluded(CREDENTIAL),
  ".signal-owner-only.json": excluded("Windows Signal permission bootstrap completed on this installation; permissions are checked afresh after restore"),
  // Murage for Chrome (browser-extension-integration.ts, index.ts): paired
  // external clients, their generated pairing files and the extension's
  // shared tabs and site choices. Each belongs to this computer's browser, so
  // a restored installation re-pairs and re-shares (BROWSER_EXTENSION_FILES).
  // What a bot learned from prospects and customers (bot-learning.ts
  // learningLocalPath): stays on this computer, so no backup, restore, bot
  // package or export carries it. A restored installation starts it empty.
  "learning-local": excluded("What a bot learned from prospects and customers stays on this computer; not backed up or restored"),
  "browser-extension": excluded(CREDENTIAL),
  // Home supervision owns these outside ordinary workspace restoration.
  ".murage-home-machine": excluded(TRUST),
  // The root-owned scratch directory murage-control's data-write readiness check writes one temp file in and removes
  // (cloud-home/home-volume-spec.ts prepareHealthProbeDir, run by deploy/cloud-home/murage-home-launch.py). Empty between checks; made again on every home start.
  // The ops-event spool the server writes alerts to for murage-control (home-events.ts, supervisor.ts prepareHomeEventsDir); consumed within a heartbeat.
  ".murage-events": excluded("Ops-event spool, collected by murage-control within a heartbeat; not restored"),
  ".murage-health": excluded("Readiness check scratch directory, made again on every home start; not restored"),
  // Sentinel's producer input root (1.0.9, GAP-SENTINEL-109 section 3.3): minute counter windows, sealed database
  // statistics, the backup status manifest and their temporary or rotated children, all below this one folder. Every
  // child is rebuilt from fresh observations, so a backup leaves the whole tree out and a restore never writes it back.
  "health": excluded("Runtime health metadata, rebuilt from minute counters, periodic statistics and committed receipts; not backed up or restored"),
  // Sentinel's delivery ledger (server/sentinel/delivery.ts): which Health pages this installation already showed, held
  // back or could not confirm, and the last daily digest. A restore never brings it back, and a missing ledger starts
  // after everything already committed, so no page is ever shown twice.
  "sentinel-delivery.json": excluded("Health notification receipts and the last daily health summary; runtime state, not restored, so no page repeats"),
  // The key Sentinel's producer makes its opaque installation-local tokens with (health/publisher.ts loadTokenKey): kept beside
  // health/, never inside it, so the scanner never reads it. Made again when absent; tokens made after that are new ones.
  "health-key": excluded("Key for the opaque tokens in the health metadata, made again when absent; not backed up or restored"),
  "secrets": excluded(CREDENTIAL), "server-home": excluded(CREDENTIAL), "proxy": excluded(RUNTIME),
  // A Cloud home's connection to the owner's own server (cloud-home/own-server.ts): its ssh key, ssh config, known hosts and the
  // connection record. Connected again on the restored home.
  "own-server": excluded(CREDENTIAL),
  // Murage for Chrome's runtime folder (browser-extension-paths.ts): the broker socket, its token
  // file and the launcher config the browser's helper reads. Made again on every start.
  "bx-run": excluded(CREDENTIAL),

  // Written by a restore into the installation it made. Restore refuses these
  // names inside an archive (installation-restore-preparation.ts
  // RESERVED_RESTORE_FILES), so they can only ever be left out.
  "restore-review.json": excluded(RESTORE_MARKER), "restored-connections.json": excluded(RESTORE_MARKER), "restore-provenance.json": excluded(RESTORE_MARKER),
  "recovery-quarantine": excluded(RESTORE_MARKER),

  ".DS_Store": excluded(OS_METADATA), "Thumbs.db": excluded(OS_METADATA), "desktop.ini": excluded(OS_METADATA),

  // Workspaces bind-mounted into a local VM (container-computer.ts) also hold native browser profiles the installation lease cannot
  // quiesce. They are left out and listed, never stored (1.0.24 q1024-s-data: refusing them stopped every backup from the first use of
  // the container computer on, and nothing ever removes the folder); the damaged-installation export already left them out.
  "vm-home": excluded(VM_WORKSPACE), "vm-homes": excluded(VM_WORKSPACE),
  // An interrupted bot-package import is recovered at the next start. Until
  // then bots.json may sit between two rosters, so it stays refused.
  ".package-import-transaction": { backup: "refused", why: "Bot import not yet recovered", code: "BACKUP_UNCLASSIFIED_COMPONENT" },
});

/** What Murage writes inside DATA_DIR/browser-extension, all left out of a
 * backup with the folder. data-dir-inventory.test.ts fails on a new name. */
export const BROWSER_EXTENSION_FILES: Readonly<Record<string, string>> = Object.freeze({
  "clients.json": "Paired external clients and their credential hashes; clients pair again after a restore",
  "client-configs": "Private pairing files handed to external clients; made again when a client pairs",
  "state.json": "Shared tabs, site choices and Stop state for the connected browser; shared again after a restore",
  "approvals.json": "Cards a bot is still waiting on (answerable for 24 hours, restart included): which step, which browser connection, never what it would type; closed after a restore",
  "sites.json": "The approved sites list for each bot and browser profile (Allow, Ask, Never); chosen again on this computer after a restore",
  "activity": "What each bot did in the browser, one log per connection (action, site, level, decision, never typed text); kept 30 days on this computer only",
  "native-host": "The helper launcher and receipt registered with this computer's browsers; registered again with Connect",
  "pay-cards.json": "Full-access pay and terms cards a bot is waiting on (merchant, item, amounts shown by the page, state), never card numbers; closed after a restore",
});

export const BOT_CREATE_JOURNAL_NAME = /^\.bot-create-[a-f0-9-]{36}\.json$/;
export const PROJECT_PRUNE_COPY_NAME = /^project-rows-before-prune-\w+\.db(?:-journal|-wal|-shm)?$/;
export const PROJECT_PRUNE_PARTIAL_NAME = /^project-rows-before-prune-\w+\.db\.partial(?:-settle)?(?:-journal|-wal|-shm)?$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Names with a variable part. `example` is a real instance, checked by the test. */
export const DATA_DIR_PATTERNS: ReadonlyArray<{ pattern: RegExp; entry: DataDirEntry; example: string }> = Object.freeze([
  { pattern: BOT_CREATE_JOURNAL_NAME, entry: { backup: "refused", why: "Bot create not yet recovered", code: "BACKUP_UNCLASSIFIED_COMPONENT" }, example: ".bot-create-00000000-0000-4000-8000-000000000001.json" },
  { pattern: new RegExp(`^composio-admission\\.json\\.${UUID}\\.tmp$`), entry: DATA_DIR_ENTRIES["composio-admission.json"]!, example: "composio-admission.json.00000000-0000-4000-8000-000000000001.tmp" },
  // Legacy per-thread transcripts, projected like the other records.
  { pattern: /^messages-[\w-]+\.json$/, entry: record(), example: "messages-thread-1.json" },
  // The same transcript once message-db.ts has imported it into messages.db: renamed, never deleted, as the owner's one-time
  // copy of what was imported, and so the import never runs again. It is the legacy record it was, so it is projected,
  // checked and expired like one and comes back under the same name (a restore that dropped the suffix would import it twice).
  { pattern: /^messages-[\w-]+\.json\.imported$/, entry: record(), example: "messages-thread-1.json.imported" },
  // mkdtemp scratch for a memory evolution run (index.ts) and a package
  // import's staging (bot-package-import.ts), and a stale permission socket
  // (procs.ts brokerSocketPath).
  { pattern: /^(?:\.memory-evolution-|\.package-import-)[A-Za-z0-9]{6}$/, entry: excluded(LEFTOVER), example: ".memory-evolution-a1B2c3" },
  { pattern: /^perm-[\w-]+\.sock$/, entry: excluded(LEFTOVER), example: "perm-a1b2c3.sock" },
  // THRUST-BACKUP 1.0.19: the script-access grants' temp (mcp-grants.ts, `<file>.<8 hex>.tmp`) can hold a grant the owner has since revoked: like
  // mcp-grants.json itself it never travels, so a restore cannot bring a revoked grant back.
  { pattern: /^mcp-grants\.json\.[a-f0-9]{8}\.tmp$/, entry: excluded("Interrupted save of the script access grants; can hold a grant the owner revoked, so never in a backup"), example: "mcp-grants.json.0f8e2b1a.tmp" },
  // A pre-upgrade copy still being written (memory/schema.ts renames it to its
  // final name only when whole; a killed start leaves this behind and the next
  // start deletes it), and the status note's own temp file.
  { pattern: /^messages\.pre-memory-v[234]\.db\.partial(?:-settle)?(?:-journal|-wal|-shm)?$/, entry: excluded(LEFTOVER), example: "messages.pre-memory-v3.db.partial-journal" },
  { pattern: /^memory-upgrade-(?:overall|counts)\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "memory-upgrade-overall.json.4242.tmp" },
  { pattern: /^boot-progress\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "boot-progress.json.4242001.tmp" },
  { pattern: /^memory-upgrade-status\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "memory-upgrade-status.json.4242.tmp" },
  { pattern: /^data-version\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "data-version.json.4242.tmp" },
  // A skill index build stopped before its rename (skill-search.ts).
  { pattern: /^skill-index\.db\.\d+\.[a-z0-9]{1,8}\.tmp(?:-journal|-wal|-shm)?$/, entry: excluded(DERIVED_SKILLS), example: "skill-index.db.1268.ffjn5f.tmp" },
  // writeFileAtomic (atomic.ts) writes `<name>.<pid>.<uuid>.tmp` beside the
  // file and renames it over; a crash between the two leaves it behind.
  { pattern: new RegExp(`^[^/\\\\]+\\.\\d+\\.${UUID}\\.tmp$`), entry: excluded(LEFTOVER), example: "about-me.md.4242.0f8e2b1a-3c4d-4e5f-8a9b-0c1d2e3f4a5b.tmp" },
  // S5 data-roots.ts writeRecord: `.murage-root.json.<uuid>.tmp` beside the root record, renamed over it (no pid in the name)
  { pattern: new RegExp(`^\\.murage-root\\.json\\.${UUID}\\.tmp$`), entry: excluded(LEFTOVER), example: ".murage-root.json.0f8e2b1a-3c4d-4e5f-8a9b-0c1d2e3f4a5b.tmp" },
  // The desktop app saves config.json (secureComposioConfig,
  // secureWorkspaceConfig) and the startup settings (savePreferences) through
  // `<name>.<pid>.tmp` and a rename (electron/main.mjs). A crash between the
  // two leaves that name; it is a partial copy of a file that is backed up.
  // The sign-in answers file's own write-then-rename temp (claude-signin-answers.ts): `<name>.<8 hex>.tmp`; it holds the install's salt.
  { pattern: /^claude-signin-answers\.json\.[a-f0-9]{8}\.tmp$/, entry: excluded(LEFTOVER), example: "claude-signin-answers.json.0f8e2b1a.tmp" },
  { pattern: /^(?:config|startup-background|notify-origin|notify-surfaces|notify-trust)\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "startup-background.json.48213.tmp" },
  // Connector notice receipts use the desktop's same pid-and-rename format.
  { pattern: /^connector-notice-receipts\.json\.\d+\.tmp$/, entry: excluded(LEFTOVER), example: "connector-notice-receipts.json.4242.tmp" },
  // A bot-package import's per-file replacement (package-import-transaction.ts).
  { pattern: /^[^/\\]+\.package-[\w-]+\.tmp$/, entry: excluded(LEFTOVER), example: "bots.json.package-0f8e2b1a.tmp" },
  // A memory index that failed its integrity check is set aside and rebuilt
  // (memory/index.ts). The copy is derived from messages.db.
  { pattern: /^memory-index\.db\.corrupt-\d+(?:-wal|-shm)?$/, entry: excluded("Damaged memory search index set aside and rebuilt from messages.db; not restored"), example: "memory-index.db.corrupt-1790000000000" },
  // A memory core file that failed its check is set aside and a new one made (memcore/index.ts). It may hold words of notes the owner
  // forgot, so it never travels in a backup.
  { pattern: /^memcore\.db\.corrupt-\d+(?:-wal|-shm)?$/, entry: excluded("Damaged memory core file set aside; it may hold forgotten notes, so it is not restored"), example: "memcore.db.corrupt-1790000000000" },
  // An unreadable handoff-budget file set aside at startup (coordination-budget.ts).
  { pattern: /^coordination-roots\.json\.invalid-\d+$/, entry: excluded("Unreadable handoff-budget file set aside; not restored"), example: "coordination-roots.json.invalid-1790000000000" },
  // A consistent copy of messages.db taken before the boot-time project-row
  // prune (project-migration.ts). Kept for a manual rollback only; the live
  // messages.db is the backed-up authority. Its side files are the same copy's.
  { pattern: PROJECT_PRUNE_COPY_NAME, entry: excluded("Copy of messages.db taken before the start-up project-row prune; kept for manual rollback only, not restored"), example: "project-rows-before-prune-1790000000000.db" },
  // That copy still being settled (settle-copy.ts) before its rename; a killed start leaves it and the next start deletes it.
  { pattern: PROJECT_PRUNE_PARTIAL_NAME, entry: excluded(LEFTOVER), example: "project-rows-before-prune-1790000000000.db.partial-journal" },
]);

/** What a backup does with this top-level data-folder name; undefined when unknown. */
export function classifyDataDirEntry(name: string): DataDirEntry | undefined {
  if (Object.hasOwn(DATA_DIR_ENTRIES, name)) return DATA_DIR_ENTRIES[name];
  return DATA_DIR_PATTERNS.find(item => item.pattern.test(name))?.entry;
}

const namesOf = (...kinds: DataDirBackup[]) => Object.freeze(Object.entries(DATA_DIR_ENTRIES).filter(([, entry]) => kinds.includes(entry.backup)).map(([name]) => name));
/** Required JSON records. */
export const DATA_DIR_RECORDS = namesOf("record");
/** Everything the restorable stage copies when present. */
const RESTORABLE_KINDS = ["record", "owner-file", "owner-folder", "database"] as const satisfies readonly DataDirBackup[];
export const DATA_DIR_RESTORABLE = namesOf(...RESTORABLE_KINDS);
/** The one allow-list for both sides: a backup stores, and a restore installs, a top-level
 * name only when its exact row (an entry or a pattern) is one of these kinds. */
export function isRestorableDataDirName(name: string): boolean {
  const kind = classifyDataDirEntry(name)?.backup;
  return kind !== undefined && (RESTORABLE_KINDS as readonly DataDirBackup[]).includes(kind);
}

// ---------------------------------------------------------------------------
// THE RULE for a top-level name `classifyDataDirEntry` does not know (1.0.4).
//
// A name that is not an exact row of the list above (DATA_DIR_ENTRIES or
// DATA_DIR_PATTERNS) is never stored, under any name, file or folder alike:
// the backup leaves it out, keeps going, and lists it to the person after the
// backup with where it is ("not recognised by Murage, so the backup leaves it
// out"). Nothing is guessed from the name: a stray copy of a key-bearing file
// can carry any name at all (`myconfig.json`, `backup.tar`, `env2`), and only
// an exact row has a backup rule that knows what its bytes hold. Since it is
// never stored, a restore never writes it back. The file itself stays where
// it is; nothing is deleted.
//
// 1.0.3 stopped the whole backup on such a name (BACKUP_UNCLASSIFIED_COMPONENT),
// so one leftover file meant no backup at all. Exact rows keep their own
// handling, including the names Murage knows to refuse.
// ---------------------------------------------------------------------------
/** What a backup does with this top-level name, ALWAYS answering (see the rule above). */
export function classifyDataDirEntryForBackup(name: string): DataDirEntry {
  return classifyDataDirEntry(name) ?? { backup: "excluded", why: UNRECOGNISED_WHY, skip: "unrecognised" };
}
