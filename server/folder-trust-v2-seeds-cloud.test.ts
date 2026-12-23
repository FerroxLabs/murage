import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// FUIGO-TRUST-V2 r7 addendum 2026-11-01: an unrouted Cloud Fuigo turn's launcher-made home counts
// as fresh for R4 and R5. The real core and Fuigo support run against the fake ACP CLI with only the
// launcher hand-off stubbed, so the assertions read the render the launcher would receive. The
// launcher half is in cloud-home/fuigo-seed-launcher.test.ts.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request as cloudRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { stepPurpose } from "./cloud-request-auth.ts";
import { CloudSessions } from "./cloud-sessions.ts";

// The launcher needs root and a turn namespace: the engine starts directly, with the env the core built.
import * as cloudTurnProcess from "./cloud-home/turn-process.ts";

import { TURN_RENDER, TURN_MARKER } from "./cloud-home/turn-process.ts";
import { ensureDirs } from "./config.ts";
import type { FolderTrustTurnInput, ProviderInstance, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { FuigoAgentDriver } from "./drivers/acp/fuigo.ts";
import { FolderTrustStore } from "./folder-trust.ts";
import { CLOUD_SEED_MAX_PATHS, cloudUnroutedFuigoHome } from "./folder-trust-seed.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";
import { folderTrustNotice } from "../shared/folder-trust.ts";
import { withTrustSnapshot } from "./testing/turn-gate-snapshot.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const TRUST_REPLY = '{"jsonrpc":"2.0","id":9006,"result":{"outcome":"trust","scope":"configAndCommands"}}';
const posixOnly = process.platform === "win32" ? describe.skip : describe;

describe("which homes count as fresh", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it("an unrouted Fuigo turn on a Cloud home, and nothing else", () => {
    expect(cloudUnroutedFuigoHome("fuigoAgent", false)).toBeUndefined();
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    expect(cloudUnroutedFuigoHome("fuigoAgent", false)).toEqual({ path: "/data/engine-homes/fuigoAgent/.fuigo", cloud: true });
    expect(cloudUnroutedFuigoHome("fuigoAgent", true)).toBeUndefined();
    expect(cloudUnroutedFuigoHome("codex", false)).toBeUndefined();
  });
});

