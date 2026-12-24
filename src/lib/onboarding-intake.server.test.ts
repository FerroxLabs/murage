// The intake against the real server.
//
// Everything else about this feature can be proved with pure functions and a
// recorded transport. One thing cannot: that accepting a suggestion configures
// THE BOT YOU ARE IN and leaves the workspace otherwise exactly as it was. The
// failure mode — an orphan blank bot sitting in the sidebar next to the one you
// thought you were setting up — is only visible by counting bots before and
// after against a live store, so that is what this does.
//
// Boots `node server/index.ts` against a throwaway HOME with one deliberately
// unknown driver pinned, the same trick server/index.test.ts uses to keep the
// suite off the network and off any agent CLI the host happens to have.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "../../server/testing/cleanup.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const PORT = 19100 + Math.floor(Math.random() * 5_000);
const BASE = `http://127.0.0.1:${PORT}`;

/** A profile that ships INSIDE this build (library/assistants/beacon.json), so
 *  applying it never reaches the network. */
const LOCAL_PROFILE = "beacon";

let child: ChildProcess;
let home: string;

/** The renderer's proof, pinned for this child. Saying "desktop" is not
 *  enough any more — see server/sse-visibility.ts. */
const DESKTOP_SECRET = "1a2b3c4d5e6f7089".repeat(4);

/** Desktop by default — that is what the renderer's `api()` always sends, and
 *  the writing routes refuse anything else. `surface: "remote"` is how a test
 *  asks the question a paired phone would ask. */
const call = async (
  method: string,
  path: string,
  options: { body?: unknown; surface?: "desktop" | "remote"; base?: string } = {},
): Promise<{ status: number; body: any }> => {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.surface !== "remote") {
    headers["x-murage-surface"] = "desktop";
    headers["x-murage-surface-secret"] = DESKTOP_SECRET;
  }
  const response = await fetch(`${options.base ?? BASE}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

function start(port: number, directory: string, env: NodeJS.ProcessEnv = {}, stderr = { text: "" }, preload?: string): ChildProcess {
  const server = spawn(process.execPath, [...(preload ? ["--import", preload] : []), join(REPO, "server", "index.ts")], {
    cwd: REPO,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: directory,
      USERPROFILE: directory,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      // The desktop marker stopped being believed on its own: `requestSurface`
      // now wants this launch's secret alongside it. The dev injection pins
      // the value so a caller outside Electron can hold the same one.
      MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout!.on("data", (chunk) => {
    if (env.MURAGE_TURN_TRACE === "1") stderr.text += chunk;
  });
  server.stderr!.on("data", (chunk) => (stderr.text += chunk));
  return server;
}

async function boot(port: number, directory: string, env: NodeJS.ProcessEnv = {}, stderr = { text: "" }, preload?: string): Promise<ChildProcess> {
  const server = start(port, directory, env, stderr, preload);
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (server.exitCode !== null) throw new Error(`server exited early\n${stderr.text}`);
      try {
        if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return server;
      } catch {
        /* still starting */
      }
      if (Date.now() >= deadline) throw new Error(`server never became healthy\n${stderr.text}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await waitForExit(server, { signal: "SIGTERM" });
    throw error;
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "murage-intake-test-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  writeFileSync(
    join(home, ".murage", "config.json"),
    JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }),
  );
  child = await boot(PORT, home);
}, 60_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  if (home) removeTempDirSync(home);
});

const retiredSkills = [
  "chart-analysis", "learn-from-losses", "morning-prep", "multi-pane-analysis", "multi-symbol-scan", "pine-develop",
  "porting-pine-versions", "rebuild-from-screenshot", "replay-practice", "strategy-ab-test", "strategy-report",
];

function writeOldLibrary(root: string, ids: string[]): void {
  for (const id of ids) {
    const skill = join(root, id);
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "manifest.json"), JSON.stringify({ id, name: "Fixture skill", version: "0.9.0", description: "Fixture skill", defaultEnabled: false, triggerTerms: ["fixture"], requiredCapabilities: [] }));
    writeFileSync(join(skill, "SKILL.md"), `---\nname: ${id}\ndescription: Fixture skill\n---\nAn original procedure. \uFFFD\n`);
  }
}

async function bootWithOldLibrary(port: number, directory: string, oldLibrary: string, env: NodeJS.ProcessEnv = {}, preload?: string): Promise<ChildProcess> {
  const trace = { text: "" };
  const server = await boot(port, directory, { ...env, MURAGE_SKILL_LIBRARY: oldLibrary, MURAGE_TURN_TRACE: "1" }, trace, preload);
  try {
    await expect.poll(() => trace.text, { timeout: 12_000 }).toContain("phase=startup.deferred.skillSweep ");
    return server;
  } catch (error) {
    await waitForExit(server, { signal: "SIGTERM" });
    throw error;
  }
}

