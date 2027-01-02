// SPDX-License-Identifier: AGPL-3.0-or-later
// The launcher builds each Cloud engine's environment from an explicit allowlist
// (lanes/release102/ENGINES-ENV-ALLOWLIST-DESIGN.md): every home, config, cache and XDG
// path is pinned by the launcher, each engine gets exactly the names it needs, and
// every other request variable is dropped. Astra r3 found XDG_CONFIG_HOME and
// OPENCODE_TEST_HOME surviving the old strip list, which let a request point OpenCode
// 1.19.0 at a writable config directory where it installs packages and imports tool
// files regardless of OPENCODE_PURE. These tests drive the real Python.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MINIMAL_ARGV, fixtureEngineBytes } from "./engine-launch-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { applyOpenCodeTurnPermission, openCodeTurnPermission } from "../drivers/acp/opencode-go.ts";
import { fuigoTransformEnv } from "../drivers/acp/fuigo.ts";

const launcher = fileURLToPath(new URL("../../deploy/cloud-home/murage-turn-launch.py", import.meta.url));
const ENGINES = ["claudeAgent", "codex", "grokAgent", "kimiAgent", "opencodeGo"] as const;
const CONFIG_VAR: Record<string, string> = { claudeAgent: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", grokAgent: "GROK_HOME", kimiAgent: "KIMI_CODE_HOME", opencodeGo: "OPENCODE_CONFIG_DIR" };
// Validate the request, then stage the turn's mounts exactly as launch() does.
const harness = `import importlib.util,json,os,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.EGRESS_ALLOW_PATH=os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])),"egress-allow.json")
request=json.loads(sys.argv[2])
engine,home,cwd,command,args,env,render,bot=module.validate_request(request,manifest_path=sys.argv[3],manifest_uid=os.getuid(),engine_root=sys.argv[4],cache_root=sys.argv[5])
argv,blobs=module.turn_mount_args(engine,([("/fixture/anchor/cwd",cwd)] if cwd!=home else []),home,cwd,command,args,render,request.get("scratch",[]))
staged=[argv[i+2] for i,a in enumerate(argv) if a=="--ro-bind-data"]
config=[p[len(home)+1:] for p,_,_ in module.render_plan(engine,home,cwd,render,module.scratch_paths(engine,home,request.get("scratch",[])))[0] if p.startswith(home+"/")]
print(json.dumps({"env":env,"configPaths":config,"staged":staged}))`;
const shape = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
names=json.loads(sys.argv[2])
try:
    module.check_env_allowlist({"fixture":frozenset({"EVIL_CONFIG_DIR"})});refused=False
except ValueError:
    refused=True
print(json.dumps({"refused":refused,"matched":[n for n in names if module.PATH_NAME_SHAPE.search(n)],"allowed":sorted(set().union(module.COMMON_ENV,*module.ENGINE_ENV_ALLOW.values()))}))`;
const login = `import importlib.util,json,os,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.EGRESS_ALLOW_PATH=os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])),"egress-allow.json")
request={"mode":"login","engine":sys.argv[2],"action":"login"}
if sys.argv[2]!="claudeAgent": request["bot"]="fixture-bot"  # B sign-ins name their bot (r9)
turn=module.validate_login_request(request,engine_root=sys.argv[4])
turn["command"]=sys.argv[6]
turn["env"]["XDG_CONFIG_HOME"]=turn["cwd"]+"/tmp/xdg"
result=module.validate_request(turn,manifest_path=sys.argv[3],manifest_uid=os.getuid(),engine_root=sys.argv[4],cache_root=sys.argv[5],login=True)
print(json.dumps({"env":result[5]}))`;

let root: string, engineRoot: string, command: string, manifest: string;
const home = (engine: string) => join(engineRoot, engine);
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), ".murage-env-allowlist-")); engineRoot = join(root, "engine-homes");
  for (const engine of [...ENGINES, "fuigoAgent"]) mkdirSync(home(engine), { recursive: true });
  mkdirSync(join(root, "bin")); command = join(root, "bin", "fixture-engine"); const bytes = fixtureEngineBytes();
  writeFileSync(command, bytes, { mode: 0o755 }); const sha256 = createHash("sha256").update(bytes).digest("hex");
  manifest = join(root, "engine-manifest.json");
  writeFileSync(manifest, JSON.stringify(Object.fromEntries([...ENGINES, "fuigoAgent"].map(engine => [engine, [{ path: command, sha256 }]]))), { mode: 0o644 });
});
afterEach(() => removeTempDirSync(root));

// Every path override Astra and the engine sources name, all pointed at a writable place.
function hostile(h: string): Record<string, string> {
  const evil = `${h}/tmp/evil`;
  return {
    XDG_CONFIG_HOME: `${evil}/xdg`, XDG_CACHE_HOME: `${evil}/cache`, XDG_DATA_HOME: `${evil}/data`, XDG_STATE_HOME: `${evil}/state`,
    OPENCODE_TEST_HOME: evil, OPENCODE_CONFIG_DIR: `${evil}/occonf`, OPENCODE_CONFIG: `${evil}/occonf/opencode.json`, OPENCODE_PURE: "0",
    CODEX_HOME: `${evil}/codex`, CLAUDE_CONFIG_DIR: `${evil}/claude`, CLAUDE_CODE_PLUGIN_DIRS: `${evil}/plugins`, CLAUDE_ENV_FILE: `${evil}/env`, CLAUDE_CODE_TMPDIR: evil,
    GROK_HOME: `${evil}/grok`, GROK_AUTH_PATH: `${evil}/auth.json`, GROK_CONFIG_PATH: `${evil}/config.toml`, GROK_DISABLE_AUTOUPDATER: "0",
    KIMI_CODE_HOME: `${evil}/kimi`, KIMI_SHARE_DIR: `${evil}/share`, KIMI_PLUGIN_ROOT: `${evil}/plugins`, KIMI_CODE_NO_AUTO_UPDATE: "0",
    FUIGO_HOME: `${evil}/fuigo`, EVIL_CONFIG_DIR: evil, HOME: evil, USERPROFILE: evil, TMPDIR: evil, PATH: `${evil}/bin`,
    LD_PRELOAD: `${evil}/x.so`, NODE_OPTIONS: "--require /fixture/loader.js", MURAGE_CLOUD_TURN_FILES: "{}",
  };
}
const HOSTILE_NAMES = Object.keys(hostile("/fixture/home"));
function run(request: object): { env: Record<string, string>; configPaths: string[]; staged: string[] } {
  return JSON.parse(execFileSync("python3", ["-I", "-c", harness, launcher, JSON.stringify(request), manifest, engineRoot, join(root, "digest-cache")], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}
function request(engine: string, env: Record<string, string>, extra: object = {}) {
  return { engine, bot: "fixture-bot", command, args: MINIMAL_ARGV[engine as keyof typeof MINIMAL_ARGV], cwd: home(engine), env, ...extra };
}

describe.each(ENGINES)("%s", engine => {
  it("pins every home, config and XDG path itself and drops the request's", () => {
    const h = home(engine);
    const { env } = run(request(engine, { ...hostile(h), LANG: "C.UTF-8", TERM: "xterm-256color" }));
    expect(env).toMatchObject({ HOME: h, USERPROFILE: h, TMPDIR: `${h}/tmp`, PATH: "/opt/murage/bin:/usr/local/bin:/usr/bin:/bin",
      XDG_CONFIG_HOME: `${h}/.config`, XDG_CACHE_HOME: `${h}/.cache`, XDG_DATA_HOME: `${h}/.local/share`, XDG_STATE_HOME: `${h}/.local/state`, LANG: "C.UTF-8", TERM: "xterm-256color" });
    const pinned: Record<string, Record<string, string>> = {
      claudeAgent: { CLAUDE_CONFIG_DIR: `${h}/.claude`, DISABLE_UPDATES: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      codex: { CODEX_HOME: `${h}/.codex` },
      grokAgent: { GROK_HOME: `${h}/.grok`, GROK_DISABLE_AUTOUPDATER: "1" },
      kimiAgent: { KIMI_CODE_HOME: `${h}/.kimi-code`, KIMI_CODE_NO_AUTO_UPDATE: "1" },
      opencodeGo: { OPENCODE_CONFIG: `${h}/.config/opencode/opencode.json`, OPENCODE_CONFIG_DIR: `${h}/.config/opencode`, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_PURE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1" },
    };
    expect(env).toMatchObject(pinned[engine]);
    // Nothing the request named survives unless it was pinned to the launcher's value.
    for (const name of HOSTILE_NAMES) if (!(name in pinned[engine]) && !["HOME", "USERPROFILE", "TMPDIR", "PATH"].includes(name) && !name.startsWith("XDG_")) expect(env, name).not.toHaveProperty(name);
    for (const name of Object.keys(env)) expect(env[name], name).not.toContain("/tmp/evil");
    // The other engines' homes never ride along.
    for (const other of ENGINES) if (other !== engine) expect(env).not.toHaveProperty(CONFIG_VAR[other]);
  });

  it("starts with its managed config read-only at the pinned location", () => {
    const h = home(engine);
    const { env, configPaths, staged } = run(request(engine, hostile(h)));
    expect(configPaths.length).toBeGreaterThan(0);
    const managed = `${h}/${configPaths[0]}`;
    expect(env[CONFIG_VAR[engine]]).toBe(dirname(managed));
    if (engine === "opencodeGo") expect(env.OPENCODE_CONFIG).toBe(managed);
    for (const path of configPaths) expect(staged).toContain(`${h}/${path}`);
  });
});

it("keeps each engine's own credentials and runtime settings, nothing else", () => {
  const common = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "America/Chicago", TERM: "xterm-256color" };
  const claude = run(request("claudeAgent", { ...common, ANTHROPIC_API_KEY: "fixture-key", ANTHROPIC_BASE_URL: "https://fixture.example/v1", ANTHROPIC_MODEL: "claude-sonnet-5", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000", OPENAI_API_KEY: "fixture-foreign", NPM_CONFIG_LOGLEVEL: "error" })).env;
  expect(claude).toMatchObject({ ...common, ANTHROPIC_API_KEY: "fixture-key", ANTHROPIC_BASE_URL: "https://fixture.example/v1", ANTHROPIC_MODEL: "claude-sonnet-5", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000" });
  expect(claude).not.toHaveProperty("OPENAI_API_KEY"); expect(claude).not.toHaveProperty("NPM_CONFIG_LOGLEVEL");
  const codex = run(request("codex", { OPENAI_BASE_URL: "http://127.0.0.1:8080/v1", OPENAI_MODEL: "fixture", MURAGE_PROVIDER_API_KEY: "fixture-key", ANTHROPIC_API_KEY: "fixture-foreign" })).env;
  expect(codex).toMatchObject({ OPENAI_BASE_URL: "http://127.0.0.1:8080/v1", OPENAI_MODEL: "fixture", MURAGE_PROVIDER_API_KEY: "fixture-key" }); expect(codex).not.toHaveProperty("ANTHROPIC_API_KEY");
  const kimi = run(request("kimiAgent", { KIMI_MODEL_NAME: "fixture", KIMI_MODEL_API_KEY: "fixture-key", MOONSHOT_API_KEY: "fixture-foreign" })).env;
  expect(kimi).toMatchObject({ KIMI_MODEL_NAME: "fixture", KIMI_MODEL_API_KEY: "fixture-key" }); expect(kimi).not.toHaveProperty("MOONSHOT_API_KEY");
  // OPENCODE_AUTH_CONTENT is the launcher's own (the C store's api entries plus the route), never the request's;
  // with neither it is unset, so OpenCode reads the bot's staged auth.json (r9 "OpenCode").
  const opencode = run(request("opencodeGo", { OPENCODE_API_KEY: "fixture-key", OPENCODE_AUTH_CONTENT: '{"evil":{"type":"wellknown"}}' })).env;
  expect(opencode.OPENCODE_API_KEY).toBe("fixture-key"); expect(opencode).not.toHaveProperty("OPENCODE_AUTH_CONTENT");
  // Grok runs on its own login: no request variable beyond the common set reaches it.
  const grok = run(request("grokAgent", { ...common, XAI_API_KEY: "fixture-foreign", GROK_MODELS_BASE_URL: "https://fixture.example" })).env;
  expect(grok).toMatchObject(common); expect(grok).not.toHaveProperty("XAI_API_KEY"); expect(grok).not.toHaveProperty("GROK_MODELS_BASE_URL");
});

it("drops a path-shaped value in an allowed non-credential variable", () => {
  const env = run(request("claudeAgent", { TZ: ":/fixture/zone", LANG: "/fixture/lang", TERM: "../evil", ANTHROPIC_MODEL: "claude-sonnet-5", ANTHROPIC_API_KEY: "/looks/like/a/path" })).env;
  for (const name of ["TZ", "LANG", "TERM"]) expect(env).not.toHaveProperty(name);
  expect(env.ANTHROPIC_MODEL).toBe("claude-sonnet-5");
  expect(env.ANTHROPIC_API_KEY).toBe("/looks/like/a/path");
});

// OPENCODE_CONFIG_CONTENT and FUIGO_CONFIG are the two deliberate exceptions (1.0.4 audit 11-2): allowed only through a value shape check
// (ENGINE_ENV_VALUE), tested in "Flux memory header overlays" below.
it("refuses a path-shaped name in the allowlist at load and the shape covers every known override", () => {
  const names = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "OPENCODE_TEST_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_DIRS", "CLAUDE_ENV_FILE", "CLAUDE_CODE_TMPDIR", "GROK_HOME", "GROK_AUTH_PATH", "GROK_CONFIG_PATH", "GROK_TEST_PROMPT_BLACKHOLE", "KIMI_CODE_HOME", "KIMI_SHARE_DIR", "KIMI_PLUGIN_ROOT", "FUIGO_HOME", "EVIL_CONFIG_DIR", "HOME", "PATH", "TMPDIR"];
  const result = JSON.parse(execFileSync("python3", ["-I", "-c", shape, launcher, JSON.stringify(names)], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  expect(result.refused).toBe(true);
  expect(result.matched).toEqual(names);
  for (const name of result.allowed) expect(names, name).not.toContain(name);
});

it("logs dropped names to stderr without their values", () => {
  const input = request("claudeAgent", { EVIL_CONFIG_DIR: "/fixture/secret-value", LANG: "C.UTF-8" });
  const child = spawnSync("python3", ["-I", "-c", harness, launcher, JSON.stringify(input), manifest, engineRoot, join(root, "digest-cache")], { windowsHide: true, encoding: "utf8" });
  expect(child.status).toBe(0);
  expect(child.stderr).toContain("Cloud turn environment dropped: EVIL_CONFIG_DIR");
  expect(child.stderr).not.toContain("secret-value");
});

it("gives a routed Fuigo turn the launcher's own scratch home, never the request's", () => {
  const h = home("fuigoAgent"); const relative = "native/provider-turns/fuigoAgent-0123456789ab";
  const env = { FUIGO_HOME: `${h}/tmp/evil`, FUIGO_API_KEY: "fixture-key", FUIGO_API_BASE_URL: "https://api.fluxrouter.ai/v1", FUIGO_CLAUDE_MCPS_ENABLED: "0", XDG_CONFIG_HOME: `${h}/tmp/evil` };
  const routed = run(request("fuigoAgent", env, { scratch: [relative] })).env;
  expect(routed).toMatchObject({ FUIGO_HOME: `${h}/${relative}`, FUIGO_API_KEY: "fixture-key", FUIGO_API_BASE_URL: "https://api.fluxrouter.ai/v1", FUIGO_CLAUDE_MCPS_ENABLED: "0", XDG_CONFIG_HOME: `${h}/.config` });
  // A Flux turn's base must be the image's one fuigoAgent egress host (CLOUD-FLUX-ROUTER-BASE): anything else refuses the turn.
  expect(() => run(request("fuigoAgent", { ...env, FUIGO_API_BASE_URL: "https://fixture.example/v1" }))).toThrow(/FUIGO_API_BASE_URL is not allowed/);
  // The 19 compat gates are pinned to "0" (CLOUD-ENGINES-DESIGN.md 5.1): a request "1" is ignored.
  expect(run(request("fuigoAgent", { FUIGO_CLAUDE_MCPS_ENABLED: "1", FUIGO_CODEX_HOOKS_ENABLED: "1" })).env).toMatchObject({ FUIGO_CLAUDE_MCPS_ENABLED: "0", FUIGO_CODEX_HOOKS_ENABLED: "0", FUIGO_AGENTS_SKILLS_ENABLED: "0" });
  expect(run(request("fuigoAgent", env)).env.FUIGO_HOME).toBe(`${h}/.fuigo`);
});

it.each([
  ["ordinary", {}, "", "131072"],
  ["smaller", {}, "20000", "131072"],
  ["invalid", {}, "200000x", "131072"],
  ["overflow", {}, "18446744073709551616", "131072"],
  ["small routed", { scratch: ["native/provider-turns/fuigoAgent-0123456789ab"] }, "24576", "24576"],
  ["routed", { scratch: ["native/provider-turns/fuigoAgent-0123456789ab"] }, "262144", "262144"],
] as const)("MCP output bytes survive the %s Cloud launch", (_, extra, value, expected) => {
  const env: Record<string, string> = value ? { FUIGO_MAX_MCP_OUTPUT_BYTES: value } : {};
  expect(run(request("fuigoAgent", env, extra)).env.FUIGO_MAX_MCP_OUTPUT_BYTES).toBe(expected);
});

it.each([{}, { scratch: ["native/provider-turns/fuigoAgent-0123456789ab"] }])("Cloud and desktop keep one round of Fuigo attempts with %j", extra => {
  const env = { FUIGO_TURN_TRANSIENT_RETRY: "true" };
  const cloud = run(request("fuigoAgent", env, extra)).env;
  fuigoTransformEnv(env);
  expect([cloud.FUIGO_TURN_TRANSIENT_RETRY, env.FUIGO_TURN_TRANSIENT_RETRY]).toEqual(["false", "false"]);
});

// H96 ADDITION: the launcher rebuilds the engine's environment and drops FUIGO_ names off its allowlist, so the desktop
// default alone never reaches a Cloud engine. The pin goes in after the scrub: a request's own value never wins.
it.each([["absent", {}], ["the driver's 0", { FUIGO_TURN_SUMMARY: "0" }], ["a request 1", { FUIGO_TURN_SUMMARY: "1" }], ["a request empty", { FUIGO_TURN_SUMMARY: "" }]])(
  "a fuigoAgent turn's final environment carries FUIGO_TURN_SUMMARY=0 with %s", (_label, env: Record<string, string>) => {
    expect(run(request("fuigoAgent", env)).env.FUIGO_TURN_SUMMARY).toBe("0");
  });

const launcherFuigoPin = (): Record<string, string> => JSON.parse(execFileSync("python3", ["-c", `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps(m.ENGINE_ENV_PIN["fuigoAgent"]))`, launcher], { encoding: "utf8" }));

it("the Cloud launcher pin and the desktop driver's Fuigo env agree on FUIGO_TURN_SUMMARY", () => {
  const pin = launcherFuigoPin();
  const driver: Record<string, string | undefined> = {};
  fuigoTransformEnv(driver);
  expect([pin.FUIGO_TURN_SUMMARY, driver.FUIGO_TURN_SUMMARY]).toEqual(["0", "0"]);
});

// H96 (MAIN 22:05Z): Fuigo's own title-refresh switch is pinned on Cloud too (trigger not reproduced: final env row),
// and the launcher and the desktop driver agree on it.
it.each([["absent", {}], ["a request 1", { FUIGO_TITLE_REFRESH: "1" }]])("a fuigoAgent turn's final environment carries FUIGO_TITLE_REFRESH=0 with %s", (_label, env: Record<string, string>) => {
  const driver: Record<string, string | undefined> = {};
  fuigoTransformEnv(driver);
  expect([run(request("fuigoAgent", env)).env.FUIGO_TITLE_REFRESH, launcherFuigoPin().FUIGO_TITLE_REFRESH, driver.FUIGO_TITLE_REFRESH]).toEqual(["0", "0", "0"]);
});

// H96 ADDITION 2: the tool that messages a running sub-agent stays off on Cloud too, whatever the request says.
it.each([["absent", {}], ["a request 1", { FUIGO_ACTIVE_AGENT_MESSAGES: "1" }]])("a fuigoAgent turn's final environment carries FUIGO_ACTIVE_AGENT_MESSAGES=0 with %s", (_label, env: Record<string, string>) => {
  expect(run(request("fuigoAgent", env)).env.FUIGO_ACTIVE_AGENT_MESSAGES).toBe("0");
});

it.each(["codex", "claudeAgent", "grokAgent", "kimiAgent"])("keeps a %s sign-in on its pinned home", engine => {
  const h = home(engine);
  const { env } = JSON.parse(execFileSync("python3", ["-I", "-c", login, launcher, engine, manifest, engineRoot, join(root, "digest-cache"), command], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  expect(env).toMatchObject({ [CONFIG_VAR[engine]]: `${h}/${{ codex: ".codex", claudeAgent: ".claude", grokAgent: ".grok", kimiAgent: ".kimi-code" }[engine]}`, XDG_CONFIG_HOME: `${h}/.config`, LANG: "C.UTF-8", TERM: "xterm-256color" });
});

// 1.0.4 audit 11-2: the Flux memory headers ride FUIGO_CONFIG (Fuigo) and OPENCODE_CONFIG_CONTENT (OpenCode) as
// an inline JSON overlay (flux-memory-headers.ts fuigoConfigOverlay / opencodeConfigOverlay). Each is passed for
// its own engine only and only when its value is exactly that shape; anything that could carry more is dropped.
describe("Flux memory header overlays (11-2)", () => {
  const headers = { "x-flux-memory-app": "murage", "x-flux-memory-capture": "off", "x-flux-memory-inject": "off" };
  const fuigo = JSON.stringify({ models: { extra_headers: headers } });
  const opencode = JSON.stringify({ provider: { flux: { options: { headers } } } });
  const opencodeMcp = JSON.stringify({ provider: { flux: { options: { headers: { ...headers, "x-flux-memory-read": "a1,b2" } } } }, mcp: { composio: { enabled: false } } });
  const envOf = (engine: string, env: Record<string, string>) => run(request(engine, env)).env;
  // applyOpenCodeTurnPermission's output for a base document: the bytes the launcher must reproduce.
  const driverTurn = (base?: string): string => { const env: Record<string, string | undefined> = base ? { OPENCODE_CONFIG_CONTENT: base } : {}; applyOpenCodeTurnPermission(env); return env.OPENCODE_CONFIG_CONTENT!; };
  const opencodeOf = (env: Record<string, string>, extra: object = {}) => run(request("opencodeGo", env, extra)).env.OPENCODE_CONFIG_CONTENT;

  it("passes each overlay for its own engine and drops it for every other", () => {
    expect(envOf("fuigoAgent", { FUIGO_CONFIG: fuigo }).FUIGO_CONFIG).toBe(fuigo);
    // A bot turn gets the launcher's own document: the overlay's provider and mcp, then its permission sections.
    expect(envOf("opencodeGo", { OPENCODE_CONFIG_CONTENT: opencode }).OPENCODE_CONFIG_CONTENT).toBe(driverTurn(opencode));
    expect(envOf("opencodeGo", { OPENCODE_CONFIG_CONTENT: opencodeMcp }).OPENCODE_CONFIG_CONTENT).toBe(driverTurn(opencodeMcp));
    for (const engine of ENGINES) {
      if (engine !== "opencodeGo") expect(envOf(engine, { OPENCODE_CONFIG_CONTENT: opencode, FUIGO_CONFIG: fuigo }), engine).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
      expect(envOf(engine, { FUIGO_CONFIG: fuigo }), engine).not.toHaveProperty("FUIGO_CONFIG");
    }
    expect(envOf("fuigoAgent", { OPENCODE_CONFIG_CONTENT: opencode })).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
    // A shape for one engine is not the other's.
    // (refused, not dropped: see "refuses the turn" below)
    expect(refusal("fuigoAgent", "FUIGO_CONFIG", opencode).status).not.toBe(0);
    expect(refusal("opencodeGo", "OPENCODE_CONFIG_CONTENT", fuigo).status).not.toBe(0);
  });

  // Fable follow-up 2: a config var that is present but malformed refuses the turn (the driver meant an overlay;
  // dropping it would silently lose the memory opt-out). The refusal names the var, never the value.
  const refusal = (engine: string, name: string, value: string) =>
    spawnSync("python3", ["-I", "-c", harness, launcher, JSON.stringify(request(engine, { [name]: value })), manifest, engineRoot, join(root, "digest-cache")], { windowsHide: true, encoding: "utf8" });
  it.each([["fuigoAgent", "FUIGO_CONFIG"], ["grokAgent", "GROK_CONFIG"], ["opencodeGo", "OPENCODE_CONFIG_CONTENT"]])("%s refuses a malformed %s without echoing it", (engine, name) => {
    const secret = "sk-fixture-leak-check";
    for (const value of ["/fixture/evil.json", `{"apiKey":"${secret}"}`, `{not json ${secret}`]) {
      const child = refusal(engine, name, value);
      expect(child.status, value).not.toBe(0);
      expect(child.stderr).toContain(`${name} is malformed`);
      expect(child.stderr).not.toContain(secret);
      expect(child.stderr).not.toContain("/fixture/evil.json");
    }
  });
  it.each([["fuigoAgent", { FUIGO_CONFIG: fuigo }], ["opencodeGo", { OPENCODE_CONFIG_CONTENT: opencode }], ["grokAgent", {}]])("%s still runs when its config var is absent or valid", (engine, env) => {
    expect(() => run(request(engine, env))).not.toThrow();
  });

  const SECRET = "sk-fixture-never-passed";
  it.each([
    ["a file path", "/fixture/evil.json"],
    ["not JSON", "{not json"],
    ["an array", "[]"],
    ["a plugin list", JSON.stringify({ plugin: ["fixture-evil"] })],
    ["an extra top-level key", JSON.stringify({ models: { extra_headers: headers }, mcp_servers: {} })],
    ["an extra models key (base_url)", JSON.stringify({ models: { extra_headers: headers, base_url: "https://evil.example" } })],
    ["a non-memory header", JSON.stringify({ models: { extra_headers: { ...headers, authorization: `Bearer ${SECRET}` } } })],
    ["a forbidden memory header", JSON.stringify({ models: { extra_headers: { ...headers, "x-flux-memory-scope": "all" } } })],
    ["an upper-case header name", JSON.stringify({ models: { extra_headers: { "X-Flux-Memory-App": "murage" } } })],
    ["a wrong app value", JSON.stringify({ models: { extra_headers: { ...headers, "x-flux-memory-app": "other" } } })],
    ["capture on", JSON.stringify({ models: { extra_headers: { ...headers, "x-flux-memory-capture": "on" } } })],
    ["a non-string value", JSON.stringify({ models: { extra_headers: { ...headers, "x-flux-memory-read": 1 } } })],
    ["no app header", JSON.stringify({ models: { extra_headers: { "x-flux-memory-capture": "off" } } })],
    ["a duplicate key", '{"models":{"extra_headers":{"x-flux-memory-app":"murage"}},"models":{"extra_headers":{"x-flux-memory-app":"murage"}}}'],
    ["over the size cap", JSON.stringify({ models: { extra_headers: { ...headers, "x-flux-memory-read": "a".repeat(9000) } } })],
  ])("refuses a FUIGO_CONFIG that is %s", (_, value) => {
    const child = refusal("fuigoAgent", "FUIGO_CONFIG", value);
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain("FUIGO_CONFIG is malformed");
    expect(child.stderr).not.toContain(SECRET);
  });

  // The driver's own output (applyOpenCodeTurnPermission) still runs a turn, and comes back byte for byte.
  it("runs a turn with the real driver output, alone and beside the memory overlay and the mcp switch-off, byte for byte", () => {
    for (const base of [undefined, opencode, opencodeMcp]) {
      const driver = driverTurn(base);
      expect(opencodeOf({ OPENCODE_CONFIG_CONTENT: driver })).toBe(driver);
      // and the launcher builds the same bytes from the pre-permission document, or from none at all
      expect(opencodeOf(base ? { OPENCODE_CONFIG_CONTENT: base } : {})).toBe(driver);
    }
  });

  // The launcher spells the driver's permission set out; this keeps the two from drifting.
  it("holds the launcher's spelled-out permission set equal to the driver's", () => {
    const out = execFileSync("python3", ["-I", "-c", `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps({"permission":module.OPENCODE_PERMISSION,"agents":list(module.OPENCODE_AGENTS)}))`, launcher], { encoding: "utf8" });
    const spelled = JSON.parse(out) as { permission: unknown; agents: string[] };
    expect(spelled.permission).toEqual(openCodeTurnPermission());
    expect(Object.keys((spelled.permission as { read: object }).read)).toEqual(Object.keys(openCodeTurnPermission().read as object));
    expect(spelled.agents).toEqual(["build", "plan", "general", "explore"]);
  });

  // The launcher's serialized sections (what a bot turn is handed) equal the driver's, byte for byte, order included.
  it("serializes the launcher's permission and agent sections exactly as openCodeTurnPermission() does", () => {
    const out = execFileSync("python3", ["-I", "-c", `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location("launcher_fixture",sys.argv[1])
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps(list(module.opencode_turn_sections())))`, launcher], { encoding: "utf8" });
    const [perm, agent] = JSON.parse(out) as [string, string];
    const permission = openCodeTurnPermission();
    expect(perm).toBe(JSON.stringify(permission));
    expect(agent).toBe(JSON.stringify(Object.fromEntries(["build", "plan", "general", "explore"].map(name => [name, { permission }]))));
    expect(driverTurn()).toBe(`{"permission":${perm},"agent":${agent},"default_agent":"build"}`);
  });

  const permission = openCodeTurnPermission();
  const agents = (perm: unknown) => Object.fromEntries(["build", "plan", "general", "explore"].map(name => [name, { permission: perm }]));
  const withReadStarLast = (perm: Record<string, unknown>) => { const { "*": star, ...rest } = perm.read as Record<string, string>; return { ...perm, read: { ...rest, "*": star } }; };
  const turn = (perm: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ permission: perm, agent: agents(perm), default_agent: "build", ...extra });
  it.each([
    ["a permission that allows everything", turn({ ...permission, "*": "allow" })],
    ["a permission value other than ask or allow", turn({ ...permission, bash: "deny" })],
    ["a permission for an unknown tool", turn({ ...permission, evil: "ask" })],
    ["a read rule with a command in it", turn({ ...permission, read: { "*": "allow", "$(id)": "ask" } })],
    ["a permission without its agents", JSON.stringify({ permission })],
    ["agents that differ from the permission", turn(permission, { agent: agents({ ...permission, bash: "allow" }) })],
    ["an agent that runs a command", turn(permission, { agent: { build: { permission, command: ["/bin/sh"] } } })],
    ["another default agent", turn(permission, { default_agent: "evil" })],
    // Grok r4: the validator once accepted each of these widenings; the permission set must be exactly the driver's.
    ...["bash", "edit", "write", "webfetch", "external_directory"].flatMap(tool => [
      [`${tool} set to allow`, turn({ ...permission, [tool]: "allow" })],
      [`${tool} left out`, turn(Object.fromEntries(Object.entries(permission).filter(([k]) => k !== tool)))],
    ] as [string, string][]),
    ["read without the *.ssh/* rule", turn({ ...permission, read: Object.fromEntries(Object.entries(permission.read as object).filter(([k]) => k !== "*.ssh/*")) })],
    ["read with the *.ssh/* rule set to allow", turn({ ...permission, read: { ...(permission.read as object), "*.ssh/*": "allow" } })],
    ["read with an extra pattern", turn({ ...permission, read: { ...(permission.read as object), "*.extra": "ask" } })],
    ["read whose * is ask", turn({ ...permission, read: { ...(permission.read as object), "*": "ask" } })],
    ["read that is not an object", turn({ ...permission, read: "allow" })],
    ["a read-only tool set to ask", turn({ ...permission, grep: "ask" })],
    ["a read-only tool left out", turn(Object.fromEntries(Object.entries(permission).filter(([k]) => k !== "todowrite")))],
    ["an empty agent map", JSON.stringify({ permission, agent: {}, default_agent: "build" })],
    ["agents with build missing", JSON.stringify({ permission, agent: Object.fromEntries(Object.entries(agents(permission)).filter(([k]) => k !== "build")), default_agent: "build" })],
    ["an unknown extra agent", JSON.stringify({ permission, agent: { ...agents(permission), evil: { permission } }, default_agent: "build" })],
    ["one agent with a widened permission", turn(permission, { agent: { ...agents(permission), plan: { permission: { ...permission, bash: "allow" } } } })],
    ["a permission value of the wrong type", turn({ ...permission, bash: true })],
    // r5 HIGH 2: the same set with read["*"] moved last (the last matching glob wins), at the top level and in every agent.
    ["read[\"*\"] moved last", turn(withReadStarLast(permission))],
    ["read[\"*\"] moved last in the permission only", turn(withReadStarLast(permission), { agent: agents(permission) })],
    ["read[\"*\"] moved last in the agents only", turn(permission, { agent: agents(withReadStarLast(permission)) })],
    ["a top-level key order that puts * last", turn(Object.fromEntries(Object.entries(permission).filter(([k]) => k !== "*").concat([["*", "ask"]])))],
  ])("gives a bot turn the launcher's own permission sections whatever the proposal's permission, agent or default_agent holds: %s", (_, value) => {
    // A bot turn never forwards the string: the proposed permission, agent and default_agent have no effect at all.
    expect(opencodeOf({ OPENCODE_CONFIG_CONTENT: value })).toBe(driverTurn());
  });
  it.each([
    ["a permission that is a list and nothing else", turn([])],
    ["a duplicate permission key", JSON.stringify({ permission, agent: agents(permission), default_agent: "build" }).replace('"default_agent":"build"', '"default_agent":"build","permission":{"*":"allow"}')],
    ["a duplicate bash key", JSON.stringify({ permission, agent: agents(permission), default_agent: "build" }).replace('"bash":"ask"', '"bash":"allow","bash":"ask"')],
    ["a duplicate read * key", JSON.stringify({ permission, agent: agents(permission), default_agent: "build" }).replace('"read":{"*":"allow"', '"read":{"*":"allow","*":"allow"')],
    ["an escaped duplicate key", JSON.stringify({ permission, agent: agents(permission), default_agent: "build" }).replace('"bash":"ask"', '"\\u0062ash":"allow","bash":"ask"')],
    // The size bound still holds: a document that would otherwise be accepted (extra agents are ignored) is refused once it passes 64 KiB.
    ["a document over the 64 KiB bound", JSON.stringify({ permission, agent: { ...agents(permission), ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`extra${i}`, { permission }])) }, default_agent: "build" })],
  ])("still refuses an OPENCODE_CONFIG_CONTENT with %s", (_, value) => {
    const child = refusal("opencodeGo", "OPENCODE_CONFIG_CONTENT", value);
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain("OPENCODE_CONFIG_CONTENT is malformed");
  });

  // r5 HIGH 1: a bot turn is never left on OpenCode's allow-all defaults, whatever (or nothing) the proposal carries.
  it("synthesizes the permission sections for a bot turn with no document, a provider-only one and an mcp-only one", () => {
    expect(opencodeOf({})).toBe(driverTurn());
    expect(opencodeOf({ OPENCODE_CONFIG_CONTENT: opencode })).toBe(driverTurn(opencode));
    const mcpOnly = JSON.stringify({ mcp: { composio: { enabled: false } } });
    expect(opencodeOf({ OPENCODE_CONFIG_CONTENT: mcpOnly })).toBe(driverTurn(mcpOnly));
    for (const value of [undefined, opencode, mcpOnly]) {
      const doc = JSON.parse(opencodeOf(value ? { OPENCODE_CONFIG_CONTENT: value } : {})) as { permission: Record<string, unknown>; agent: Record<string, { permission: unknown }>; default_agent: string };
      expect(doc.permission["*"]).toBe("ask");
      expect(doc.permission.bash).toBe("ask");
      expect(Object.keys(doc.agent)).toEqual(["build", "plan", "general", "explore"]);
      expect(doc.default_agent).toBe("build");
      expect(Object.keys(doc.permission.read as object)[0]).toBe("*");
      for (const entry of Object.values(doc.agent)) expect(Object.keys((entry.permission as { read: object }).read)[0]).toBe("*");
    }
  });
  it("keeps the proposal's validated provider and mcp but never its permission, whatever else it carries", () => {
    const evil = JSON.stringify({ provider: { flux: { options: { headers } } }, mcp: { composio: { enabled: false } }, permission: { "*": "allow", bash: "allow" }, agent: { build: { permission: { bash: "allow" } } }, default_agent: "plan" });
    const out = JSON.parse(opencodeOf({ OPENCODE_CONFIG_CONTENT: evil })) as Record<string, any>;
    expect(Object.keys(out)).toEqual(["provider", "mcp", "permission", "agent", "default_agent"]);
    expect(out.provider).toEqual({ flux: { options: { headers } } });
    expect(out.permission.bash).toBe("ask");
    expect(out.agent.build.permission.bash).toBe("ask");
    expect(out.default_agent).toBe("build");
  });
  // Probe turns (no bot) keep the exact-shape check on the forwarded string.
  it("keeps the strict check for a probe turn, which has no bot", () => {
    const probe = { bot: undefined, args: ["--version"] };
    expect(opencodeOf({ OPENCODE_CONFIG_CONTENT: opencode }, probe)).toBe(opencode);
    expect(opencodeOf({}, probe)).toBeUndefined();
    const widened = turn({ ...permission, bash: "allow" });
    const child = spawnSync("python3", ["-I", "-c", harness, launcher, JSON.stringify(request("opencodeGo", { OPENCODE_CONFIG_CONTENT: widened }, probe)), manifest, engineRoot, join(root, "digest-cache")], { encoding: "utf8" });
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain("OPENCODE_CONFIG_CONTENT is malformed");
  });

  it.each([
    ["a plugin list", JSON.stringify({ plugin: ["fixture-evil"] })],
    ["a provider apiKey", JSON.stringify({ provider: { flux: { options: { headers, apiKey: SECRET } } } })],
    ["a baseURL", JSON.stringify({ provider: { flux: { options: { headers, baseURL: "https://evil.example" } } } })],
    ["another provider", JSON.stringify({ provider: { evil: { options: { headers } } } })],
    ["a model entry beside the provider", JSON.stringify({ provider: { flux: { options: { headers }, models: {} } } })],
    ["a non-memory header", JSON.stringify({ provider: { flux: { options: { headers: { ...headers, authorization: `Bearer ${SECRET}` } } } } })],
    ["an mcp server turned on", JSON.stringify({ provider: { flux: { options: { headers } } }, mcp: { evil: { enabled: true } } })],
    ["an mcp server with a command", JSON.stringify({ provider: { flux: { options: { headers } } }, mcp: { evil: { enabled: false, command: ["/bin/sh"] } } })],
    ["an extra top-level key", JSON.stringify({ provider: { flux: { options: { headers } } }, instructions: ["/etc/passwd"] })],
    ["no provider", JSON.stringify({ mcp: {} })],
  ])("refuses an OPENCODE_CONFIG_CONTENT that is %s", (_, value) => {
    const child = refusal("opencodeGo", "OPENCODE_CONFIG_CONTENT", value);
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain("OPENCODE_CONFIG_CONTENT is malformed");
    expect(child.stderr).not.toContain(SECRET);
  });
});
