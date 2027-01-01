const byId = id => document.getElementById(id);
const buttons = [...document.querySelectorAll("button[data-action]")];
let current = null, pending = false;
const recoveryMessage = state => (state.context?.returnRevoked ? state.context?.updateMessages?.["return-revoked"] : state.context?.updateMessages?.[state.error]) ?? globalThis.murageRecoveryMessages.sentence(state.error, { action: state.errorAction, backupMode: state.context?.backupMode === true, path: state.errorPath, object: state.errorObject });
function render(state) {
  const changed = current && (current.selection?.id !== state.selection?.id || current.review?.id !== state.review?.id || current.error !== state.error);
  current = state;
  document.documentElement.dataset.skin = state.context?.skin === "light" ? "light" : "dark";
  const { backupMode, updatePause, oneTimeStep, startupFailure, reason, ownership } = state.context || {};
  const limited = oneTimeStep || updatePause || startupFailure === "not-data";
  const busy = pending || state.busy;
  const reviewing = !limited && !!state.review;
  const selected = !limited && !!state.selection;
  const wrongKey = !limited && state.encryptedAvailable && state.error === "AGE_PROCESS_FAILED" &&
    ["choose-encrypted-backup", "restore-encrypted-new"].includes(state.errorAction);
  const retryFirst = !selected && !reviewing && !wrongKey && !updatePause && (oneTimeStep || startupFailure || backupMode);
  const heading = updatePause ? "Murage" : busy ? "Working on it." : wrongKey ? "That key did not open this backup."
    : reviewing ? "Restored, and paused until you review it." : selected && !state.error && !state.result ? "Backup checked."
    : backupMode ? "Backup mode" : oneTimeStep ? "Murage is finishing a one-time step"
    : startupFailure ? "Murage couldn't start" : "Restore or recover Murage";
  byId("page-heading").textContent = heading;
  byId("answer").dataset.tone = busy ? "busy" : wrongKey ? "key" : state.error ? "bad" : reviewing || selected ? "ok" : startupFailure ? "bad" : "";
  byId("working").hidden = !busy;
  byId("one-time-step").hidden = !retryFirst;
  byId("retry-startup").hidden = !!retryFirst;
  byId("key-retry").hidden = !wrongKey;
  byId("choose").hidden = wrongKey;
  byId("ways").hidden = !!limited;
  byId("legacy-recovery").hidden = !!limited;
  byId("activation-section").hidden = !reviewing;
  byId("review").hidden = !!limited || reviewing;
  byId("encrypted-backup").hidden = !!limited || !state.encryptedAvailable;
  byId("make-backup").hidden = !!limited || !state.encryptedAvailable;
  byId("reason").textContent = reason || "Murage needs your attention before it can start. Your data is kept as it is.";
  byId("reason").hidden = !limited && !ownership && (busy || selected || reviewing || wrongKey);
  byId("context").hidden = !byId("reason").hidden || !reason;
  byId("context").textContent = reason || "";
  byId("location").textContent = state.context?.dataDirectory || "Murage can't see its data folder right now.";
  byId("ownership").hidden = !ownership;
  if (ownership) {
    byId("set-aside-location").textContent = byId("location").textContent;
    const kinds = { primary: "The app", child: "The background server", reaper: "Recovery" };
    byId("ownership-summary").textContent = (kinds[ownership.claimKind] || "Murage") +
      " last used this folder on a computer named " + (ownership.recordedHost || "(unknown)") +
      ". This computer is named " + (ownership.currentHost || "(unknown)") + ".";
  }
  const words = state.context?.updateMessages || {};
  byId("set-aside").hidden = !ownership || !state.setAsideAvailable;
  byId("ownership-leave").hidden = !!ownership && !!state.setAsideAvailable;
  if (words["set-aside-foreign-note"]) byId("set-aside-note").textContent = words["set-aside-foreign-note"];
  if (words["set-aside-foreign"]) byId("set-aside-foreign").textContent = words["set-aside-foreign"];
  // Only the sentence is shown; the code stays in diagnostics and in a
  // data attribute for support tools.
  const error = !busy && state.error ? recoveryMessage(state) : "";
  byId("error").textContent = error;
  if (state.error) byId("error").dataset.code = state.error; else delete byId("error").dataset.code;
  byId("error").hidden = !error;
  byId("preview").hidden = !selected;
  byId("another").hidden = !state.selection?.encrypted;
  byId("encrypted").hidden = !state.selection?.encrypted;
  byId("separate-recovery").hidden = !!limited || !state.separateAvailable;
  byId("capture-recovery").hidden = !!limited || !state.captureAvailable;
  byId("retained-destination").hidden = !state.retainedDataDirectory;
  byId("retained-destination").textContent = state.retainedDataDirectory ? "Separate recovery files retained at: " + state.retainedDataDirectory : "";
  byId("separate-destination").hidden = !state.selection?.separate;
  byId("separate-destination").textContent = state.selection?.separate ? "The restored copy goes into a new folder: " + state.selection.destination + ". Your current data stays as it is. Murage restarts there so you can review it." : "";
  byId("restore").hidden = !!state.selection?.separate||!!state.selection?.encrypted;
  byId("restore-separate").hidden = !state.selection?.separate||!!state.selection?.encrypted;
  byId("restore-encrypted-new").hidden=!state.selection?.encrypted;
  byId("activation-summary").hidden = byId("activation-review").hidden = !reviewing;
  if (state.review) byId("activation-summary").textContent = "Checked " + state.review.files.toLocaleString("en") + " files. AI engines and schedules stay off until you turn them on, and messaging apps need connecting again." + (state.review.notice ? " " + state.review.notice : "");
  if (state.selection) {
    byId("backup-name").textContent = state.selection.name;
    byId("backup-summary").textContent = state.selection.encrypted?"Encrypted backup from Murage. It holds your settings, bots, conversations, files and channel history. Sign-ins to AI engines and messaging apps are not restored; you connect those again.":"Older unencrypted recovery file. Some items were left out of it (" + (state.selection.omittedCount ?? 0) + "), and connections need setting up again after the restore.";
    const warning = globalThis.murageRecoveryMessages.incompleteBackup?.(state.selection.skipped);
    if (warning) byId("backup-summary").textContent = warning + " " + byId("backup-summary").textContent;
    const skipped = globalThis.murageRecoveryMessages.skippedLines(state.selection.skipped, true);
    if (skipped.length) byId("backup-summary").textContent += " " + skipped.join(" ");
    byId("snapshot").textContent = state.selection.snapshotId;
    byId("hash").textContent = state.selection.sha256;
  }
  const primary = selected ? (state.selection.encrypted ? "restore-encrypted-new" : state.selection.separate ? "restore-separate" : "restore")
    : ownership && state.setAsideAvailable ? "set-aside-foreign" : wrongKey ? "choose-encrypted-backup" : reviewing ? "activate"
    : oneTimeStep || startupFailure ? "retry" : backupMode ? "choose-encrypted-backup" : null;
  for (const button of buttons) {
    const action = button.dataset.action;
    const unavailable = state.allowedActions && !state.allowedActions.includes(action);
    if (action==="retry-backup"||action==="update-without-backup") {
      button.hidden = !updatePause || !state.allowedActions?.includes(action);
      if (words[action]) button.textContent = words[action];
    } else if (updatePause) button.hidden = unavailable;
    // SE08: Undo a restore puts earlier data back, which a cause that is not the data never needs
    else if (button.id === "undo") button.hidden = reviewing || startupFailure === "not-data";
    if(action==="retry")button.textContent=(state.context?.backupMode||state.context?.updatePause)?"Return to workspace":state.context?.oneTimeStep?"Open Murage again":"Retry startup";
    button.className = action === primary && button.id !== "another" && !busy ? "primary" : button.id === "another" ? "quiet" : "";
    const separate = ["choose-separate-backup", "restore-separate"].includes(action);
    button.disabled = unavailable || pending || state.busy || (action === "capture-separate" ? !state.captureAvailable : action === "set-aside-foreign" ? !state.setAsideAvailable : separate ? !state.separateAvailable : !state.available && !["retry","diagnostics"].includes(action)) ||
      (action.includes("encrypted")&&!state.encryptedAvailable)||(action==="restore-encrypted-new"&&!state.selection?.encrypted)||
      (action === "restore" && (!state.selection || state.selection.separate)) || (action === "restore-separate" && !state.selection?.separate) || (action === "activate" && !state.review);
  }
  if (busy) byId("status").textContent = updatePause ? words["update-wait"] : "A large backup can take several minutes.";
  else if (error) byId("status").textContent = "";
  else if (state.result?.status === "restored-review-required" && state.result.operation === "restore" && state.result.previousDataDir === null) byId("status").textContent = words["restore-setup-done"];
  else if (state.result?.ok) byId("status").textContent = [globalThis.murageRecoveryMessages.incompleteBackup?.(state.result.skipped) || (state.result.operation==="backup-encrypted"?"Backup saved and checked: "+state.result.path:state.result.operation==="restore-encrypted-new"?"Restored. Murage is restarting so you can review the restored copy; your current data stays as it is.":state.result.status === "reviewed-engines-disabled" ? "Approved. Murage is restarting with AI engines and schedules off." : state.result.status === "restored-review-required" ? "Restored, and paused until you review it. Your previous data is kept at: " + state.result.previousDataDir : state.result.status === "rolled-back" && state.result.selectionKept === true ? "The last restore into this copy is undone, and the copy is back as it was. Murage still opens this restored copy; to go back to your original data, choose Undo a restore again. The undone restore is kept at: " + (state.result.retainedCandidate || "the recovery folder") : state.result.status === "rolled-back" ? "Your previous data is back. The restored copy is kept at: " + (state.result.retainedCandidate || "the recovery folder") : "Backup saved: " + state.result.path), ...globalThis.murageRecoveryMessages.skippedLines(state.result.skipped)].join(" ");
  else byId("status").textContent = selected ? (globalThis.murageRecoveryMessages.incompleteBackup?.(state.selection.skipped) || "Nothing has been changed yet.") : "";
  if (changed) byId("page-heading").focus();
}
async function action(name) {
  if (pending) return;
  pending = true;
  if (current) render(current);
  try {
    const state = await window.murageRecovery.action(name, ["restore", "restore-separate", "restore-encrypted-new"].includes(name) ? current?.selection?.id : name === "activate" ? current?.review?.id : undefined);
    pending = false; render(state);
    // A reloaded page has no outstanding action promise to deliver the result.
    if (state.busy) window.setTimeout(() => void action("state"), 500);
  } catch {
    pending = false;
    render({ ...(current || {}), error: "RECOVERY_OPERATION_FAILED", busy: false });
  }
}
for (const button of buttons) button.addEventListener("click", () => void action(button.dataset.action));
void action("state");