describe("removed library content", () => {
  const retired = "smart-trader";

  it("omits the retired template from the shipped catalog and withdrawn skills from the shipped list", async () => {
    const catalog = await call("GET", "/api/team-library/catalog");
    expect(catalog.status).toBe(200);
    const ids: string[] = [];
    for (let offset = 0, total = Infinity; offset < total; offset += 200) {
      const page = await call("GET", `/api/library/skills?offset=${offset}&limit=200`);
      expect(page.status).toBe(200);
      total = page.body.total;
      ids.push(...page.body.items.map((skill: { id: string }) => skill.id));
    }
    expect({
      templates: catalog.body.teams.filter((team: { slug: string }) => team.slug === retired).map((team: { slug: string }) => team.slug),
      skills: retiredSkills.filter(id => ids.includes(`library:${id}`)),
    }).toEqual({ templates: [], skills: [] });
  });

  it("reports the current skill count in the app help answer", async () => {
    const help = await call("GET", `/api/help/search?q=${encodeURIComponent("Does Murage have a library of skills?")}`);
    expect(help.status).toBe(200);
    const skillHelp = help.body.results.find((result: { id: string }) => result.id === "cap:skills.library");
    expect(skillHelp?.text ?? "").toContain("2,236 skills across 141 topics");
  });

  it("does not suggest the retired template in a new chat", async () => {
    const answer = await call("GET", `/api/library/suggest?q=${encodeURIComponent("help me read my trading charts")}`);
    expect(answer.status).toBe(200);
    expect(answer.body.profile?.slug).not.toBe(retired);
    expect(answer.body.skills.map((skill: { id: string }) => skill.id).filter((id: string) => retiredSkills.includes(id))).toEqual([]);
  });

  it("rejects applying the retired template to an existing bot", async () => {
    const created = await call("POST", "/api/bots", { body: { name: "Custom profile" } });
    expect(created.status).toBe(201);
    const id = created.body.bot.id;
    const applied = await call("POST", `/api/bots/${id}/assistant-profile`, { body: { slug: retired } });
    expect(applied.status).toBe(404);
    const bots = await call("GET", "/api/bots");
    expect(bots.body.bots.find((bot: { id: string }) => bot.id === id)?.name).toBe("Custom profile");
  });

  it("rejects opening a retained copy of the retired template directly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-template-upgrade-"));
    const port = PORT + 6;
    let server: ChildProcess | undefined;
    try {
      const builtins = join(directory, "builtins");
      mkdirSync(builtins, { recursive: true });
      const template = JSON.parse(readFileSync(join(REPO, "library", "assistants", "beacon.json"), "utf8"));
      template.package.id = retired;
      writeFileSync(join(builtins, `${retired}.json`), JSON.stringify(template));
      const offline = join(directory, "offline-catalog.mjs");
      writeFileSync(offline, `const original = globalThis.fetch;
        globalThis.fetch = (input, init) => typeof input === 'string' && input.endsWith('/murage-teams/main/catalog.json')
          ? Promise.reject(new Error('Fixture catalog is offline')) : original(input, init);
      `);
      server = await boot(port, directory, { MURAGE_BOT_LIBRARY_DIR: directory }, undefined, offline);
      const response = await call("GET", `/api/team-library/teams/${retired}`, { base: `http://127.0.0.1:${port}` });
      expect(response.status).toBe(404);
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  });

  it.each(retiredSkills)("rejects installing the removed %s skill", async (skill) => {
    const created = await call("POST", "/api/bots", { body: {} });
    expect(created.status).toBe(201);
    const assigned = await call("POST", `/api/bots/${created.body.bot.id}/skills/library`, { body: { ids: [skill] } });
    expect(assigned.status, skill).toBe(422);
    expect(assigned.body).toMatchObject({ error: expect.stringContaining(skill) });
  });

  it.each(["local", "cached", "downloaded"])("filters a retired template out of a %s catalog", async (source) => {
    const directory = mkdtempSync(join(tmpdir(), "murage-catalog-upgrade-"));
    const port = PORT + 4;
    const request = () => call("GET", "/api/team-library/catalog", { base: `http://127.0.0.1:${port}` });
    const local = join(directory, "catalog.json");
    const cache = join(directory, ".murage", "team-library");
    const stillAvailable = "fixture-remote-crew";
    const catalog = {
      format: "murage.catalog",
      version: 1,
      teams: [retired, stillAvailable].map((slug) => ({
        slug, name: slug, summary: "Remote profile", category: "Other", members: 1,
        manifest: `teams/${slug}/${slug}.emberteam.json`, readme: `teams/${slug}/README.md`, skills: [],
      })),
    };
    let server: ChildProcess | undefined;
    try {
      mkdirSync(cache, { recursive: true });
      if (source === "local") writeFileSync(local, JSON.stringify(catalog));
      if (source === "cached") {
        writeFileSync(local, JSON.stringify({ ...catalog, teams: [] }));
        writeFileSync(join(cache, "catalog.json"), JSON.stringify({ fetchedAt: Date.now(), catalog }));
      }
      const preload = join(directory, "catalog-fetch.mjs");
      writeFileSync(preload, `const fetchReal = globalThis.fetch;
        globalThis.fetch = (input, init) => typeof input === 'string' && input.endsWith('/murage-teams/main/catalog.json')
          ? Promise.resolve(Response.json(${JSON.stringify(catalog)})) : fetchReal(input, init);
      `);
      server = await boot(port, directory, { MURAGE_LIBRARY_DIR: directory }, undefined, preload);
      const response = await request();
      expect(response.status).toBe(200);
      expect(response.body.teams.map((team: { slug: string }) => team.slug), source).toEqual([stillAvailable]);
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  });
});

