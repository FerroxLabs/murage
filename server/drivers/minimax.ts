import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
// MiniMax API driver. The wire protocol is OpenAI chat completions; this file
// keeps only MiniMax's credentials, catalog, and request differences.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";

const DRIVER_KIND = "minimax";
const API_KEY_ENV = "MINIMAX_API_KEY";
const DEFAULT_URL = "https://api.minimax.io/v1";
const CN_URL = "https://api.minimaxi.com/v1";
const MODELS: ModelCatalog = {
  default: "MiniMax-M3",
  options: [
    // https://platform.minimax.io/docs/api-reference/text-openai-api
    { id: "MiniMax-M4", label: "MiniMax M4", contextWindow: 1_000_000 },
    { id: "MiniMax-M4-Highspeed", label: "MiniMax M4 Highspeed", contextWindow: 1_000_000 },
    { id: "MiniMax-M3.1-Flash", label: "MiniMax M3.1 Flash", contextWindow: 1_000_000 },
    { id: "MiniMax-M3", label: "MiniMax M3", contextWindow: 1_000_000 },
    { id: "MiniMax-M2.7", label: "MiniMax M2.7", contextWindow: 204_800 },
    { id: "MiniMax-M2.7-highspeed", label: "MiniMax M2.7 Highspeed", contextWindow: 204_800 },
  ],
};

// M4 and M4 Highspeed cost more than the shipped default (M3). An mmx-cli default naming them
// is not followed: it would raise the price of bots that never chose them in Murage (MAIN r685,
// no default with an increased owner price). Owners still pick them in the model picker.
const PRICIER_THAN_DEFAULT = new Set(["MiniMax-M4", "MiniMax-M4-Highspeed"]);
// MiniMax bills that pair at higher US partner rates on this address, and the picker prices a
// row by model id at the global rate. Until a row can carry its endpoint's rate, an instance
// whose effective address is the US one does not offer them (MAIN hb r693).
const US_HOST = "api-us.minimax.io";

function isUsAddress(url: string): boolean {
  try {
    return new URL(url).hostname === US_HOST;
  } catch {
    return false;
  }
}

export interface MinimaxConfig {
  url: string;
}

interface LocalMiniMaxConfig {
  apiKey: string;
  url: string;
  defaultModel: string;
}

const localConfigSchema = z.object({
  api_key: z.string().optional(),
  region: z.enum(["global", "cn"]).optional(),
  base_url: z.string().optional(),
  default_text_model: z.string().optional(),
});
const driverConfigSchema = z.object({ url: z.string().optional() });

function normalizedApiUrl(value: string): string {
  const root = value.trim().replace(/\/+$/, "");
  return root.endsWith("/v1") ? root : `${root}/v1`;
}

export function loadLocalMiniMaxConfig(home = homedir()): LocalMiniMaxConfig {
  try {
    const raw = localConfigSchema.parse(registerBusyloopPayloadSite("read", JSON.parse(readFileSync(join(home, ".mmx", "config.json"), "utf8"))));
    const configuredUrl = raw.base_url?.trim()
      ? raw.base_url
      : raw.region === "cn" ? CN_URL : DEFAULT_URL;
    return {
      apiKey: raw.api_key?.trim() ?? "",
      url: normalizedApiUrl(configuredUrl),
      defaultModel: raw.default_text_model?.trim() ?? "",
    };
  } catch {
    return { apiKey: "", url: DEFAULT_URL, defaultModel: "" };
  }
}

export function decodeMinimaxConfig(raw: unknown): MinimaxConfig {
  const parsed = driverConfigSchema.safeParse(raw ?? {});
  const config = parsed.success ? parsed.data : {};
  return {
    url: normalizedApiUrl(config.url?.trim() || process.env.MINIMAX_BASE_URL?.trim() || DEFAULT_URL),
  };
}

export const MinimaxDriver: ProviderDriver<MinimaxConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "MiniMax (API)", supportsMultipleInstances: true, access: "custom" },
  models: MODELS,
  install: {
    docsUrl: "https://platform.minimax.io/docs/token-plan/minimax-cli",
    command: {
      darwin: "npm install -g mmx-cli",
      linux: "npm install -g mmx-cli",
      win32: "npm install -g mmx-cli",
    },
    signInCommand: "mmx auth login --api-key YOUR_MINIMAX_API_KEY",
    needsNode: true,
    nodeMinimum: "18",
  },
  decodeConfig: decodeMinimaxConfig,
  defaultConfig: () => decodeMinimaxConfig({}),

  async create(input) {
    const local = loadLocalMiniMaxConfig();
    const apiKey =
      input.environment[API_KEY_ENV]?.trim() ||
      process.env[API_KEY_ENV]?.trim() ||
      local.apiKey;
    const apiUrl = input.config.url === DEFAULT_URL && local.url !== DEFAULT_URL
      ? local.url
      : input.config.url;
    const offered = isUsAddress(apiUrl)
      ? { ...MODELS, options: MODELS.options.filter((model) => !PRICIER_THAN_DEFAULT.has(model.id)) }
      : MODELS;
    const models = local.defaultModel && !PRICIER_THAN_DEFAULT.has(local.defaultModel) && offered.options.some((model) => model.id === local.defaultModel)
      ? { ...offered, default: local.defaultModel }
      : offered;

    return createOpenAIChatRuntime({
      input,
      driverKind: DRIVER_KIND,
      apiKey,
      apiUrl,
      customEndpoint: ![DEFAULT_URL, CN_URL, `https://${US_HOST}/v1`].includes(apiUrl),
      models: () => models,
      requestBody: (model, messages, stream) => ({
        model,
        messages,
        stream,
        reasoning_split: true,
        stream_options: stream ? { include_usage: true } : undefined,
      }),
      httpErrorLabel: "MiniMax",
      missingKeyError: `no MiniMax key: set ${API_KEY_ENV} or run mmx auth login --api-key …`,
      unavailableReason: `no MiniMax API key: run mmx auth login --api-key … or set ${API_KEY_ENV}`,
      // No provider idle cut of its own (0.1.61): the thread's silence watch,
      // on the owner's setting, decides when a quiet turn stops.
      billing: "metered",
      includeUsageInCompleted: true,
      noBodyError: "MiniMax returned no response body",
      nativeLog: {
        source: "minimax.chat.completions",
        outgoingCount: (_turn, messageCount, model) => ({ model, messageCount }),
        incoming: ({ text, usage }) => ({ textLength: text.length, usage }),
      },
    });
  },
};
