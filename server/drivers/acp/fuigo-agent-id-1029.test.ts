// Every Fuigo that Murage starts finds a valid `agent_id` in its home when the process starts: on Windows an engine without it
// answers its first request far later. A recorder loaded into the fixture engine writes down the file as that process sees it
// at its start, so each row reads the home of the real launch path. All homes, keys and ids are fixtures.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import { captureOwnerEnv, resetPathCacheForTests } from "../../env-path.ts";
import type { ProviderDriver, SendTurnInput } from "../../contracts.ts";
import { fixedPrompt } from "../../memory/fixed-prompt.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { openLearningGate } from "../../testing/open-learning-gate.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { headlessTextOnlyTurn } from "../headless-text-only.ts";
import type { AcpConfig } from "./core.ts";
import { ensureFuigoAgentId, FUIGO_AGENT_ID } from "./fuigo-agent-id.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

useOutsideStoreFixture();
const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "../../testing/fake-acp-cli.ts"), STUB = join(here, "../../testing/pip-stub-cli.mjs");
const OWNER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const IDLE_MCP = join(here, "../../testing/fake-idle-mcp.mjs"), FLUX_KEY = `sk-flux-${"F".repeat(42)}`;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const posixModes = process.platform !== "win32";

let root: string, ownerHome: string, work: string, seenLog: string, recorder: string;
beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH|FUIGO_/i.test(key)) vi.stubEnv(key, "");
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "fuigo-id-")));
  ownerHome = join(root, "home", ".fuigo"); work = join(root, "work"); seenLog = join(root, "seen.jsonl"); recorder = join(root, "recorder.mjs");
  mkdirSync(ownerHome, { recursive: true }); mkdirSync(work);
  writeFileSync(recorder, `import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.FUIGO_HOME, file = join(home, "agent_id");
let id = null, link = false, mode = null;
try { const stat = lstatSync(file); link = stat.isSymbolicLink() || stat.nlink > 1; mode = stat.mode & 0o777; id = readFileSync(file, "utf8"); } catch {}
appendFileSync(${JSON.stringify(seenLog)}, JSON.stringify({ args: process.argv.slice(2), home, id, link, mode }) + "\\n");
// Fuigo 1.0.57 names the id in its answer to initialize
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...rest) => {
  try { const message = JSON.parse(text); if (message.result?.protocolVersion) { message.result._meta = { ...message.result._meta, agentId: id }; text = JSON.stringify(message) + "\\n"; } } catch {}
  return write(text, ...rest);
};
if (process.argv[2] === "models" && process.env.FIXTURE_MODEL_LIST) { process.stdout.write(process.env.FIXTURE_MODEL_LIST); process.exit(0); }
`);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); removeTempDirSync(root); });

