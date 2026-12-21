// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W21 on a booted Cloud home. The owner taps Add, the importer throws after the second bot is
// created, and the root launcher refuses to release that bot. The card must name the bot that is
// still there; it may only say "Nothing was added" when every created bot is gone.
//
// Real here: the server (MURAGE_CLOUD_ROLE=home), Cloud sessions, the turn token, the Library tool
// routes, the owner answer route, the importer, its rollback and releaseCloudBotState with the
// Store's release guard. Fixture: the engine CLI, and the privileged launcher binary (sudo is not
// available in the test container), replaced by a script that speaks the launcher's protocol.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { stepPurpose } from "./cloud-request-auth.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const origin = "https://home.example.test";
const pair = {
  slug: "cloud-pair", name: "Cloud pair", summary: "Two editors for a shared draft", category: "Writing", members: 2,
  manifest: "teams/cloud-pair/team.emberteam.json", readme: "teams/cloud-pair/README.md", skills: [], requires: { apps: [] }, official: true,
};
const botNames = ["Cloud editor one", "Cloud editor two"] as const;
const pairPackage = {
  format: "murage.package", version: 1,
  package: {
    id: pair.slug, name: pair.name, release: "1.0.0", tagline: "Edit together", summary: pair.summary, category: pair.category,
    author: { name: "Example" }, license: "MIT", outcomes: ["Edit a shared draft"], setupMinutes: 2, requirements: { apps: [], capabilities: [] },
    agents: botNames.map((name, index) => ({ key: `editor-${index + 1}`, name, appearance: { color: "green" }, description: "Edit the shared draft." })),
  },
};

let fixture: VerificationServer;
let db: DatabaseSync;
let owner: Record<string, string> = {};
let model: string;
let deleteBot: (id: string) => ReturnType<typeof api>;

