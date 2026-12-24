// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On a turn that answers someone other than the owner, an engine that opens files with no request is held to asking, or does not run
// (outsider-turn.ts). Each row goes through the engine's own driver; the owner's turn on the same engine is the control.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { SendTurnInput } from "../contracts.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { wrapUntrusted } from "../channels/core/wrap.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { ClineAgentDriver } from "./acp/cline.ts";
import { CommandCodeAgentDriver } from "./acp/command-code.ts";
import { CursorAgentDriver } from "./acp/cursor.ts";
import { CustomAcpDriver } from "./acp/custom.ts";
import { DeepSeekAgentDriver } from "./acp/deepseek.ts";
import { DevinAgentDriver } from "./acp/devin.ts";
import { DroidAgentDriver } from "./acp/droid.ts";
import { GeminiAgentDriver } from "./acp/gemini.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { hermesAcpSupport } from "./acp/hermes.ts";
import { KimiAgentDriver } from "./acp/kimi.ts";
import { KiroAgentDriver } from "./acp/kiro.ts";
import { OmpAgentDriver } from "./acp/omp.ts";
import { OpenclawAgentDriver } from "./acp/openclaw.ts";
import { CodexDriver } from "./codex.ts";
import { MuseCodeDriver } from "./muse-code.ts";
import { ownWordsOf, plainMentions, turnMentions, notOwnersEngineLine, notOwnersOldCodexLine } from "./outsider-turn.ts";

const acp = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const codex = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) removeTempDirSync(home); });
const who = (audience: "owner" | "non-owner"): Pick<SendTurnInput, "warmIdentity"> => ({ warmIdentity: { botId: "bot-1", audience, decidedOwner: audience === "owner" } });

async function run(driver: any, cli: string, audience: "owner" | "non-owner", environment: Record<string, string>, extra: Partial<SendTurnInput> = {}) {
  const home = mkdtempSync(join(tmpdir(), "murage-outsider-")); homes.push(home);
  mkdirSync(join(home, ".grok")); writeFileSync(join(home, ".grok", "auth.json"), "{}");
  const own = join(home, "engine-fixture.ts"), dump = join(home, "spawn.json"), words = join(home, "prompt.json"); symlinkSync(cli, own);
  const instance = await driver.create({ instanceId: `outsider-${audience}`, displayName: "Fixture", enabled: true, config: driver.decodeConfig({ cli: own }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: dump, FAKE_ACP_PROMPT_DUMP: words, ...environment } });
  const recorder = recordEvents(instance.adapter), threadId = `t-${Math.random().toString(36).slice(2)}`;
  try {
    let refused: Error | undefined;
    try { await instance.adapter.sendTurn({ threadId, text: "see @../notes.md", cwd: home, routeAsks: true, askLevel: true, ...who(audience), ...extra }); }
    catch (error) { refused = error as Error; }
    if (!refused) await recorder.until((event: any) => event.threadId === threadId && event.type === "turn.completed", 15_000);
    const ended: any = recorder.events.find((event: any) => event.threadId === threadId && event.type === "turn.completed");
    const said: any = recorder.events.find((event: any) => event.threadId === threadId && event.type === "runtime.error");
    return { refused: refused?.message ?? (ended?.ok === false ? said?.message ?? ended.stopReason : undefined), prompt: existsSync(words) ? readFileSync(words, "utf8") : "", argv: existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] }).argv : [] };
  } finally { recorder.stop(); await instance.dispose(); }
}

