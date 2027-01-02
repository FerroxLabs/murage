// Local models (0.1.52 LM1): the typed contract between the server that
// detects, stores and tests local model servers and the renderer (LM2) that
// shows them under Settings → Models → Local models and in the picker.
//
// Everything here is plain data plus pure functions, so the renderer can run
// the same address validation and preflight arithmetic the server enforces.
// The server stays the authority: every address is re-validated when it is
// read back from disk, before any engine config is written from it.

/** Which server software answers at an address. `openai` = some other
 *  OpenAI-compatible server Murage could not identify more precisely. */
export type LocalServerKind =
  | "ollama"
  | "lmstudio"
  | "llamacpp"
  | "vllm"
  | "sglang"
  | "omlx"
  | "exo"
  | "unsloth"
  | "openai";

export const LOCAL_SERVER_KINDS: readonly LocalServerKind[] = [
  "ollama",
  "lmstudio",
  "llamacpp",
  "vllm",
  "sglang",
  "omlx",
  "exo",
  "unsloth",
  "openai",
];

/** User-facing names. `openai` deliberately has no protocol jargon in it. */
export const LOCAL_SERVER_KIND_LABELS: Record<LocalServerKind, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
  vllm: "vLLM",
  sglang: "SGLang",
  omlx: "oMLX",
  exo: "EXO",
  unsloth: "Unsloth",
  openai: "Local server",
};

export function isLocalServerKind(value: unknown): value is LocalServerKind {
  return typeof value === "string" && (LOCAL_SERVER_KINDS as readonly string[]).includes(value);
}

/** "llama.cpp on fixture-server" — the name a picker row and a card use. */
export function localServerDisplayLabel(kind: LocalServerKind, name: string): string {
  const trimmed = name.trim();
  if (kind === "openai") return trimmed || LOCAL_SERVER_KIND_LABELS.openai;
  return trimmed ? `${LOCAL_SERVER_KIND_LABELS[kind]} on ${trimmed}` : LOCAL_SERVER_KIND_LABELS[kind];
}

/** Where Murage looks on its own. The empty state lists exactly these, so
 *  "nothing answered" always says where Murage looked (spec V1). */
export interface LocalDetectionTarget {
  kind: LocalServerKind;
  /** host:port only — rendered as-is. */
  address: string;
}

export const LOCAL_DETECTION_TARGETS: readonly LocalDetectionTarget[] = [
  { kind: "ollama", address: "127.0.0.1:11434" },
  { kind: "lmstudio", address: "127.0.0.1:1234" },
  { kind: "llamacpp", address: "127.0.0.1:8080" },
  { kind: "vllm", address: "127.0.0.1:8000" },
  { kind: "sglang", address: "127.0.0.1:30000" },
  { kind: "exo", address: "127.0.0.1:52415" },
  { kind: "unsloth", address: "127.0.0.1:8888" },
];

// ── address validation (spec A1) ──────────────────────────────────────────

/** loopback / RFC1918 / IPv6 ULA / tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48)
 *  may use plain http; every other address must be https.
 *
 *  Link-local (169.254.0.0/16, fe80::/10) is deliberately NOT local here: it is
 *  autoconfiguration space, and what answers there on a cloud instance is the
 *  metadata / credential service. The same goes for the metadata addresses that
 *  sit inside otherwise-legitimate ranges (100.100.100.200, fd00:ec2::/32) —
 *  see `classifyIpv4` / `classifyIpAddress`.
 *
 *  `local-name` is a hostname that looks like it belongs to this network — a
 *  single label (`gpubox`, a Tailscale MagicDNS short name), `*.ts.net`,
 *  `*.local`, `*.lan`, `*.internal` or `*.home.arpa`. The syntax alone proves
 *  nothing, so it is only a candidate: the server resolves it and allows plain
 *  http only when every address it resolves to is itself non-public, and
 *  resolves it again before every request it sends (server/local-address-guard.ts).
 *  Any other hostname is `public`. */
export type LocalAddressClass = "loopback" | "private" | "tailnet" | "local-name" | "public";

