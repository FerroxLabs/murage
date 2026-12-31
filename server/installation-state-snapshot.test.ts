import { fixtureLink } from "./testing/platform-fixtures.ts";
import { createHash } from "node:crypto";
import { BotTurnState } from './bot-turn-state.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { stageInstallationState } from "./installation-state-snapshot.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "murage-state-stage-test-"));
  roots.push(parent);
  const data = join(parent, "installation");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), JSON.stringify({
    profile: { name: "Fixture owner", privateToken: "nested-secret-canary" },
    flux: { apiKey: "provider-secret-canary" },
    instances: { fixture: { driver: "fuigoAgent", enabled: true, environment: { TOKEN: "env-secret-canary" }, config: { cli: "custom", apiKey: "config-secret-canary" } } },
    mcpServers: { secret: { command: "anything", env: { TOKEN: "mcp-secret-canary" } } },
  }));
  writeFileSync(join(data, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "Fixture bot", cwd: join(parent, "external"), resumeCursors: { provider: "native-cursor-canary" }, resumePolicies: { fuigo: { root: "/policy-root-canary", sha256: "x" } }, replayPending: { fuigo: { cursor: "native-cursor-canary" } }, tasks: [{ threadId: "thread", resumeCursors: { provider: "native-cursor-canary" }, resumePolicies: { fuigo: { root: "/policy-root-canary", sha256: "x" } }, replayPending: { fuigo: { cursor: "native-cursor-canary" } }, resumeSeals: { provider: { cursor: "native-cursor-canary", generation: 1 } } }] }]));
  writeFileSync(join(data, "webhooks.json"), JSON.stringify({ version: 1, webhooks: [{ id: "hook", endpointId: "endpoint", name: "Hook", prompt: "Task", botId: "bot", runOn: "ember", createdAt: 1, updatedAt: 1, deliveryCount: 1, secretHash: "a8".repeat(32), enabled: true }], deliveries: [{ key: "endpoint:already-accepted", runId: "finished-run", at: 1 }] }));
  mkdirSync(join(data, "attachments"));
  writeFileSync(join(data, "attachments", "fixture.txt"), "Private attachment content");
  mkdirSync(join(data, "artifact-files"));
  writeFileSync(join(data, "artifact-files", "report.html"), "<h1>Saved report</h1>");
  mkdirSync(join(parent, "external"));
  writeFileSync(join(parent, "external", "untouched.txt"), "external-data-canary");
  return { parent, data };
}
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

it('folds task deltas into the projected roster and leaves native sessions out of the restorable stage',async()=>{
  const f=fixture(),bots=JSON.parse(readFileSync(join(f.data,'bots.json'),'utf8'));
  bots[0].turnStateBase='fixture-base';
  writeFileSync(join(f.data,'bots.json'),JSON.stringify(bots));
  const deltas=new BotTurnState(f.data);deltas.checkpoint(bots,'fixture-base');
  const task=bots[0].tasks[0];task.title='Durable title';task.resumeCursors={provider:'task-delta-session-canary'};
  task.usage={input:7,output:3,turns:1,costUsd:0.25};task.usageTurnKeys=['fixture-usage'];
  bots[0].usageMonths={'2026-01':{input:7,output:3,replies:1}};
  deltas.writeTask(bots[0],task);
  const {directory,manifest}=await stageInstallationState(f.data,f.parent);
  const bytes=readFileSync(join(directory,'state','bots.json'),'utf8'),projected=JSON.parse(bytes)[0];
  expect(projected.tasks[0].title).toBe('Durable title');expect(projected.tasks[0].usage.input).toBe(7);
  expect(projected.usageMonths['2026-01'].input).toBe(7);expect(projected.turnStateBase).toBeUndefined();
  expect(bytes).not.toContain('task-delta-session-canary');expect(projected.tasks[0].resumeCursors).toBeUndefined();
  expect(manifest.files.some(file=>file.path.startsWith('bot-task-state/'))).toBe(false);
});

