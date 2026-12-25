// What a bot carries into every turn: its section's team brief and its own
// MEMORY.md. Both are the owner's material, so they ride only on turns whose
// human audience is the owner; a channel person's conversation gets neither.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { SECTION_CONTEXTS_FILE, writeSectionContext } from "./section-context.ts";
import { saveAboutMe } from "./about-me.ts";
import { standingContextParts, standingContextPrompt } from "./standing-context.ts";
import { ensureWorkspace, MEMORY_MAX_LINES, writeMemoryFile } from "./workspace.ts";
import { database, transaction } from "./database.ts";
import { ownerMemoryTicket } from "./memory/authority.ts";
import { forgetMemory } from "./memory/forget.ts";
import { reconcileMemoryRoster } from "./memory/policy.ts";
import { insertMemoryRecord } from "./memory/record-write.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { forgottenLineKeys } from "./memory/line-keys.ts";
import { botLinesCleaned, heldLineKeys, keepLineForgetRequester, owedBotLines } from "./memory/restore.ts";

const bot = { id: "standing-bot", section: "Ops" };
beforeEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
  writeSectionContext("Ops", "BRIEF_CANARY ship on Thursdays", 1);
  writeFileSync(join(ensureWorkspace(bot.id), "MEMORY.md"), "# Memory\n\n- NOTEBOOK_CANARY the garden project is Fern\n");
});

it("gives an owner-audience turn the team brief and the bot's own notebook with edit guidance", () => {
  const prompt = standingContextPrompt(bot, { ownerAudience: true, fileTools: true });
  expect(prompt).toContain("BRIEF_CANARY");
  expect(prompt).toContain("Your memory (MEMORY.md):\n# Memory");
  expect(prompt).toContain("NOTEBOOK_CANARY");
  expect(prompt).toContain("only when the person asks you to remember");
  expect(prompt).toContain("never on your own initiative");
  expect(prompt.indexOf("BRIEF_CANARY")).toBeLessThan(prompt.indexOf("NOTEBOOK_CANARY"));
});

it("gives an engine without file tools its notebook read-only", () => {
  const prompt = standingContextPrompt(bot, { ownerAudience: true, fileTools: false });
  expect(prompt).toContain("NOTEBOOK_CANARY");
  expect(prompt).toContain("leave it unchanged on this turn");
  expect(prompt).not.toContain("Edit it with your file tools");
});

it("gives an unattended turn its notebook read-only, even with file tools", () => {
  const prompt = standingContextPrompt(bot, { ownerAudience: true, fileTools: true, unattended: true });
  expect(prompt).toContain("BRIEF_CANARY");
  expect(prompt).toContain("NOTEBOOK_CANARY");
  expect(prompt).toContain("leave it unchanged on this turn");
  expect(prompt).not.toContain("Edit it with your file tools");
  expect(prompt).not.toContain("Your private long-term memory file is");
});

it("gives a channel person's conversation neither the brief nor the notebook", () => {
  expect(standingContextPrompt(bot, { ownerAudience: false, fileTools: true })).toBe("");
});

it("loads only the notebook's budget, however long it grows", () => {
  const lines = Array.from({ length: MEMORY_MAX_LINES + 50 }, (_, index) => `- line ${index}`);
  writeFileSync(join(ensureWorkspace(bot.id), "MEMORY.md"), lines.join("\n"));
  const prompt = standingContextPrompt(bot, { ownerAudience: true, fileTools: true });
  expect(prompt).toContain(`- line ${MEMORY_MAX_LINES - 1}`);
  expect(prompt).not.toContain(`- line ${MEMORY_MAX_LINES}`);
  expect(prompt).toContain("Trim it");
});

// About me (about-me.ts) is the owner's own profile: the same owner-audience
// rule as the brief and the notebook, and a per-bot switch like the brief.
it("gives About me to an owner-audience turn only, attended or not", () => {
  saveAboutMe("ABOUT_ME_CANARY I run the Fern garden shop.");
  expect(standingContextParts(bot, { ownerAudience: true, fileTools: true }).aboutMe).toContain("ABOUT_ME_CANARY");
  expect(standingContextParts(bot, { ownerAudience: true, fileTools: false, unattended: true }).aboutMe).toContain("ABOUT_ME_CANARY");
  expect(standingContextParts(bot, { ownerAudience: false, fileTools: true })).toEqual({ aboutMe: "", teamBrief: "", memory: "" });
  // a webhook's payload came from outside and its reply may go back out
  expect(standingContextParts(bot, { ownerAudience: true, fileTools: true, unattended: true, webhook: true }).aboutMe).toBe("");
  // the joined standing block is unchanged: About me is its own layer
  expect(standingContextPrompt(bot, { ownerAudience: true, fileTools: true })).not.toContain("ABOUT_ME_CANARY");
});