function ipv4Octets(hostname: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = match.slice(1).map(Number) as [number, number, number, number];
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function classifyIpv4(octets: readonly [number, number, number, number]): LocalAddressClass {
  const [a, b, c, d] = octets;
  if (a === 127) return "loopback";
  // 169.254.0.0/16 is IPv4 autoconfiguration space, and what actually answers
  // there on a cloud instance is the metadata / credential service, which
  // hands out cloud credentials to whatever asks: AWS IMDS (169.254.169.254),
  // the ECS/EKS task-role credential endpoints (169.254.170.2, 169.254.170.23),
  // AWS VPC DNS (.169.253) and time (.169.123), Tencent (169.254.0.23), and
  // the same .169.254 address on GCP, Azure, Oracle, DigitalOcean, Hetzner,
  // IBM and OpenStack. Nobody runs a model server on an autoconfiguration
  // address, so the whole range is `public` and plain http is refused — the
  // classification 0.1.54 gave it. Narrowing this to single addresses is what
  // let the credential endpoints through in 0.1.55.
  if (a === 169 && b === 254) return "public";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  // Alibaba Cloud's metadata service sits inside the CGNAT range Tailscale
  // hands out from, so the range keeps its plain http and this one documented
  // address is carved out of it.
  if (a === 100 && b === 100 && c === 100 && d === 200) return "public";
  if (a === 100 && b >= 64 && b <= 127) return "tailnet";
  return "public";
}

/** Eight 16-bit groups, or null when this is not an IPv6 literal. */
function ipv6Groups(value: string): number[] | null {
  let text = value;
  if (!text || text.includes("%")) return null;
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes its two hex groups.
  const lastColon = text.lastIndexOf(":");
  const dotted = text.slice(lastColon + 1);
  if (dotted.includes(".")) {
    const v4 = ipv4Octets(dotted);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (chunk: string): number[] | null => {
    if (!chunk) return [];
    const groups = chunk.split(":");
    return groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group)) ? groups.map((group) => parseInt(group, 16)) : null;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  const used = head.length + rest.length;
  if (halves.length === 1) return used === 8 ? head : null;
  if (used > 7) return null;
  return [...head, ...Array.from({ length: 8 - used }, () => 0), ...rest];
}

/** Class of one IP literal (v4, or v6 with or without brackets); `public`
 *  for anything that is not an IP literal. */
export function classifyIpAddress(address: string): LocalAddressClass {
  const text = address.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  const v4 = ipv4Octets(text);
  if (v4) return classifyIpv4(v4);
  if (!text.includes(":")) return "public";
  const groups = ipv6Groups(text);
  if (!groups) return "public";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return "loopback";
  // IPv4-mapped (::ffff:a.b.c.d): the embedded v4 address decides.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return classifyIpv4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if (g0 === 0xfd7a && g1 === 0x115c && g2 === 0xa1e0) return "tailnet";
  // AWS reserves fd00:ec2::/32 inside the ULA range for its metadata services:
  // IMDS over IPv6 answers at fd00:ec2::254 and the ECS task metadata/credential
  // endpoint at fd00:ec2::23. Carved out; the rest of fc00::/7 keeps plain http
  // because real machines do live on a ULA prefix.
  if (g0 === 0xfd00 && g1 === 0x0ec2) return "public";
  if ((g0 & 0xfe00) === 0xfc00) return "private"; // ULA fc00::/7
  // fe80::/10 is left `public`, as at 0.1.54. It is autoconfiguration space:
  // the IPv6 faces of the metadata services live there, and a link-local
  // address is not even reachable without a zone index (`%en0`), which
  // `ipv6Groups` refuses — so no reachable model server is lost by refusing it.
  return "public";
}

/** An IPv6 link-local literal (fe80::/10). Nothing can be sent to one without
 *  a zone index (`%en0`), which this module's parser refuses, so it is never a
 *  usable address — but getaddrinfo returns them freely for `.local` mDNS
 *  names alongside the LAN address that does work. The resolution check drops
 *  them rather than reading them as evidence either way
 *  (server/local-address-guard.ts). */
export function isIpv6LinkLocal(address: string): boolean {
  const text = address.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").split("%")[0] ?? "";
  if (!text.includes(":")) return false;
  const groups = ipv6Groups(text);
  return !!groups && (groups[0]! & 0xffc0) === 0xfe80;
}

const LOCAL_NAME_SUFFIXES = [".ts.net", ".local", ".lan", ".internal", ".home.arpa"] as const;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Names a cloud hands its own metadata service. They end in `.internal`, so
 *  the suffix rule would otherwise call them local and the resolution check
 *  would be the only thing standing between an API key and GCP's credential
 *  endpoint. They are never a model server, so they are refused by name too. */
const METADATA_HOSTNAMES: readonly string[] = ["metadata.google.internal", "metadata"];

export function classifyLocalHostname(hostname: string): LocalAddressClass {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost") return "loopback";
  if (METADATA_HOSTNAMES.includes(host)) return "public";
  if (host.includes(":") || ipv4Octets(host)) return classifyIpAddress(host);
  if (!host || host.length > 253) return "public";
  const labels = host.split(".");
  if (!labels.every((label) => HOST_LABEL.test(label))) return "public";
  // An all-numeric single label is not a name anyone gives a machine.
  if (labels.length === 1) return /^\d+$/.test(host) ? "public" : "local-name";
  return LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length) ? "local-name" : "public";
}