type Seen = { args: string[]; home: string; id: string | null; link: boolean; mode: number | null };
const seen = (): Seen[] => existsSync(seenLog) ? readFileSync(seenLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
/** The starts that answer requests: `--version` and its like never read the file. */
const working = (): Seen[] => seen().filter(row => !row.args.includes("--version"));
const idFile = (home: string) => join(home, "agent_id");
const engine = () => `${process.execPath} --experimental-strip-types --import ${pathToFileURL(recorder).href} ${FAKE}`;

async function engineInstance(environment: Record<string, string> = { FUIGO_HOME: ownerHome }) {
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  return driver.create({ instanceId: "agent-id", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli: engine(), fullAuto: false }),
    environment: { HOME: join(root, "home"), USERPROFILE: join(root, "home"), ...environment, FUIGO_API_KEY: "sk-flux-fixture-only",
      FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model" } });
}
async function turn(input: Partial<SendTurnInput> = {}, environment?: Record<string, string>) {
  const instance = await engineInstance(environment);
  if (input.integrations) bindFixtureAdapter(instance.adapter);
  const events = recordEvents(instance.adapter);
  try {
    const started = await instance.adapter.sendTurn({ threadId: "agent-id-thread", text: "hello", cwd: work, transcript: [], ...input } as SendTurnInput);
    const done = await events.until(event => event.type === "turn.completed" && event.turnId === started.turnId, 20_000);
    return done.type === "turn.completed" && done.ok;
  } finally { events.stop(); await instance.dispose(); }
}
const route = { connectionId: "conn-a", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "route-key", model: "route-model", revision: "r1" };
const forgotten = () => ({ key: work, folder: work, sources: [], forgotten: true, forgottenNow: () => true });

const KINDS: Array<[name: string, privateHome: boolean, turn: () => Partial<SendTurnInput>]> = [
  ["the owner's own home", false, () => ({})],
  ["a No limits turn", true, () => ({ noLimits: true })],
  ["an automatic turn", true, () => ({ folderTrustAuthorityNow: () => undefined }) as unknown as Partial<SendTurnInput>],
  ["a phone turn", true, () => ({ noLimits: true, integrations: { phoneJobs: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_PHONE_TOOLS: "calendar_read", MURAGE_PJ_GEN: "g1" } } } }) as unknown as Partial<SendTurnInput>],
  ["a turn after Forget of a folder", true, () => ({ folderTrust: forgotten() }) as unknown as Partial<SendTurnInput>],
  ["a turn on another model connection", true, () => ({ providerRoute: route, model: "route-model" }) as Partial<SendTurnInput>],
];