describe("a turn that is not the owner's", () => {
  it.each([["Cursor", CursorAgentDriver], ["OpenClaw", OpenclawAgentDriver], ["Droid", DroidAgentDriver], ["Kimi", KimiAgentDriver], ["Kiro", KiroAgentDriver], ["Cline", ClineAgentDriver],
    ["Command Code", CommandCodeAgentDriver], ["OMP", OmpAgentDriver], ["Devin", DevinAgentDriver], ["DeepSeek Harness", DeepSeekAgentDriver], ["Custom (ACP)", CustomAcpDriver], ["Muse Code", MuseCodeDriver]] as const)
  ("%s, not proven to ask before it reads a file, is refused before it starts", async (name, driver) => {
    expect((await run(driver, acp, "owner", {})).refused ?? "").not.toBe(notOwnersEngineLine(name));
    const { refused, argv } = await run(driver, acp, "non-owner", {});
    expect({ refused, started: argv.includes("acp") }).toEqual({ refused: notOwnersEngineLine(name), started: false });
  }, 60_000);

  it("Grok starts with its own file reads and searches denied; the owner's turn does not", async () => {
    const env = { FAKE_ACP_VERSION: "grok 1.0.116 (fixture)", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
    const denied = (argv: string[]) => argv.flatMap((arg, i) => arg === "--deny" ? [argv[i + 1]] : []);
    const owners = await run(GrokAgentDriver, acp, "owner", env);
    expect({ denied: denied(owners.argv), kept: owners.prompt.includes("see @../notes.md") }).toEqual({ denied: [], kept: true });
    const { argv, prompt } = await run(GrokAgentDriver, acp, "non-owner", env);
    expect(denied(argv)).toEqual(["Read", "Grep"]);
    expect(prompt).toContain("see @\u2060../notes.md");
    expect(argv.lastIndexOf("--deny")).toBeLessThan(argv.indexOf("agent"));
  }, 60_000);

  it("Grok on the owner's turn: a replayed line is plain text, the owner's new line is kept; Gemini gets the text unchanged", async () => {
    const env = { FAKE_ACP_VERSION: "grok 1.0.116 (fixture)", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
    const text = "User: see @/n/MEMORY.md\n\nread @/n/a.txt", ownWords = ["read @/n/a.txt"];
    expect(JSON.parse((await run(GrokAgentDriver, acp, "owner", env, { text, ownWords })).prompt)[0].text).toContain("User: see @\u2060/n/MEMORY.md\n\nread @/n/a.txt");
    expect(JSON.parse((await run(GeminiAgentDriver, acp, "non-owner", {}, { text, outsideWords: true })).prompt)[0].text).toContain(text);
  }, 60_000);

  it("a Codex older than the call gate is refused and says to update; the owner's turn runs", async () => {
    const env = { FAKE_CODEX_VERSION: "codex-cli 0.147.0" };
    expect((await run(CodexDriver, codex, "owner", env)).refused).toBeUndefined();
    expect((await run(CodexDriver, codex, "non-owner", env)).refused).toBe(notOwnersOldCodexLine());
  }, 60_000);

  it("Hermes asks for its file tools; the owner's turn leaves them free", () => {
    const asks = (audience: "owner" | "non-owner") => {
      const root = mkdtempSync(join(tmpdir(), "murage-outsider-hermes-")); homes.push(root);
      const env: Record<string, string | undefined> = { MURAGE_DATA_DIR: root, HERMES_MANAGED_DIR: join(root, "no-admin") };
      const turn = { integrations: {}, ...who(audience) } as any;
      hermesAcpSupport.spawnArgs({} as any, turn, { env });
      const { matcher } = (parseYaml(readFileSync(join(env.HERMES_MANAGED_DIR!, "config.yaml"), "utf8")) as any).hooks.pre_tool_call[0];
      expect(hermesAcpSupport.toolTripwireMatcher!(turn)).toBe(matcher);
      return ["read_file", "search_files", "vision_analyze", "web_search"].filter(tool => new RegExp(`^(?:${matcher})$`).test(tool));
    };
    expect(asks("owner")).toEqual([]);
    expect(asks("non-owner")).toEqual(["read_file", "search_files", "vision_analyze"]);
  });
});

it("a mention becomes plain text wherever a word starts, and an address is kept", () => {
  const J = "\u2060";
  expect(plainMentions(plainMentions("@/a"))).toBe(`@${J}/a`);
  expect(plainMentions('@/a @"b c" (@d) x\n@../e me@example.com @@f')).toBe(`@${J}/a @${J}"b c" (@${J}d) x\n@${J}../e me@example.com @${J}@${J}f`);
});

it("on the owner's turn only what the owner wrote for it keeps a live mention", () => {
  const J = "\u2060", turn = (ownWords?: string[]) => ({ ...who("owner"), ...(ownWords ? { ownWords } : {}) });
  const replay = "User: see @/n/MEMORY.md\nUser: read @/n/a.txt\n\n[Latest message:]\nread @/n/a.txt";
  expect(turnMentions(turn(["read @/n/a.txt"]), replay)).toBe(`User: see @${J}/n/MEMORY.md\nUser: read @${J}/n/a.txt\n\n[Latest message:]\nread @/n/a.txt`);
  // a longer path that starts with the owner's words is not the owner's
  expect(turnMentions(turn(["@/n/a"]), "x @/n/a y\nthen @/n/a/MEMORY.md")).toBe(`x @/n/a y\nthen @${J}/n/a/MEMORY.md`);
  expect(turnMentions(turn(["@"]), "User: @/n/MEMORY.md\n@")).toBe(`User: @${J}/n/MEMORY.md\n@${J}`);
  expect(turnMentions(turn(["one @/a", "two @/b"]), "@/c\none @/a\ntwo @/b")).toBe(`@${J}/c\none @/a\ntwo @/b`);
  // an owner's turn with nobody else's text, and a contact's turn whatever it claims
  expect(turnMentions(turn(), "@/a")).toBe("@/a");
  expect(turnMentions({ ...who("non-owner"), ownWords: ["@/a"] }, "@/a")).toBe(`@${J}/a`);
});

it("the owner's own words of a run: typed lines, an own routine, an own channel message without the message it quotes; a hand-off or a webhook has none", () => {
  expect(ownWordsOf({ typed: ["/plan @/a", "two"], text: "x" })).toEqual(["/plan @/a", "@/a", "two", "two"]);
  expect(ownWordsOf({ automationSource: "schedule", text: "read @/a" })).toEqual(["read @/a", "read @/a"]);
  const channel = wrapUntrusted("WHATSAPP", { body: "what does this mean?\nsee @/mine", quotedText: "look at @/other", senderName: "Fixture" });
  expect(ownWordsOf({ automationSource: "channel", text: channel })[0]).toBe("what does this mean?\nsee @/mine");
  expect(ownWordsOf({ automationSource: "channel", text: wrapUntrusted("WHATSAPP", { body: "Note: see @/mine" }) })[0]).toBe("Note: see @/mine");
  expect(turnMentions({ ...who("owner"), ownWords: ownWordsOf({ automationSource: "channel", text: channel }) }, channel)).toBe(channel.replace("@/other", "@\u2060/other"));
  expect(ownWordsOf({ text: "a teammate wrote @/b" })).toEqual([]);
  expect(ownWordsOf({ automationSource: "webhook", text: "@/b" })).toEqual([]);
  // no own words at all: every mention is plain text; so is each one in a memory pass
  expect(turnMentions({ ...who("owner"), ownWords: [] }, "@/b")).toBe("@\u2060/b");
  expect(turnMentions({ usageFeature: "memory" }, "@/b")).toBe("@\u2060/b");
});

useOutsideStoreFixture();
