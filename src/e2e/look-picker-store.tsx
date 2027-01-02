// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The store of the page look-picker.human.spec.ts drives: one bot and the accounts a person could have. ?bot=claude|flux|codex|
// local|gone|server, ?accounts=12|noflux|one, ?busy=1, ?used=1.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

const query = new URLSearchParams(location.search);
const option = (id: string, label = id, over: object = {}) => ({ id, label, ...over });
const flux = (prefix = "") => [["flux-auto", "Flux Auto"], ["flux-fast", "Flux Fast"], ["flux-standard", "Flux Standard"], ["flux-reasoning", "Flux Reasoning"], ["flux-pinned-claude-opus-5-5", "Claude Opus 5.5"], ["flux-pinned-claude-sonnet-5-5", "Claude Sonnet 5.5"], ["flux-pinned-gpt-6-1-sol", "GPT-6.1 Sol"], ["flux-pinned-gemini-4-neon", "Gemini 4 Neon"], ["flux-pinned-grok-4-7", "Grok 4.7"], ["flux-pinned-kimi-k3", "Kimi K3"]].map(([id, label]) => option(prefix + id, label));
const twoPlans = query.get("accounts") === "plans";
const noFlux = twoPlans || query.get("accounts") === "noflux";
const engine = (instanceId: string, driverKind: string, displayName: string, options: object[], snapshot: object = {}, over: object = {}) => ({
  instanceId, driverKind, displayName, enabled: true, cli: "fixture", capabilities: { effortLevels: ["low", "high"], images: true }, snapshot: { state: "available", authenticated: true, ...snapshot }, models: { default: "", options }, ...over,
});
const engines = [
  ...(noFlux ? [] : [engine("fuigo", "fuigoAgent", "Fuigo", flux())]),
  engine("claude", "claudeAgent", "Claude", [option("claude-opus-5-5", "Claude Opus 5.5"), option("claude-sonnet-5-5", "Claude Sonnet 5.5"), option("claude-haiku-4-5", "Claude Haiku 4.5"), option("claude-opus-5", "Claude Opus 5"), option("claude-sonnet-5", "Claude Sonnet 5"), ...(noFlux ? [] : flux())], { billing: "subscription" }, { capabilities: { effortLevels: ["low", "high"], images: true, browserMcp: true } }),
  engine("codex", "codex", "Codex", [option("gpt-6.1-sol", "GPT-6.1 Sol"), option("gpt-6.1-sol-mini", "GPT-6.1 Sol Mini"), ...(noFlux ? [] : flux("flux::"))], { billing: "subscription" }),
  engine("grok", "grokAgent", "Grok", [option("grok-4.7", "Grok 4.7")], { authenticated: false }),
  engine("pi", "piAgent", "Pi", [option("ollama::qwen3", "Qwen3 14B · Ollama", { localServer: "Ollama", localPlace: "here", custom: true, contextWindow: 65536, localTools: "pass" }), option("ollama::pebble", "Pebble · Ollama", { localServer: "Ollama", localPlace: "here", custom: true, localTools: "failed" }),
    ...(query.get("bot") === "ollama" ? [option("ollama::meadow", "Meadow 8B · Ollama", { localServer: "Ollama", custom: true })] : []),
    ...(query.get("bot") === "server" ? [option("llamacpp::house-model", "house-model · 127.0.0.1:8080", { localServer: "127.0.0.1:8080", custom: true }), option("srv_abcdefgh::house-model", "house-model · Workshop", { localServer: "Workshop", custom: true })] : [])]),
  engine("kimi", "kimiAgent", "Kimi", [], { state: "unavailable", reason: "Kimi did not start." }, { cliCandidates: ["/opt/bin/kimi"] }),
  engine("droid", "droidAgent", "Droid", [], { state: "unavailable" }, { cli: undefined }),
  ...(query.get("accounts") === "12" ? ["Claude work", "Claude studio", "Claude lab"].map((name, index) => engine(`claude-${index}`, "claudeAgent", name, [option("claude-opus-5-5", "Claude Opus 5.5")], { billing: "metered" })) : []),
].filter((row) => query.get("accounts") !== "one" || row.instanceId === "claude");
const ownModel = (id: string, label: string, connectionId: string, preset: string) => ({ id, label, connectionId, preset, enabled: true, chatEligible: true, capabilities: { chat: true, tools: true }, outputModalities: ["text"] });
const connection = (id: string, preset: string, label: string, models: string[][]) => ({ id, preset, label, enabled: true, configured: true, revision: "1", protocol: preset === "anthropic" ? "anthropic" : "openai", state: "catalog-ready", catalog: { connectionId: id, stale: false, fetchedAt: 1, assurance: "catalog-only", models: models.map(([model, name]) => ownModel(model!, name!, id, preset)) } });
const connections = query.get("accounts") === "one" ? [] : [connection("key-1", "anthropic", "Anthropic", [["claude-opus-5-5", "Claude Opus 5.5"], ["claude-sonnet-5-5", "Claude Sonnet 5.5"]]), ...(query.get("accounts") === "12" ? [connection("key-2", "openrouter", "OpenRouter", [["moonshotai/kimi-k3", "Kimi K3"]]), connection("key-3", "openai", "OpenAI", [["gpt-6.1-sol", "GPT-6.1 Sol"]])] : [])];
if (twoPlans) connections.push({ ...connection("work", "chatgpt", "ChatGPT plan", [["gpt-6.1-sol", "GPT-6.1 Sol"]]), protocol: "responses" });
if (query.get("accounts") === "keys") connections.push(connection("key-2", "anthropic", "Studio", [["claude-opus-5-5", "Claude Opus 5.5"]]));
const DAY = 86_400_000, now = Date.now(), used = query.has("used");
const plan = (instanceId: string, percent: number, limitReached: boolean) => ({ id: instanceId, engine: instanceId, instanceId, bot: null, status: "current", checkedAt: now - 60_000, freshUntil: now + DAY, refreshing: false, windows: [{ label: "plan", usedPercent: percent, resetsAt: now + 3 * DAY, windowSeconds: 604_800, limitReached }] });