/** Whether plain http may even be attempted for this class. `local-name`
 *  still needs the server's resolution check before anything is sent. */
export function plainHttpCandidate(addressClass: LocalAddressClass): boolean {
  return addressClass !== "public";
}

export type LocalModelsErrorCode =
  | "invalid-address"
  | "https-required"
  | "unresolved-address"
  | "credentials-in-address"
  | "unsupported-scheme"
  | "invalid-name"
  | "invalid-key"
  | "invalid-kind"
  | "invalid-model"
  | "invalid-request"
  | "address-changed"
  | "duplicate-server"
  | "server-not-found"
  | "server-limit"
  | "not-ollama"
  | "cloud-model"
  | "busy"
  | "store-unavailable";

export const LOCAL_MODELS_ERROR_STATUS: Record<LocalModelsErrorCode, number> = {
  "invalid-address": 400,
  "https-required": 400,
  "unresolved-address": 400,
  "credentials-in-address": 400,
  "unsupported-scheme": 400,
  "invalid-name": 400,
  "invalid-key": 400,
  "invalid-kind": 400,
  "invalid-model": 400,
  "invalid-request": 400,
  "address-changed": 409,
  "duplicate-server": 409,
  "server-not-found": 404,
  "server-limit": 409,
  "not-ollama": 409,
  "cloud-model": 400,
  busy: 409,
  "store-unavailable": 503,
};

export interface NormalizedLocalAddress {
  ok: true;
  /** OpenAI-style base every engine writer uses, always ending in `/v1`. */
  apiBase: string;
  /** apiBase without `/v1`: native endpoints (`/props`, `/api/ps`, `/health`)
   *  and the Anthropic-style base Claude Code wants hang off this. */
  root: string;
  origin: string;
  addressClass: LocalAddressClass;
}

/**
 * Normalize what a user typed ("192.168.1.20:8080", "http://127.0.0.1:18080/v1",
 * "https://gpu.example.com/proxy") into one canonical `…/v1` base, or say why not.
 * A missing scheme means http, which is then held to the same address rule.
 */
export function normalizeLocalServerAddress(
  raw: unknown,
): NormalizedLocalAddress | { ok: false; code: LocalModelsErrorCode } {
  if (typeof raw !== "string") return { ok: false, code: "invalid-address" };
  const typed = raw.trim();
  if (!typed || typed.length > 2048 || /\s/.test(typed)) return { ok: false, code: "invalid-address" };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, code: "invalid-address" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, code: "unsupported-scheme" };
  if (url.username || url.password) return { ok: false, code: "credentials-in-address" };
  if (url.search || url.hash || !url.hostname) return { ok: false, code: "invalid-address" };
  const addressClass = classifyLocalHostname(url.hostname);
  if (url.protocol === "http:" && !plainHttpCandidate(addressClass)) return { ok: false, code: "https-required" };
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/v1$/i, "");
  if (path && !/^(\/[A-Za-z0-9._~-]+)+$/.test(path)) return { ok: false, code: "invalid-address" };
  if (path.split("/").some((part) => part === "." || part === "..")) return { ok: false, code: "invalid-address" };
  const root = `${url.origin}${path}`;
  return { ok: true, apiBase: `${root}/v1`, root, origin: url.origin, addressClass };
}

