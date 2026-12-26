// One-click bug-report bundle: app facts, a safe config summary and the
// server.log tail, formatted for pasting into a public issue. Formatting and
// bounded log reads live here so redaction and path safety stay unit-testable
// without Electron; main.mjs owns the dialog plumbing. Safety is layered: the
// collector never reads secret fields at all (only the server's booleans-only config status),
// and everything that does get in is scrubbed again here before it lands on
// disk — so a future collector mistake still cannot leak a credential.
//
import fs from "node:fs";
import { homedir } from "node:os";
import { maskSecretLabelsToEnd } from "../shared/md-secret-label.mjs";
import { KEY_PREFIXES } from "../shared/provider-secret-mask.mjs";

// CREDENTIAL_ENV_NAMES mirrors WORKSPACE_CREDENTIAL_ENV (server/config.ts).
// Duplicated because the desktop shell cannot import TypeScript; a test
// asserts the two lists never drift apart.
export const CREDENTIAL_ENV_NAMES = [
  "MURAGE_DEV_DESKTOP_SECRET",
  "MURAGE_COMPANION_TOKEN",
  "MURAGE_COMPANION_TOKEN_FILE",
  "MURAGE_COMPANION_TOKEN_VIA",
  "MURAGE_DOOR_NONCE",
  "MURAGE_INTERNAL_DATA_DIR_LEASE",
  "XAI_API_KEY",
  "OPENAI_COMPAT_API_KEY",
  "OPENAI_COMPAT_URL",
  "BOX_TOKEN",
  "OPENCODE_API_KEY",
  "META_API_KEY",
  "MURAGE_TTS_KEY",
  "MURAGE_OPENAI_IMAGE_KEY",
  "MURAGE_MODEL_PROVIDER_CONNECTIONS",
  "MURAGE_MODEL_PROVIDER_COMMIT_TOKEN",
  "MURAGE_TELEGRAM_BOT_TOKEN",
  "MURAGE_DISCORD_BOT_TOKEN",
  "MURAGE_SLACK_APP_TOKEN",
  "MURAGE_SLACK_BOT_TOKEN",
  "MURAGE_WHATSAPP_AUTH_KEY",
  "MURAGE_TAVILY_SEARCH_KEY",
  "MURAGE_EXA_SEARCH_KEY",
  "MURAGE_FIRECRAWL_SEARCH_KEY",
  "FLUX_API_KEY",
  "MURAGE_FLUX_AMBIENT_KEY",
  "MURAGE_FLUX_CONNECTION_ALIASES",
  "COMPOSIO_API_KEY",
  "MURAGE_COMPOSIO_BROKER_TOKEN",
  "MURAGE_FLUX_COMPOSIO_BROKER_TOKEN",
  "MURAGE_MCP_SERVER_SECRETS",
  "MURAGE_MCP_COMMIT_TOKEN",
  "MURAGE_EMAIL_SECRETS",
  "MURAGE_PHONE_CALL_SECRETS",
  // Browser capability files and app-owned state paths are private even
  // though they are not traditional API credentials.
  "MURAGE_BROWSER_CONNECTION",
  "MURAGE_USER_DATA",
];

// Credential-shaped tokens (server/redact.ts parity): unmistakable formats
// are masked wherever they appear, keyed or not.
const CREDENTIAL_TOKEN_FORMATS = [
  /\bmdt_[a-f0-9]{64}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9]{16,}/g,
  /\bak_[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  ...KEY_PREFIXES, // the app's one list: a key added there is masked here too
];
// A quote may close the name first: JSON spells the header {"Authorization":"Basic ..."}.
const AUTHORIZATION =
  /\b(authorization)["']?\s*[:=]\s*(?:"|')?([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z0-9._~+/=-]+)(?:"|')?/gi;
