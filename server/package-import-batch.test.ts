import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { Store, type BotRecord, type GroupRecord } from "./store.ts";
import { RoutineManager, type Routine } from "./routines.ts";
import { routineRunsDir, routineRunsFileName } from "./routine-runs-journal.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

beforeEach(() => removeTempDirSync(DATA_DIR));
function fixture() {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture-model" }));
  const existing = store.createBot();
  store.patchBot(existing.id, { chiefOfStaff: true, chiefScope: "workspace", autoApprove: false });
  store.appendMessage(existing.threadId, { role: "user", kind: "text", text: "Keep this original history" });
  const added: BotRecord = { ...existing, id: "imported-bot", threadId: "imported-thread", name: "Imported", chiefOfStaff: false, chiefScope: undefined, tasks: [], autoApprove: false, alwaysAllow: [], composio: false, browser: false, computer: "off" };
  const group: GroupRecord = { id: "imported-room", threadId: "imported-room-thread", name: "Imported room", memberIds: [added.id], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1 };
  const emitted = vi.fn(); store.onChange(emitted);
  const file = join(DATA_DIR, "routines.json");
  const routineEvents = vi.fn();
  const manager = new RoutineManager({ file, emit: routineEvents, botState: () => "ready", createTask: () => ({ threadId: "fixture-task" }), startTurn: async () => {} });
  const oldRoutine = manager.create({ name: "Existing", botId: existing.id, prompt: "Existing work", enabled: true, runOn: "ember", schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 15 });
  routineEvents.mockClear();
  const routine: Routine = { ...oldRoutine, id: "imported-routine", botId: added.id, enabled: false, nextRunAt: null };
  return { store, existing, added, group, emitted, file, manager, routineEvents, routine, oldRoutine };
}

describe("package import and an interrupted routine save", () => {
  it("keeps an uncommitted journal line uncommitted after the import file is written", () => {
    const f = fixture();
    const committed = JSON.parse(readFileSync(f.file, "utf8")) as { runsCommit?: number };
    expect(typeof committed.runsCommit).toBe("number");
    // A save that crashed between its journal append and its routines.json write.
    const journal = join(routineRunsDir(dirname(f.file)), routineRunsFileName(f.oldRoutine.id));
    mkdirSync(dirname(journal), { recursive: true });
    const stale = { id: "interrupted-run", routineId: f.oldRoutine.id, startedAt: 1, state: "done", $c: (committed.runsCommit as number) + 1 };
    appendFileSync(journal, JSON.stringify(stale) + "\n");
    const prepared = f.manager.preparePackageAddition([f.routine]);
    writeFileSync(f.file, prepared.bytes);
    prepared.publish();
    expect(JSON.parse(readFileSync(f.file, "utf8")).runsCommit).toBe(committed.runsCommit);
    const reload = () => new RoutineManager({ file: f.file, emit: () => {}, botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {} });
    const reloaded = reload();
    expect(reloaded.listRoutines().map(routine => routine.id)).toContain(f.routine.id);
    expect(JSON.stringify(reloaded)).not.toContain("interrupted-run");
    // Restart recovery can advance the commit after discarding the uncommitted tail. It must still be gone at the next start.
    expect(JSON.stringify(reload())).not.toContain("interrupted-run");
  });
});

