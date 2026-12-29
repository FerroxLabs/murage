// SPDX-License-Identifier: AGPL-3.0-or-later
// Which engines a Cloud home offers: only those with BOTH a launcher argv rule and an image install.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { allInstanceConfigs, instanceConfigs, type AppConfig } from "../config.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { cloudHomeCopy } from "./copy.ts";
import { ENGINE_LOGIN_ENGINES } from "./engine-login.ts";
import { CLOUD_DESKTOP_ONLY_ENGINES, CLOUD_HIDDEN_ENGINES, CLOUD_LOCAL_ONLY_ENGINES, CLOUD_RUNNABLE_ENGINES, cloudEngineChoiceRefusal, cloudEngineClientRefusal, cloudLocalOnlyEngineNames, cloudHiddenEngineLine, isCloudEngineWithheldFromClient, isCloudHiddenEngine, parseClientCapabilities } from "./runnable-engines.ts";
import { CLOUD_ENGINES } from "./turn-process.ts";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const sorted = (values: readonly string[]) => [...values].sort();
/** turn-process.ts names two engines by their short name; the registry's driver kinds carry "Agent". */
const driverKind = (name: string) => (name === "pi" || name === "antigravity" ? `${name}Agent` : name);

describe("the runnable set cannot drift from the launcher or the image", () => {
  it("equals the launcher's ARGV_RULES engines", () => {
    const launcher = read("../../deploy/cloud-home/murage-turn-launch.py");
    const body = launcher.slice(launcher.indexOf("\nARGV_RULES = {"), launcher.indexOf("\nARGV_PROBES"));
    const keys = [...body.matchAll(/^ {4}"(\w+)": ArgvRule\(/gm)].map(match => driverKind(match[1]));
    expect(sorted(keys)).toEqual(sorted(CLOUD_RUNNABLE_ENGINES));
  });
  it("equals the engines the image manifest installs", () => {
    const build = read("../../deploy/cloud-home/build-image.sh");
    const engines = [...build.matchAll(/\("(\w+)", "\/opt\/murage\/bin\/\w+"\)/g)].map(match => driverKind(match[1]));
    expect(sorted(engines)).toEqual(sorted(CLOUD_RUNNABLE_ENGINES));
  });
  it("with the hidden set covers every cloud engine exactly once", () => {
    const launcherHidden = CLOUD_HIDDEN_ENGINES.filter(name => !(CLOUD_DESKTOP_ONLY_ENGINES as readonly string[]).includes(name));
    expect(sorted([...CLOUD_RUNNABLE_ENGINES, ...launcherHidden])).toEqual(sorted(CLOUD_ENGINES.map(driverKind)));
    for (const name of CLOUD_DESKTOP_ONLY_ENGINES) expect(CLOUD_HIDDEN_ENGINES).toContain(name);
    expect(CLOUD_DESKTOP_ONLY_ENGINES.filter(name => (CLOUD_ENGINES as readonly string[]).includes(name))).toEqual([]);
    expect(CLOUD_RUNNABLE_ENGINES.filter(name => (CLOUD_HIDDEN_ENGINES as readonly string[]).includes(name))).toEqual([]);
  });
  it("hides exactly the eight engines the home cannot run", () => {
    expect(sorted(CLOUD_HIDDEN_ENGINES)).toEqual(sorted(["piAgent", "hermesAgent", "geminiAgent", "cursorAgent", "droidAgent", "qwenAgent", "customAcp", "museCode"]));
  });
  it("keeps Muse Code desktop only, launcher and image included", () => {
    expect(isCloudHiddenEngine("museCode")).toBe(true);
    expect(cloudEngineChoiceRefusal(true, "museCode", true)).toBe(cloudHomeCopy.engineNotOnCloud);
    expect(read("../../deploy/cloud-home/murage-turn-launch.py")).not.toMatch(/muse/i);
    expect(read("../../deploy/cloud-home/build-image.sh")).not.toMatch(/muse/i);
  });
  it("keeps engine sign-in to engines a home runs", () => {
    for (const engine of ENGINE_LOGIN_ENGINES) expect(CLOUD_RUNNABLE_ENGINES).toContain(engine);
  });
});

const fleet: InstanceConfigMap = {
  claude: { driver: "claudeAgent" }, codex: { driver: "codex" }, grok: { driver: "grokAgent" }, kimi: { driver: "kimiAgent" },
  opencodeGo: { driver: "opencodeGo" }, fuigo: { driver: "fuigoAgent" },
  pi: { driver: "piAgent" }, hermes: { driver: "hermesAgent" }, gemini: { driver: "geminiAgent" }, cursor: { driver: "cursorAgent" },
  antigravity: { driver: "antigravityAgent" }, droid: { driver: "droidAgent" }, qwen: { driver: "qwenAgent" }, custom: { driver: "customAcp" },
  muse: { driver: "museCode" },
  computer: { driver: "boxAgent" }, openaiCompat: { driver: "openai-compat" },
};
const cfg = { instances: fleet } as unknown as AppConfig;
const drivers = (map: InstanceConfigMap) => Object.values(map).map(entry => entry.driver);

describe("the engine list a home offers", () => {
  it("leaves out the eight hidden engines and keeps the six it offers", () => {
    const offered = drivers(instanceConfigs(cfg, { MURAGE_CLOUD_ROLE: "home" }));
    for (const hidden of CLOUD_HIDDEN_ENGINES) expect(offered).not.toContain(hidden);
    for (const runnable of CLOUD_RUNNABLE_ENGINES) expect(offered).toContain(runnable);
    expect(offered).toContain("boxAgent");
  });
  it("leaves out hidden engines the default fleet would add", () => {
    const offered = drivers(instanceConfigs({} as AppConfig, { MURAGE_CLOUD_ROLE: "home" }));
    for (const hidden of CLOUD_HIDDEN_ENGINES) expect(offered).not.toContain(hidden);
    expect(offered).toContain("claudeAgent");
  });
  it("is unchanged on the desktop", () => {
    expect(instanceConfigs(cfg, {})).toEqual(allInstanceConfigs(cfg));
    expect(instanceConfigs(cfg, { MURAGE_CLOUD_ROLE: "desktop" })).toEqual(allInstanceConfigs(cfg));
    const offered = drivers(instanceConfigs(cfg, {}));
    for (const hidden of CLOUD_HIDDEN_ENGINES) expect(offered).toContain(hidden);
  });
});

describe("choosing an engine the home hides", () => {
  it("is refused with the plain line on a home, new bot or switch", () => {
    for (const hidden of CLOUD_HIDDEN_ENGINES) expect(cloudEngineChoiceRefusal(true, hidden, true)).toBe(cloudHomeCopy.engineNotOnCloud);
  });
  it("lets a runnable engine through, and a bot that keeps its engine", () => {
    for (const runnable of CLOUD_RUNNABLE_ENGINES) if (runnable !== "antigravityAgent") expect(cloudEngineChoiceRefusal(true, runnable, true)).toBeUndefined();
    expect(cloudEngineChoiceRefusal(true, "piAgent", false)).toBeUndefined();
  });
  it("never refuses on the desktop", () => {
    for (const hidden of CLOUD_HIDDEN_ENGINES) expect(cloudEngineChoiceRefusal(false, hidden, true)).toBeUndefined();
    expect(isCloudHiddenEngine(undefined)).toBe(false);
  });
  it("is wired into bot creation and switching, the engine list answer and the unavailable message", () => {
    const index = read("../index.ts");
    expect(index).toContain("cloudEngineChoiceRefusal(cloudHome, allInstanceConfigs(cfg)[selection.instanceId]?.driver, !current || Boolean(changed))");
    expect(index).toContain("{ engineNote: cloudHomeCopy.engineNotOnCloud }");
    expect(index).toContain("isCloudHiddenEngine(allInstanceConfigs(cfg)[instanceId.trim()]?.driver)");
    expect(index).toContain("cloudHome && isCloudHiddenEngine(hiddenDriver) ? cloudHomeCopy.engineNotOnCloud");
  });
  it("takes an Antigravity sign-in target at admission (it is offered on a home again) and still refuses an engine that stays hidden", async () => {
    const { checkEngineLoginTarget } = await import("./engine-login-target.ts");
    expect(checkEngineLoginTarget({ engine: "antigravityAgent", action: "login", bot: "atlas" }).ok).toBe(true);
    expect(checkEngineLoginTarget({ engine: "piAgent", action: "login", bot: "atlas" })).toEqual({ ok: false, fault: "unknown" });
    expect(isCloudHiddenEngine("antigravityAgent")).toBe(false);
  });
});

describe("the line the picker shows", () => {
  it("is plain and short", () => {
    expect(cloudHomeCopy.engineNotOnCloud).toBe("More engines are coming to Cloud soon. They work in the desktop app today.");
  });
  it("keeps the Pi and Hermes refusals as backstops", () => {
    expect(cloudHomeCopy.piOnHome).toBeTruthy();
    expect(cloudHomeCopy.hermesOnHome).toBeTruthy();
  });
});

describe("Cline and Copilot run only on the person's computer", () => {
  const LOCAL_ONLY = Object.keys(CLOUD_LOCAL_ONLY_ENGINES);
  const product = { instances: { claude: { driver: "claudeAgent" }, codex: { driver: "codex" } } } as unknown as AppConfig;
  it("offers the registered desktop-only engines", () => {
    expect(sorted(LOCAL_ONLY)).toEqual(["clineAgent", "commandCodeAgent", "copilotAgent", "deepseekAgent", "devinAgent", "kiroAgent", "ompAgent"]);
    for (const engine of LOCAL_ONLY) {
      expect(CLOUD_ENGINES.map(driverKind)).not.toContain(engine);
      expect(CLOUD_RUNNABLE_ENGINES as readonly string[]).not.toContain(engine);
      expect(CLOUD_HIDDEN_ENGINES as readonly string[]).not.toContain(engine);
    }
  });
  it.each([
    ["commandCodeAgent", "Command Code"],
    ["ompAgent", "OMP"],
    ["kiroAgent", "Kiro"],
  ])("offers %s on desktop and withholds it from Cloud", (engine, name) => {
    expect(drivers(instanceConfigs({} as AppConfig, {}))).toContain(engine);
    expect(drivers(instanceConfigs(product, {}))).toContain(engine);
    expect(drivers(instanceConfigs({} as AppConfig, { MURAGE_CLOUD_ROLE: "home" }))).not.toContain(engine);
    expect(cloudEngineChoiceRefusal(true, engine, true)).toBe(cloudHomeCopy.engineNotOnCloud);
    expect(cloudLocalOnlyEngineNames([engine])).toEqual([name]);
  });
  it("offers Devin on desktop and holds it off Cloud", () => {
    expect(drivers(instanceConfigs({} as AppConfig, {}))).toContain("devinAgent");
    expect(drivers(instanceConfigs(product, {}))).toContain("devinAgent");
    expect(drivers(instanceConfigs({} as AppConfig, { MURAGE_CLOUD_ROLE: "home" }))).not.toContain("devinAgent");
    expect(cloudEngineChoiceRefusal(true, "devinAgent", true)).toBe(cloudHomeCopy.engineNotOnCloud);
  });
  it("a home never puts them in its engine list, so no turn can start on either", () => {
    expect(drivers(allInstanceConfigs(product))).toEqual(expect.arrayContaining(LOCAL_ONLY));
    for (const config of [product, {} as AppConfig, { instances: { ...fleet, cline: { driver: "clineAgent" }, githubCopilot: { driver: "copilotAgent" } } } as unknown as AppConfig]) {
      const offered = drivers(instanceConfigs(config, { MURAGE_CLOUD_ROLE: "home" }));
      for (const engine of LOCAL_ONLY) expect(offered).not.toContain(engine);
      expect(offered).toContain("claudeAgent");
    }
  });
  it("a home refuses a new bot on, or a switch to, either one", () => {
    for (const engine of LOCAL_ONLY) {
      expect(isCloudHiddenEngine(engine)).toBe(true);
      expect(cloudEngineChoiceRefusal(true, engine, true)).toBe(cloudHomeCopy.engineNotOnCloud);
    }
  });
  it("the desktop is unchanged: both stay offered and are never refused", () => {
    expect(instanceConfigs(product, {})).toEqual(allInstanceConfigs(product));
    expect(drivers(instanceConfigs(product, {}))).toEqual(expect.arrayContaining(LOCAL_ONLY));
    for (const engine of LOCAL_ONLY) expect(cloudEngineChoiceRefusal(false, engine, true)).toBeUndefined();
  });
  it("names each once, in fleet order, for the picker's line", () => {
    expect(cloudLocalOnlyEngineNames(["claudeAgent", "copilotAgent", undefined, "clineAgent", "copilotAgent"])).toEqual(["GitHub Copilot", "Cline"]);
    expect(cloudLocalOnlyEngineNames(drivers(allInstanceConfigs(product)))).toEqual(expect.arrayContaining(["Cline", "GitHub Copilot"]));
    expect(cloudLocalOnlyEngineNames(["claudeAgent", "toString", "hasOwnProperty"])).toEqual([]);
  });
  it("the home sends the names with its engine list, and leaves out ones the person hid", () => {
    const index = read("../index.ts");
    expect(index).toContain("const localOnlyEngines = cloudHome ? cloudLocalOnlyEngineNames(Object.values(allInstanceConfigs(cfg)).filter(entry => entry.hidden !== true).map(entry => entry.driver)) : [];");
    expect(index).toContain("...(localOnlyEngines.length ? { localOnlyEngines } : {})");
  });
});

describe("Antigravity is offered only to a desktop that can sign it in (capability flag, fail closed)", () => {
  const withFlag = parseClientCapabilities("antigravity-signin");
  it("is runnable on a home but withheld from a client with no flag, a wrong flag or a version string", () => {
    expect(CLOUD_RUNNABLE_ENGINES).toContain("antigravityAgent");
    for (const header of [undefined, "", "other-flag", "1.0.4", "antigravity-signin-not"]) {
      const caps = parseClientCapabilities(header);
      expect(isCloudEngineWithheldFromClient(true, "antigravityAgent", caps), String(header)).toBe(true);
      expect(cloudEngineClientRefusal(true, "antigravityAgent", caps)).toBe("Update Murage to use Antigravity on Cloud");
    }
    expect(isCloudEngineWithheldFromClient(true, "antigravityAgent", undefined)).toBe(true);
  });
  it("is offered with the flag, and the flag never changes other engines or the desktop", () => {
    expect(isCloudEngineWithheldFromClient(true, "antigravityAgent", withFlag)).toBe(false);
    expect(cloudEngineClientRefusal(true, "antigravityAgent", withFlag)).toBeUndefined();
    expect(cloudEngineClientRefusal(true, "claudeAgent", parseClientCapabilities(undefined))).toBeUndefined();
    expect(cloudEngineClientRefusal(false, "antigravityAgent", parseClientCapabilities(undefined))).toBeUndefined();
  });
  it("reads a comma list, ignores junk and is bounded", () => {
    expect([...parseClientCapabilities(" Antigravity-Signin , x y,,a".concat(",b".repeat(200)))].includes("antigravity-signin")).toBe(true);
    expect(parseClientCapabilities("a,".repeat(500)).size).toBeLessThanOrEqual(32);
  });
  it("is wired into the engine list answer and the bot model check", () => {
    const index = read("../index.ts");
    expect(index).toContain("isCloudEngineWithheldFromClient(true, allInstanceConfigs(cfg)[item.instanceId]?.driver, currentClientCapabilities())");
    expect(index).toContain("cloudEngineClientRefusal(cloudHome, allInstanceConfigs(cfg)[selection.instanceId]?.driver, currentClientCapabilities())");
    expect(index).toContain("withClientCapabilities(req.headers");
  });
});

// Preserve the withheld-era regression cases while asserting the new, complete sign-in path.
describe("Antigravity is offered on a Cloud home with its sign-in relay", () => {
  it("offers the installed engine on a home and leaves the desktop list unchanged", () => {
    expect(drivers(instanceConfigs(cfg, { MURAGE_CLOUD_ROLE: "home" }))).toContain("antigravityAgent");
    expect(drivers(instanceConfigs({} as AppConfig, { MURAGE_CLOUD_ROLE: "home" }))).toContain("antigravityAgent");
    expect(drivers(instanceConfigs(cfg, {}))).toContain("antigravityAgent");
    expect(isCloudHiddenEngine("antigravityAgent")).toBe(false);
  });
  it("allows an Antigravity pick and keeps refusing engines the home cannot run", () => {
    expect(cloudEngineChoiceRefusal(true, "antigravityAgent", true)).toBeUndefined();
    expect(cloudEngineChoiceRefusal(false, "antigravityAgent", true)).toBeUndefined();
    expect(cloudEngineChoiceRefusal(true, "antigravityAgent", false)).toBeUndefined();
    expect(cloudEngineChoiceRefusal(true, "piAgent", true)).toBe(cloudHomeCopy.engineNotOnCloud);
    expect(cloudHiddenEngineLine("piAgent")).toBe(cloudHomeCopy.engineNotOnCloud);
  });
  it("keeps a structured sign-in card on both dispatch paths and plain copy", () => {
    const index=read("../index.ts");
    // four sites: the direct dispatch catch, which tests it twice (a limit switch to an engine without its sign-in keeps the sign-in card,
    // and guardError shows it), and the room dispatch catch, twice too (a member whose reply could not start is prepared once more): once
    // to skip the start-failure code and once for the sign-in card
    expect(index.match(/instanceof SignInRequiredError/g)).toHaveLength(4);
    expect(cloudHomeCopy.antigravitySigninNeeded).not.toMatch(/[\u2013\u2014]|\b(safe|unsafe|safety|free|will fail)\b/i);
  });
});