/** Whether two addresses name the same host, whatever the port and path: a saved key belongs to the host it was given for. */
export function sameLocalServerHost(a: string, b: string): boolean {
  const [one, two] = [a, b].map((raw) => { const address = normalizeLocalServerAddress(raw); return address.ok ? new URL(address.apiBase).hostname : null; });
  return one !== null && one === two;
}

export const LOCAL_SERVER_NAME_MAX = 60;
export const LOCAL_SERVER_KEY_MAX = 512;
export const LOCAL_SERVERS_MAX = 32;
/** Same shape `decodeInjectId` accepts for the model half of `host::model`. */
// `@` carries LM Studio's quant variant ("publisher/model@q4_k_m").
export const LOCAL_MODEL_ID = /^[\w][\w./:+@-]*$/;

export function isValidLocalServerName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= LOCAL_SERVER_NAME_MAX &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Printable ASCII, no whitespace: it lands in TOML/YAML/JSON configs and env. */
export function isValidLocalServerKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= LOCAL_SERVER_KEY_MAX && /^[\x21-\x7e]+$/.test(value);
}

export function isValidLocalModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && LOCAL_MODEL_ID.test(value);
}

/** Id of a user-added server. Prefixed so it can never collide with a built-in
 *  host id, and restricted so it is safe as a TOML key, YAML key and env name. */
export const USER_LOCAL_SERVER_ID = /^srv_[a-z0-9]{8,24}$/;

/** The built-in local host ids a picker id can start with (`omlx::model`).
 *  Mirrors server/drivers/local-inject.ts LOCAL_HOSTS — pinned there by test. */
export const BUILT_IN_LOCAL_HOST_IDS: readonly string[] = [
  "omlx",
  "llamacpp",
  "ollama",
  "local_ollama",
  "exo",
  "lmstudio",
  "unsloth",
  "unsloth_api",
  "vllm",
  "sglang",
];

/** `host::model` for a built-in host or a user-added server — and nothing
 *  else. A Codex `flux::flux-auto` or a custom `openrouter::x` is not local,
 *  so the picker must never call it a local server when it drops out. */
export function localPickerModel(id: string): { host: string; model: string } | null {
  const at = id.indexOf("::");
  if (at <= 0) return null;
  const host = id.slice(0, at);
  const model = id.slice(at + 2);
  if (!model) return null;
  if (!BUILT_IN_LOCAL_HOST_IDS.includes(host) && !USER_LOCAL_SERVER_ID.test(host)) return null;
  return { host, model };
}

/** A local catalogue entry alone proves discovery, not that the model answered a test. */
export function canRecommendModel(models: {
  default: string;
  options: readonly { id: string; localServer?: string; localTools?: "pass" | "partial" | "failed" }[];
}, id = models.default || models.options[0]?.id || ""): boolean {
  const row = models.options.find(option => option.id === id);
  return !!id && ((!row?.localServer && !localPickerModel(id)) || row?.localTools === "pass" || row?.localTools === "partial");
}

/**
 * llama-server names the model it loaded by the path it was handed. On Windows
 * that is `D:\Qwen\models\Qwen3.8-27B-UD-Q4_K_M.gguf`, which is not a usable
 * model id: the backslashes fail `LOCAL_MODEL_ID`, so `host::model` never
 * decodes and the server ends up listed with zero models — detected but
 * unusable. (Observed live on llama.cpp b1-192067b, 2026-09-11.)
 *
 * A single-model llama-server ignores the `model` field of a request: the same
 * build answered a request naming `totally-made-up` from the loaded model. The
 * file's own name therefore addresses exactly the same model and is safe in a
 * picker id, a TOML key and an engine argv. Returns undefined when nothing
 * usable is left, so the caller keeps the honest "no models" state rather than
 * inventing one.
 */
