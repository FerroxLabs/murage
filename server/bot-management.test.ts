import { mkdirSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { Store, canReach } from "./store.ts";
import { MASCOT_BODY_IDS } from "../shared/mascot-bodies.ts";
import { managedBotProfile, manageBot, mayInspectBot, organizationRevision } from "./bot-management.ts";
import { authorityParts, softChangedSince } from "./memory/authority-epoch.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import type { StagedBot } from "./bot-staging-types.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
function setup() {
  const store = new Store(() => ({ instanceId: "fixture", model: "model" }));
  const chief = store.createBot({ name: "Chief", section: "Leadership" });
  const lead = store.createBot({ name: "Lead", section: "Studio" });
  const specialist = store.createBot({ name: "Specialist", section: "Studio" });
  const other = store.createBot({ name: "Other", section: "Other" });
  store.setChiefOfStaff(chief.id, undefined, "workspace"); store.setChiefOfStaff(lead.id, undefined, "section");
  store.patchBot(specialist.id, { composio: false, autoApprove: false });
  const options = { pendingWork: () => false, validateSelection: () => ({ instanceId: "fixture", model: "other-model" }), validateLeader: vi.fn(), revoke: vi.fn() };
  const request = (action: string, extra: object = {}) => ({ action, botId: specialist.id, revision: managedBotProfile(specialist).revision, ...extra });
  return { store, chief, lead, specialist, other, options, request };
}

it("lets the Chief inspect specialists without granting direct messaging or exposing credentials", () => {
  const { store, chief, lead, specialist, other, options } = setup();
  expect(canReach(chief, specialist)).toBe(false);
  expect(mayInspectBot(chief, specialist)).toBe(true);
  const result = manageBot(store, chief, { action: "get", botId: specialist.id }, options);
  expect(result.bot.id).toBe(specialist.id);
  expect(result.bot).not.toHaveProperty("composio");
  expect(result.bot).not.toHaveProperty("cwd");
  expect(() => manageBot(store, lead, { action: "get", botId: other.id }, options)).toThrow("permitted organization");
});

it("updates longer instructions for the next turn without interrupting current work or granting access", () => {
  const { store, lead, specialist, options, request } = setup();
  store.patchBot(specialist.id, { busy: true });
  const instructions = "Responsible specialist instructions. ".repeat(100);
  manageBot(store, lead, request("update", { instructions }), options);
  expect(specialist.description).toBe(instructions.trim());
  expect(specialist.busy).toBe(true);
  expect(specialist.composio).toBe(false); expect(specialist.autoApprove).toBe(false);
  const restored = new Store(() => specialist.modelSelection);
  expect(restored.bot(specialist.id)?.description).toBe(instructions.trim());
});

it("rejects stale revisions, oversized instructions, and attempted security-field changes", () => {
  const { store, chief, specialist, options, request } = setup();
  const stale = request("update", { role: "Changed role" });
  store.patchBot(specialist.id, { name: "New name" });
  expect(() => manageBot(store, chief, stale, options)).toThrow("This bot changed");
  expect(() => manageBot(store, chief, request("update", { autoApprove: true }), options)).toThrow("Security settings");
  expect(() => manageBot(store, chief, request("update", { instructions: "x".repeat(8001) }), options)).toThrow("Invalid bot-management");
    expect(() => manageBot(store, specialist, { action: "update", botId: chief.id, revision: managedBotProfile(chief).revision, role: "Overrule" }, options)).toThrow("permitted organization");
});

it("archives and restores idle bots reversibly, preserving their history and access settings", () => {
  const { store, chief, specialist, options, request } = setup();
  const threadId = specialist.threadId;
  expect(() => manageBot(store, chief, request("archive"), { ...options, pendingWork: () => true })).toThrow("pending work");
  manageBot(store, chief, request("archive"), options); expect(specialist.hidden).toBe(true);
  manageBot(store, chief, request("restore"), options); expect(specialist.hidden).toBe(false);
  expect(specialist.threadId).toBe(threadId); expect(specialist.composio).toBe(false);
  expect(options.revoke).toHaveBeenCalledTimes(2);
});

it("requires Chief authority and current organization revision for moves and lead changes", () => {
  const { store, chief, lead, specialist, options, request } = setup();
  const threadId = specialist.threadId;
  expect(() => manageBot(store, lead, request("move", { section: "Other", organizationRevision: organizationRevision(store, lead) }), options)).toThrow("Only the Chief");
  const policyBefore = Number(database().prepare("SELECT policy_revision FROM memory_meta").get()!.policy_revision);
  const seq = authorityParts()!.seq;
  manageBot(store, chief, request("move", { section: "Other", organizationRevision: organizationRevision(store, chief) }), options);
  expect(specialist.section).toBe("Other"); expect(specialist.threadId).toBe(threadId);
  // 388fe0d5654: this unpartitioned move revokes the specialist's thread without invalidating the workspace.
  const changedThreads = [...(softChangedSince(seq) ?? [])].filter(id => id.startsWith("thread:"));
  expect(changedThreads).toEqual([`thread:${threadId}`]);
  expect(Number(database().prepare("SELECT policy_revision FROM memory_meta").get()!.policy_revision)).toBe(policyBefore);
  manageBot(store, chief, request("set-lead", { organizationRevision: organizationRevision(store, chief) }), options);
  expect(specialist.chiefOfStaff).toBe(true); expect(store.workspaceChief()?.id).toBe(chief.id);
});

it("checks model changes through the provider boundary and refuses them while busy", () => {
  const { store, chief, specialist, options, request } = setup();
  const change = { modelSelection: { instanceId: "fixture", model: "other-model", connectionId: "provider-account" } };
  options.validateSelection = () => change.modelSelection;
  store.setResumeCursor(specialist.id, "fixture", "old-provider-session", specialist.threadId);
  store.patchBot(specialist.id, { busy: true });
  expect(() => manageBot(store, chief, request("update", change), options)).toThrow("active or pending work");
  store.patchBot(specialist.id, { busy: false });
  manageBot(store, chief, request("update", change), options);
  expect(specialist.modelSelection.model).toBe("other-model");
  expect(specialist.modelSelection.connectionId).toBe("provider-account");
  expect(store.taskByThread(specialist.id, specialist.threadId)?.resumeCursors.fixture).toBeUndefined();
  expect(options.revoke).toHaveBeenCalledWith(specialist.id);
});

// Duplicating a bot re-creates it from the source profile and then PATCHes the
// rest, so the chosen mascot body has to survive createBot as well as the patch
// parser — otherwise a copy silently reverts to the flame.
it("keeps a bot's mascot body when it is created from another bot's profile, as duplication does", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "model" }));
  for (const mascotBody of MASCOT_BODY_IDS) {
    const source = store.createBot({ name: `Src ${mascotBody}`, mascotBody });
    expect(source.mascotBody, mascotBody).toBe(mascotBody);
    const copy = store.createBot({ name: `${source.name} copy`, color: source.color, mascotBody: source.mascotBody });
    expect(copy.mascotBody, mascotBody).toBe(mascotBody);
  }
  expect(store.createBot({ name: "Plain" }).mascotBody).toBeUndefined();
});