describe("package batch preparation seams", () => {
  it("prepares old and inert new records without publishing or changing durable files", () => {
    const f = fixture();
    const oldBots = readFileSync(join(DATA_DIR, "bots.json"));
    const oldRoutines = readFileSync(f.file);
    const oldGroups = existsSync(join(DATA_DIR, "groups.json")) ? readFileSync(join(DATA_DIR, "groups.json")) : null;
    const history = structuredClone(f.store.messagesFor(f.existing.threadId));
    const oldRole = structuredClone(f.existing);
    const bots = f.store.preparePackageAddition([f.added], [f.group]);
    const routines = f.manager.preparePackageAddition([f.routine]);
    expect(f.store.bots).toHaveLength(1); expect(f.store.groups).toHaveLength(0);
    expect(f.manager.listRoutines()).toHaveLength(1);
    expect(f.emitted).not.toHaveBeenCalled(); expect(f.routineEvents).not.toHaveBeenCalled();
    expect(readFileSync(join(DATA_DIR, "bots.json"))).toEqual(oldBots);
    expect(readFileSync(f.file)).toEqual(oldRoutines);
    expect(existsSync(join(DATA_DIR, "groups.json")) ? readFileSync(join(DATA_DIR, "groups.json")) : null).toEqual(oldGroups);
    expect(JSON.parse(bots.files.get("bots.json")!.toString()).map((bot: BotRecord) => bot.id)).toEqual([f.existing.id, f.added.id]);
    expect(JSON.parse(routines.bytes.toString()).routines).toEqual([f.oldRoutine, f.routine]);
    // Simulate the caller's completed durable writes. This is not an atomic
    // journal/crash-recovery test; that belongs to the integration package.
    for (const [name, bytes] of bots.files) writeFileSync(join(DATA_DIR, name), bytes);
    writeFileSync(f.file, routines.bytes);
    bots.publish(); routines.publish();
    expect(f.store.bots.map(bot => bot.id)).toEqual([f.existing.id, f.added.id]);
    expect(f.store.groups.map(group => group.id)).toEqual([f.group.id]);
    expect(f.manager.listRoutines()).toEqual([f.oldRoutine, f.routine]);
    expect(f.store.bot(f.existing.id)).toEqual(oldRole);
    expect(f.store.messagesFor(f.existing.threadId)).toEqual(history);
    expect(f.emitted.mock.calls).toEqual([
      [{ type: "workroot-reset" }], [{ type: "bot", botId: f.added.id }], [{ type: "group", groupId: f.group.id }],
    ]);
  });
  it("serializes the same durable shape as ordinary saves, never runtime activity", () => {
    const f = fixture();
    // Runtime state on an existing bot and its task is transient (N7): an
    // import must leave that bot's persisted record exactly as a save would.
    f.store.setTaskActivity(f.existing.id, f.existing.threadId, "working");
    expect(f.store.bot(f.existing.id)?.busy).toBe(true);
    const oldBots = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    const prepared = JSON.parse(f.store.preparePackageAddition([f.added], [f.group]).files.get("bots.json")!.toString());
    expect(prepared).toHaveLength(2);
    const { turnStateBase, ...oldBot } = oldBots[0];
    const { turnStateBase: importedBase, ...preparedBot } = prepared[0];
    expect(preparedBot).toEqual(oldBot);
    expect(importedBase).toEqual(expect.any(String));
    expect(importedBase).not.toBe(turnStateBase);
    for (const bot of prepared) {
      expect(bot).not.toHaveProperty("busy"); expect(bot).not.toHaveProperty("activity");
      for (const task of bot.tasks ?? []) { expect(task).not.toHaveProperty("busy"); expect(task).not.toHaveProperty("activity"); }
    }
  });
  it("rejects reused bot identities and imported permission grants", () => {
    const f = fixture();
    for (const patch of [
      { id: f.existing.id }, { threadId: f.existing.threadId }, { chiefOfStaff: true },
      { autoApprove: true }, { composio: true }, { browser: true }, { computer: "local" as const },
      { alwaysAllow: ["Bash:*"] },
    ]) expect(() => f.store.preparePackageAddition([{ ...f.added, ...patch }], [])).toThrow("A package bot must be new and start with no access");
    expect(f.emitted).not.toHaveBeenCalled();
    expect(f.store.bots).toHaveLength(1);
  });
  it("rejects reused or scheduled routine records and rooms reaching existing bots", () => {
    const f = fixture();
    for (const patch of [{ id: f.oldRoutine.id }, { enabled: true }, { nextRunAt: Date.now() }]) {
      expect(() => f.manager.preparePackageAddition([{ ...f.routine, ...patch }])).toThrow("A package routine must be new and switched off");
    }
    expect(() => f.store.preparePackageAddition([f.added], [{ ...f.group, memberIds: [f.existing.id] }])).toThrow("A package team must be new and hold only its own new bots");
    expect(f.manager.listRoutines()).toEqual([f.oldRoutine]);
    expect(f.routineEvents).not.toHaveBeenCalled();
  });
});

it("package publication applies marks only after publish and preserves disabled imported skills", async () => {
  const { importCollectionSkill } = await import("./skill-collection.ts");
  const { writeEveryBotMarks } = await import("./skill-every-bot.ts");
  const { applyEveryBotMarks } = await import("./skills-api.ts");
  const { installSkill, listSkills } = await import("./skills.ts");
  const f = fixture();
  const files = (name: string) => [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Friendly notes.\n---\nWrite a greeting.\n` }];
  for (const name of ["marked-new", "marked-imported"]) expect(importCollectionSkill(files(name), { kind: "file", label: "Fixture" })).not.toHaveProperty("error");
  writeEveryBotMarks({ "collection:marked-new": { appliedTo: [] }, "collection:marked-imported": { appliedTo: [] } });
  expect(installSkill(f.added.id, "collection:marked-imported", files("marked-imported"))).not.toHaveProperty("error");
  const hook = vi.fn((bot: BotRecord, imported?: boolean) => applyEveryBotMarks({ id: bot.id, name: bot.name, canUseSkills: true }, { preserveExisting: imported }));
  f.store.onBotCreated(hook);
  const batch = f.store.preparePackageAddition([f.added], [f.group]);
  expect(hook).not.toHaveBeenCalled();
  for (const [name, bytes] of batch.files) writeFileSync(join(DATA_DIR, name), bytes);
  batch.publish();
  expect(hook).toHaveBeenCalledWith(f.added, true);
  expect(listSkills(f.added.id).find(skill => skill.name === "marked-new")?.enabled).toBe(true);
  expect(listSkills(f.added.id).find(skill => skill.name === "marked-imported")?.enabled).toBe(false);
});