export function llamaCppModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const base = raw.trim().split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/\.gguf$/i, "")
    .replace(/[^\w./:+-]+/g, "-")
    .replace(/^[^\w]+/, "");
  return isValidLocalModelId(cleaned) && cleaned.length > 0 ? cleaned : undefined;
}

// ── context (spec T2/T3) ──────────────────────────────────────────────────

/** Below this, agent system prompts plus tool schemas do not fit. */
export const AGENT_MIN_CONTEXT_TOKENS = 32_768;
/** What the Ollama helper creates and what the docs recommend. */
export const AGENT_RECOMMENDED_CONTEXT_TOKENS = 65_536;
/** Warn when the prompt Murage sends takes more than this share of the window. */
export const CONTEXT_PREFLIGHT_RATIO = 0.7;

export type LocalContextSource =
  | "llamacpp-props"
  | "ollama-ps"
  | "ollama-show"
  | "ollama-cloud"
  | "lmstudio"
  | "models-endpoint"
  | "sglang-server-info"
  | "unknown";

export interface LocalContextReading {
  /** The context the server will actually give this model (loaded / configured). */
  contextWindow?: number;
  /** The model's own maximum, when the server reports it separately. */
  maxContextWindow?: number;
  source: LocalContextSource;
  /** The model is in memory right now. */
  loaded?: boolean;
  /** Ollama runs this model on ollama.com (M10 R2c): its window is its own
   *  trained length, never a local model's /api/ps window. */
  cloud?: true;
}

/**
 * M10 R1, the single Ollama cloud classifier. True for Ollama's own cloud tag
 * (`:cloud`, `:120b-cloud`; the same rule upstream uses) or when an `/api/show`
 * answer names a remote host or model (an untagged `ollama cp` alias). Pure.
 */
export function isOllamaCloudModel(model: string, show?: { remote_host?: unknown; remote_model?: unknown } | null): boolean {
  if (/:(?:[^:/]*-)?cloud$/i.test(model)) return true;
  const named = (value: unknown) => typeof value === "string" && value.length > 0;
  return Boolean(show && (named(show.remote_host) || named(show.remote_model)));
}

/**
 * Rough prompt size an engine puts in front of every local turn: its own
 * system prompt plus Murage's MCP tool schemas (agents, memory, computer,
 * connected apps). Conservative estimates, not measurements of a particular
 * install — the 41-tool probe alone measured 7,780 prompt tokens on llama.cpp,
 * and Claude Code sends every tool schema up front (often 25k–40k tokens).
 * A caller that knows the real size passes it to `contextPreflight` instead.
 */
export const ENGINE_PROMPT_TOKEN_ESTIMATE: Record<string, number> = {
  claudeAgent: 30_000,
  codex: 20_000,
  fuigoAgent: 16_000,
  piAgent: 12_000,
  opencodeGo: 16_000,
  qwenAgent: 16_000,
  hermesAgent: 16_000,
  droidAgent: 16_000,
  kimiAgent: 16_000,
  grokAgent: 16_000,
};
export const DEFAULT_PROMPT_TOKEN_ESTIMATE = 16_000;

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

export type LocalContextPreflightStatus = "ok" | "tight" | "too-small" | "unknown";

export interface LocalContextPreflight {
  status: LocalContextPreflightStatus;
  contextWindow?: number;
  promptTokens: number;
  /** promptTokens / contextWindow, when the window is known. */
  ratio?: number;
  minimum: number;
}

/**
 * "Will this fit?" before dispatch. `too-small`: the window is under the agent
 * minimum or the prompt alone would fill it. `tight`: the prompt takes more
 * than 70% of the window, leaving little room for the conversation.
 */