describe("the engine's id is in its home before the process starts", () => {
  it.each(KINDS)("%s starts with a copy of the owner's id", async (_name, privateHome, input) => {
    writeFileSync(idFile(ownerHome), OWNER, { mode: 0o600 });
    const before = statSync(idFile(ownerHome));
    await turn(input());
    const start = working().filter(row => row.args.includes("stdio")).at(-1)!;
    expect(start.home !== ownerHome).toBe(privateHome);
    expect({ id: start.id, link: start.link, mode: start.mode }).toEqual({ id: OWNER, link: false, mode: posixModes ? 0o600 : start.mode });
    const after = statSync(idFile(ownerHome));
    expect([readFileSync(idFile(ownerHome), "utf8"), after.ino, after.mtimeMs]).toEqual([OWNER, before.ino, before.mtimeMs]);
  }, 60_000);

  it.each(KINDS)("%s starts with one random id when the owner has none, and the next start has the same one", async (_name, _private, input) => {
    await turn(input());
    await turn(input());
    const ids = working().filter(row => row.args.includes("stdio")).map(row => row.id);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(ids[0]).toMatch(UUID);
    expect(new Set(ids)).toEqual(new Set([readFileSync(idFile(ownerHome), "utf8")]));
  }, 60_000);

  it("the model list starts with the id", async () => {
    vi.stubEnv("FLUX_API_KEY", FLUX_KEY);
    const instance = await engineInstance();
    try { await instance.refreshModels?.({ manual: true }); } finally { await instance.dispose(); }
    const lists = working().filter(row => row.args.includes("models"));
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(String(list.id)).toMatch(UUID);
    expect(readFileSync(idFile(ownerHome), "utf8")).toBe(lists[0]!.id);
  }, 60_000);

  it("the model list of a home named by a relative path finds the id where the engine looks", async () => {
    vi.stubEnv("FLUX_API_KEY", FLUX_KEY);
    const instance = await engineInstance({ FUIGO_HOME: "relative-fixture-home" });
    try { await instance.refreshModels?.({ manual: true }); } finally { await instance.dispose(); }
    const lists = working().filter(row => row.args.includes("models"));
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(String(list.id)).toMatch(UUID);
  }, 60_000);

  it.skipIf(process.platform === "win32")("a private home gets the id of the home that only the login shell names", async () => {
    const named = join(root, "named"), shell = join(root, "shell");
    mkdirSync(named); writeFileSync(idFile(named), OWNER);
    writeFileSync(shell, `#!/bin/sh\nexport FUIGO_HOME='${named}'\nexec /bin/sh -c "$4"\n`, { mode: 0o755 });
    vi.stubEnv("FUIGO_HOME", undefined);
    resetPathCacheForTests();
    try {
      expect((await captureOwnerEnv({ shell })).env.FUIGO_HOME).toBe(named);
      await turn({ noLimits: true }, {});
    } finally { resetPathCacheForTests(); }
    const start = working().filter(row => row.args.includes("stdio")).at(-1)!;
    expect([start.home !== named, start.id]).toEqual([true, OWNER]);
    expect(readFileSync(idFile(named), "utf8")).toBe(OWNER);
  }, 60_000);

  it("the private session that asks whether a default model is offered starts with a copy of the owner's id", async () => {
    vi.stubEnv("FLUX_API_KEY", FLUX_KEY);
    vi.stubEnv("FIXTURE_MODEL_LIST", "Available models:\n  * plan/other-model (default)\n");
    writeFileSync(idFile(ownerHome), OWNER, { mode: 0o600 });
    const instance = await engineInstance();
    try { await instance.refreshModels?.({ manual: true }); } finally { await instance.dispose(); }
    const sessions = working().filter(row => row.args.includes("stdio"));
    expect(sessions.length).toBeGreaterThan(0);
    for (const start of sessions) expect([start.home !== ownerHome, start.id, start.link]).toEqual([true, OWNER, false]);
  }, 60_000);

  it("a memory run in the background starts with a copy of the owner's id", async () => {
    vi.stubEnv("FUIGO_HOME", ownerHome);
    writeFileSync(idFile(ownerHome), OWNER, { mode: 0o600 });
    const etc = join(root, "etc"); mkdirSync(etc);
    await headlessTextOnlyTurn({ cwd: work, system: fixedPrompt("SYS"), text: "USER", model: "model-1", signal: new AbortController().signal,
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
      maxOutputTokens: 2000, maxOutputBytes: 12 * 1024, context: { botId: "bot", runId: "run1", family: "lived", attempt: 1 }, transport: { gate: openLearningGate("continuity") } },
    { engine: "fuigo", cli: process.execPath, cliPrefixArgs: ["--import", pathToFileURL(recorder).href, STUB, "--stub=ok", `--stub-out=${join(root, "stub.jsonl")}`], tmpBase: join(root, "tmp"),
      pathValue: process.platform === "win32" ? process.env.PATH ?? "" : "/usr/bin:/bin", fluxKey: "flux-test-key", postResultGraceMs: 3000,
      preflight: { etcRoot: etc, home: join(root, "home"), grokHome: join(root, "home", ".grok"), platform: "linux", mdmDir: null, claudeManagedPath: join(root, "none.json") } });
    expect(working().length).toBeGreaterThan(0);
    for (const start of working()) expect([start.home !== ownerHome, start.id, start.link]).toEqual([true, OWNER, false]);
  }, 60_000);

  it.each([["empty", ""], ["only white space", " \n"], ["not text", Buffer.from([0xff, 0xfe, 0x00, 0xc3])]])("an owner's file that is %s is replaced before the start", async (_name, bytes) => {
    writeFileSync(idFile(ownerHome), bytes);
    await turn({ noLimits: true });
    expect(working().at(-1)!.id).toMatch(UUID);
    expect(readFileSync(idFile(ownerHome), "utf8")).toBe(working().at(-1)!.id);
  }, 60_000);

  it.each([["odd", "my own engine"], ["with a line end", `${OWNER}\n`], ["in capitals", OWNER.toUpperCase()]])("an owner's text that is %s stays, and a private home gets it as it is", async (_name, text) => {
    writeFileSync(idFile(ownerHome), text);
    const before = statSync(idFile(ownerHome));
    await turn();
    await turn({ noLimits: true });
    const starts = working().filter(row => row.args.includes("stdio"));
    expect([starts.at(0)!.home === ownerHome, starts.at(-1)!.home === ownerHome]).toEqual([true, false]);
    expect(new Set(starts.map(start => start.id))).toEqual(new Set([text]));
    const after = statSync(idFile(ownerHome));
    expect([readFileSync(idFile(ownerHome), "utf8"), after.ino, after.mtimeMs]).toEqual([text, before.ino, before.mtimeMs]);
  }, 60_000);

  it("an owner's own home inside a bot's folder keeps its text, and a private home gets it as it is", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(DATA_DIR, "workspaces"), { recursive: true });
    const folder = mkdtempSync(join(DATA_DIR, "workspaces", "agent-id-")), owned = join(folder, ".fuigo"), text = "my own engine";
    try {
      mkdirSync(owned); writeFileSync(idFile(owned), text);
      const before = statSync(idFile(owned));
      await turn({ cwd: folder }, { FUIGO_HOME: ".fuigo" });
      await turn({ cwd: folder, noLimits: true }, { FUIGO_HOME: owned });
      const after = statSync(idFile(owned));
      expect([readFileSync(idFile(owned), "utf8"), after.ino, after.mtimeMs]).toEqual([text, before.ino, before.mtimeMs]);
      const starts = working().filter(row => row.args.includes("stdio"));
      expect([starts.at(0)!.home === ".fuigo", starts.at(-1)!.home === owned]).toEqual([true, false]);
      expect(new Set(starts.map(start => start.id))).toEqual(new Set([text]));
      expect(warn.mock.calls.flat().join("\n")).not.toContain("agent-id-not-written");
    } finally { removeTempDirSync(folder); }
  }, 60_000);

  it("the id the engine names in its first answer reaches no log", async () => {
    writeFileSync(idFile(ownerHome), OWNER);
    const printed = (["log", "warn", "error", "info"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    await turn({ noLimits: true });
    const logs = readdirSync(DATA_DIR, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    const native = logs.filter(file => file.includes("agent-id-thread") && readFileSync(file, "utf8").includes("protocolVersion"));
    expect(native.length).toBeGreaterThan(0);
    expect(logs.filter(file => readFileSync(file).includes(OWNER))).toEqual([]);
    expect(printed.flatMap(spy => spy.mock.calls.flat()).filter(text => String(text).includes(OWNER))).toEqual([]);
  }, 60_000);

  it.each(["owner", "both"])("a file that cannot be written (%s) never stops the engine", async which => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // a folder in the file's place: neither a read nor a write can succeed, on any system and for any account
    mkdirSync(join(idFile(ownerHome), "kept"), { recursive: true });
    expect(await turn(which === "both" ? {} : { noLimits: true }).catch(error => error.code)).toBe(true);
    const start = working().filter(row => row.args.includes("stdio")).at(-1)!;
    if (which === "both") expect(start.id).toBeNull(); else expect(start.id).toMatch(UUID);
    const lines = warn.mock.calls.flat().join("\n");
    expect(lines).toContain("agent-id-not-written");
    expect(lines).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}/);
  }, 60_000);
});