function api(method: string, path: string, body?: unknown, headers: Record<string, string> = owner) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: {
      host: "home.example.test", origin, "content-type": "application/json", ...headers,
      ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        try { resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); }
        catch { resolve({ status: res.statusCode!, body: null }); }
      });
    });
    req.on("error", reject);
    req.end(encoded);
  });
}
const root = () => fixture.info.dataDir;
const faultFile = () => join(root(), "fixture-library-fault.json");
const faultHit = () => join(root(), "fixture-library-fault.hit");
const refuseFile = () => join(root(), "fixture-launcher-refuse");
const launcherLog = () => join(root(), "fixture-launcher.log");
const releases = () => existsSync(launcherLog())
  ? readFileSync(launcherLog(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { mode: string; bot?: string; code: number })
    .filter(entry => entry.mode === "bot-state-release")
  : [];
const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as { id: string; name: string }[];
const outcomeFor = (requestId: string | undefined) => {
  const file = join(root(), "library-proposals", `${requestId}.outcome.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
};
function clearFixtureFiles() {
  for (const file of [faultFile(), faultHit(), refuseFile(), launcherLog()]) if (existsSync(file)) unlinkSync(file);
}

async function turn(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: false, autoReview: "off" })).status).toBe(200);
  const started = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${name}` });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  let token: string | undefined;
  await expect.poll(() => {
    try {
      const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
      token = JSON.stringify(dump.prompt).includes(name) ? dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN : undefined;
      return Boolean(token);
    } catch { return false; }
  }, { timeout: 20_000 }).toBe(true).catch(async error => {
    if (process.env.LIBRARY_CLOUD_DEBUG) console.error("DEBUG", existsSync(fixture.fixtureDumpPath) ? readFileSync(fixture.fixtureDumpPath, "utf8").slice(0, 3000) : "no dump",
      JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages?limit=20`)).body).slice(0, 3000), readFileSync(fixture.info.logPath, "utf8").split("\n").slice(-60).join("\n"));
    throw error;
  });
  const tool = (path: string, body: unknown) => api("POST", path, body, { authorization: `Bearer ${token}` });
  return { ...bot, tool, stop: () => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }) };
}
type Turn = Awaited<ReturnType<typeof turn>>;
async function propose(bot: Turn) {
  const found = (await bot.tool("/api/internal/library/search", { query: "cloud pair" })).body?.entries?.find((entry: any) => entry.slug === pair.slug);
  return bot.tool("/api/internal/library-proposals", { slug: pair.slug, revision: found?.revision ?? null });
}
const cardFor = async (bot: Turn) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
  .find(message => message.card?.libraryAdd);
async function tapAdd(bot: Turn) {
  const row = await cardFor(bot);
  if (!row) return { status: 404, body: null };
  return api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: `p.${row.id}`, action: "allow" });
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: "fixture-library-cloud-bootstrap-32-characters" },
    instrumentationSource: `
      process.env.NODE_ENV = "test";
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
      process.env.FAKE_CLAUDE_MODE = "hang";
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
      const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { registerHooks } = await import("node:module");
      const root = process.env.MURAGE_DATA_DIR;
      const control = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
      process.env.MURAGE_LIBRARY_DIR = join(root, "fixture-library");
      mkdirSync(join(process.env.MURAGE_LIBRARY_DIR, "packages"), { recursive: true });
      writeFileSync(join(process.env.MURAGE_LIBRARY_DIR, "catalog.json"), ${JSON.stringify(JSON.stringify({ format: "murage.catalog", version: 1, teams: [pair] }))});
      writeFileSync(join(process.env.MURAGE_LIBRARY_DIR, "packages", "${pair.slug}.json"), ${JSON.stringify(JSON.stringify(pairPackage))});
      // The stand-in for the root launcher. It answers the two bot-state modes on the launcher's own
      // protocol (request on fd 3, exit code and first stderr line). It reports Claude as signed in
      // for the home, so a turn is admitted, and it refuses to release the bot
      // the importer was patching when it threw, and only while the refuse file exists.
      const launcher = join(root, "fixture-launcher.mjs");
      writeFileSync(launcher, [
        'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const root = process.argv[2];',
        'const request = JSON.parse(readFileSync(3, "utf8"));',
        'let code = 0;',
        'if (request.mode === "bot-state-query") process.stdout.write(JSON.stringify({ tombstoned: false, engines: { claudeAgent: { mode: "apikey", signedIn: true, expiresAt: null, source: "home" } } }));',
        'else if (request.mode === "bot-state-release") {',
        '  const hit = join(root, "fixture-library-fault.hit");',
        '  if (existsSync(join(root, "fixture-launcher-refuse")) && existsSync(hit) && JSON.parse(readFileSync(hit, "utf8")).botId === request.bot) {',
        '    process.stderr.write("Cloud bot state is in use\\\\n");',
        '    code = 1;',
        '  }',
        '} else code = 2;',
        'appendFileSync(join(root, "fixture-launcher.log"), JSON.stringify({ mode: request.mode, bot: request.bot, code }) + "\\\\n");',
        'process.exit(code);',
      ].join("\\n"));
      const faultFile = join(root, "fixture-library-fault.json");
      let created = 0;
      globalThis[Symbol.for("murage.fixture.libraryBeforePatch")] = (requestId, botId) => {
        if (!existsSync(faultFile)) return;
        if (++created !== 2) return;
        created = 0;
        writeFileSync(join(root, "fixture-library-fault.hit"), JSON.stringify({ requestId, botId }));
        throw new Error("fixture import fault");
      };
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (url.endsWith("/server/index.ts")) {
          const source = String(loaded.source);
          const begin = source.indexOf("async function importLibraryPackage(");
          const at = begin < 0 ? -1 : source.indexOf("store.patchBot(created.id, {", begin);
          if (at < 0) { if (source.includes("importPackageAdd(")) throw new Error("Library bot patch seam moved"); return loaded; }
          return { ...loaded, source: source.slice(0, at) + 'if (proposal) globalThis[Symbol.for("murage.fixture.libraryBeforePatch")](proposal.requestId, created.id); ' + source.slice(at) };
        }
        if (url.endsWith("/cloud-home/bot-state.ts")) {
          const source = String(loaded.source);
          const sudo = 'spawn("/usr/bin/sudo", ["-n", "-C", "4", "--", TURN_LAUNCHER]';
          if (source.split(sudo).length !== 2) throw new Error("Cloud launcher seam moved");
          return { ...loaded, source: source.replace(sudo, "spawn(process.execPath, [" + JSON.stringify(launcher) + ", " + JSON.stringify(root) + "]") };
        }
        // The engine runs the repository CLI in this fixture instead of the Cloud image's launcher.
        if (!["/drivers/claude.ts", "/drivers/cli-mount-relay.ts", "/cloud-home/turn-process.ts", "/server/procs.ts"].some(path => url.endsWith(path))) return loaded;
        return { ...loaded, source: String(loaded.source).replaceAll("process.env.MURAGE_CLOUD_ROLE", '"fixture"') };
      } });
    `,
  }).catch(error => {
    const path = /; see (.+)$/.exec(String(error))?.[1];
    if (path && existsSync(path)) console.error(readFileSync(path, "utf8").split("\n").slice(-20).join("\n"));
    throw error;
  });
  db = new DatabaseSync(join(root(), "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  const sessions = new CloudSessions(db, undefined, origin);
  db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = key.publicKey.export({ type: "spki", format: "pem" }).toString();
  const id = randomUUID(), now = Date.now();
  db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
    .run(id, "fixture-owner", "owner-desktop", pem, pem, now, now);
  owner = { authorization: `Bearer ${sessions.issue(id).accessToken}` };
  deleteBot = botId => {
    const path = `/api/bots/${botId}`, purpose = stepPurpose("DELETE", path, {});
    const challenge = sessions.challenge(id, purpose), at = Date.now();
    const message = Buffer.from(`murage:${sessions.environmentId}:${id}:${purpose}:${challenge}:${at}`);
    const signature = sign("sha256", message, { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return api("DELETE", path, {}, { ...owner, "x-murage-step-up": Buffer.from(JSON.stringify({ challenge, at, signature })).toString("base64url") });
  };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: { instanceId: string }) => instance.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { db?.close(); await fixture?.close(); });

it("W21 Cloud home: a bot the launcher refuses to release is named on the card and is still there", async () => {
  const bot = await turn("Library cloud kept bot");
  const before = (await bots()).map(entry => entry.id);
  const proposal = await propose(bot);
  try {
    clearFixtureFiles();
    writeFileSync(refuseFile(), "1");
    writeFileSync(faultFile(), "{}");
    const tapped = await tapAdd(bot);
    await expect.poll(() => outcomeFor(proposal.body?.requestId)?.outcome, { timeout: 20_000 }).toBe("failed");
    const hit = JSON.parse(readFileSync(faultHit(), "utf8")) as { requestId: string; botId: string };
    const after = (await bots()).filter(entry => !before.includes(entry.id));
    // The refused bot stays, the released one is gone, and the card says which one is left.
    expect(after).toEqual([expect.objectContaining({ id: hit.botId, name: botNames[1] })]);
    expect(outcomeFor(proposal.body.requestId)).toMatchObject({ outcome: "failed", reason: "import-error", kept: [botNames[1]] });
    expect((await cardFor(bot))?.card?.held).toBe(`Not added: adding it failed. ${botNames[1]} could not be removed; delete it from Bots.`);
    expect(releases().filter(entry => entry.bot === hit.botId).map(entry => entry.code).join()).toMatch(/^1(,1)*$/);
    expect(releases().some(entry => entry.bot !== hit.botId && entry.code === 0)).toBe(true);
    expect(tapped.status).toBe(200);
    expect(proposal.body?.kind).toBe("card");
  } finally { clearFixtureFiles(); await bot.stop(); }
}, 90_000);

it("W21 Cloud home: when the launcher releases every bot the card says nothing was added", async () => {
  const bot = await turn("Library cloud released bots");
  const before = (await bots()).map(entry => entry.id);
  const proposal = await propose(bot);
  try {
    clearFixtureFiles();
    writeFileSync(faultFile(), "{}");
    const tapped = await tapAdd(bot);
    await expect.poll(() => outcomeFor(proposal.body?.requestId)?.outcome, { timeout: 20_000 }).toBe("failed");
    const hit = JSON.parse(readFileSync(faultHit(), "utf8")) as { requestId: string; botId: string };
    expect((await bots()).filter(entry => !before.includes(entry.id))).toEqual([]);
    expect(outcomeFor(proposal.body.requestId)).not.toHaveProperty("kept");
    expect((await cardFor(bot))?.card?.held).toBe("Not added: adding it failed. Nothing was added.");
    // Both created bots left through the launcher: the Store refuses a deletion nobody released.
    expect(new Set(releases().filter(entry => entry.code === 0).map(entry => entry.bot)).size).toBe(2);
    expect(releases().some(entry => entry.bot === hit.botId && entry.code === 0)).toBe(true);
    expect(tapped.status).toBe(200);
    expect(proposal.body?.kind).toBe("card");
  } finally { clearFixtureFiles(); await bot.stop(); }
}, 90_000);

it("W12 Cloud owner deletion keeps launcher state until memory cleanup succeeds", async () => {
  const created = await api("POST", "/api/bots", { name: "Cloud calendar", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const id = created.body.bot.id;
  const place = join(root(), "memory-set-aside.db");
  clearFixtureFiles();
  writeFileSync(place, Buffer.alloc(8192, 0x5a), { flag: "wx" });
  try {
    const answer = await deleteBot(id);
    expect({ refused: answer.status === 409, releases: releases() }, "no Cloud release before owner cleanup").toEqual({ refused: true, releases: [] });
    expect((await bots()).some(bot => bot.id === id)).toBe(true);
  } finally { unlinkSync(place); }
  expect((await deleteBot(id)).status).toBe(200);
  expect(releases().map(entry => entry.bot)).toEqual([id]);
  expect((await bots()).some(bot => bot.id === id)).toBe(false);
}, 90_000);

it("W12 Cloud rollback keeps launcher state when memory cleanup fails", async () => {
  const bot = await turn("Cloud rollback");
  const before = (await bots()).map(entry => entry.id);
  const proposal = await propose(bot);
  const place = join(root(), "memory-set-aside.db");
  clearFixtureFiles();
  writeFileSync(place, Buffer.alloc(8192, 0x5a), { flag: "wx" });
  try {
    writeFileSync(faultFile(), "{}");
    expect((await tapAdd(bot)).status).toBe(200);
    await expect.poll(() => outcomeFor(proposal.body.requestId)?.outcome, { timeout: 20_000 }).toBe("failed");
    expect(existsSync(faultHit())).toBe(true);
    expect(releases(), "no Cloud release before import rollback cleanup").toEqual([]);
    const kept = (await bots()).filter(entry => !before.includes(entry.id));
    expect(kept).toHaveLength(2);
    expect(kept.map(entry => entry.id)).toContain(JSON.parse(readFileSync(faultHit(), "utf8")).botId);
    expect(kept.map(entry => entry.name).sort()).toEqual(outcomeFor(proposal.body.requestId).kept.sort());
  } finally { unlinkSync(place); clearFixtureFiles(); await bot.stop(); }
}, 90_000);