export function contextPreflight(input: { contextWindow?: number; promptTokens: number }): LocalContextPreflight {
  const promptTokens = Math.max(0, Math.round(input.promptTokens));
  const window = input.contextWindow;
  if (!window || !Number.isFinite(window) || window <= 0) {
    return { status: "unknown", promptTokens, minimum: AGENT_MIN_CONTEXT_TOKENS };
  }
  const ratio = promptTokens / window;
  const status: LocalContextPreflightStatus =
    window < AGENT_MIN_CONTEXT_TOKENS || ratio >= 1 ? "too-small" : ratio > CONTEXT_PREFLIGHT_RATIO ? "tight" : "ok";
  return { status, contextWindow: window, promptTokens, ratio, minimum: AGENT_MIN_CONTEXT_TOKENS };
}

// ── tool-calling test (spec T1) ───────────────────────────────────────────

/** The seven checks of the local-server probe. */
export const LOCAL_TOOL_CHECKS = [
  "chat.auto",
  "chat.required",
  "chat.stream",
  "chat.roundtrip",
  "chat.manyTools",
  "messages.toolUse",
  "responses.functionCall",
] as const;
export type LocalToolCheckName = (typeof LOCAL_TOOL_CHECKS)[number];

export type LocalToolCheckStatus = "pass" | "fail" | "skipped";

/** Why a check came out the way it did, as a code — never raw server text. */
export type LocalToolCheckDetail =
  | "ok"
  | "text-instead-of-tool"
  | "wrong-tool-call"
  | "bad-arguments"
  | "tools-rejected"
  | "context-exceeded"
  | "model-not-found"
  | "no-endpoint"
  | "http-error"
  | "network"
  | "timeout"
  | "redirect-refused"
  | "no-first-call";

export interface LocalToolCheck {
  name: LocalToolCheckName;
  status: LocalToolCheckStatus;
  detail: LocalToolCheckDetail;
  httpStatus?: number;
  ms?: number;
  /** `arguments` came back as a JSON object instead of a string (llama.cpp #20198). */
  argumentsType?: "string" | "object";
  /** usage.prompt_tokens, reported for the 41-tool check. */
  promptTokens?: number;
}

/** One plain-language outcome per test (spec T1). */
export type LocalToolTestOutcome =
  /** "Tools work — ready for agents" */
  | "tools-work"
  /** Tool calls work, but some of streaming / round trip / many tools failed. */
  | "tools-partial"
  /** "This model answers but can't use tools (came back as text)" */
  | "text-instead-of-tools"
  /** "Context too small for agents (loaded 4k; agents need 32k+)" */
  | "context-too-small"
  /** "Server rejects tools — enable them: <exact flag>" */
  | "server-rejects-tools"
  | "model-not-found"
  | "unreachable";

export interface LocalToolFix {
  kind: "server-flag" | "raise-context" | "ollama-context-copy" | "pick-tool-model";
  /** The exact flag or setting, e.g. "--jinja" or
   *  "--enable-auto-tool-choice --tool-call-parser <parser>". */
  value?: string;
}

export interface LocalToolSurfaces {
  /** OpenAI chat completions with tool calls (Fuigo, Pi, OpenCode, Qwen, Hermes, Droid, Kimi). */
  chat: boolean;
  /** OpenAI Responses function calls — Codex needs this. */
  responses: boolean;
  /** Anthropic Messages tool_use — Claude Code needs this. */
  messages: boolean;
}

export interface LocalToolTestResult {
  serverId: string;
  /** The `…/v1` base the test ran against; a changed address invalidates it. */
  apiBase: string;
  model: string;
  outcome: LocalToolTestOutcome;
  checks: LocalToolCheck[];
  surfaces: LocalToolSurfaces;
  context?: LocalContextReading;
  fix?: LocalToolFix;
  testedAt: number;
  durationMs: number;
}

export function isLocalToolTestResult(value: unknown): value is LocalToolTestResult {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<LocalToolTestResult>;
  return (
    typeof row.serverId === "string" &&
    typeof row.apiBase === "string" &&
    typeof row.model === "string" &&
    typeof row.outcome === "string" &&
    Array.isArray(row.checks) &&
    !!row.surfaces &&
    typeof row.surfaces.chat === "boolean" &&
    typeof row.surfaces.responses === "boolean" &&
    typeof row.surfaces.messages === "boolean" &&
    typeof row.testedAt === "number"
  );
}