const SELECTIONS: Record<string, object> = {
  claude: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" }, flux: { instanceId: "fuigo", model: "flux-auto" },
  server: { instanceId: "pi", model: "llamacpp::house-model" },
  ollama: { instanceId: "pi", model: "ollama::meadow" },
  codex: { instanceId: "codex", model: "gpt-6.1-sol" }, local: { instanceId: "pi", model: "ollama::qwen3" }, gone: { instanceId: "claude", model: "claude-retired-1" },
};
const actions: { type: string }[] = [];
Object.assign(window, { actions });
interface Fixture { bot: Record<string, unknown> & { modelSelection: object }; state: object; dispatch: (action: { type: string; selection?: object; effort?: string; saved?: () => void }) => void; refreshInstances: () => Promise<void> }
const Context = createContext<Fixture | null>(null);
export const useStore = () => useContext(Context)!;
export const useStoreIfAny = () => useContext(Context);
export async function api(path: string) {
  if (path === "/api/plan-usage") return { accounts: [plan("claude", used ? 100 : 58, used), plan("codex", 12, false)], serverNow: now, omitted: 0, nextCursor: null, cloud: false };
  if (path === "/api/flux-credit") return { fingerprint: "fp", credit: { usd: 12.4, checkedAt: now - 60_000 } };
  if (path === "/api/provider-connections") return { connections };
  return {};
}
export function FixtureProvider({ children }: { children: ReactNode }) {
  const [bot, setBot] = useState<Fixture["bot"]>({ id: "bot", threadId: "task", name: "Sable", busy: query.has("busy"), messages: [], tasks: [], modelSelection: SELECTIONS[query.get("bot") ?? "claude"]! });
  const value = useMemo<Fixture>(() => ({
    bot, state: { bots: [bot], instances: engines, config: { spend: { keyFingerprint: query.has("credit") ? "fp" : null } }, engineNote: "", localOnlyEngines: [] }, refreshInstances: async () => {},
    dispatch: (action) => { actions.push(action); if (action.type === "setModel") { setBot((current) => ({ ...current, modelSelection: action.selection! })); action.saved?.(); }
      if (action.type === "setEffort") setBot((current) => ({ ...current, modelSelection: { ...current.modelSelection, effort: action.effort } })); },
  }), [bot]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