it("finds a permitted bot by its exact name, ignoring case, when the caller gives a name instead of an id", () => {
  const { store, chief, lead, specialist, options } = setup();
  expect(manageBot(store, chief, { action: "get", botId: "specialist" }, options).bot.id).toBe(specialist.id);
  expect(manageBot(store, lead, { action: "get", botId: " SPECIALIST " }, options).bot.id).toBe(specialist.id);
  // a by-id read of a bot outside the caller's organization keeps the permission refusal
  const other = store.bots.find(bot => bot.name === "Other")!;
  expect(() => manageBot(store, lead, { action: "get", botId: other.id }, options)).toThrow("That bot is not in your permitted organization.");
});

it("says plainly when no permitted bot has that name, without the permission text or leaking hidden bots", () => {
  const { store, lead, options } = setup();
  const missing = () => manageBot(store, lead, { action: "get", botId: "Nobody" }, options);
  expect(missing).toThrow("No bot called Nobody");
  expect(missing).not.toThrow("permitted organization");
  // "Other" exists but is outside the lead's organization: same plain miss, no permission hint
  expect(() => manageBot(store, lead, { action: "get", botId: "other" }, options)).toThrow("No bot called other");
  try { missing(); } catch (error) { expect((error as { status: number }).status).toBe(404); }
});

it("lists the matches by name when a name is shared by more than one permitted bot", () => {
  const { store, chief, specialist, options } = setup();
  const twin = store.createBot({ name: "specialist", section: "Design" });
  const staged = store.createBot({ name: "Specialist", section: "Hidden team" });
  store.patchBot(staged.id, { staged: {} as StagedBot }); // waiting for review: mayInspectBot hides any staged bot
  let message = "";
  try { manageBot(store, chief, { action: "get", botId: "Specialist" }, options); } catch (error) { message = (error as Error).message; }
  expect(message).toBe("2 bots are called Specialist: specialist (Design), Specialist (Studio). Use the bot's id.");
  expect(message).not.toContain(specialist.id); expect(message).not.toContain(twin.id);
});

it("keeps changes id-only: a name never selects the bot to change", () => {
  const { store, lead, specialist, options } = setup();
  const revision = managedBotProfile(specialist).revision;
  expect(() => manageBot(store, lead, { action: "update", botId: "Specialist", revision, role: "Changed" }, options)).toThrow("Read Specialist first and change it by its id.");
  expect(specialist.title ?? "").toBe("");
  expect(() => manageBot(store, lead, { action: "archive", botId: "Nobody", revision }, options)).toThrow("No bot called Nobody");
});
