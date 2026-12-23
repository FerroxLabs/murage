// Witnesses for the canary's done-proof (canary-proof.mjs, the predicate canary-driver.mjs hands to every owner task). Rows are the real
// message shape of a packaged 1.0.24 run (activity rows carry tool { name, ok }); the packaged driver itself needs the app and runs on the gate box.
// Assertions tagged "// T:<id>" are the mutant targets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { done, REMEMBER, turnStart, grade } from "./canary-proof.mjs";

const tool = (name, ok) => ({ role: "bot", kind: "activity", tool: { name, ok } });
const TITLE = 'The page title is "Example Domain".';
const browser = done(/Example Domain/, { browser: true });

test("browser task: the title in the reply is not proof without a worked browser call", () => {
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_open", true)]), true); // T:browserok
  assert.equal(browser(TITLE, []), false); // T:nobrowser (no tool row at all: answered from memory or the web reader)
  assert.equal(browser(TITLE, [tool("ToolSearch", true), tool("WebFetch", true)]), false); // T:otherTool (rows exist, none is the browser)
});
test("browser task: a failed browser call is not done, even when a retry worked", () => {
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_open", false)]), false); // T:failedonly
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_open", false), tool("mcp__browser__agent_browser_open", true)]), false); // T:failedretry
});
test("browser task: the app's own browser-unavailable note is not a browser call", () => {
  const note = tool("browser unavailable: the browser engine did not start", true);
  assert.equal(browser(TITLE, [note]), false); // T:noticeonly (the note is ok:true and names "browser", but the turn ran without it)
  assert.equal(browser(TITLE, [note, tool("mcp__browser__agent_browser_open", true)]), true); // T:noticeplusreal (a worked real call still proves it)
});
test("an app-written row that quotes a tool name is not a tool run (browser)", () => {
  const app = (name) => ({ role: "bot", kind: "activity", murageLine: true, tool: { name, ok: true } });
  assert.equal(browser(TITLE, [app("review approved mcp__browser__agent_browser_open: low risk")]), false); // T:reviewbrowser
  assert.equal(browser(TITLE, [app("review approved mcp__browser__agent_browser_open: low risk"), tool("mcp__browser__agent_browser_open", true)]), true); // T:reviewplusreal
});
test("browser task: a worked snapshot without an open is not a reopened page (the title is cached in the thread)", () => {
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_snapshot", true)]), false); // T:snapshotonly
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_snapshot", true), tool("mcp__browser__agent_browser_open", true)]), true); // T:snapshotplusopen
  assert.equal(browser(TITLE, [tool("mcp__browser__browser_navigate", true)]), true); // T:navigate
  assert.equal(browser(TITLE, [tool("mcp__browser__agent_browser_snapshot", false), tool("mcp__browser__agent_browser_open", true)]), false); // T:failedsnapshot (any failed browser call vetoes, not only a failed open)
});
test("reply rules", () => {
  assert.equal(browser(`FAILED. ${TITLE}`, [tool("mcp__browser__agent_browser_open", true)]), false); // T:failedreply
  assert.equal(browser("The page loaded.", [tool("mcp__browser__agent_browser_open", true)]), false); // T:noproof
  assert.equal(done(/TICK/)("TICK", []), true); // T:plain (no browser demand on a task that has none)
});
const remember = done(/teal/i, REMEMBER);
const SAVED = "I saved that your canary colour is teal. The edit went through.";
const approved = tool("Approved 2 steps (Full access)", true);
test("remember task: a worked write beside the app's own Approved row is done", () => {
  assert.equal(remember(SAVED, [tool("Read", true), approved, tool("Edit", true)]), true); // T:writeok
});
test("remember task: no tool row at all is not done", () => {
  assert.equal(remember(SAVED, []), false); // T:nowrite (a note waiting on an approval, or never written)
});
test("remember task: a reply that says it waits on an approval is not done without a write row", () => {
  assert.equal(remember("I saved teal to my memory file. Edits to that file need your approval, so it takes effect once you approve it.", [tool("Read", true)]), false); // T:pending
});
test("remember task: the Approved row alone is not a write", () => {
  assert.equal(remember(SAVED, [tool("Read", true), approved]), false); // T:approvalonly
});
test("remember task: a memory tool row is not a write (memory_save of a note pending review is ok:true)", () => {
  assert.equal(remember(SAVED, [tool("memory_search", true)]), false); // T:memsearch
});
test("remember task: an unrelated Edit beside a memory_save pending review is not done", () => {
  assert.equal(remember("The teal note takes effect once you approve it.", [tool("Edit", true), tool("memory_save", true)]), false); // T:editplusmem
});
test("remember task: memory_save returning a note pending review is ok:true and still not a write", () => {
  assert.equal(remember(SAVED, [tool("memory_save", true)]), false); // T:memsave
});
test("remember task: a failed write is not done", () => {
  assert.equal(remember(SAVED, [tool("Edit", false)]), false); // T:writefailed
});
test("remember task: a failed write is not done, even when a retry worked", () => {
  assert.equal(remember(SAVED, [tool("Edit", false), tool("Edit", true)]), false); // T:writeretry
});
test("remember task: the bot's own FAILED report is not done", () => {
  assert.equal(remember("FAILED. I could not save teal without your approval.", [tool("Edit", true)]), false); // T:approvalfailed
});
test("a task without the write option asks no tool proof", () => {
  assert.equal(done(/teal/i)(SAVED, []), true); // T:nowritedemand
});
// The driver's own path (canary-driver.mjs ownerTask): the thread's messages as the thread API returns them, sliced at the turn's sendId, graded by grade().
const user = (sendId) => ({ role: "user", kind: "text", sendId, text: "Open the page" });
const bot = (text, extra = {}) => ({ role: "bot", kind: "text", text, ...extra });
const thread = [
  user("t1"), tool("mcp__browser__agent_browser_open", true), bot(TITLE),
  user("t2"), tool("mcp__browser__agent_browser_snapshot", true), bot(TITLE),
];
const gradeTurn = (sendId, messages = thread) => { const i = turnStart(sendId)(messages); return grade("reply", i < 0 ? [] : messages.slice(i), browser); };
test("driver path: a turn is graded on its own rows, not on an earlier turn's browser open", () => {
  assert.equal(gradeTurn("t1"), "reply"); // T:turn1
  assert.equal(gradeTurn("t2"), "reply-not-done"); // T:turn2 (turn 1's open and the title already in the thread must not prove turn 2)
});
test("driver path: a turn that is not in the thread has no rows and is not done", () => {
  assert.equal(gradeTurn("missing"), "reply-not-done"); // T:missingturn
});
test("driver path: the app's own line quoting the title is not the bot's reply", () => {
  const rows = [user("t3"), tool("mcp__browser__agent_browser_open", true), bot(TITLE, { murageLine: true })];
  assert.equal(gradeTurn("t3", rows), "reply-not-done"); // T:murageReply
});
test("driver path: a hang or an ended turn keeps its result", () => {
  assert.equal(grade("hang", [], browser), "hang"); // T:hang
});