// ── engines (spec E1–E4, V4) ──────────────────────────────────────────────

/** Which API surface an engine needs from a local server. */
export type LocalEngineSurface = keyof LocalToolSurfaces;

/** Engines that run tools themselves against a local server, each on the API
 *  surface its tools test must pass. openai-compat also reaches local servers
 *  and sends them tools, but lists every model untested (ANY_MODEL_DRIVERS).
 *  Absent engines (Antigravity, OpenClaw, Cursor, Gemini, customAcp, grok API)
 *  are not offered local server rows at all, so there are no dead ends (spec UX rule). */
export const LOCAL_ENGINE_SURFACE: Record<string, LocalEngineSurface> = {
  fuigoAgent: "chat",
  piAgent: "chat",
  opencodeGo: "chat",
  qwenAgent: "chat",
  hermesAgent: "chat",
  droidAgent: "chat",
  kimiAgent: "chat",
  grokAgent: "chat",
  codex: "responses",
  claudeAgent: "messages",
};

/** Each engine under the name the rest of the app already shows for it, so a
 *  card can say "Fuigo, pi, OpenCode" without waiting for the instance list. */
export const LOCAL_ENGINE_LABELS: Record<string, string> = {
  fuigoAgent: "Fuigo",
  piAgent: "pi",
  opencodeGo: "OpenCode",
  qwenAgent: "Qwen",
  hermesAgent: "Hermes",
  droidAgent: "Droid",
  kimiAgent: "Kimi",
  grokAgent: "Grok",
  codex: "Codex",
  claudeAgent: "Claude",
};

export function localEngineLabel(driver: string): string {
  return LOCAL_ENGINE_LABELS[driver] ?? driver;
}

export function healthEngineLabel(instance: { driverKind?: string; displayName: string }): string {
  if (instance.displayName !== instance.driverKind) return instance.displayName;
  return localEngineLabel(instance.displayName);
}

export type LocalEngineSupport =
  /** Runs tools on local models (with a matching surface). */
  | "tools"
  /** Runs tools on local models too (OPENAI-TOOLS-109), and lists every live
   *  local model whatever its tools test said: a model that refuses tools is
   *  remembered and answers in text, so a role-play model still chats. */
  | "any-model"
  /** Cannot use a local server. */
  | "none";

/** Drivers that list every Local models row, tested or not (spec E4). The
 *  grok API driver has no local endpoint at all, so it is not one of them. */
export const ANY_MODEL_DRIVERS: readonly string[] = ["openai-compat"];

export function localEngineSupport(driver: string): LocalEngineSupport {
  if (LOCAL_ENGINE_SURFACE[driver]) return "tools";
  if (ANY_MODEL_DRIVERS.includes(driver)) return "any-model";
  return "none";
}

/**
 * The engines that can use one server+model, given its last test (or none).
 * Chat engines are listed unless the server could not be reached; Codex only
 * after /v1/responses passed and Claude Code only after /v1/messages passed
 * (spec E3) — an untested model is not offered to them.
 */
export function localEnginesFor(test: LocalToolTestResult | undefined): string[] {
  return Object.entries(LOCAL_ENGINE_SURFACE)
    .filter(([, surface]) => {
      if (surface === "chat") return test?.outcome !== "unreachable";
      return test?.surfaces[surface] === true;
    })
    .map(([driver]) => driver);
}

// ── HTTP contract ─────────────────────────────────────────────────────────

export const LOCAL_MODELS_ROUTE_PREFIX = "/api/local-models";

