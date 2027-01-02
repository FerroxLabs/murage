// The differences Murage makes on purpose. Everything else is a loss or an
// unwanted change. A rule names what may differ, when, and why. "restored" is
// read before Murage opens the copy; "opened" after one normal start and stop.
// Where a value decides, the last part of a rule checks it.
import { uptimeMs } from "../../electron/data-dir-lease.mjs";

const id = "[0-9a-f]{8}-[0-9a-f-]{27}";
const none = value => value === undefined || value === null || value === false || value === 0 || value === "" || typeof value === "object" && Object.keys(value).length === 0;
// "approvePeerComms" on means it asks first; "rewound" makes the engine read the chat again.
const off = (_was, is, line) => none(is) || ["off", "ask", "idle"].includes(is) || is === true && /(?:approvePeerComms|rewound)$/.test(line);
/** The old row may only go when exactly one new, whole row stands in its place. */
const oneFresh = (after, prefix, whole) => {
  const rows = Object.values(after["messages.db"].transcript_index_state).filter(row => row.name.startsWith(prefix));
  return rows.length === 1 && whole.test(rows[0].name) && rows[0].done === 1 && rows[0].cursor === 0 && rows[0].skipped === 0;
};
const rules = [
  // What a restore does so that nothing starts working by itself.
  ["restored|restored and opened", /^changed bots\.json > [^>]+ > (?:tasks > [^>]+ > )?autoApprove: true -> false$/, "a restored bot asks again"],
  ["restored|restored and opened", /^(?:added|changed) bots\.json > [^>]+ > (?:tasks > [^>]+ > )?(?:activity|alwaysAllow|approvePeerComms|autoReview|autoStartVps|browser|browserGrantMigrated|busy|composio|computer|rewound|speakReplies|useMyChrome|autoApprove)$/, "a missing permission is written down as off", off],
  ["restored|restored and opened", /^lost bots\.json > [^>]+ > (?:tasks > [^>]+ > )?resumeCursors > /, "an engine session belongs to the old computer"],
  ["restored|restored and opened", /^changed config\.json > (?:features > browser|instances > [^>]+ > enabled): true -> false$/, "engines and the browser wait for the owner"],
  ["restored|restored and opened", /^lost config\.json > instances > [^>]+ > config > apiKey$/, "keys are entered again"],
  ["restored|restored and opened", /^lost config\.json > instances > [^>]+ > config$/, "keys are entered again", was => Object.keys(was).every(key => key === "apiKey")],
  ["restored|restored and opened", /^added config\.json > (?:instances > \w+|features > skillRecorder)$/, "built-in engines are listed as off", (_was, is) => is === false || is.enabled === false],
  ["restored|restored and opened", /^changed routines\.json > routines > [^>]+ > enabled: true -> false$/, "a restored routine waits for the owner"],
  ["restored|restored and opened", /^added routines\.json > routines > [^>]+ > alwaysAllow$/, "routine grants are given again", off],
  ["restored|restored and opened", /^lost routines\.json > routines > [^>]+ > permissionMode$|^changed routines\.json > routines > [^>]+ > permissionMode: "auto" -> "ask"$/, "the routine follows its bot, which asks again"],
  ["restored|restored and opened", /^added (?:restore-review|restored-connections)\.json$/, "the note that this copy waits for review"],
  ["restored|restored and opened", /^changed messages\.db > memory_meta > \[1\] > (?:mode: "active" -> "paused"|policy_revision: )/, "memory waits for the owner"],
  ["restored|restored and opened", /^lost folder-trust\.json$/, "a backup leaves out which folders this computer trusts, the owner is asked again (installation-fidelity-snapshot.test.ts)"],
  ["restored|restored and opened", /^(?:lost|added) messages\.db > memory_revoke_jobs > \[\d+\]$/, "finished jobs of the old computer go, pausing memory writes its own", was => !was || was.state === "done"],
  ["restored|restored and opened", /^added messages\.db > memory_deny_object > \["record",/, "the carried Forget blocks that record in the copy", (_was, is, _line, after) =>
    is.kind === "record" && Object.values(after["messages.db"].memory_tombstones).some(row => row.target_type === "record" && row.target_id === is.id)],
  // An update from the release that wrote the data, seen when this version opens the original.
  ["forgotten and opened", /^changed bots\.json > [^>]+ > hostComputerConsent: "allowed" -> "ask"$/, "an old answer from before the card is asked again once (host-computer-consent.ts)"],
  ["forgotten and opened|restored|restored and opened", /^changed messages\.db > memory_meta > \[1\] > schema_version: /, "a newer layout", (was, is) => is > was],
  [".*opened", /^(?:lost|added|changed) messages\.db > memory_recall_(?:contexts|storage|thread_readers|views|view_records|view_scopes|view_terms) > /, "search data kept ready for one engine session, built again when needed"],
  ["forgotten and opened", /^added messages\.db > memory_tombstones > /, "Forget marks the note line, so an old notebook cannot bring it back (forget.ts)", (_was, is) => is.target_type === "import" && is.reason === "notebook-complete"],
  ["forgotten and opened", /^added messages\.db > memory_revoke_audience > \[-2\]$/, "one fixed row this version adds (lineage-types.ts)"],
  ["forgotten and opened", /^lost search\.db$/, "an earlier build's search index, made from the chats (database.ts)"],
  // Records of one running installation. They are made again and hold no owner work.
  [".*", /^(?:added|lost|changed) (?:\.murage-root\.json|\.threads-follow-model-v1|day-watch\.json|default-engine\.json|engine-index-pass-\d+|env\/|events\/(?:routines\.json\.pre-pin|\.retention-v1)|frozen-replies-recovery\.json|health-key|health\/|last-boot\.json|mcp-access\.token|memory-repairs\.json|memory-upgrade-|sentinel-delivery\.json|skill-index\.db|setup-backup\.json)/, "state of one running installation"],
  [".*opened", /^added (?:browser-modes\.json|connected-app-ledger\.db|outside-state\.jsonl|setup\.json)/, "a record made at the first start"],
  [".*", /^(?:added|lost|changed) messages\.db > (?:app_write_revision|chats_gen|inbox_(?:raw|keys|items|counts|projection_state|fill_deferred)|index_overrun|line|memory_lineage_lsn_meta|memory_lsn|memory_open_turns_build|memory_recall_changes|memory_recall_epoch|memory_revocation_index_build|memory_session_change_log|memory_session_checks|msg_branch|restore_holds|seg|send_restore_generation|speech_clock|thread_key|thread_summary|upgrade_integrity_pass)(?: > |$)/, "counters, queues and search data derived from the rows above"],
  ["forgotten and opened|restored and opened|refused and opened", /^changed messages\.db > transcript_index_state > \["notebook_run:(?:[0-9a-f]{64}|unknown)"\] > cursor: /, "opening samples the computer's uptime for writer recovery (forget-one.ts)",
    (was, is) => Number.isSafeInteger(was) && was >= -1 && Number.isSafeInteger(is) && is >= -1 && is <= (uptimeMs() ?? -1)],
  ["restored and opened", /^added messages\.db > transcript_index_state > \["rebase_roots:(?:attachments|artifacts):[a-f0-9]{32}"\]$/, "paths checked at the new location",
    (_was, is) => is.done === 1 && Number.isInteger(is.cursor) && Number.isInteger(is.skipped)],
  ["restored", /^changed messages\.db > transcript_index_state > \["thread_summary"\] > (?:done|cursor): \d+ -> 0$/, "restore restarts the summary scan"],
  ["restored", /^added messages\.db > transcript_index_state > \["search_owner"\]$/, "restore rotates the search owner",
    (_was, is) => new RegExp(`^${id}$`).test(is.done) && is.cursor === 0 && is.skipped === 0],
  ["forgotten and opened|restored|restored and opened", /^(?:lost|added) messages\.db > transcript_index_state > \["forget_stamp_1026:/, "a Forget or restore replaces the retry stamp with a fresh one",
    (_was, _is, _line, after) => oneFresh(after, "forget_stamp_1026:", new RegExp(`^forget_stamp_1026:\\["${id}"\\]$`))],
  [".*opened", /^(?:lost|added) messages\.db > transcript_index_state > \["waiting_reply:/, "each start makes a new key for replies kept while the database is busy (waiting-replies.ts); it holds no words",
    (_was, _is, _line, after) => oneFresh(after, "waiting_reply:", /^waiting_reply:[0-9a-f]{64}$/)],
  [".*", /^changed messages\.db > bot_call_settings > \["fact_scan_from"\] > value: /, "where the next scan starts"],
  [".*", /^(?:added|lost|changed) messages\.db > memory_scope_bindings > \["(?:memory-|notebook-migration-done)/, "the memory upgrade's own bookmarks"],
  [".*opened", /^lost bots\.json > [^>]+ > (?:tasks > [^>]+ > )?resumeCursors > /, "a start ends an engine session the memory check cannot vouch for (server/memory/keepall-unwedge.ts); the chat itself stays"],
  [".*opened", new RegExp(`^added messages\\.db > memory_scopes > \\["${id}"\\]$`), "the scope of a bookmark"],
  [".*opened", /^added messages\.db > \w+$/, "a table this version adds"],
  [".*opened", /^added outside-state\.jsonl > line \d+$/, "each start writes one line"],
  [".*opened", /^added bots\.json > [^>]+ > (?:tasks|browserMode|browserSelectionRevision|chiefEpoch|hostComputerConsent|hostConsentMigrated|selectionRevision|turnStateBase|unread|tasks > [^>]+ > unread|voice|voiceAssigned)$/, "a field this version adds", (_was, is, line) => !/hostComputerConsent$/.test(line) || none(is) || is === "ask"],
  [".*", /^(?:added|lost|changed) (?:bots\.json > [^>]+ > turnStateBase|routines\.json > (?:runsCommit|stateGeneration))(?:: |$)/, "which journal lines belong to this file"],
  [".*", /^changed routines\.json > routines > [^>]+ > nextRunAt: /, "the next time is worked out again"],
  [".*opened", /^added (?:routines\.json > (?:routineRequestReceipts|routines > [^>]+ > (?:attachments|permissionExplicit|permissionMode))|config\.json > (?:profile > subject|settingsDefaultMode))$/, "a field this version adds"],
];

/** Faults of the app already on the list, each with its row. They never count as explained: the run stays red until they are gone. */
const known = [
  ["RESTOREMODE-1029", "restored|restored and opened", /^lost config\.json > settingsDefaultMode$/],
];

const row = (data, line) => at(data, line.split(" > ").slice(0, 3).join(" > ").replace(/^changed /, "lost "));
const at = (data, line) => line.replace(/^changed (.*?): .*$/s, "$1").replace(/^(?:lost|added) /, "").split(" > ").reduce((value, key) => value?.[key], data);
const empty = value => value && typeof value === "object" && Object.keys(value).length === 0;
const applies = (phases, phase) => new RegExp(`^(?:${phases})$`).test(phase);

/** The differences no rule names. `gaps` collects the known faults this row met. */
export function unexplained(found, before, after, phase, gaps = new Set()) {
  return found.filter(line => {
    // An empty table or list holds nothing to lose or to add.
    if (line.startsWith("lost ") && empty(at(before, line)) || line.startsWith("added ") && empty(at(after, line))) return false;
    const fault = known.find(([, phases, pattern]) => applies(phases, phase) && pattern.test(line));
    if (fault) { gaps.add(fault[0]); return false; }
    return !rules.some(([phases, pattern, , allowed]) => applies(phases, phase) && pattern.test(line) && (!allowed || allowed(at(before, line), at(after, line), line, after)));
  });
}

// Closing immediately after Forget can leave this record's revocation job partway through cleanup.
function pendingTarget(record, after, line) {
  if (!line.startsWith("added messages.db > memory_revocation_targets > ")) return false;
  const target = row(after, line);
  if (target?.id !== record || !(target.kind === "r" && target.rev === -1 || target.kind === "terms" && target.rev === 1)) return false;
  const binding = after["messages.db"].memory_scope_bindings[JSON.stringify(["memory-revocation:" + target.job_id])];
  if (binding?.subject_id !== "memory-revocation") return false;
  const job = JSON.parse(binding.intent);
  return job.id === target.job_id && job.record?.id === record;
}

/** What the owner's Forget of one record may touch in the original, and nothing else. */
export const forgotten = (record, before, after, line) => /^changed messages\.db > memory_meta > \[1\] > (?:deletion_epoch|policy_revision): /.test(line)
  || pendingTarget(record, after, line)
  || /^(?:added|changed|lost) messages\.db > memory_(?:records|record_details|record_keys|tombstones|deny|deny_object|revoke_jobs) > /.test(line)
    && (line + JSON.stringify([row(before, line), row(after, line)])).includes(record);

/** What a copy must give after the owner forgot something later: the saved data, with the forgetting done. */
const forgetWrites = ["memory_records", "memory_record_details", "memory_record_keys", "memory_tombstones", "memory_deny"];
export function afterForget(saved, live) {
  const was = saved["messages.db"], now = live["messages.db"];
  const meta = Object.fromEntries(Object.entries(was.memory_meta).map(([key, row]) => [key, { ...row, deletion_epoch: now.memory_meta[key].deletion_epoch }]));
  return { ...saved, "messages.db": { ...was, memory_meta: meta, ...Object.fromEntries(forgetWrites.filter(name => now[name]).map(name => [name, now[name]])) } };
}
