// What counts as a finished canary task. Pure functions the driver imports, so the proof rules run offline (canary-proof.node-test.mjs).
// Owner: lane q1025-friction-canary.

// A reply that opens a paragraph with FAILED; "nothing FAILED" mid-sentence is not one.
const failedReply = (said) => /^\s*FAILED\b/m.test(said);

/** A task is done when the reply shows its proof and does not open with FAILED. Options:
 *  browser: the app must also have recorded a browser open/navigate call that worked and none that failed: the bot's words are not enough
 *           (a read with no browser, or a dropped one answered from memory, still names the page title).
 *
 *  write:   the app must also have recorded a file-write tool call (Edit/Write/MultiEdit) that worked and none that failed.
 *           A note that is still waiting on an approval has no worked write row, whatever the reply says ("I saved it", "takes effect once
 *           you approve it"); reply wording is never the proof. The app's own "Approved N steps" activity row is not a write.
 *
 *  Not judged here: which file the write went to (the activity row carries only the tool name and ok); the owner-visible ask is counted by the
 *  scorer from server.log (approvals: asked lines). */
// A write tool is a file edit the app ran and finished. A memory tool is not one: memory_save returns a candidate still pending review as an ordinary
// result (ok:true), so its row cannot tell a saved note from one waiting on the owner's approval (fail closed: such a run is a failed task).
const WRITE_TOOL = /^(Edit|Write|MultiEdit)$/;
// Any memory tool row in the turn also fails it: an unrelated Edit beside a memory_save that is pending review must not pass.
const MEMORY_TOOL = /memory/i;
/** The options the driver gives the 09-remember task. */
export const REMEMBER = { write: true };
// The app's "browser unavailable: <reason>" note (shared/browser-unavailable.ts, written ok:true by server/index.ts noteBrowserUnavailable) is a
// neutral activity row about a turn that ran WITHOUT its browser: its name contains "browser" but it is never a tool call, so it is never proof.
const NOTICE = /^browser unavailable:/i;
// More generally every line the app itself writes (murageLine rows: "review approved <tool>: <reason>", "Approved N steps", the notes above) records a
// decision or a note, not a tool run, whatever tool name it quotes; the driver keeps the flag on the rows it hands to done().
// Both browser tasks ask to OPEN the page: only a worked open proves it (any failed browser call still vetoes); a worked snapshot/read/click of an earlier page (plus the title cached in the thread) is not that.
const BROWSER_OPEN = /browser.*(open|navigate|goto)/i;
const worked = (rows, name, proves = name) => {
  const calls = rows.filter((m) => !m.murageLine && name.test(m.tool?.name ?? "") && !NOTICE.test(m.tool?.name ?? ""));
  return calls.some((m) => proves.test(m.tool.name) && m.tool.ok === true) && !calls.some((m) => m.tool.ok === false);
};
export const done = (proof, { browser = false, write = false } = {}) => (said, rows) => {
  if (!proof.test(said) || failedReply(said)) return false;
  return (!browser || worked(rows, /browser/i, BROWSER_OPEN)) && (!write || (worked(rows, WRITE_TOOL) && !rows.some((m) => MEMORY_TOOL.test(m.tool?.name ?? ""))));
};

// What the driver does with one task's rows (canary-driver.mjs ownerTask/ownerTurn), kept here so the witnesses run the same code on the messages
// the app's thread API returns.
/** The turn's own rows start at the user row that carries its sendId; rows of earlier turns (an earlier browser call, a title already in the thread) are not its proof. */
export const turnStart = (sendId) => (messages) => messages.findIndex((m) => m.sendId === sendId && m.role === "user");
/** The bot's own words in the turn: app-written (murage) lines are never the reply. */
export const saidOf = (rows) => rows.filter((m) => m.role === "bot" && m.kind === "text" && !m.murageLine && m.actorKind !== "murage").map((m) => m.text ?? "").join("\n");
/** A turn that replied is only "reply" when the proof rules call it done; otherwise it is a failed task. */
export const grade = (result, rows, expect) => (result === "reply" && !expect(saidOf(rows), rows) ? "reply-not-done" : result);