const BEARER = /(\bbearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const PEM_OPEN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_CLOSE = /-----END [A-Z ]*PRIVATE KEY-----/g;

const mask = (value) => `«redacted ${value.length} chars»`;
const unquote = (value) => value.replace(/^["']|["']$/g, "");

// Shared value grammar; String.raw keeps \s and \] intact when the pattern
// is embedded into the dynamically built env-name regexes below.
const VALUE_PART = String.raw`("[^"]*"|'[^']*'|[^\s"',;)\]}]+)`;
// Our own markers, tested at the value position before VALUE_PART. A marker
// that ends at a blank, a delimiter or the end is kept whole (group 1); a
// marker with ANY suffix is one value and is masked whole, marker included
// (group 2), so no `12 chars»TAIL` tail survives.
const MARKER_ALT = String.raw`(?:«redacted \d{1,9} chars»|«redacted»|«redacted private key»|«redacted provider credentials»)`;
const VALUE_WITH_MARKERS =
  String.raw`(?:((?:"${MARKER_ALT}"|'${MARKER_ALT}'|${MARKER_ALT})(?=[\s"',;)\]}]|$))|(${MARKER_ALT}[^\s"',;)\]}]*)|${VALUE_PART})`;
const SECRET_NAME = String.raw`(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?`;
// Run-anchored: one start per run of name characters and one lookahead per
// run (linear), then a lazy walk to the first `\b`, where today's key began.
const KEY_VALUE_PAIR = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*${SECRET_NAME}["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;)\]}]+))([A-Za-z0-9_.-]*?)\b([A-Za-z0-9_.-]*${SECRET_NAME})["']?\s*[:=]\s*${VALUE_WITH_MARKERS}`,
  "gi",
);

/** One pass: each BEGIN pairs with the next END after it; with no END left,
 * no later BEGIN can pair either, so the walk stops. */
function redactPemBlocks(text) {
  let out = "", last = 0;
  PEM_OPEN.lastIndex = 0;
  for (let open; (open = PEM_OPEN.exec(text)); ) {
    PEM_CLOSE.lastIndex = PEM_OPEN.lastIndex;
    const close = PEM_CLOSE.exec(text);
    if (!close) break;
    out += `${text.slice(last, open.index)}${open[0]}«redacted private key»${close[0]}`;
    last = PEM_OPEN.lastIndex = PEM_CLOSE.lastIndex;
  }
  return out + text.slice(last);
}

const maskValue = (match, key, keep, suffixed, value) => {
  if (keep !== undefined) return match;
  return `${key}=${mask(suffixed !== undefined ? suffixed : unquote(value))}`;
};

export function redactSecretsInLine(line) {
  // Extent A first: after a markdown-wrapped secret label, the rest of the
  // whole tail is one value (accepted for a support bundle).
  let out = maskSecretLabelsToEnd(String(line ?? ""), mask);
  // The credential bank contains nested JSON and arbitrary opaque keys. A
  // scalar token regex cannot safely delimit JSON; discard that line remainder.
  // Plain scalar values retain the standard mask and surrounding log context.
  out = out.replace(/\b(MURAGE_MODEL_PROVIDER_CONNECTIONS)["']?\s*[:=]\s*["']?\s*[\[{][^\r\n]*/gi,
    (_match, name) => `${name}=«redacted provider credentials»`);
  for (const name of CREDENTIAL_ENV_NAMES) {
    out = out.replace(new RegExp(`\\b(${name})\\s*[:=]\\s*${VALUE_WITH_MARKERS}`, "gi"), maskValue);
  }
  out = out.replace(AUTHORIZATION, (_match, key, value) => `${key}=${mask(value)}`);
  out = out.replace(BEARER, (_match, lead, token) => `${lead}${mask(token)}`);
  out = redactPemBlocks(out);
  out = out.replace(KEY_VALUE_PAIR, (match, pre, key, keep, suffixed, value) =>
    keep !== undefined ? match : `${pre}${maskValue(match, key, keep, suffixed, value)}`,
  );
  for (const format of CREDENTIAL_TOKEN_FORMATS) out = out.replace(format, (found) => mask(found));
  return out;
}

// Export logs as metadata, rather than trying to enumerate every way a
// provider can echo a conversation. Unknown prose and continuation lines are
// omitted. The local log is unchanged; support retains counts, ids and timing.
const LOG_COUNTS = new Set([
  "count", "messages", "bytes", "tokens", "inputTokens", "outputTokens", "durationMs", "elapsedMs",
  "latencyMs", "duration", "elapsed", "pid", "port", "exitCode", "attempt", "retries", "pending",
  "sampleAgeSec", "workingSetKb", "peakWorkingSetKb", "privateKb", "sysFreeMb",
]);
const LOG_IDS = new Set(["id", "botId", "threadId", "messageId", "turnId", "runId", "taskId", "requestId"]);
const LOG_ENUMS = {
  event: ["render-process-gone", "child-process-gone", "main-process-failure", "message_sent", "turn_started", "turn_completed"],
  surface: ["main-window", "auxiliary"], reason: ["abnormal-exit", "clean-exit", "crashed", "integrity-failure", "killed", "launch-failed", "oom"],
  mem: ["none", "sampled"], origin: ["uncaughtException", "unhandledRejection"],
  state: ["idle", "running", "completed", "failed", "stopped"],
};
const LOG_PATHS = new Set(["path", "cwd", "workspace", "file"]);
const REDACTION_LABELS = Object.freeze({
  authorization: "Authorization", token: "token", apikey: "apiKey", api_key: "api_key",
  password: "password", passwd: "passwd", secret: "secret", privatekey: "privateKey", private_key: "private_key",
});
const BODY_FIELD = /(?:^|[\s,{])["']?(?:text|message|messages|prompt|content|body|response|output|preview|error|stack|stdout|stderr)["']?\s*[:=]/i;

function abbreviateHomePaths(text, homeDir) {
  let out = text;
  // Also cover paths from another machine or a subprocess with a different
  // HOME. Component boundaries keep /home/ada2 from matching /home/ada.
  if (homeDir && homeDir !== "/" && homeDir !== "\\") {
    const escape = part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const windows = /^[A-Za-z]:[/\\]/.test(homeDir);
    const escaped = windows ? homeDir.split(/[/\\]/).map(escape).join(String.raw`[/\\]`) : escape(homeDir);
    out = out.replace(new RegExp(`${escaped}${String.raw`(?=[/\\\s"',:;)]|$)`}`, windows ? "gi" : "g"), "~");
  }
  return out.replace(/[A-Za-z]:[/\\]Users[/\\][^\\/"'\r\n]+/gi, "~")
    .replace(/\/(?:Users|home)\/[^/"'\\\r\n]+/g, "~")
    .replace(/\/root(?=[/\s"',;:)]|$)/g, "~");
}

function logMetadata(key, value) {
  if (LOG_COUNTS.has(key) && /^-?\d+(?:\.\d+)?$/.test(String(value)) && Number.isFinite(Number(value))) return `${key}=${value}`;
  if (LOG_IDS.has(key) && typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return `${key}=${value}`;
  if (Object.hasOwn(LOG_ENUMS, key) && LOG_ENUMS[key].includes(value)) return `${key}=${value}`;
  if (LOG_PATHS.has(key) && typeof value === "string" && value.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value)
    && /^(?:~[/\\]|\/|[A-Za-z]:[/\\])/.test(value)) return `${key}=${value}`;
  return null;
}

function diagnosticsLogMetadata(text) {
  // Mask whole PEM blocks before splitting lines, then project metadata only.
  return redactSecretsInLine(text).split(/\r?\n/).map(line => {
    if (!line.trim()) return "";
    if (line === "server ready") return line;
    const prefix = line.match(/^(\[\d{4}-\d\d-\d\dT[\d:.]+Z\](?: \[(?:out|err)\])?)/)?.[1];
    const payload = prefix ? line.slice(prefix.length).trim() : line;
    let fields = [];
    // Structured logs have real boundaries; discard content fields, including
    // nested message objects, instead of scanning their values for metadata.
    if (payload.startsWith("{")) {
      try {
        const record = JSON.parse(payload);
        fields = Object.entries(record).map(([key, value]) => logMetadata(key, value)).filter(Boolean);
      } catch { /* malformed JSON is omitted, never scanned as prose */ }
    } else {
      const body = BODY_FIELD.exec(payload);
      const metadata = body ? payload.slice(0, body.index) : payload;
      for (const match of metadata.matchAll(/\b([A-Za-z][A-Za-z0-9]*)=("[^"\r\n]*"|'[^'\r\n]*'|[^\s]+)/g)) {
        const field = logMetadata(match[1], unquote(match[2]));
        if (field) fields.push(field);
      }
      // Keep only the scrubber's fixed markers, never their surrounding prose.
      for (const marker of metadata.matchAll(/(?:(\b[A-Za-z_]+)[=:])?(«redacted(?: \d+ chars| private key| provider credentials)?»)/g)) {
        const name = (marker[1] ?? "").toLowerCase();
        const label = Object.hasOwn(REDACTION_LABELS, name) ? REDACTION_LABELS[name] : null;
        fields.push(`${label ? `${label}=` : ""}${marker[2]}`);
      }
    }
    return [prefix, ...(fields.length ? fields : ["«log text omitted»"])].filter(Boolean).join(" ");
  }).join("\n");
}

/** Decode a bounded log buffer without exporting the partial first line that
 * may begin before the read boundary. */
export function decodeLogTail(buffer, truncated = false) {
  if (!Buffer.isBuffer(buffer)) return { tail: "", bytes: 0 };
  let complete = buffer;
  if (truncated) {
    const newline = buffer.indexOf(0x0a);
    complete = newline < 0 ? buffer.subarray(0, 0) : buffer.subarray(newline + 1);
  }
  return { tail: complete.toString("utf8"), bytes: complete.length };
}

/** Read a bounded regular-file tail without following a replaced log-path
 * symlink into unrelated user data. The pre/post-open identity check closes
 * the Windows gap where O_NOFOLLOW is unavailable; POSIX uses both. */
export function readSafeLogTail(logPath, maxBytes = 256 * 1024, platform = process.platform) {
  let handle = null;
  try {
    const before = fs.lstatSync(logPath);
    if (!before.isFile() || before.nlink !== 1) return null;
    const flags = fs.constants.O_RDONLY | (platform === "win32" ? 0 : fs.constants.O_NOFOLLOW);
    handle = fs.openSync(logPath, flags);
    const after = fs.fstatSync(handle);
    if (!after.isFile() || after.nlink !== 1) return null;
    if (before.dev !== after.dev || before.ino !== after.ino) return null;
    const start = Math.max(0, after.size - maxBytes);
    const buffer = Buffer.alloc(after.size - start);
    fs.readSync(handle, buffer, 0, buffer.length, start);
    return decodeLogTail(buffer, start > 0);
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {}
    }
  }
}

// Desktop crash records are written synchronously from Electron's main
// process, including from uncaughtExceptionMonitor where an async stream may
// never flush. Keep them deliberately metadata-only: no URL, title, error
// message, command line or absolute path can reach the public diagnostics
// export. Main-process failures retain only their origin and standard error
// class, enough to distinguish a genuine fatal path without exposing content.
const PROCESS_GONE_REASONS = new Set([
  "abnormal-exit",
  "clean-exit",
  "crashed",
  "integrity-failure",
  "killed",
  "launch-failed",
  "oom",
]);
const CHILD_PROCESS_TYPES = new Set([
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Sandbox helper",
  "Unknown",
  "Utility",
  "Zygote",
]);
const MAIN_FAILURE_ORIGINS = new Set(["uncaughtException", "unhandledRejection"]);
const ERROR_NAMES = new Set([
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

function known(value, allowed, fallback = "unknown") {
  return typeof value === "string" && allowed.has(value) ? value.replaceAll(" ", "-") : fallback;
}

function exitCode(value) {
  return Number.isSafeInteger(value) ? value : "unknown";
}

function safeErrorName(error) {
  try {
    return known(error?.name, ERROR_NAMES, "Error");
  } catch {
    return "Error";
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : "unknown";
}

// The renderer's last memory sample, as plain non-negative integers. Kilobytes
// for the process (Electron's app.getAppMetrics unit), megabytes for the host.
// The Crashpad dump that belongs to this crash, by file name only. Present
// only on records that went looking for one; "none" when Crashpad wrote nothing.
function dumpField(event) {
  if (!Object.hasOwn(event, "dump")) return "";
  return typeof event.dump === "string" && /^[A-Za-z0-9._-]{1,128}\.dmp$/.test(event.dump) ? ` dump=${event.dump}` : " dump=none";
}

function memoryFields(memory) {
  if (!memory || typeof memory !== "object") return " mem=none";
  return ` mem=sampled sampleAgeSec=${count(memory.sampleAgeSec)} workingSetKb=${count(memory.workingSetKb)}`
    + ` peakWorkingSetKb=${count(memory.peakWorkingSetKb)} privateKb=${count(memory.privateKb)} sysFreeMb=${count(memory.sysFreeMb)}`;
}

/** Keeps the latest memory reading per web contents so a renderer that dies
 * can still be described. The pid of a dead process cannot be queried, so the
 * reading is taken while it is alive. Dependencies are injected for tests. */
export function createRendererMemorySampler({ listContents, getMetrics, freeMemoryMb = () => undefined, now = Date.now }) {
  const samples = new WeakMap();
  const sample = () => {
    try {
      const metrics = getMetrics();
      const byPid = new Map(metrics.map((metric) => [metric.pid, metric.memory]));
      for (const contents of listContents()) {
        if (!contents) continue;
        const pid = contents.getOSProcessId?.();
        const memory = byPid.get(pid);
        if (!memory) continue;
        samples.set(contents, {
          at: now(),
          workingSetKb: memory.workingSetSize,
          peakWorkingSetKb: memory.peakWorkingSetSize,
          privateKb: memory.privateBytes,
          sysFreeMb: freeMemoryMb(),
        });
      }
    } catch {
      // Sampling must never disturb the app it observes.
    }
  };
  const last = (contents) => {
    const entry = contents && typeof contents === "object" ? samples.get(contents) : undefined;
    if (!entry) return null;
    const { at, ...rest } = entry;
    return { ...rest, sampleAgeSec: Math.max(0, Math.round((now() - at) / 1000)) };
  };
  return { sample, last };
}

/** Build one privacy-safe line for desktop-crashes.log. Unknown event shapes
 * are dropped rather than serialised, so new Electron fields cannot leak by
 * accident. clean-exit is normal lifecycle noise and is not a crash record. */
export function formatDesktopCrashRecord(event = {}) {
  try {
    if (event.kind === "startup-refused") {
      const code = typeof event.code === "string" && /^[A-Z][A-Z0-9_]{0,100}$/.test(event.code) ? event.code : "STARTUP_FAILED";
      return `event=startup-refused code=${code}`;
    }
    if (event.kind === "renderer") {
      const reason = known(event.reason, PROCESS_GONE_REASONS);
      if (reason === "clean-exit") return null;
      const surface = event.surface === "main-window" ? "main-window" : "auxiliary";
      return `event=render-process-gone surface=${surface} reason=${reason} exitCode=${exitCode(event.exitCode)}${memoryFields(event.memory)}${dumpField(event)}`;
    }
    if (event.kind === "child") {
      const reason = known(event.reason, PROCESS_GONE_REASONS);
      if (reason === "clean-exit") return null;
      const type = known(event.type, CHILD_PROCESS_TYPES);
      return `event=child-process-gone type=${type} reason=${reason} exitCode=${exitCode(event.exitCode)}${dumpField(event)}`;
    }
    if (event.kind === "earlier-dump") {
      // The app closed before it could write a line; the next start names the dump.
      const field = dumpField(event);
      return field === " dump=none" || !field ? null : `event=earlier-crash${field}`;
    }
    if (event.kind === "main") {
      const origin = known(event.origin, MAIN_FAILURE_ORIGINS, "uncaughtException");
      return `event=main-process-failure origin=${origin} error=${safeErrorName(event.error)}`;
    }
  } catch {
    // Crash reporting must be safer than the failure it is trying to record.
  }
  return null;
}

/** Register Electron/Node crash observers without changing their lifecycle.
 * Dependencies are injected so the exact event wiring stays unit-testable
 * without importing Electron. The returned disposer is primarily for tests;
 * production keeps these observers for the lifetime of the app. */
export function installDesktopCrashListeners({
  appTarget,
  processTarget,
  record,
  isShuttingDown = () => false,
  mainWebContents = () => null,
  memoryFor = () => null,
}) {
  const onMainFailure = (error, origin) => record({ kind: "main", error, origin });
  const onRendererGone = (_event, contents, details) => {
    if (isShuttingDown()) return;
    let memory = null;
    try { memory = memoryFor(contents); } catch { /* the crash line is written without it */ }
    record({
      kind: "renderer",
      surface: contents === mainWebContents() ? "main-window" : "auxiliary",
      reason: details?.reason,
      exitCode: details?.exitCode,
      ...(memory ? { memory } : {}),
    });
  };
  const onChildGone = (_event, details) => {
    if (isShuttingDown()) return;
    record({
      kind: "child",
      type: details?.type,
      reason: details?.reason,
      exitCode: details?.exitCode,
    });
  };

  processTarget.on("uncaughtExceptionMonitor", onMainFailure);
  appTarget.on("render-process-gone", onRendererGone);
  appTarget.on("child-process-gone", onChildGone);
  return () => {
    processTarget.off("uncaughtExceptionMonitor", onMainFailure);
    appTarget.off("render-process-gone", onRendererGone);
    appTarget.off("child-process-gone", onChildGone);
  };
}

const APP_INFO_KEYS = ["version", "platform", "arch", "electron", "node", "packaged", "uptimeSeconds"];

// A config summary entry is publishable only when it carries no credential:
// Only booleans and finite numbers pass. Strings can contain names, paths,
// account identifiers, or other personal data even when the field name is
// not credential-shaped, so they never reach the file. Everything else
// (objects beyond flattening, arrays, nulls) is dropped too.
const isFiniteNumber = (value) => Number.isFinite(value) && Object.prototype.toString.call(value) === "[object Number]";

function summaryAllows(value) {
  if (Object.prototype.toString.call(value) === "[object Boolean]") return true;
  return isFiniteNumber(value);
}

function flattenSummary(input, prefix = "", depth = 0, out = {}) {
  if (!input || Object.prototype.toString.call(input) !== "[object Object]") return out;
  for (const [key, value] of Object.entries(input)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(value)) continue;
    if (value && Object.prototype.toString.call(value) === "[object Object]" && depth < 3)
      flattenSummary(value, path, depth + 1, out);
    else out[path] = value;
  }
  return out;
}

const CHANNELS = ["telegram", "slack", "discord"];
const CHANNEL_FLAGS = ["enabled", "paired", "connecting", "busy", "configured", "appConfigured", "botConfigured", "canResume", "canReplaceToken", "requiresRevoke", "pairingExpired"];
const CHANNEL_COUNTS = ["pending", "uncertain", "rejected", "needsReview"];
const CHANNEL_STATES = ["idle", "active", "retry", "blocked", "pair-required", "verifying", "connecting", "connected", "disconnected", "stopped"];

export function summarizeChannelStatus(status) {
  if (!status || typeof status !== "object" || Array.isArray(status)) return { available: false };
  const summary = { available: true };
  for (const key of CHANNEL_FLAGS) if (typeof status[key] === "boolean") summary[key] = status[key];
  for (const key of CHANNEL_COUNTS) if (Number.isSafeInteger(status[key]) && status[key] >= 0) summary[key] = status[key];
  for (const key of ["state", "resumeState"]) if (CHANNEL_STATES.includes(status[key])) summary[key] = status[key];
  summary.hasError = Boolean(status.error);
  summary.hasDeliveryError = Boolean(status.deliveryError);
  return summary;
}

export async function collectChannelDiagnostics(readStatus) {
  return Object.fromEntries(await Promise.all(CHANNELS.map(async channel => {
    try { return [channel, summarizeChannelStatus(await readStatus(channel))]; }
    catch { return [channel, { available: false }]; }
  })));
}

// 1.0.9 Sentinel self-health in owner-selected diagnostics: enums and bounded counts only (electron/sentinel-host.mjs
// diagnosticsSummary). Anything outside these closed sets is left out, so no path, name or free text can appear.
const SENTINEL_ENUMS = Object.freeze({
  rootState: ["absent", "initializing", "ready", "publishing", "publication-deferred"],
  registration: ["unregistered", "staged", "registered", "proven", "registration-needed"],
  mechanism: ["none", "launchd", "task-scheduler", "systemd", "autostart", "supervisor"],
  heartbeat: ["waiting", "fresh", "stale"],
});
const SENTINEL_COUNTS = ["rootDeferred", "revision", "pagesShown", "heartbeatAgeMinutes"];

export function summarizeSentinel(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary) || summary.available !== true) return { available: false };
  const out = { available: true };
  for (const [key, values] of Object.entries(SENTINEL_ENUMS)) if (values.includes(summary[key])) out[key] = summary[key];
  for (const key of SENTINEL_COUNTS) {
    const value = summary[key];
    if (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000) out[key] = value;
    else if (key === "heartbeatAgeMinutes" && value === "none") out[key] = "none";
  }
  return out;
}

/** H71: the server's "Extra protection on this computer" answer for the report (GET /api/diagnostics/protection, the route the
 *  Diagnostics card reads), or null when there is no proven caller or no answer. */
export async function readExtraProtection({ port, surfaceSecret, fetchImpl = fetch }) {
  if (!surfaceSecret) return null;
  const body = await fetchImpl(`http://127.0.0.1:${port}/api/diagnostics/protection`, {
    headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": surfaceSecret },
    signal: AbortSignal.timeout(3_000), redirect: "error",
  }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  return typeof body?.extraProtection === "string" ? body.extraProtection : null;
}

export function buildDiagnosticsReport({
  appInfo = {},
  configSummary = {},
  channelSummary = {},
  sentinelSummary = null,
  extraProtection = null,
  desktopLogTail,
  logTail,
  now = new Date().toISOString(),
  homeDir = homedir(),
} = {}) {
  const lines = [];
  lines.push("Murage diagnostics");
  lines.push(`Generated: ${now}`);
  lines.push("");
  lines.push("## App");
  for (const key of APP_INFO_KEYS) {
    if (appInfo[key] === undefined || appInfo[key] === null) continue;
    lines.push(`${key}=${String(appInfo[key])}`);
  }
  // H71: the Diagnostics card's line, only when the server answered On or Not available (never while it is still checking).
  if (extraProtection === "on" || extraProtection === "not-available") lines.push(`Extra protection on this computer: ${extraProtection === "on" ? "On" : "Not available"}`);
  lines.push("");
  lines.push("## Configuration");
  lines.push("# presence/count/mode only: credentials stay OS-encrypted and are never read");
  const summary = flattenSummary(configSummary);
  let shown = 0;
  for (const key of Object.keys(summary).sort()) {
    if (!summaryAllows(summary[key])) continue;
    lines.push(`${key}=${summary[key]}`);
    shown += 1;
  }
  if (!shown) lines.push("(no configuration summary available)");
  lines.push("");
  lines.push("## Channels: status only, no accounts or message content");
  for (const channel of CHANNELS) {
    const input = channelSummary[channel];
    const summary = input?.available === true ? summarizeChannelStatus(input) : { available: false };
    // The collector removed raw error text; preserve only its two boolean signals.
    if (summary.available) {
      summary.hasError = input.hasError === true;
      summary.hasDeliveryError = input.hasDeliveryError === true;
    }
    for (const [key, value] of Object.entries(summary)) lines.push(`${channel}.${key}=${value}`);
  }
  lines.push("");
  lines.push("## Health checks: states and counts only");
  for (const [key, value] of Object.entries(summarizeSentinel(sentinelSummary))) lines.push(`sentinel.${key}=${value}`);
  lines.push("");
  lines.push("## Desktop crash events: no private details, event metadata only");
  if (desktopLogTail && desktopLogTail.trim()) {
    for (const line of diagnosticsLogMetadata(desktopLogTail).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("(no desktop crash events available)");
  }
  lines.push("");
  lines.push(logTail && logTail.trim() ? "## Server log tail: metadata only; message bodies omitted" : "## Server log tail");
  if (logTail && logTail.trim()) {
    for (const line of diagnosticsLogMetadata(logTail).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("(server log unavailable)");
  }
  lines.push("");
  return abbreviateHomePaths(lines.join("\n"), homeDir);
}

export function diagnosticsFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `murage-diagnostics-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.txt`
  );
}
