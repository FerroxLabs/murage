// Receiver shown on the phone consent sheet (A9, App Store 5.1.2(i)).
import { localPickerModel } from "./local-models.ts";

export const FLUX_PHONE_NAME = "Flux Router, then the AI company behind the model. One yes covers all such companies and bots on Flux, now and later.";
type Company = { id: string; name: string };
const co = (id: string, name: string): Company => ({ id, name });

/** Default recipients for single-vendor engines. */
const FIXED: Record<string, Company> = {
  claude: co("anthropic", "Anthropic"),
  claudeAgent: co("anthropic", "Anthropic"),
  codex: co("openai", "OpenAI"),
  geminiAgent: co("google", "Google"),
  antigravityAgent: co("google", "Google"),
  grokAgent: co("xai", "xAI"),
  deepseekAgent: co("deepseek", "DeepSeek"),
  kimiAgent: co("moonshot", "Moonshot AI"),
  qwenAgent: co("alibaba", "Alibaba Cloud"),
  cursorAgent: co("cursor", "Cursor"),
  droidAgent: co("factory", "Factory"),
  // Muse Code runs on Meta's own service (META_API_KEY, Meta's models only)
  museCode: co("meta", "Meta"),
  // Copilot CLI runs on the owner's own GitHub sign-in and plan: GitHub receives the data whatever model it picks.
  copilotAgent: co("github", "GitHub"),
  // Command Code sends every turn to its own service (api.commandcode.ai), billed to the `cmd login` account.
  commandCodeAgent: co("commandcode", "Command Code"),
  // Kiro is AWS's: it signs in with AWS Builder ID or IAM Identity Center, and Kiro's service receives the data.
  kiroAgent: co("aws", "Amazon Web Services"),
  // Devin is Cognition's (cognition.ai ACP metadata, WINDSURF_API_KEY): Devin's service receives the data.
  devinAgent: co("cognition", "Cognition"),
  // OMP is not here: it sends to the providers the person configured in it (omp.ts), so it is a router.
};

/** Model id prefix -> the model's maker. */
const MAKERS: ReadonlyArray<readonly [string[], Company]> = [
  [["claude"], co("anthropic", "Anthropic")],
  [["gpt-", "o1", "o3", "o4", "chatgpt"], co("openai", "OpenAI")],
  [["gemini"], co("google", "Google")],
  [["grok"], co("xai", "xAI")],
  [["kimi", "moonshot"], co("moonshot", "Moonshot AI")],
  [["qwen"], co("alibaba", "Alibaba Cloud")],
  [["deepseek"], co("deepseek", "DeepSeek")],
  [["glm", "zai"], co("zhipu", "Zhipu AI")],
  [["mistral", "codestral"], co("mistral", "Mistral AI")],
  [["llama"], co("meta", "Meta")],
];

function makerOfModel(model: string | undefined): Company | null {
  const id = (model ?? "").trim().toLowerCase();
  const bare = id.slice(id.lastIndexOf("/") + 1);
  if (bare.length === 0) return null;
  for (const [prefixes, company] of MAKERS) if (prefixes.some((p) => bare.startsWith(p))) return { ...company };
  return null;
}

// Native catalogs also use host/model and Hermes uses host:model. Only the leading provider counts.
function localModelId(kind: string, id: string): boolean {
  if (localPickerModel(id) || localPickerModel(id.replace("/", "::"))) return true;
  if (kind === "hermesAgent" && localPickerModel(id.replace(":", "::"))) return true;
  if (kind === "droidAgent" || kind === "hermesAgent") return id.startsWith("custom:");
  if (kind === "codex") return id.includes("::") && !id.startsWith("openai::") && !id.startsWith("flux::flux-");
  if (kind === "deepseekAgent") {
    // The picker carries provider/model, the ACP session a JSON pair.
    const provider = id.match(/^\[\s*"([^"]+)"\s*,/)?.[1] ?? id.split("/", 2)[0];
    return (id.startsWith("[") || id.includes("/")) && provider !== "deepseek-official";
  }
  return false;
}

/** Capture the native selection before session.started can replace it with a bare model. */
export function phoneLocalPick(kind: string, model: string | undefined, models: {
  default: string; options: readonly { id: string; custom?: boolean }[];
}): boolean {
  const selected = model || models.default;
  const id = selected.trim();
  if (localModelId(kind, id) || (kind === "fuigoAgent" && id.startsWith("murage-local-"))) return true;
  // Other drivers also mark ordinary hosted rows custom for the picker.
  return ["droidAgent", "claudeAgent", "grokAgent", "kimiAgent", "opencodeGo"].includes(kind)
    && models.options.some(row => row.id === selected && row.custom === true);
}

/** Drivers can report a bare model or alias after dispatch. Only the current turn knows it was a local pick. */
export function aiProviderName(
  driverKind: string,
  opts?: { model?: string; endpointHost?: string; localPick?: boolean; nativeProvider?: "flux" | "unknown" },
): Company {
  if (opts?.localPick || opts?.endpointHost?.trim() || localModelId(driverKind, opts?.model?.trim() ?? "")) {
    return co("unknown", "a local or added model");
  }
  if (driverKind === "fuigoAgent" && opts?.nativeProvider) {
    return opts.nativeProvider === "flux" ? co("flux", FLUX_PHONE_NAME) : co("unknown", "another AI service");
  }
  if (Object.hasOwn(FIXED, driverKind)) return { ...FIXED[driverKind] };
  return makerOfModel(opts?.model) ?? co("unknown", "another AI service");
}
