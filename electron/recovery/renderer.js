const byId = id => document.getElementById(id);
const buttons = [...document.querySelectorAll("button[data-action]")];
let current = null, pending = false;
const recoveryMessage = state => (state.context?.returnRevoked ? state.context?.updateMessages?.["return-revoked"] : state.context?.updateMessages?.[state.error]) ?? globalThis.murageRecoveryMessages.sentence(state.error, { action: state.errorAction, backupMode: state.context?.backupMode === true, path: state.errorPath, object: state.errorObject });
function render(state) {
  current = state;
  document.documentElement.dataset.skin = state.context?.skin === "light" ? "light" : "dark";
  byId("page-heading").textContent=(state.context?.backupMode||state.context?.updatePause)?"Backup mode":state.context?.oneTimeStep?"Murage is finishing a one-time step":state.context?.startupFailure?"Murage couldn't start":"Restore or recover Murage";
  // SE08: a startup failure also leads with its one Retry startup (the button below is hidden, as for a one-time step)
  byId("one-time-step").hidden=!state.context?.oneTimeStep&&!state.context?.startupFailure;
  byId("retry-startup").hidden=!!state.context?.oneTimeStep||!!state.context?.startupFailure;
  byId("legacy-recovery").hidden=false;
  byId("activation-section").hidden=false;
  byId("encrypted-backup").hidden=!state.encryptedAvailable;
  byId("reason").textContent = state.context?.reason || "Murage needs your attention before it can start. Your data is kept as it is.";
  byId("location").textContent = state.context?.dataDirectory || "Murage can't see its data folder right now.";
  const ownership = state.context?.ownership;
  byId("ownership").hidden = !ownership;
  if (ownership) {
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
  const error = state.error ? recoveryMessage(state) : "";
  byId("error").textContent = error;
  if (state.error) byId("error").dataset.code = state.error; else delete byId("error").dataset.code;
  byId("error").hidden = !error;
  byId("preview").hidden = !state.selection;
  byId("separate-recovery").hidden = !state.separateAvailable;
  byId("capture-recovery").hidden = !state.captureAvailable;
  byId("retained-destination").hidden = !state.retainedDataDirectory;
  byId("retained-destination").textContent = state.retainedDataDirectory ? "Separate recovery files retained at: " + state.retainedDataDirectory : "";
  byId("separate-destination").hidden = !state.selection?.separate;
  byId("separate-destination").textContent = state.selection?.separate ? "The restored copy goes into a new folder: " + state.selection.destination + ". Your current data stays as it is. Murage restarts there so you can review it." : "";
  byId("restore").hidden = !!state.selection?.separate||!!state.selection?.encrypted;
  byId("restore-separate").hidden = !state.selection?.separate||!!state.selection?.encrypted;
  byId("restore-encrypted-new").hidden=!state.selection?.encrypted;
  byId("activation-review").hidden = !state.review;
  if (state.review) byId("activation-summary").textContent = "Checked " + state.review.files + " files. AI engines and schedules stay off until you turn them on, and messaging apps need connecting again." + (state.review.notice ? " " + state.review.notice : "");
  if (state.selection) {
    byId("backup-name").textContent = state.selection.name;
    byId("backup-summary").textContent = state.selection.encrypted?"Encrypted backup from Murage. It holds your settings, bots, conversations, files and channel history. Sign-ins to AI engines and messaging apps are not restored; you connect those again.":"Older unencrypted recovery file. Some items were left out of it (" + (state.selection.omittedCount ?? 0) + "), and connections need setting up again after the restore.";
    byId("snapshot").textContent = state.selection.snapshotId;
    byId("hash").textContent = state.selection.sha256;
  }
  for (const button of buttons) {
    const action = button.dataset.action;
    const unavailable = state.allowedActions && !state.allowedActions.includes(action);
    if (state.context?.updatePause) button.hidden = unavailable;
    // SE08: Undo a restore puts earlier data back, which a cause that is not the data never needs
    else if (action === "rollback") button.hidden = state.context?.startupFailure === "not-data";
    if(action==="retry")button.textContent=(state.context?.backupMode||state.context?.updatePause)?"Return to workspace":state.context?.oneTimeStep?"Open Murage again":"Retry startup";
    const separate = ["choose-separate-backup", "restore-separate"].includes(action);
    button.disabled = unavailable || pending || state.busy || (action === "capture-separate" ? !state.captureAvailable : action === "set-aside-foreign" ? !state.setAsideAvailable : separate ? !state.separateAvailable : !state.available && !["retry","diagnostics"].includes(action)) ||
      (action.includes("encrypted")&&!state.encryptedAvailable)||(action==="restore-encrypted-new"&&!state.selection?.encrypted)||
      (action === "restore" && (!state.selection || state.selection.separate)) || (action === "restore-separate" && !state.selection?.separate) || (action === "activate" && !state.review);
  }
  if (state.context?.updatePause) byId("page-heading").textContent = "Murage";
  // SE08: a named startup cause that is not the data is not fixed by a restore, so the page offers no restore
  if (state.context?.oneTimeStep || state.context?.updatePause || state.context?.startupFailure === "not-data") {
    for (const id of ["encrypted-backup","preview","separate-recovery","capture-recovery","activation-review","legacy-recovery","activation-section"]) byId(id).hidden=true;
  }
  if (pending || state.busy) byId("status").textContent = state.context?.updatePause ? state.context.updateMessages?.["update-wait"] : "Working on it. A large backup can take several minutes.";
  else if (error) byId("status").textContent = "";
  else if (state.result?.ok) byId("status").textContent = [state.result.operation==="backup-encrypted"?"Backup saved and checked: "+state.result.path:state.result.operation==="restore-encrypted-new"?"Restored. Murage is restarting so you can review the restored copy; your current data stays as it is.":state.result.status === "reviewed-engines-disabled" ? "Approved. Murage is restarting with AI engines and schedules off." : state.result.status === "restored-review-required" ? "Restored, and paused until you review it. Your previous data is kept at: " + state.result.previousDataDir : state.result.status === "rolled-back" && state.result.selectionKept === true ? "The last restore into this copy is undone, and the copy is back as it was. Murage still opens this restored copy; to go back to your original data, choose Undo a restore again. The undone restore is kept at: " + (state.result.retainedCandidate || "the recovery folder") : state.result.status === "rolled-back" ? "Your previous data is back. The restored copy is kept at: " + (state.result.retainedCandidate || "the recovery folder") : "Backup saved: " + state.result.path, ...globalThis.murageRecoveryMessages.skippedLines(state.result.skipped)].join(" ");
  else byId("status").textContent = state.selection ? "Backup checked. Nothing has been changed yet." : "";
}
async function action(name) {
  if (pending) return;
  pending = true;
  if (current) render(current);
  try {
    const state = await window.murageRecovery.action(name, ["restore", "restore-separate", "restore-encrypted-new"].includes(name) ? current?.selection?.id : name === "activate" ? current?.review?.id : undefined);
    pending = false; render(state);
  } catch {
    pending = false;
    render({ ...(current || {}), error: "RECOVERY_OPERATION_FAILED", busy: false });
  }
}
for (const button of buttons) button.addEventListener("click", () => void action(button.dataset.action));
void action("state");