describe("upgrade from an installed profile", () => {
  it("withdraws only unchanged library copies during the next boot and keeps the owner’s chat and connector", async () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-profile-upgrade-"));
    const data = join(directory, ".murage");
    const oldLibrary = join(directory, "old-library");
    const port = PORT + 2;
    const request = (method: string, path: string, body?: unknown) =>
      call(method, path, { body, base: `http://127.0.0.1:${port}` });
    const fixtureTitle = "Owner's chart notebook";
    const history = "A note I want to keep after upgrading";
    const connectorName = "owner-chart-connector";
    const stillShipped = "car-buying-guide";
    const sameName = retiredSkills[0]!;
    const ownText = `---\nname: ${sameName}\ndescription: Owner chart notes\n---\nReview the owner's notes.\n`;
    const log = { text: "" };
    let server: ChildProcess | undefined;
    try {
      mkdirSync(data);
      mkdirSync(join(directory, ".grok"));
      writeFileSync(join(directory, ".grok", "auth.json"), "{}");
      writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
        fixture: { driver: "grokAgent", config: { cli: join(REPO, "server", "testing", "fake-acp-cli.ts") } },
      }, mcpServers: { [connectorName]: { command: "owner-chart-command", args: ["--personal"], enabled: false } } }));
      const preload = join(directory, "fixture.mjs");
      writeFileSync(preload, "globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;\n");
      writeOldLibrary(oldLibrary, [...retiredSkills, stillShipped]);
      server = await bootWithOldLibrary(port, directory, oldLibrary, { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MODE: "credit-exhausted" }, preload);
      const create = async () => {
        const result = await request("POST", "/api/bots", { name: fixtureTitle, modelSelection: { instanceId: "fixture", model: "grok-4.6" } });
        expect(result.status).toBe(201);
        return result.body.bot as { id: string; threadId: string; name: string };
      };
      const install = async (id: string, ids: string[]) => {
        const result = await request("POST", `/api/bots/${id}/skills/library`, { ids });
        expect(result.status, JSON.stringify(result.body)).toBe(201);
        const skills = (await request("GET", `/api/bots/${id}/skills`)).body.skills as Array<{ name: string }>;
        expect(skills.map(skill => skill.name).sort()).toEqual([...ids].sort());
      };
      const original = await create();
      const customized = await create();
      const legacy = await create();
      const ownerCopy = await create();
      const replaced = await create();
      const oversized = await create();
      const revised = await create();
      const blocked = await create();
      await install(original.id, [...retiredSkills, stillShipped]);
      await install(customized.id, retiredSkills.slice(0, 3));
      await install(blocked.id, retiredSkills.slice(0, 1));
      await install(legacy.id, retiredSkills.slice(0, 1));
      await install(replaced.id, retiredSkills.slice(0, 1));
      await install(oversized.id, retiredSkills.slice(0, 1));
      const revisionIds = retiredSkills.slice(0, 4);
      await install(revised.id, revisionIds);
      expect((await request("POST", "/api/skills/import", { kind: "file", files: [{ path: "SKILL.md", content: ownText }] })).status).toBe(201);
      expect((await request("PUT", `/api/skills/collection:${sameName}/bots/${ownerCopy.id}`, { on: true })).status).toBe(200);
      const messages = () => request("GET", `/api/threads/${original.threadId}/messages`);
      expect((await request("POST", `/api/bots/${original.id}/messages`, { text: history })).status).toBe(202);
      await expect.poll(async () => (await messages()).body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: history })]));
      await waitForExit(server, { signal: "SIGTERM" });

      const skillsPath = (id: string) => join(data, "workspaces", id, "skills");
      const edited = join(skillsPath(customized.id), retiredSkills[0]!, "SKILL.md");
      const notes = join(skillsPath(customized.id), retiredSkills[1]!, "notes.txt");
      const withNotes = join(skillsPath(customized.id), retiredSkills[1]!, "SKILL.md");
      const originalWithNotes = readFileSync(withNotes, "utf8");
      const editedBytes = join(skillsPath(customized.id), retiredSkills[2]!, "SKILL.md");
      const originalBytes = readFileSync(editedBytes);
      const marker = Buffer.from("\uFFFD");
      const markerAt = originalBytes.indexOf(marker);
      expect(markerAt).toBeGreaterThan(0);
      const modifiedBytes = Buffer.concat([originalBytes.subarray(0, markerAt), Buffer.from([0xff]), originalBytes.subarray(markerAt + marker.length)]);
      writeFileSync(edited, "A customized procedure");
      writeFileSync(editedBytes, modifiedBytes);
      writeFileSync(notes, "Personal notes");
      renameSync(skillsPath(blocked.id), `${skillsPath(blocked.id)}-held`);
      writeFileSync(skillsPath(blocked.id), "Keep this replacement");
      const legacyManifest = join(data, "skill-state", legacy.id, "skills.json");
      renameSync(legacyManifest, join(skillsPath(legacy.id), "skills.json"));
      const legacyFile = join(skillsPath(legacy.id), retiredSkills[0]!, "SKILL.md");
      const legacyBytes = readFileSync(legacyFile);
      const ownerFile = join(skillsPath(ownerCopy.id), sameName, "SKILL.md");
      const ownerBytes = readFileSync(ownerFile);
      const unchangedFile = join(skillsPath(original.id), stillShipped, "SKILL.md");
      const unchangedBytes = readFileSync(unchangedFile);
      const oversizedFile = join(skillsPath(oversized.id), sameName, "SKILL.md");
      writeFileSync(oversizedFile, Buffer.alloc(300 * 1024, 97));
      const revisionManifest = join(data, "skill-state", revised.id, "skills.json");
      const revisions = JSON.parse(readFileSync(revisionManifest, "utf8"));
      const [storage, applied, scoped, team] = revisionIds as [string, string, string, string];
      const revision = "a".repeat(64);
      const versioned = join(skillsPath(revised.id), ".revisions", revision);
      mkdirSync(versioned, { recursive: true });
      writeFileSync(join(versioned, "SKILL.md"), readFileSync(join(skillsPath(revised.id), storage, "SKILL.md")));
      revisions[storage].storageRevision = revision;
      revisions[applied].appliedStageId = "reviewed";
      revisions[scoped].scopedRevisions = { fixture: {
        globalBaseRevision: revision, globalBaseSha256: revisions[scoped].sha256,
        entry: { ...revisions[scoped] }, evidence: [], receiptId: "reviewed", snapshotDigest: revision, targetDigest: revision,
      } };
      revisions[team].everyTeamRevision = revision;
      writeFileSync(revisionManifest, JSON.stringify(revisions));
      const replacedFile = join(skillsPath(replaced.id), sameName, "SKILL.md");
      const readOnlyFiles = [...retiredSkills.map(id => join(skillsPath(original.id), id, "SKILL.md")), replacedFile];
      const readOnlyPreload = join(directory, "read-only.mjs");
      writeFileSync(readOnlyPreload, `import { lowDiskStep } from ${JSON.stringify(new URL("../../server/read-only-start.ts", import.meta.url).href)};
        const log = console.log;
        console.log = (...args) => {
          if (String(args[0]).includes("phase=startup.deferred.heldBotWork ")) {
            lowDiskStep("fixture-low-disk", Object.assign(new Error("volume full"), { code: "ENOSPC" }));
          }
          log(...args);
        };
      `);
      server = await boot(port, directory, { MURAGE_TURN_TRACE: "1" }, log, readOnlyPreload);
      await expect.poll(() => log.text, { timeout: 12_000 }).toContain("phase=startup.deferred.done ");
      expect(log.text).toContain("low disk during start at fixture-low-disk");
      expect(readOnlyFiles.filter(existsSync)).toEqual(readOnlyFiles);
      await waitForExit(server, { signal: "SIGTERM" });
      log.text = "";
      const swapPreload = join(directory, "replace-file.mjs");
      const replacement = "An owner edit during withdrawal";
      writeFileSync(swapPreload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
        const path = ${JSON.stringify(replacedFile)};
        const original = fs.readFileSync;
        let swapped = false;
        fs.readFileSync = (file, ...args) => {
          if (file === ${JSON.stringify(oversizedFile)}) console.warn("fixture read oversized retired skill");
          const bytes = original(file, ...args);
          if (!swapped && file === path) {
            swapped = true;
            fs.writeFileSync(path + '.owner-edit', ${JSON.stringify(replacement)});
            fs.renameSync(path + '.owner-edit', path);
          }
          return bytes;
        };
        syncBuiltinESMExports();
      `);
      server = await boot(port, directory, {}, log, swapPreload);
      const list = (id: string) => request("GET", `/api/bots/${id}/skills`);
      await expect.poll(async () => (await list(original.id)).body.skills.map((skill: { name: string }) => skill.name), { timeout: 12_000 }).toEqual([stillShipped]);
      expect(retiredSkills.filter(id => existsSync(join(skillsPath(original.id), id, "SKILL.md")))).toEqual([]);
      expect(readFileSync(unchangedFile)).toEqual(unchangedBytes);
      expect(existsSync(edited)).toBe(true);
      expect(readFileSync(edited, "utf8")).toBe("A customized procedure");
      expect(existsSync(withNotes)).toBe(true);
      expect(readFileSync(withNotes, "utf8")).toBe(originalWithNotes);
      expect(readFileSync(notes, "utf8")).toBe("Personal notes");
      expect(existsSync(editedBytes)).toBe(true);
      expect(readFileSync(editedBytes)).toEqual(modifiedBytes);
      expect((await list(customized.id)).body.skills.map((skill: { name: string }) => skill.name).sort()).toEqual(retiredSkills.slice(0, 3).sort());
      await expect.poll(() => log.text).toContain("Could not remove a retired library skill");
      expect(existsSync(ownerFile)).toBe(true);
      expect(readFileSync(ownerFile)).toEqual(ownerBytes);
      expect((await list(ownerCopy.id)).body.skills).toEqual([
        expect.objectContaining({ name: sameName, source: `collection:${sameName}` }),
      ]);
      expect(existsSync(replacedFile)).toBe(true);
      expect(readFileSync(replacedFile, "utf8")).toBe(replacement);
      expect(log.text).not.toContain("fixture read oversized retired skill");
      expect(revisionIds.filter(id => existsSync(join(skillsPath(revised.id), id, "SKILL.md")))).toEqual(revisionIds);
      expect(readFileSync(skillsPath(blocked.id), "utf8")).toBe("Keep this replacement");
      expect((await messages()).body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: history })]));
      expect((await request("GET", "/api/bots")).body.bots).toEqual(expect.arrayContaining([expect.objectContaining({ id: original.id, name: original.name })]));
      expect((await request("GET", "/api/mcp/servers")).body.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: connectorName, command: "owner-chart-command", enabled: false }),
      ]));
      expect((await list(legacy.id)).body.skills).toEqual([expect.objectContaining({ name: retiredSkills[0] })]);
      expect(JSON.parse(readFileSync(legacyManifest, "utf8"))[sameName].origin).toBe("unknown");
      await waitForExit(server, { signal: "SIGTERM" });
      log.text = "";
      server = await boot(port, directory, { MURAGE_TURN_TRACE: "1" }, log);
      await expect.poll(() => ["phase=startup.deferred.done ", "Could not remove a retired library skill"].every(message => log.text.includes(message)), { timeout: 12_000 }).toBe(true);
      expect(existsSync(legacyFile)).toBe(true);
      expect(readFileSync(legacyFile)).toEqual(legacyBytes);
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  }, 65_000);

  it("rejects updating a stored copy whose library skill was withdrawn", async () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-skill-update-"));
    const port = PORT + 8;
    const oldLibrary = join(directory, "old-library");
    const id = retiredSkills[0]!;
    const request = (method: string, path: string, body?: unknown) =>
      call(method, path, { body, base: `http://127.0.0.1:${port}` });
    let server: ChildProcess | undefined;
    try {
      writeOldLibrary(oldLibrary, [id]);
      server = await bootWithOldLibrary(port, directory, oldLibrary);
      const created = await request("POST", "/api/bots", { name: "Chart notebook" });
      expect(created.status).toBe(201);
      const bot = created.body.bot.id;
      expect((await request("POST", `/api/bots/${bot}/skills/library`, { ids: [id] })).status).toBe(201);
      await waitForExit(server, { signal: "SIGTERM" });
      const file = join(directory, ".murage", "workspaces", bot, "skills", id, "SKILL.md");
      writeFileSync(file, "Owner-edited procedure");
      server = await boot(port, directory);
      const update = await request("PUT", `/api/skills/library:${id}/bots/${bot}/update`);
      expect(update).toMatchObject({ status: 409, body: { error: `no library skill named "${id}"` } });
      expect(readFileSync(file, "utf8")).toBe("Owner-edited procedure");
      expect((await request("GET", "/api/health")).status).toBe(200);
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  }, 50_000);

  it.each(["unlink", "manifest"] as const)("resumes withdrawal after a crash at %s", async (boundary) => {
    const directory = mkdtempSync(join(tmpdir(), "murage-skill-interrupt-"));
    const port = PORT + 10;
    const oldLibrary = join(directory, "old-library");
    const id = retiredSkills[0]!;
    const request = (method: string, path: string, body?: unknown) =>
      call(method, path, { body, base: `http://127.0.0.1:${port}` });
    let server: ChildProcess | undefined;
    try {
      writeOldLibrary(oldLibrary, [id]);
      server = await bootWithOldLibrary(port, directory, oldLibrary);
      const created = await request("POST", "/api/bots", {});
      expect(created.status).toBe(201);
      const bot = created.body.bot.id;
      expect((await request("POST", `/api/bots/${bot}/skills/library`, { ids: [id] })).status).toBe(201);
      expect((await request("PATCH", `/api/bots/${bot}/skills/${id}`, { enabled: true })).status).toBe(200);
      await waitForExit(server, { signal: "SIGTERM" });

      const data = join(directory, ".murage");
      const workspace = join(data, "workspaces", bot);
      const skillDir = join(workspace, "skills", id);
      const file = join(skillDir, "SKILL.md");
      const manifest = join(data, "skill-state", bot, "skills.json");
      const link = join(workspace, ".claude", "skills", id);
      const hasLink = () => lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
      expect(hasLink()).toBe(true);
      const preload = join(directory, "crash.mjs");
      const method = boundary === "unlink" ? "unlinkSync" : "renameSync";
      const argument = boundary === "unlink" ? 0 : 1;
      const target = boundary === "unlink" ? file : manifest;
      writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
        const real = fs.${method};
        fs.${method} = (...args) => {
          const result = real(...args);
          if (args[${argument}] === ${JSON.stringify(target)}) process.exit(78);
          return result;
        };
        syncBuiltinESMExports();
      `);
      const log = { text: "" };
      server = start(port, directory, {}, log, preload);
      await waitForExit(server, { graceMs: 15_000 });
      expect(existsSync(file), boundary).toBe(false);
      expect(server.exitCode).toBe(78);
      expect(Boolean(JSON.parse(readFileSync(manifest, "utf8"))[id])).toBe(boundary === "unlink");

      server = await boot(port, directory);
      await expect.poll(() => JSON.parse(readFileSync(manifest, "utf8"))[id]).toBeUndefined();
      expect(existsSync(skillDir)).toBe(false);
      await expect.poll(hasLink).toBe(false);
      expect((await request("GET", `/api/bots/${bot}/skills`)).body.skills).toEqual([]);
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  }, 60_000);
});

describe("GET /api/library/suggest", () => {
  it("answers a plain sentence with a profile and the skills it brings", async () => {
    const response = await call(
      "GET",
      `/api/library/suggest?q=${encodeURIComponent("I want help building a pitch deck")}`,
    );
    expect(response.status).toBe(200);
    expect(response.body.profile?.slug).toBe("pitch-deck-creator");
    expect(response.body.profile.skills.map((skill: any) => skill.id)).toContain("pitch-deck-builder");
    // Names and descriptions, not bare ids — the card has to say what arrives.
    const skill = response.body.profile.skills.find((skill: any) => skill.id === "pitch-deck-builder");
    expect(skill).toMatchObject({ name: expect.any(String), description: expect.any(String) });
    // The route also sends the manifest's trigger terms.
    expect(skill.terms).toContain("entrepreneurship");
    // Profile first: loose skills are the FALLBACK, so they are absent here.
    expect(response.body.skills).toEqual([]);
  });

  it("answers plain speech too, not just keywords", async () => {
    const response = await call("GET", `/api/library/suggest?q=${encodeURIComponent("help me work out my runway and burn rate")}`);
    expect(response.body.profile?.slug).toBe("coin");
  });

  it("suggests nothing rather than the top-ranked stranger", async () => {
    // Both of these rank a profile first inside the catalogue's own bm25 —
    // measured, `say "hi"` ranks a book editor and `NOT OR AND` a co-working
    // profile. The relevance gate is the only thing between them and the card.
    for (const q of ["say%20%22hi%22", "NOT%20OR%20AND"]) {
      const response = await call("GET", `/api/library/suggest?q=${q}`);
      expect(response.status, q).toBe(200);
      expect(response.body.profile, q).toBeNull();
    }
  });

  it('ANSWERS "hi" WITH NOTHING — no profile, and NO SKILLS', async () => {
    // The headline bug, against the real route: typing "hi" came back with
    // eight skills and the card pre-ticked every one of them. "hi" carries no
    // topic word, so the only honest answer is none.
    const response = await call("GET", "/api/library/suggest?q=hi");
    expect(response.status).toBe(200);
    expect(response.body.profile).toBeNull();
    expect(response.body.skills).toEqual([]);
  });

  it("answers filler with nothing, however many words of filler there are", async () => {
    for (const q of ["hey%20there", "help%20me", "help%20me%20with%20stuff%20and%20things", "what%20should%20I%20do"]) {
      const response = await call("GET", `/api/library/suggest?q=${q}`);
      expect(response.status, q).toBe(200);
      expect(response.body.profile, q).toBeNull();
      expect(response.body.skills, q).toEqual([]);
    }
  });

  it("never offers more than three loose skills", async () => {
    // Was eight, ungated. Three is a list a person reads; eight is a list a
    // person scrolls past and accepts.
    for (const q of ["writing%20blog%20posts", "chasing%20invoices", "bookkeeping"]) {
      const response = await call("GET", `/api/library/suggest?q=${q}`);
      expect(response.body.skills.length, q).toBeLessThanOrEqual(3);
    }
  });

  it("survives the punctuation FTS5 treats as syntax", async () => {
    for (const q of ["c%2B%2B", "say%20%22hi%22", "%5Eweird", "", "%20%20"]) {
      const response = await call("GET", `/api/library/suggest?q=${q}`);
      expect(response.status, q).toBe(200);
    }
  });
});

describe("POST /api/bots/:id/assistant-profile", () => {
  let botId = "";

  it("configures the bot you are in without creating another", async () => {
    const before = await call("GET", "/api/bots");
    const created = await call("POST", "/api/bots", { body: {} });
    expect(created.status).toBe(201);
    botId = created.body.bot.id;
    // A blank bot: this is what "New Bot" hands you today.
    expect((await call("GET", `/api/bots/${botId}/skills`)).body.skills).toEqual([]);

    const applied = await call("POST", `/api/bots/${botId}/assistant-profile`, {
      body: { slug: LOCAL_PROFILE },
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.bot.id).toBe(botId);
    expect(applied.body.installed.length).toBeGreaterThan(0);

    // The persona landed on THIS bot.
    const patched = (await call("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId);
    expect(patched.name).toBe("Channels");
    expect(patched.title).toBeTruthy();
    expect(patched.description).toBeTruthy();

    // Its skills landed, and switched ON — a skill nobody enabled is a file
    // on disk, not a capability.
    const skills = (await call("GET", `/api/bots/${botId}/skills`)).body.skills;
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.every((skill: any) => skill.enabled)).toBe(true);

    // THE ASSERTION THIS FILE EXISTS FOR: exactly one bot appeared, and it is
    // the one we created. Applying a profile added none.
    const after = await call("GET", "/api/bots");
    expect(after.body.bots.length).toBe(before.body.bots.length + 1);
  });

  it("does not renumber the bot it is configuring when applied twice", async () => {
    const again = await call("POST", `/api/bots/${botId}/assistant-profile`, { body: { slug: LOCAL_PROFILE } });
    expect(again.status).toBe(200);
    expect(again.body.bot.name).toBe("Channels");
  });

  it("keeps the name when asked to", async () => {
    const created = await call("POST", "/api/bots", { body: { name: "Bruce" } });
    const applied = await call("POST", `/api/bots/${created.body.bot.id}/assistant-profile`, {
      body: { slug: LOCAL_PROFILE, rename: false },
    });
    expect(applied.status).toBe(200);
    expect(applied.body.bot.name).toBe("Bruce");
    expect(applied.body.bot.title).toBeTruthy();
  });

  it("refuses any surface but the desktop", async () => {
    // An enabled skill is instructions an engine will follow, and an agent can
    // put text into another agent's thread. The person at the machine decides.
    const refused = await call("POST", `/api/bots/${botId}/assistant-profile`, {
      body: { slug: LOCAL_PROFILE },
      surface: "remote",
    });
    expect(refused.status).toBe(404);
  });

  it("refuses a slug that is not a library profile name", async () => {
    for (const slug of ["../../etc", "Not A Slug", ""]) {
      const response = await call("POST", `/api/bots/${botId}/assistant-profile`, { body: { slug } });
      expect(response.status, slug).toBe(400);
    }
  });

  it("404s for a bot that does not exist", async () => {
    const response = await call("POST", "/api/bots/no-such-bot/assistant-profile", { body: { slug: LOCAL_PROFILE } });
    expect(response.status).toBe(404);
  });
});

describe("assigning one skill from the library", () => {
  it("adds it to the named agent, switched on, and creates nothing", async () => {
    const before = await call("GET", "/api/bots");
    const created = await call("POST", "/api/bots", { body: {} });
    const botId = created.body.bot.id;
    const assigned = await call("POST", `/api/bots/${botId}/skills/library`, {
      body: { ids: ["car-buying-guide"] },
    });
    expect(assigned.status).toBe(201);
    const skills = (await call("GET", `/api/bots/${botId}/skills`)).body.skills;
    expect(skills.map((skill: any) => skill.name)).toEqual(["car-buying-guide"]);
    expect(skills[0].enabled).toBe(true);
    const after = await call("GET", "/api/bots");
    expect(after.body.bots.length).toBe(before.body.bots.length + 1);
  });

  it("still refuses two words of noise that happen to rank something", async () => {
    // `say "hi"` keeps the token "say" and ranks a book editor; `hey there`
    // keeps "hey". Tokenising to something is not the same as asking for
    // something, and the front door must not become the new confident wrong
    // answer.
    for (const q of ['say "hi"', "hey there"]) {
      const response = await call("GET", `/api/library/suggest?q=${encodeURIComponent(q)}`);
      expect(response.body.profile, q).toBeNull();
    }
  });

  it("lets a real match and loose skills both beat the front door", async () => {
    const matched = await call("GET", `/api/library/suggest?q=${encodeURIComponent("help me build a pitch deck")}`);
    expect(matched.body.profile?.slug).toBe("pitch-deck-creator");
    expect(matched.body.profile?.fallback).toBeUndefined();
  });
});

describe("retired profile notice", () => {
  it.each(["package", "playbook", "skill"])("explains the withdrawal once after a %s install", async (source) => {
    const directory = mkdtempSync(join(tmpdir(), "murage-profile-notice-"));
    const port = PORT + 12;
    const library = join(directory, "old-library");
    const retired = "smart-trader";
    const request = (method: string, path: string, body?: unknown) =>
      call(method, path, { body, base: `http://127.0.0.1:${port}` });
    let server: ChildProcess | undefined;
    try {
      writeOldLibrary(library, retiredSkills);
      server = await bootWithOldLibrary(port, directory, library);
      const imported = await request("POST", "/api/teams/import", {
        format: "murage.package", version: 1, package: {
          id: source === "package" ? retired : "notebook", release: "1.0.0", name: "Notebook", tagline: "Chart notes",
          summary: "Review notes", category: "Work", author: { name: "Fixture" }, license: "MIT",
          outcomes: ["Review notes"], setupMinutes: 1, requirements: { apps: [], capabilities: [] },
          agents: [{ key: "notes", name: "My notes", appearance: { color: "green" },
            playbooks: source === "playbook" ? [retired] : [], skills: source === "skill" ? retiredSkills : [] }],
          playbooks: source === "playbook" ? [{ key: retired, name: "Notes", summary: "Notes", triggers: ["notes"], instructions: "Review notes." }] : [],
        },
      });
      expect(imported.status, JSON.stringify(imported.body)).toBe(201);
      const bot = imported.body.bots[0];
      const other = await request("POST", "/api/bots", { name: "Other notebook" });
      expect(other.status).toBe(201);
      const notices = async (thread: string) => {
        const response = await request("GET", `/api/threads/${thread}/messages`);
        expect(response.status).toBe(200);
        return response.body.messages.filter((row: { text?: string }) =>
          row.text === "Murage no longer includes the trading charts template or its skills. Your bot and chat are still here.");
      };
      for (let restart = 1; restart <= 2; restart++) {
        await waitForExit(server, { signal: "SIGTERM" });
        const log = { text: "" };
        server = await boot(port, directory, { MURAGE_TURN_TRACE: "1" }, log);
        await expect.poll(() => log.text, { timeout: 12_000 }).toContain("phase=startup.deferred.done ");
        expect(await notices(bot.threadId), source).toEqual([expect.objectContaining({ kind: "text", actorKind: "murage" })]);
        expect(await notices(other.body.bot.threadId)).toEqual([]);
      }
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      removeTempDirSync(directory);
    }
  }, 65_000);
});