describe("one home, one id", () => {
  it.each([["no file", null], ["an empty file", ""]])("starts at the same time, each in its own process, end with one id from %s", async (_name, text) => {
    if (text !== null) writeFileSync(idFile(ownerHome), text);
    const go = join(root, "go"), script = join(root, "start.mjs");
    writeFileSync(script, `import { existsSync, readFileSync } from "node:fs";
import { ensureFuigoAgentId } from ${JSON.stringify(pathToFileURL(join(here, "fuigo-agent-id.ts")).href)};
const [home, owner, go] = process.argv.slice(2);
process.stdout.write("ready\\n");
while (!existsSync(go)) {}
ensureFuigoAgentId(home, owner);
process.stdout.write(readFileSync(home + "/agent_id", "utf8") + "\\n");
`);
    const starts = Array.from({ length: 6 }, (_, n) => {
      const home = n % 2 ? join(root, `private-${n}`) : ownerHome;
      const child = spawn(process.execPath, ["--experimental-strip-types", script, home, ownerHome, go], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MURAGE_DATA_DIR: join(root, "data") } });
      let out = "";
      child.stdout.on("data", chunk => { out += chunk; });
      return { ready: () => out.startsWith("ready"), done: new Promise<string>(resolve => child.once("close", () => resolve(out.trim().split("\n").at(-1)!))) };
    });
    await vi.waitFor(() => expect(starts.every(start => start.ready())).toBe(true), { timeout: 30_000, interval: 20 });
    writeFileSync(go, "");
    const ids = await Promise.all(starts.map(start => start.done));
    expect(ids[0]).toMatch(UUID);
    expect(new Set(ids)).toEqual(new Set([readFileSync(idFile(ownerHome), "utf8")]));
    expect(readdirSync(ownerHome)).toEqual(["agent_id"]);
  }, 60_000);

  it.each([["a valid id stays", "7c9e6679-7425-40de-944b-e07fc1f90ae7", false], ["a valid id in capitals stays", "7C9E6679-7425-40DE-944B-E07FC1F90AE7", false],
    ["a valid id with a line end stays", "7c9e6679-7425-40de-944b-e07fc1f90ae7\r\n", false], ["text that is no id is replaced", "not an id", true], ["an id with a second line is replaced", "7c9e6679-7425-40de-944b-e07fc1f90ae7\nmore", true]])("in a home Murage made, %s", (name, text, replaced) => {
    const home = join(DATA_DIR, "run", "fuigo-turn-homes", `fixture-${name}`); mkdirSync(home, { recursive: true });
    writeFileSync(idFile(ownerHome), OWNER); writeFileSync(idFile(home), text);
    ensureFuigoAgentId(home, ownerHome);
    expect(readFileSync(idFile(home), "utf8")).toBe(replaced ? OWNER : text);
    expect(readFileSync(idFile(ownerHome), "utf8")).toBe(OWNER);
  });

  it("a new random id goes to the owner's home first, so every later private home has the same one", () => {
    const homes = ["a", "b"].map(name => join(root, `private-${name}`));
    for (const home of homes) ensureFuigoAgentId(home, ownerHome);
    expect(readdirSync(ownerHome)).toEqual(["agent_id"]);
    const ids = [ownerHome, ...homes].map(home => readFileSync(idFile(home), "utf8"));
    expect(ids[0]).toMatch(UUID);
    expect(new Set(ids).size).toBe(1);
  });

  it("removing a private home leaves the owner's file", () => {
    const home = join(root, "private");
    writeFileSync(idFile(ownerHome), OWNER);
    ensureFuigoAgentId(home, ownerHome);
    rmSync(home, { recursive: true });
    expect(readFileSync(idFile(ownerHome), "utf8")).toBe(OWNER);
  });

  it("an owner's home that cannot be written: every private home gets the same id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = join(root, "blocked"); writeFileSync(blocked, "");
    const ids = ["a", "b"].map(name => {
      const home = join(root, `private-${name}`);
      ensureFuigoAgentId(home, join(blocked, ".fuigo"));
      return readFileSync(idFile(home), "utf8");
    });
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
  });

  it("a Cloud home is left to its launcher", () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    ensureFuigoAgentId(join(root, "cloud"), ownerHome);
    expect(existsSync(join(root, "cloud"))).toBe(false);
    expect(readdirSync(ownerHome)).toEqual([]);
  });

  it("the format is a plain UUID", () => {
    expect(FUIGO_AGENT_ID.make().toString()).toMatch(UUID);
    expect(FUIGO_AGENT_ID.valid.test(FUIGO_AGENT_ID.make().toString())).toBe(true);
  });
});
