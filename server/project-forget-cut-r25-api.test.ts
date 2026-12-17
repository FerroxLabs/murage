// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-projreds r4 (owner: q1026-projreds; the Forget clock = project-forget.ts; ruling MAIN :32095, option A on :32062; OPEN NO-OWNER none).
// The whole trip on real servers: a project brief is written, the owner Forgets words after it, the recovery command steps the folder back,
// the REAL 1.0.25 server (685e4130ed) starts on it with the saved cut file present, and this build starts again (the update). The brief
// version from before the Forget must still answer the withheld refusal with no words (project-routes.ts brief version read). Then the
// owner's backup (installation archive) and a restore of it bring the cut file back with it, and the brief stays withheld. After the update and
// after the restore the project overview's current brief (project-routes.ts "project") carries none of the words either.
// The Forget's clock is written by its own writers (noteForgottenPhrases, noteProjectForget, which the words Forget calls in
// message-db.ts forgetSpansInMessages): fixture state, not the path under test. Base 15a64fb8d6: RED at the read after the update.
// q1026-forgetroll: the restarts after the 1.0.25 start name this checkout (restart(TREE)): the fixture keeps the last server root, so a bare
// restart() started 1.0.25 again and the read after "the update" was 1.0.25's (RED on a78254b159 for that reason, not a leak in this build).
// With the cut-file save and read removed (6659ee38a44, REVERT/NOOP/DROP mutants): RED at the read after the update.
// 1.0.25's tree: MURAGE_R25_ROOT, else .r25 in this checkout, else extracted from this clone's history; none of them = a setup failure, never a skip.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { leadProjectBriefUpdate } from "./project-briefs.ts";
import { noteProjectForget } from "./project-forget.ts";
import { LEGACY_PROJECT_TEXT_WITHHELD } from "./project-records.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const WORD = "quillmarsh";
const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const R25 = "685e4130ed";
const R25_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];
let extracted: string | undefined;
function r25Tree(): string {
  if (process.env.MURAGE_R25_ROOT) return resolve(process.env.MURAGE_R25_ROOT);
  if (existsSync(join(TREE, ".r25", "server", "index.ts"))) return join(TREE, ".r25");
  const dir = extracted = join(TREE, `.r25-forgetcut-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const tar = spawnSync("git", ["archive", R25, ...R25_PATHS.filter(path => spawnSync("git", ["cat-file", "-e", `${R25}:${path}`], { cwd: TREE }).status === 0)], { cwd: TREE, maxBuffer: 1 << 30 });
  if (tar.status !== 0 || spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout }).status !== 0) throw new Error(`setup: set MURAGE_R25_ROOT or put 1.0.25 (${R25}) at .r25`);
  return dir;
}

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
/** The brief version read as the screen asks for it: the body, or "withheld" for exactly the withheld refusal. */
const briefVersion = async (groupId: string, version: number) => {
  const response = await fetch(`${fixture.info.url}/api/groups/${groupId}/project/brief/versions/${version}`, { headers: { "content-type": "application/json", ...headers } });
  const value = await response.json().catch(() => null) as any;
  if (response.status === 409 && value?.error === "not_allowed" && value?.reason === LEGACY_PROJECT_TEXT_WITHHELD) return "withheld";
  if (response.status >= 300) throw new Error(`setup: GET brief version ${version} answered ${response.status} ${JSON.stringify(value)}`);
  return JSON.stringify(value);
};
const recovery = (...args: string[]) => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"), ...args], { cwd: TREE, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 240_000 });
  return { status: run.status, out: `${run.stdout}\n${run.stderr}`.slice(-3000) };
};

posixOnly("the words-Forget cut-off survives going back to 1.0.25 and updating again", () => {
  beforeAll(async () => { fixture = await launchVerificationServer(process.env); await reconnect(); }, 120_000);
  afterAll(async () => { await fixture?.close(); if (extracted) rmSync(extracted, { recursive: true, force: true }); });

  it("R25 trip: Forget words, step back, real 1.0.25 start, update again, backup and restore: the older brief stays withheld", { timeout: 900_000 }, async () => {
    const old = r25Tree();
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const lead = (await api("POST", "/api/bots", { name: "Fixture lead", modelSelection: { instanceId: "verification", model } })).bot as { id: string };
    await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
    const group = (await api("POST", "/api/projects", { clientId: "fixture-forgetcut-r25", purpose: "Plan the harbour fair", mode: "chat", members: [lead.id], leadBotId: lead.id })).group as { id: string; threadId: string };
    await api("POST", `/api/groups/${group.id}/messages`, { text: `The fair is at the ${WORD} pier.` });
    const file = join(fixture.info.dataDir, "messages.db"), cutFile = join(fixture.info.dataDir, "project-forget-cut.json");
    const write = (work: (db: DatabaseSync) => void) => { const db = new DatabaseSync(file); try { db.exec("PRAGMA busy_timeout=10000"); work(db); } finally { db.close(); } };
    let version = 0;
    write(db => {
      const said = db.prepare("SELECT id FROM messages WHERE thread_id=? AND instr(text,?)>0 LIMIT 1").get(group.threadId, WORD) as { id: string } | undefined;
      expect(said, "setup: the owner's message is stored").toBeTruthy();
      const note = leadProjectBriefUpdate(db, { groupId: group.id, leadBotId: lead.id, note: { text: `The fair meets at the ${WORD} pier.` }, sourceMessageIds: [said!.id], now: Date.now() });
      expect(note, "setup: the lead's brief note").toMatchObject({ ok: true });
      version = Number(db.prepare("SELECT max(version) AS v FROM project_briefs WHERE group_id=?").get(group.id)!.v);
    });
    expect(await briefVersion(group.id, version), "setup: the brief version shows the note before the Forget").toContain(WORD);

    await fixture.stop();
    write(db => { noteForgottenPhrases(db, lead.id, [WORD]); noteProjectForget(db); });
    await fixture.restart(); await reconnect();
    expect(await briefVersion(group.id, version), "setup: after the Forget the version is withheld").toBe("withheld");

    // the step back the owner runs before installing an older release (the recovery command), then the REAL 1.0.25 server on the folder
    await fixture.stop();
    if (existsSync(join(fixture.info.dataDir, "memcore.db"))) { const core = recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "14"); expect(core.status, `setup: memory step back to 1.0.24 ${core.out}`).toBe(0); }
    const back = recovery("memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "13");
    expect(back.status, `setup: the step back ${back.out}`).toBe(0);
    await fixture.restart(old).catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`1.0.25 did not start with the cut file present: ${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    await fixture.stop();

    // updating again: this build opens the folder. restart() keeps the last server root (control-murage.ts), so it is named: a bare restart()
    // here would start 1.0.25 again and read the folder with no Forget clock at all.
    await fixture.restart(TREE); await reconnect();
    expect(await briefVersion(group.id, version), "R25 after going back to 1.0.25 and updating again, the brief version from before the Forget").toBe("withheld");
    expect(JSON.stringify((await api("GET", `/api/groups/${group.id}/project`)).brief ?? null), "R25 after the round trip, the project overview's current brief").not.toContain(WORD);
    expect(existsSync(cutFile), "R25 the cut file stayed in the folder").toBe(true);

    // the owner's backup carries the cut file and the restore brings it back
    await fixture.stop();
    const root = mkdtempSync(join(tmpdir(), "murage-forgetcut-restore-"));
    try {
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "after-update.zip"));
      const bytes = readFileSync(cutFile);
      rmSync(cutFile);
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `setup: the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, content] of plumbed) if (!existsSync(path)) writeFileSync(path, content);
      expect(existsSync(cutFile) && readFileSync(cutFile).equals(bytes), "RESTORE the cut file came back with the backup").toBe(true);
      await fixture.restart(TREE); await reconnect();
      expect(await briefVersion(group.id, version), "RESTORE the restored installation's brief version from before the Forget").toBe("withheld");
      expect(JSON.stringify((await api("GET", `/api/groups/${group.id}/project`)).brief ?? null), "RESTORE the restored installation's project overview brief").not.toContain(WORD);
    } finally { removeTempDirSync(root); }
  });
});