posixOnly("an unrouted turn on the real Fuigo driver", () => {
  let scratch: string;
  let cwd: string;
  let trustLog: string;
  let dump: string;
  let store: FolderTrustStore;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;

  beforeEach(() => {
    // procs is retained by setup: intercept its actual export, and preserve
    // the real engine identity while the fake CLI uses only its scratch home.
    vi.spyOn(cloudTurnProcess, "cloudTurnEnvironment").mockImplementation((engine, source) => ({ ...source,
      ...(process.env.MURAGE_CLOUD_ROLE === "home" ? { [TURN_MARKER]: engine } : {}),
    }));
    vi.spyOn(cloudTurnProcess, "cloudTurnLaunch").mockImplementation((_command, _args, env) => {
      if (process.env.MURAGE_CLOUD_ROLE === "home") expect(env?.[TURN_MARKER]).toBe("fuigoAgent");
      return null;
    });
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "murage-trust-cloud-")));
    cwd = join(scratch, "work");
    mkdirSync(cwd);
    mkdirSync(join(scratch, "home"));
    trustLog = join(scratch, "trust.log");
    dump = join(scratch, "dump.json");
    store = new FolderTrustStore(join(scratch, "folder-trust.json"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  const create = async (config: { cli?: string } = {}) => {
    instance = await FuigoAgentDriver.create({
      instanceId: `fuigo-cloud-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      displayName: "Fuigo",
      environment: { HOME: join(scratch, "home"), FUIGO_HOME: join(scratch, "home"), FUIGO_API_KEY: "sk-flux-fixture-only", FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: trustLog, FAKE_ACP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, ...config },
    });
    recorder = recordEvents(instance.adapter);
  };
  const log = () => (existsSync(trustLog) ? readFileSync(trustLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []) as Array<{ event: string; raw?: string }>;
  const replies = () => log().filter((entry) => entry.event === "reply").map((entry) => entry.raw);
  const render = () => JSON.parse((JSON.parse(readFileSync(dump, "utf8")).env as Record<string, string>)[TURN_RENDER] ?? "{}") as { fuigoDeclinedFolders?: string[]; fuigoTrustedFolders?: string[] };
  const gate = (over: Partial<FolderTrustTurnInput> = {}): FolderTrustTurnInput => withTrustSnapshot({ key: cwd, folder: cwd, sources: [], ...store.turnRecords(), ...over });
  const send = async (threadId: string, input: Partial<SendTurnInput> = {}) => (await instance!.adapter.sendTurn({ threadId, text: "go", cwd, folderTrust: gate(), ...input })).turnId;
  const done = (turnId: string) => recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
  const cards = () => recorder.events.filter((e: RuntimeEvent) => e.type === "request.opened");
  const passed = () => recorder.events.filter((e) => e.type === "item.started").map((e) => folderTrustNotice((e as { title?: string }).title ?? "")).filter((notice) => notice?.kind === "passed");
  const decline = (key: string) => store.remember(key, "reject", "card", { key, consent: 2 });
  const grant = (key: string) => store.remember(key, "trust", "card", { key, consent: 2 });

  it("carries every decline and trust in the render, and an unrelated reject brings no card (rule 3)", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    grant(cwd);
    const other = join(scratch, "elsewhere");
    mkdirSync(other);
    decline(other);
    // A saved Trust is seeded only at Full access or above (MAIN :19488); this row names the level it needs, assertions unchanged.
    await done(await send("cloud-seeded", { folderTrustAuthorityNow: () => ({ generation: "fixture-generation", owner: false, level: "full", revision: "fixture-level" }) }));
    expect(render()).toEqual({ fuigoDeclinedFolders: [other], fuigoTrustedFolders: [cwd] });
    expect(cards()).toEqual([]);
    expect(replies()).toEqual([TRUST_REPLY]);
  }, 60_000);

  it("a Cloud home below Full access: the saved Trust is not in the render, the engine asks and Rule 3 answers", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    grant(cwd);
    await done(await send("cloud-below-full", { folderTrustAuthorityNow: () => ({ generation: "fixture-generation", owner: false, level: "ask", revision: "fixture-level" }) }));
    expect(render().fuigoTrustedFolders, "below Full no saved Trust is seeded on a Cloud home (MAIN :19488)").toBeUndefined();
    expect(cards()).toEqual([]);
    expect(replies(), "the engine asked; text-only configuration is trusted at Ask").toEqual([TRUST_REPLY]);
  }, 60_000);

  // The byte cap has the same outcome (the plan test in folder-trust-v2-seeds.test.ts); the count fits in this rig's spawn env.
  it("past the launcher's limit a decline counts as skipped: no trust is seeded and the card returns", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    grant(cwd);
    for (let index = 0; index <= CLOUD_SEED_MAX_PATHS; index += 1) decline(`/w/${index}`);
    const turnId = await send("cloud-overflow", { folderTrust: gate({ snapshot: undefined }) }); // the raw-records seed projection
    await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(render().fuigoTrustedFolders).toBeUndefined();
    expect(render().fuigoDeclinedFolders).toHaveLength(CLOUD_SEED_MAX_PATHS);
    expect(cards()).toHaveLength(1);
  }, 60_000);

  it("the passed chip waits for the engine's first answer", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    decline(cwd);
    const turnId = await send("cloud-chip");
    expect(passed()).toEqual([]);
    await done(turnId);
    expect(passed().map((notice) => notice!.key)).toEqual([cwd]);
  }, 60_000);

  it("the policy line arrives once the engine answers, with the policy folder in the render", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    const applied = vi.fn();
    const turnId = await send("cloud-policy", { onFolderPolicyApplied: applied, folderTrust: gate({ decision: "trust" }) });
    // No launcher here writes the seed, so the fake asks: its question proves the engine answered first.
    await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(render().fuigoTrustedFolders).toEqual([cwd]);
    expect(applied).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("an engine that never starts shows neither", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create({ cli: "/bin/false" });
    decline(cwd);
    const other = join(scratch, "policy");
    mkdirSync(other);
    const applied = vi.fn();
    const turnId = await send("cloud-refused", { onFolderPolicyApplied: applied, cwd: other, folderTrust: gate({ key: other, folder: other, decision: "trust" }) }).catch(() => null);
    if (turnId) await done(turnId);
    expect(passed()).toEqual([]);
    expect(applied).not.toHaveBeenCalled();
  }, 60_000);

  it("a desktop unrouted turn seeds nothing: that home is the owner's own", async () => {
    await create();
    grant(cwd);
    await done(await send("desktop-unrouted"));
    expect(render()).toEqual({});
    expect(log().filter((entry) => entry.event === "request")).toHaveLength(1);
  }, 60_000);
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

it.skipIf(process.platform === "win32")("W14 H261: a Cloud home sends no Trust for a forgotten folder to the launcher, including at Full access", async () => {
  const origin = "https://home.example.test";
  // The relay socket a Cloud turn opens lives in the image's /data/broker; here it is a private directory, set at the one constant.
  const brokerDir = mkdtempSync(join(tmpdir(), "w14-broker-"));
  const fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: randomUUID() },
    seedFiles: { "config.json": JSON.stringify({
      instances: { fuigo: { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_SESSION_MODELS: "fake-acp-model" }, config: { cli: FAKE_CLI, fullAuto: false } } },
      defaultModel: { instanceId: "fuigo", model: "fake-acp-model" },
    }) },
    instrumentationSource: `
      const { installVerificationControl } = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
      installVerificationControl(${JSON.stringify(origin)});
      const { registerHooks } = await import("node:module");
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (!url.endsWith("/server/cloud-home/turn-process.ts")) return loaded;
        const anchor = 'export const CLOUD_BROKER_DIR = "/data/broker";';
        const source = String(loaded.source);
        if (source.split(anchor).length !== 2) throw new Error("W14 broker anchor must match exactly once");
        return { ...loaded, source: source.replace(anchor, "export const CLOUD_BROKER_DIR = " + JSON.stringify(${JSON.stringify(brokerDir)}) + ";") };
      } });
      // Fuigo on a Cloud home is keyed only from the home's own Flux key (fuigo.ts transformEnv reads fluxKey()).
      process.env.FLUX_API_KEY = "sk-flux-home-" + "f".repeat(30); // secret-scan: fixture
      const { existsSync, readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      // Tried on a Cloud home: the bot level review (permissions/refresh) answers 404 (cloud-owner-surface.ts isOwnersComputer), a bot
      // PATCH without it answers 400 (level-change.ts), and the conversation settings PATCH has no setup-requests field (its status is
      // printed below as W14-SETTINGS-PATCH). So the fixture sets the bot's level before the store loads on a restart (MAIN-RULING :37401 (3));
      // Trust, Forget and the turn still go through the routes, and the level is not the thing under test.
      const raise = join(process.env.MURAGE_DATA_DIR, "w14-raise.json");
      if (existsSync(raise)) {
        const { id } = JSON.parse(readFileSync(raise, "utf8"));
        const file = join(process.env.MURAGE_DATA_DIR, "bots.json");
        const level = { autoApprove: true, fullAccess: true, fullAccessAcknowledgedAt: Date.now(), fullAccessSetupRequests: true };
        writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8")).map(bot => bot.id !== id ? bot
          : { ...bot, ...level, tasks: (bot.tasks ?? []).map(task => ({ ...task, ...level })) })));
        unlinkSync(raise);
      }
      const { default: childProcess } = await import("node:child_process");
      const { syncBuiltinESMExports } = await import("node:module");
      const recorder = join(process.env.MURAGE_DATA_DIR, "launcher-recorder.mjs");
      writeFileSync(recorder, ${JSON.stringify(`
        import { spawnSync } from "node:child_process";
        import { appendFileSync, readFileSync } from "node:fs";
        const request = JSON.parse(readFileSync(3, "utf8"));
        if (request.mode === "bot-state-query") {
          process.stdout.write(JSON.stringify({ tombstoned: false, engines: { fuigoAgent: { mode: "apikey", signedIn: true, source: "home" } } }));
        } else if (request.unit && request.engine === "fuigoAgent") {
          // Record the render each turn hands the launcher (none is sent when nothing is seeded), then run the engine as the launcher would.
          const render = request.render;
          if (!request.args?.includes("--version")) appendFileSync(process.argv[2], JSON.stringify({ cwd: request.cwd, trusted: render?.fuigoTrustedFolders ?? [], render: render ?? null, args: request.args }) + "\\n");
          // The Cloud turn env keeps no FAKE_ variables (turn-process.ts cloudTurnEnvironment): give the fake engine its folder-trust v2 mode here.
          process.exitCode = spawnSync(request.command, request.args, { cwd: request.cwd, env: { ...request.env, FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SESSION_MODELS: "fake-acp-model" }, stdio: "inherit" }).status ?? 1;
        } else {
          process.exitCode = 2;
        }
      `)});
      const spawn = childProcess.spawn;
      childProcess.spawn = (command, args, options) => command === "/usr/bin/sudo" && args?.at(-1) === ${JSON.stringify(cloudTurnProcess.TURN_LAUNCHER)}
        ? spawn(process.execPath, [recorder, join(process.env.MURAGE_DATA_DIR, "folder-seeds.ndjson")], options)
        : spawn(command, args, options);
      syncBuiltinESMExports();
    `,
  });
  const root = fixture.info.dataDir;
  const db = new DatabaseSync(join(root, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  try {
    const sessions = new CloudSessions(db, undefined, origin);
    const factor = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pem = factor.publicKey.export({ type: "spki", format: "pem" }).toString();
    const device = randomUUID(), now = Date.now();
    db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
    db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
      .run(device, "fixture-owner", "owner-desktop", pem, pem, now, now);
    const access = sessions.issue(device).accessToken;
    const api = (method: string, path: string, body?: object): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = { host: "home.example.test", origin, authorization: `Bearer ${access}` };
      if (encoded) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(encoded)) });
      if (method !== "GET") {
        const purpose = stepPurpose(method, path, body ?? {});
        const challenge = sessions.challenge(device, purpose), at = Date.now();
        const message = Buffer.from(`murage:${sessions.environmentId}:${device}:${purpose}:${challenge}:${at}`);
        const signature = sign("sha256", message, { key: factor.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
        headers["x-murage-step-up"] = Buffer.from(JSON.stringify({ challenge, at, signature })).toString("base64url");
      }
      const req = cloudRequest(fixture.info.url + path, { method, headers }, res => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => { try { resolve({ status: res.statusCode!, body: JSON.parse(text) }); } catch (error) { reject(error); } });
      });
      req.on("error", reject);
      req.end(encoded);
    });
    const created = await api("POST", "/api/bots", { name: "Cloud trust fixture", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const { id, threadId } = created.body.bot;
    const botPath = `/api/bots/${id}`;
    expect((await api("PATCH", botPath, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const folder = join(root, "workspaces", id, "threads", threadId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "Fixture instructions\n");
    const statusPath = `/api/folder-trust?thread=${threadId}&bot=${id}`;
    const trust = async () => { const r = await api("POST", "/api/folder-trust", { bot: id, thread: threadId }); expect(r, JSON.stringify({ trust: r.body, bot: created.body.bot.instanceId ?? created.body.bot.model })).toMatchObject({ status: 200, body: { key: folder, destination: "cloud-home", record: { decision: "trust", consent: 2 } } }); };
    const forget = async () => {
      expect((await api("DELETE", `/api/folder-trust?key=${encodeURIComponent(folder)}`)).status).toBe(200);
      expect(await api("GET", statusPath)).toMatchObject({ status: 200, body: { record: null } });
    };
    const log = join(root, "folder-seeds.ndjson");
    const renders = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { cwd: string; trusted: string[] }) : [];
    const terminals = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Array<{ turnTerminal?: boolean }>).filter(m => m.turnTerminal).length;
    const send = async (text: string, finishes = true) => {
      const before = renders().length, ended = await terminals();
      expect((await api("POST", `${botPath}/messages`, { threadId, text })).status).toBe(202);
      try { await expect.poll(() => renders().length, { timeout: 20_000 }).toBe(before + 1); } catch (error) { throw new Error(`DIAG ${text}: ${JSON.stringify(renders())} ${JSON.stringify((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body).slice(-2500)} LOG ${readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => /fuigo|launch|trust|error|warn|refus/i.test(l)).slice(-40).join(" | ").slice(-4000)}`, { cause: error }); }
      if (finishes) await expect.poll(terminals, { timeout: 60_000 }).toBe(ended + 1);
      const rendered = renders().at(-1)!;
      expect(rendered.cwd).toBe(folder);
      return rendered.trusted;
    };

    // (a) is the page's GUARD: below Full access a saved Trust is never seeded on a Cloud home, so it also holds on base.
    // (b) is the witness: on base the setup approval seeds the forgotten (non-Git) folder as a policy Trust.
    await trust(); await forget();
    expect(await send("Ask after Forget", false), "W14 Ask: no Trust in the launcher seed").not.toContain(folder);

    writeFileSync(join(root, "w14-raise.json"), JSON.stringify({ id }));
    await fixture.restart();
    // MAIN-RULING :37401 (3)(i): the conversation settings PATCH, tried once on the idle thread; its status is printed, not asserted.
    const settingsRaise = await api("PATCH", `${botPath}/tasks/${threadId}`, { fullAccess: true, acknowledgeFullAccess: true });
    console.log("W14-SETTINGS-PATCH", settingsRaise.status, JSON.stringify(settingsRaise.body).slice(0, 200));
    expect(JSON.parse(readFileSync(join(root, "bots.json"), "utf8")).find((bot: { id: string }) => bot.id === id), "the level the fixture stored").toMatchObject({ fullAccess: true, fullAccessSetupRequests: true });
    await trust();
    const w = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === id);
    expect(await send("Full access with Trust", false), `control: the Cloud render can carry the folder DIAG3 ${JSON.stringify({ a: w.autoApprove, f: w.fullAccess, s: w.fullAccessSetupRequests, tasks: (w.tasks ?? []).map((t: any) => [t.autoApprove, t.fullAccess]) })} ${JSON.stringify(renders().at(-1))} ${readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes("W14DBG")).join(" | ")}`).toContain(folder);
    // A restart ends the control turn, so the next message is not queued behind it.
    await fixture.restart();
    await forget();
    expect(await send("Full access after Forget", false), "W14 Full access: setup approval cannot seed a forgotten folder").not.toContain(folder);
  } finally {
    db.close();
    await fixture.close();
    await removeTempDir(brokerDir);
  }
}, 240_000);