it("leaves About me out for a bot the owner switched it off for", () => {
  saveAboutMe("ABOUT_ME_CANARY I run the Fern garden shop.");
  const parts = standingContextParts({ ...bot, aboutMe: false }, { ownerAudience: true, fileTools: true });
  expect(parts.aboutMe).toBe("");
  expect(parts.memory).toContain("NOTEBOOK_CANARY");
  saveAboutMe("");
  expect(standingContextParts(bot, { ownerAudience: true, fileTools: true }).aboutMe).toBe("");
});

// A Forget whose notebook pass could not write the file yet (a bot's own: its owed keys; Settings': the notebook-pending rows)
it("leaves out of both notebooks the lines a Forget still owes them, and nothing once it is done", () => {
  const db = database(), shown = (id = bot.id) => standingContextParts({ id, section: "Ops" }, { ownerAudience: true, fileTools: true, partition: { kind: "home" } }).memory;
  const text = "# Memory\n\n60418. Gate code\n93752. Gate code\n- The boat key hangs behind fennel.\n";
  for (const id of [bot.id, "other-bot"]) { ensureWorkspace(id); writeMemoryFile(id, text); writeMemoryFile(id, text.replace("# Memory\n\n", ""), { kind: "general" }); }
  const count = (word: string, id?: string) => shown(id).split(word).length - 1;
  expect([count("60418"), count("93752"), count("fennel")]).toEqual([2, 2, 2]);
  keepLineForgetRequester(db, [...forgottenLineKeys("60418"), ...heldLineKeys("60418")], bot.id, true);
  expect([count("60418"), count("93752"), count("fennel"), count("60418", "other-bot")]).toEqual([0, 2, 2, 2]);
  db.prepare("INSERT INTO memory_tombstones VALUES('owed-line','import','owed-line',NULL,?,0,'notebook-pending',1)").run(forgottenLineKeys("The boat key hangs behind fennel.")[0]!);
  expect([count("60418"), count("93752"), count("fennel"), count("fennel", "other-bot")]).toEqual([0, 2, 0, 0]);
  botLinesCleaned(db, bot.id, owedBotLines(db).get(bot.id)!);
  db.exec("DELETE FROM memory_tombstones WHERE id='owed-line'");
  expect([count("60418"), count("93752"), count("fennel")]).toEqual([2, 2, 2]);
});

// Every prompt asks what a Forget still owes the notebooks, and the rows of the finished ones stay for a restore.
it("reads the finished Forgets once, not on every prompt, and a new Forget is seen by the very next prompt", () => {
  const db = database(), line = "The attic key hangs behind sorrel.", prompt = () => standingContextParts(bot, { ownerAudience: true, fileTools: true, partition: { kind: "home" } }).memory;
  writeMemoryFile(bot.id, `# Memory\n\n- ${line}\n- The bell is brass.\n`);
  setMemoryMode("active"); reconcileMemoryRoster({ bots: [{ id: bot.id, threadId: "standing-direct", section: "Ops" }], groups: [] });
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  for (const id of ["attic", "attic-other"]) insertMemoryRecord(db, { id, version: 1, scopeId: scope, kind: "fact", text: id === "attic" ? line : "The shed is green.", assertion: "owner-statement", state: "active", validFrom: 1, createdAt: 1 });
  keepLineForgetRequester(db, Array.from({ length: 500 }, (_, n) => `line:done-${n}`), bot.id);
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: "attic-other" });
  const looked: string[] = [], prepare = db.prepare.bind(db), spy = vi.spyOn(db, "prepare").mockImplementation(sql => { if (/'notebook-pending'|skipped=1/.test(sql)) looked.push(sql); return prepare(sql); });
  try {
    for (let n = 0; n < 5; n++) expect(prompt()).toContain(line);
    expect(looked.length, "searches of the finished Forgets in five prompts").toBeLessThanOrEqual(2);
    // a Forget that was taken back owes nothing
    expect(() => transaction(() => { forgetMemory(ownerMemoryTicket(), { kind: "record", id: "attic" }, true); expect(prompt()).not.toContain(line); throw new Error("fixture: taken back"); })).toThrow("fixture: taken back");
    expect(prompt()).toContain(line);
    // the owner's Forget is committed and its notebook pass has not run: the next prompt already leaves the line out
    forgetMemory(ownerMemoryTicket(), { kind: "record", id: "attic" }, true);
    for (let n = 0; n < 2; n++) expect(prompt()).not.toContain(line);
    expect(prompt()).toContain("The bell is brass.");
    db.exec("UPDATE memory_tombstones SET reason='notebook-complete' WHERE reason='notebook-pending'");
    expect(prompt(), "done: a line the owner writes again is shown").toContain(line);
  } finally { spy.mockRestore(); }
});