it("stages private app content under one epoch, excluding credential fields and external folders", async () => {
  const f = fixture();
  const original = readFileSync(join(f.data, "config.json"), "utf8");
  const { directory, manifest } = await stageInstallationState(f.data, f.parent);
  expect(manifest.format).toBe("murage.installation-stage");
  expect(manifest.restorePolicy).toBe("paused-review-required");
  expect(manifest.database.status).toBe("absent");
  const config = readFileSync(join(directory, "state", "config.json"), "utf8");
  expect(config).not.toMatch(/secret-canary/);
  expect(JSON.parse(config)).toEqual({ profile: { name: "Fixture owner" }, instances: { fixture: { driver: "fuigoAgent", enabled: false } } });
  expect(readFileSync(join(directory, "state", "bots.json"), "utf8")).not.toContain("native-cursor-canary");
  expect(readFileSync(join(directory, "state", "bots.json"), "utf8")).not.toMatch(/policy-root-canary|replayPending|resumePolicies/);
  const webhooks = JSON.parse(readFileSync(join(directory, "state", "webhooks.json"), "utf8"));
  expect(webhooks.webhooks[0]).toMatchObject({ id: "hook", endpointId: "endpoint", enabled: false });
  expect(webhooks.webhooks[0]).not.toHaveProperty("secretHash");
  expect(JSON.stringify(webhooks)).not.toContain("a8".repeat(32));
  expect(webhooks.deliveries).toEqual([{ key: "endpoint:already-accepted", runId: "finished-run", at: 1 }]);
  // Owner files are hashed and read in place (0.1.60 audit W-A2), never copied into the stage.
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  expect(manifest.files.find(file => file.path === "attachments/fixture.txt")?.sha256).toBe(sha("Private attachment content"));
  expect(manifest.files.find(file => file.path === "artifact-files/report.html")?.sha256).toBe(sha("<h1>Saved report</h1>"));
  expect(existsSync(join(directory, "state", "attachments", "fixture.txt"))).toBe(false);
  expect(manifest.files.every(file => /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
  expect(manifest.files.some(file => file.path.includes("external"))).toBe(false);
  expect(readFileSync(join(f.data, "config.json"), "utf8")).toBe(original);
  expect(readFileSync(join(f.parent, "external", "untouched.txt"), "utf8")).toBe("external-data-canary");
});

it("refuses a live installation owner before copying any component", async () => {
  const f = fixture();
  const held = acquireDataDirLease(f.data);
  try { await expect(stageInstallationState(f.data, f.parent)).rejects.toThrow(); }
  finally { held.release(); }
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-state-snapshot-"))).toEqual([]);
});

it("combines WAL-backed receipts and app files in the same owned stage", async () => {
  const f = fixture();
  const db = new DatabaseSync(join(f.data, "messages.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    initializeMessageTables(db);
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("thread", "receipt", 1, "bot", "goal.run", null, JSON.stringify({ id: "receipt", at: 1, role: "bot", kind: "goal.run", goalRun: { status: "completed" } }));
    db.exec("INSERT INTO thread_state VALUES('thread','receipt')");
    const stage = await stageInstallationState(f.data, f.parent);
    expect(stage.manifest.database).toMatchObject({ status: "copied", messages: 1, threads: 1 });
    expect(stage.manifest.files.map(file => file.path)).toEqual(expect.arrayContaining(["config.json", "bots.json", "webhooks.json", "messages.db", "attachments/fixture.txt"]));
    const copied = new DatabaseSync(join(stage.directory, "state", "messages.db"), { readOnly: true });
    try { expect(JSON.parse(String(copied.prepare("SELECT json FROM messages").get()?.json)).goalRun.status).toBe("completed"); }
    finally { copied.close(); }
  } finally { db.close(); }
});

it.each(["cancel", "quota", "corruption"])("cleans only owned staging on %s and leaves source intact", async kind => {
  const f = fixture();
  const controller = new AbortController();
  if (kind === "cancel") controller.abort();
  if (kind === "corruption") writeFileSync(join(f.data, "config.json"), '{"private":"parse-secret-canary",');
  const before = readFileSync(join(f.data, "config.json"));
  await expect(stageInstallationState(f.data, f.parent, { signal: controller.signal, maxBytes: kind === "quota" ? 1 : undefined })).rejects.toThrow();
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-state-snapshot-"))).toEqual([]);
  expect(readFileSync(join(f.data, "config.json"))).toEqual(before);
  const lease = acquireDataDirLease(f.data);
  lease.release();
});

it("never follows app-owned symlinks into external content", async () => {
  const f = fixture();
  mkdirSync(join(f.data, "workspaces"));
  fixtureLink(join(f.parent, "external"), join(f.data, "workspaces", "outside"), "dir");
  const result = await stageInstallationState(f.data, f.parent);
  // Stored as a shortcut (0.1.60 audit A-01), never followed.
  expect(result.manifest.links).toEqual([{ path: "workspaces/outside", target: readlinkSync(join(f.data, "workspaces", "outside")), type: "dir" }]);
  expect(result.manifest.files.some(file => file.path.includes("untouched"))).toBe(false);
});

it("omits headless companion bindings and restored connection profiles without reading their contents", async () => {
  const f = fixture();
  for (const directory of ["companion", "connection-profiles"]) {
    mkdirSync(join(f.data, directory));
    writeFileSync(join(f.data, directory, "private.json"), "private-connection-canary");
  }
  const result = await stageInstallationState(f.data, f.parent);
  expect(result.manifest.files.some(file => file.path.startsWith("companion/") || file.path.startsWith("connection-profiles/"))).toBe(false);
  expect(result.manifest.omitted.map(item => item.path)).toEqual(expect.arrayContaining(["companion", "connection-profiles"]));
  expect(JSON.stringify(result.manifest)).not.toContain("private-connection-canary");
  expect(readFileSync(join(f.data, "companion", "private.json"), "utf8")).toBe("private-connection-canary");
});

it("round trips notification privacy and quiet hours through an inactive restore", async () => {
  const f = fixture();
  const notifications = { attention: true, completion: false, failures: true, previewContent: false, quietHours: { enabled: true, start: "22:00", end: "07:00", timeZone: "Asia/Bangkok" } };
  const file = join(f.data, "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notifications }));
  const before = readFileSync(file);
  const archive = join(f.parent, "notifications.zip");
  await writeInstallationArchive(f.data, archive);
  const restored = await prepareInstallationRestore(archive, f.parent);
  const config = JSON.parse(readFileSync(join(restored.stateDirectory, "config.json"), "utf8"));
  expect(config.notifications).toEqual(notifications);
  expect(restored.activationAvailable).toBe(false);
  expect(readFileSync(file)).toEqual(before);
});

// 1.0.8 owner zone: the owner's chosen time zone is part of the profile, so a backup carries it and a restore
// brings it back instead of falling back to the new computer's zone.
it("round trips the owner's time zone on the profile through a backup and an inactive restore", async () => {
  const f = fixture();
  const file = join(f.data, "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), profile: { name: "Fixture owner", timeZone: "America/Chicago" } }));
  const staged = await stageInstallationState(f.data, f.parent);
  expect(JSON.parse(readFileSync(join(staged.directory, "state", "config.json"), "utf8")).profile).toEqual({ name: "Fixture owner", timeZone: "America/Chicago" });
  expect(staged.manifest.omitted.map(item => item.path)).not.toContain("config.json/profile/timeZone");
  const archive = join(f.parent, "owner-zone.zip");
  await writeInstallationArchive(f.data, archive);
  const restored = await prepareInstallationRestore(archive, f.parent);
  expect(JSON.parse(readFileSync(join(restored.stateDirectory, "config.json"), "utf8")).profile).toEqual({ name: "Fixture owner", timeZone: "America/Chicago" });
});

it("refuses malformed notification preferences rather than silently defaulting during snapshot", async () => {
  const f = fixture(), file = join(f.data, "config.json");
  const bytes = JSON.stringify({ notifications: { quietHours: { enabled: true, start: "22:00", end: "07:00", timeZone: "Invalid/Zone" } } });
  writeFileSync(file, bytes);
  await expect(stageInstallationState(f.data, f.parent)).rejects.toMatchObject({ code: "INVALID_CONFIG_COMPONENT" });
  expect(readFileSync(file, "utf8")).toBe(bytes);
});

// CHANGED EXPECTATION (1.0.24 q1024-s-data, DEEPDIVE-data row 4): this refused the backup (VM_WORKSPACE_BACKUP_UNSUPPORTED), and since
// nothing ever removes the folder, every backup after the first use of the container computer refused. The VM workspace is now left
// out and listed, like any excluded name: the backup completes, no byte of the workspace (its browser credentials included) is stored or
// restored, and the live folder is untouched.
it.each(["vm-home", "vm-homes"])("a backup with %s completes and leaves the VM workspace out, listed, without storing or restoring any of it", async component => {
  const f = fixture();
  const workspace = component === "vm-home" ? join(f.data, component) : join(f.data, component, "0123456789abcdef");
  const profiles = join(workspace, ".browser-profiles", "chromium");
  mkdirSync(profiles, { recursive: true });
  const document = join(workspace, "user-document.txt"), cookies = join(profiles, "Cookies");
  writeFileSync(document, "persistent user work");
  writeFileSync(cookies, "fake-browser-credential-canary");
  const config = readFileSync(join(f.data, "config.json"));
  const archive = join(f.parent, "backup.zip");
  const code = await writeInstallationArchive(f.data, archive).then(() => "written", (error: { code?: string }) => error?.code ?? String(error));
  expect(code).toBe("written");
  // the backup's own scratch is gone once it is written (checked before the restore preparation stages anything here)
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-"))).toEqual([]);
  const restored = await prepareInstallationRestore(archive, f.parent);
  expect(restored.manifest.omitted).toContainEqual({ path: component, reason: "VM workspace: not quiesced, holds browser credentials; never in a backup" });
  expect(restored.manifest.files.some(file => file.path === component || file.path.startsWith(`${component}/`))).toBe(false);
  expect(existsSync(join(restored.stateDirectory, component))).toBe(false);
  expect(JSON.stringify(restored.manifest)).not.toContain("fake-browser-credential-canary");
  expect(readFileSync(document, "utf8")).toBe("persistent user work");
  expect(readFileSync(cookies, "utf8")).toBe("fake-browser-credential-canary");
  expect(readFileSync(join(f.data, "config.json"))).toEqual(config);
  const lease = acquireDataDirLease(f.data);
  lease.release();
});

it("round trips an imported Hermes profile engine, its pin and the new-bot effort (0.1.61 L4 audit)", async () => {
  const f = fixture();
  const file = join(f.data, "config.json");
  const current = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({
    ...current,
    hermesProfilesPinned: true,
    newBots: { effort: "high" },
    instances: { ...current.instances, "hermes-profile-fred": { driver: "hermesAgent", displayName: "Hermes · fred", config: { profile: "fred", cli: "/opt/hermes" } } },
  }));
  const staged = await stageInstallationState(f.data, f.parent);
  const omitted = staged.manifest.omitted.map(item => item.path);
  // Only what is left out is listed: the carried profile is not (Kimi 3).
  expect(omitted).toContain("config.json/instances/hermes-profile-fred/config/cli");
  expect(omitted).not.toContain("config.json/instances/hermes-profile-fred/config");
  const archive = join(f.parent, "hermes.zip");
  await writeInstallationArchive(f.data, archive);
  // The restore gate accepts the imported engine's id (Astra 1).
  const restored = await prepareInstallationRestore(archive, f.parent);
  const config = JSON.parse(readFileSync(join(restored.stateDirectory, "config.json"), "utf8"));
  expect(config.instances["hermes-profile-fred"]).toMatchObject({ driver: "hermesAgent", config: { profile: "fred" } });
  expect(config.instances["hermes-profile-fred"].config).not.toHaveProperty("cli");
  expect(config.hermesProfilesPinned).toBe(true);
  expect(config.newBots).toEqual({ effort: "high" });
});

it("round trips a closed paper decision and a first-job draft through an inactive restore", async () => {
  const f = fixture();
  const db = new DatabaseSync(join(f.data, "morning-brief.db"));
  db.exec("CREATE TABLE items(id TEXT PRIMARY KEY, status TEXT); INSERT INTO items VALUES('permit','done')");
  db.close();
  writeFileSync(join(f.data, "setup-job.json"), JSON.stringify({ text: "Choose the glaze" }));
  const archive = join(f.parent, "brief.zip");
  await writeInstallationArchive(f.data, archive);
  const restored = await prepareInstallationRestore(archive, f.parent);
  const path = join(restored.stateDirectory, "morning-brief.db");
  expect(existsSync(path)).toBe(true);
  const copy = new DatabaseSync(path, { readOnly: true });
  expect(copy.prepare("SELECT status FROM items WHERE id='permit'").get()?.status).toBe("done");
  copy.close();
  expect(JSON.parse(readFileSync(join(restored.stateDirectory, "setup-job.json"), "utf8")).text).toBe("Choose the glaze");
});