export const LOCAL_MODELS_ROUTES = {
  /** GET: detect + list every server (always answers, even when nothing runs). */
  list: LOCAL_MODELS_ROUTE_PREFIX,
  /** POST AddLocalServerRequest */
  servers: `${LOCAL_MODELS_ROUTE_PREFIX}/servers`,
  /** PATCH UpdateLocalServerRequest / DELETE */
  server: (id: string) => `${LOCAL_MODELS_ROUTE_PREFIX}/servers/${encodeURIComponent(id)}`,
  /** POST LocalToolTestRequest → LocalToolTestResult */
  test: (id: string) => `${LOCAL_MODELS_ROUTE_PREFIX}/servers/${encodeURIComponent(id)}/test`,
  /** POST OllamaContextCopyRequest → OllamaContextCopyResult */
  ollamaContextCopy: (id: string) => `${LOCAL_MODELS_ROUTE_PREFIX}/servers/${encodeURIComponent(id)}/ollama-context-copy`,
  /** GET ?model=<host::model>&engine=<driver>[&promptTokens=n] → LocalContextPreflight */
  preflight: `${LOCAL_MODELS_ROUTE_PREFIX}/preflight`,
} as const;

export interface AddLocalServerRequest {
  address: string;
  /** Omit or "auto" to detect via /api/version, /props, /health, /v1/models. */
  kind?: LocalServerKind | "auto";
  apiKey?: string;
  name?: string;
}

export interface UpdateLocalServerRequest {
  name?: string;
  kind?: LocalServerKind;
  address?: string;
  /** When changing address and key together, the address before editing. */
  expectedAddress?: string;
  /** Requires address. A new key; `null` or "" removes the stored key. */
  apiKey?: string | null;
}

export interface LocalToolTestRequest {
  model: string;
}

export interface LocalToolTestResponse {
  test: LocalToolTestResult;
  /** Engines that can use this model after the test (see localEnginesFor). */
  engines: string[];
}

export interface OllamaContextCopyRequest {
  model: string;
  /** Defaults to AGENT_RECOMMENDED_CONTEXT_TOKENS. */
  numCtx?: number;
}

export type OllamaContextCopyResult =
  | { status: "created"; model: string; numCtx: number; verified: true }
  | {
      status: "instructions";
      reason: "old-version" | "create-failed" | "not-verified" | "unreachable";
      model: string;
      numCtx: number;
      /** Modelfile contents for `ollama create <model> -f Modelfile`. */
      modelfile: string;
      command: string;
      /** Server-wide alternative: `OLLAMA_CONTEXT_LENGTH=<n>` before starting Ollama. */
      environment: string;
      ollamaVersion?: string;
    }
  /** M10 R3: a cloud model needs no copy; nothing was sent to /api/version or /api/create. */
  | { status: "refused"; reason: "cloud-model"; model: string };

/** M10 R3: the one sentence for a refused cloud copy (route error and client notice). */
export const OLLAMA_CLOUD_COPY_REFUSAL = "This model runs on ollama.com at its own context, so it needs no copy.";

export type LocalServerSource = "detected" | "added";
export type LocalServerStatus = "running" | "not-answering";

export interface LocalModelView {
  /** Picker id (`host::model`). */
  id: string;
  model: string;
  loaded: boolean;
  context?: LocalContextReading;
  test?: LocalToolTestResult;
  /** Ollama runs this model on ollama.com (M10 R4). Display only: it never authorises or refuses a copy. */
  cloud?: true;
  /** Engines that can use this model right now (see localEnginesFor). */
  engines: string[];
}

export interface LocalServerView {
  id: string;
  name: string;
  /** "llama.cpp on fixture-server" */
  label: string;
  kind: LocalServerKind;
  /** The `…/v1` base. */
  address: string;
  source: LocalServerSource;
  /** Only user-added servers can be edited or removed. */
  editable: boolean;
  hasKey: boolean;
  status: LocalServerStatus;
  checkedAt: number;
  models: LocalModelView[];
}

export interface LocalModelsListResponse {
  servers: LocalServerView[];
  /** Where automatic detection looked (V1 empty state). */
  looked: readonly LocalDetectionTarget[];
  checkedAt: number;
}

export interface LocalServerCleanupReport {
  engine: string;
  status: "removed" | "absent" | "refused";
  /** Short, secret-free message when refused. */
  message?: string;
}

export interface RemoveLocalServerResponse {
  removed: string;
  cleanup: LocalServerCleanupReport[];
}

export interface LocalModelsErrorBody {
  error: string;
  code: LocalModelsErrorCode;
}