it.each(["ordinary", "busy"])("keeps the interruption marker and posts one withdrawal across chat switches (%s)", async mode => {
  const directory = mkdtempSync(join(tmpdir(), "murage-profile-chat-"));
  const port = PORT + 14;
  const request = (method: string, path: string, body?: unknown) =>
    call(method, path, { body, base: `http://127.0.0.1:${port}` });
  let server: ChildProcess | undefined;
  try {
    mkdirSync(join(directory, ".murage"));
    mkdirSync(join(directory, ".grok"));
    writeFileSync(join(directory, ".grok", "auth.json"), "{}");
    writeFileSync(join(directory, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
      fixture: { driver: "grokAgent", config: { cli: join(REPO, "server", "testing", "fake-acp-cli.ts") } },
    } }));
    const restart = async (preload?: string) => {
      const log = { text: "" };
      server = await boot(port, directory, { MURAGE_TURN_TRACE: "1", FAKE_ACP_MODE: "cancel-ack", FAKE_ACP_MCP_LIST: "all:ready" }, log, preload);
      await expect.poll(() => log.text, { timeout: 12_000 }).toContain("phase=startup.deferred.done ");
      if (preload) await expect.poll(() => log.text, { timeout: 12_000 }).toContain("periodic retry ran");
    };
    await restart();
    const add = async (id: string) => {
      const result = await request("POST", "/api/teams/import", {
        format: "murage.package", version: 1, package: {
          id, release: "1.0.0", name: "Notebook", tagline: "Chart notes", summary: "Review notes", category: "Work",
          author: { name: "Fixture" }, license: "MIT", outcomes: ["Review notes"], setupMinutes: 1, requirements: { apps: [], capabilities: [] },
          agents: [{ key: "notes", name: "My notes", appearance: { color: "green" }, playbooks: ["notes"] }],
          playbooks: [{ key: "notes", name: "Notes", summary: "Notes", triggers: ["notes"], instructions: "Review notes." }],
        },
      });
      expect(result.status).toBe(201);
      return result.body.bots[0];
    };
    const bot = await add("smart-trader");
    const other = await add("notebook");
    const lines = async (thread: string) => {
      const response = await request("GET", `/api/threads/${thread}/messages`);
      expect(response.status).toBe(200);
      return response.body.messages as Array<{ text?: string; tool?: { name: string } }>;
    };
    const count = (rows: Awaited<ReturnType<typeof lines>>) => rows.filter(row => row.text?.startsWith("Murage no longer includes")).length;
    const text = "Review the notebook";
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
    await expect.poll(async () => (await lines(bot.threadId)).at(-1)?.text).toBe(text);
    await waitForExit(server, { signal: "SIGKILL" });
    await restart(mode === "busy" ? busyRestart(directory) : undefined);
    const original = await lines(bot.threadId);
    const task = await request("POST", `/api/bots/${bot.id}/tasks`, { title: "Next notebook" });
    expect(task.status).toBe(201);
    expect(task.body.task.threadId).not.toBe(bot.threadId);
    await waitForExit(server, { signal: "SIGTERM" });
    await restart();
    expect({
      original: count(original),
      switched: count(await lines(task.body.task.threadId)),
      other: count(await lines(other.threadId)),
      interrupted: original.some(row => row.tool?.name === "Murage closed while this was running, so there is no answer. Send it again when you want one."),
    }, mode).toEqual({ original: 1, switched: 0, other: 0, interrupted: true });
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    removeTempDirSync(directory);
  }
}, 65_000);

// Hold a second SQLite writer only during the marker writes, then let the periodic retry through.
function busyRestart(directory: string): string {
  const preload = join(directory, "busy-restart.mjs");
  writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
    Error.stackTraceLimit = 40;
    const exec = DatabaseSync.prototype.exec;
    let attempts = 0;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql !== "BEGIN IMMEDIATE" || attempts >= 8 || !new Error().stack.includes("appendAfterHead")) return exec.call(this, sql);
      attempts++;
      const writer = new DatabaseSync(this.location());
      try {
        exec.call(writer, sql);
        return exec.call(this, sql);
      } finally { writer.close(); }
    };
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...args) => {
      if (!attempts || !new Error().stack.includes("after-listen.ts")) return later(run, ms, ...args);
      if (ms === 60_000 && attempts === 8) return later(() => {
        run(...args);
        setImmediate(() => console.log("periodic retry ran"));
      }, 500);
      return later(run, 10, ...args);
    };
  `);
  return preload;
}
