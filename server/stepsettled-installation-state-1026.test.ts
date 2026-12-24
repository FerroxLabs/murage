// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import type { FolderTrustStore } from "./folder-trust.ts";
import { BOT_CREATE_JOURNAL_NAME } from "./data-dir-inventory.ts";
import { folderTrustKeyDigest, recordActivity } from "./folder-trust-activity.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { haveVRel, realVRel } from "./test-support/restore-vrel.ts";
import { sqliteFilesDigest } from "./test-support/sqlite-files-digest.ts";

const step = (root: string, target = 13) => installationRecoveryCommand(["memory-downgrade", "--data-dir", root, "--to", String(target)])
  .then(() => "downgraded", (error: { code?: string; reason?: string }) => `${error.code}/${error.reason}`);

async function shippedVerdict(file: string): Promise<string> {
  const inspector = await realVRel();
  using db = new DatabaseSync(file, { readOnly: true });
  try { inspector.inspectInstallationDatabase(db); return "accepted"; }
  catch (error) { return String((error as { code?: string }).code); }
}

const objectNames = (file: string, name: string) => {
  using db = new DatabaseSync(file, { readOnly: true });
  return db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name=? ORDER BY name").all(name).map(row => row.name);
};

async function desktop(server: Awaited<ReturnType<typeof launchVerificationServer>>) {
  const secret = (await (await fetch(server.info.url + "/api/desktop-secret")).json() as { secret: string }).secret;
  return async (method: string, path: string, status: number, body?: unknown) => {
    const response = await fetch(server.info.url + path, {
      method,
      headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return response.json();
  };
}

it.each([
  { row: "W-T", target: 13, state: "trusted" },
  { row: "W-T", target: 12, state: "trusted" },
  { row: "W-T", target: 11, state: "trusted" },
  { row: "W-T", target: 10, state: "trusted" },
  { row: "W-TF", target: 13, state: "field" },
  { row: "W-TF", target: 13, state: "activity" },
  { row: "W-TF", target: 13, state: "unreadable" },
  { row: "W-TF", target: 10, state: "activity" },
  { row: "W-TU", target: 13, state: "return" },
  { row: "W-TU", target: 13, state: "return with activity lost" },
])("$row toward target $target with $state folder Trust evidence", async ({ target, state }) => {
  expect(haveVRel, "setup: shipped 1.0.18 is staged").toBe(true);
  const server = await launchVerificationServer();
  const root = server.info.dataDir;
  const file = join(root, "messages.db");
  const saved = join(root, "folder-trust.json");
  const folder = join(root, "project");
  try {
    mkdirSync(folder);
    const api = await desktop(server);
    const engine = (await api("GET", "/api/instances", 200) as { instances: { instanceId: string; models: { options: { id: string }[] } }[] }).instances.find(instance => instance.instanceId === "verification")!;
    const { bot } = await api("POST", "/api/bots", 201, {
      name: "Folder fixture", modelSelection: { instanceId: "verification", model: engine.models.options[0].id },
    }) as { bot: { id: string; threadId: string } };
    await api("PATCH", `/api/bots/${bot.id}`, 200, { cwd: folder });
    const { records } = await api("GET", "/api/folder-trust?saved=1", 200) as { records: { key: string; folder: string; decision: string }[] };
    const record = records.find(row => row.folder === folder)!;
    expect(record).toMatchObject({ decision: "trust" });
    const keyDigest = folderTrustKeyDigest(record.key);
    const returning = state.startsWith("return");
    const forgotten = state === "field" || state === "activity" || returning;
    if (returning) {
      // Only the activity row can supply this key on return once the owner picks another folder.
      const other = join(root, "other-project");
      mkdirSync(other);
      await api("PATCH", `/api/bots/${bot.id}`, 200, { cwd: other });
    }
    if (forgotten) await api("DELETE", `/api/folder-trust?key=${encodeURIComponent(record.key)}`, 200);
    await server.stop();

    const store = JSON.parse(readFileSync(saved, "utf8"));
    if (forgotten) expect(store.forgotten).toContain(keyDigest);
    if (state === "activity") {
      delete store.forgotten;
      writeFileSync(saved, JSON.stringify(store));
    }
    if (state === "unreadable") writeFileSync(saved, "{");
    if (state !== "field") {
      using db = new DatabaseSync(file);
      expect(recordActivity(bot.threadId, "saved-choice-sent", "fixture", keyDigest, "saved-choice-sent", "none", db,
        { instanceId: "verification", generation: 2, destination: "own-local-home" })).toBe(true);
    }
    if (state === "trusted") {
      expect(await step(root, target)).toBe("downgraded");
      expect(objectNames(file, "thread_folder_trust_activity"), "W-T discards the activity table and its indexes").toEqual([]);
      expect(JSON.parse(readFileSync(join(root, "bots.json"), "utf8"))).toContainEqual(expect.objectContaining({ id: bot.id, cwd: folder }));
      if (target === 13) expect(await shippedVerdict(file), "W-T the shipped inspector accepts the live file").toBe("accepted");
    } else if (returning) {
      const dropped = state === "return with activity lost";
      const outcome = dropped ? undefined : await step(root, target);
      if (dropped) {
        using db = new DatabaseSync(file);
        db.exec("DROP TABLE thread_folder_trust_activity");
      }
      const specifier = "../.vrel-ref/server/folder-trust.ts";
      const shipped = await import(/* @vite-ignore */ specifier) as { FolderTrustStore: typeof FolderTrustStore };
      const other = join(root, "other-project");
      new shipped.FolderTrustStore(saved).remember(other, "trust", "card");
      expect(JSON.parse(readFileSync(saved, "utf8"))).not.toHaveProperty("forgotten");
      await server.restart();
      const returned = await desktop(server);
      await returned("PATCH", `/api/bots/${bot.id}`, 200, { cwd: folder });
      const { records } = await returned("GET", "/api/folder-trust?saved=1", 200) as { records: { key: string; decision: string }[] };
      expect(records.some(row => row.key === record.key && row.decision === "trust"), "W-TU returned picker may trust the folder only when its proof was lost").toBe(dropped);
      if (!dropped) expect(outcome, "W-TU refuses the downgrade so the return can re-import the Forget").toBe("DOWNGRADE_WORK_PENDING/folder-forget");
    } else {
      const digest = () => ({ db: sqliteFilesDigest(file), saved: readFileSync(saved) });
      const before = digest();
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await step(root, target), "W-TF Forget evidence refuses in preflight").toBe("DOWNGRADE_WORK_PENDING/folder-forget");
        expect(digest(), "W-TF database, sidecars and folder store are unchanged").toEqual(before);
      }
    }
  } finally { await server.close(); }
}, 150_000);

it.each([
  { row: "W-B", stage: "sqlite:after-commit", journals: 2, markers: 2 },
  { row: "W-BU", stage: "sqlite:before-commit", journals: 2, markers: 0 },
  { row: "W-BO", stage: "journal:cleanup", journals: 0, markers: 1 },
  { row: "W-B0", stage: "", journals: 0, markers: 0 },
])("$row bot-create recovery with $journals journals and $markers markers", async ({ row, stage, journals, markers }) => {
  expect(haveVRel, "setup: shipped 1.0.18 is staged").toBe(true);
  const server = await launchVerificationServer();
  const root = server.info.dataDir;
  const file = join(root, "messages.db");
  const fixture = fileURLToPath(new URL("./testing/store-create-crash-fixture.ts", import.meta.url));
  const run = (mode: string, point = "") => spawnSync(process.execPath, ["--experimental-strip-types", fixture, mode, point, ...(row === "W-BO" ? ["single"] : [])],
    { env: { ...process.env, HOME: root, USERPROFILE: root, MURAGE_DATA_DIR: root }, encoding: "utf8", timeout: 30_000 });
  const journalNames = () => readdirSync(root).filter(name => BOT_CREATE_JOURNAL_NAME.test(name));
  try {
    await server.stop();
    const setup = run("setup");
    expect(setup.status, setup.stderr).toBe(0);
    if (stage) {
      const crash = run("crash", stage);
      expect(crash.stdout, crash.stderr).toContain(`CREATE_CRASH ${stage}\n`);
    }
    expect(journalNames()).toHaveLength(journals);
    if (row === "W-B0") {
      expect(await step(root), "setup: step back to format 13").toBe("downgraded");
      using db = new DatabaseSync(file);
      db.exec("CREATE TABLE IF NOT EXISTS bot_create_commits(id TEXT PRIMARY KEY NOT NULL)");
      expect(db.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(13);
    }
    {
      using db = new DatabaseSync(file, { readOnly: true });
      expect(db.prepare("SELECT count(*) AS count FROM bot_create_commits").get()?.count).toBe(markers);
    }
    if (journals) {
      const digest = () => ({ db: sqliteFilesDigest(file), roster: readFileSync(join(root, "bots.json")), groups: readFileSync(join(root, "groups.json")),
        journals: journalNames().map(name => [name, readFileSync(join(root, name))]) });
      const before = digest();
      const refused = await step(root);
      // Reopen even on a wrong success: a marker lost during the step must fail at the roster assertion.
      const unchanged = digest();
      await server.restart();
      const api = await desktop(server);
      const { bots } = await api("GET", "/api/bots", 200) as { bots: { name: string }[] };
      expect(bots.some((bot: { name: string }) => bot.name === "First new"), "W-B app start preserves the committed bot").toBe(row === "W-B");
      expect(refused, `${row} a journal refuses before schema changes`).toBe("DOWNGRADE_WORK_PENDING/bot-create-open");
      expect(unchanged, `${row} refusal preserves database, sidecars, roster and journals`).toEqual(before);
      expect(journalNames()).toEqual([]);
      await server.stop();
    }
    expect(await step(root), `${row} no journal means the step can run`).toBe("downgraded");
    expect(objectNames(file, "bot_create_commits"), `${row} no marker table remains`).toEqual([]);
    expect(await shippedVerdict(file), `${row} the shipped inspector accepts the live file`).toBe("accepted");
    if (row === "W-BO") expect(await step(root), "W-BO repeating the step succeeds").toBe("downgraded");
  } finally { await server.close(); }
}, 150_000);
