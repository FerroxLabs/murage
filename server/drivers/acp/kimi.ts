import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
import { budgetMcpServers, KIMI_SCHEMA_LIMIT } from "../../mcp-tool-schema.ts";
// Kimi Code harness support — Moonshot's `kimi` CLI over ACP stdio
// (`kimi acp`), on the Kimi Code subscription login
// (~/.kimi-code/credentials/kimi-code.json for kimi.com, or
// kimi-code-env-<hex>.json for kimi.ai; see kimiSignedIn), not a Moonshot API key.
// The generic protocol runtime lives in acp/core.ts; this file is only the
// per-harness quirks. Verified against kimi-code 0.29.1: initialize reports
// loadSession:true (session/load resume works), mcpCapabilities http+sse,
// and a full session/new → session/prompt roundtrip streams
// agent_thought_chunk + agent_message_chunk and settles with end_turn.
import { constants as fsConstants, mkdirSync, readFileSync } from "node:fs";
import { open, lstat, opendir, type FileHandle } from "node:fs/promises";
import type { Dir, Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "../../contracts.ts";
import { decodeInjectId, hostApiKey, localContextWindow, localHost, mergeLocalInject, type LocalHost } from "../local-inject.ts";
import { keepNativeConfigPrivate, readNativeConfigText, writeNativeConfigPrivate } from "../native-config-file.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { engineReach } from "../../flux-engine-reach.ts";

const STATIC_KIMI_MODELS: ModelCatalog = {
  default: "kimi-code/k3",
  options: [
    { id: "kimi-code/k3", label: "Kimi K3" },
    { id: "kimi-code/k3-256k", label: "Kimi K3 256K" },
    { id: "kimi-code/kimi-for-coding", label: "Kimi for Coding" },
    { id: "kimi-code/kimi-for-coding-highspeed", label: "Kimi for Coding Highspeed" },
  ],
};

const SLUG = /^[a-z0-9][a-z0-9._:/-]*$/i;
/** Kimi's window for a local alias when the server has not reported one. */
const KIMI_UNKNOWN_CONTEXT = 262144;

/** `host/alias` written by `ensureKimiInjectAlias`, for a built-in host or a
 *  valid user-added server (the same allowlist `decodeInjectId` uses). */
function isLocalInjectAlias(slug: string): boolean {
  const slash = slug.indexOf("/");
  return slash > 0 && localHost(slug.slice(0, slash)) !== undefined;
}

function kimiDataRoot(env: Record<string, string | undefined>): string {
  return env.KIMI_CODE_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".kimi-code");
}

// Bounded local credential-shape hint, not proof of a valid login. kimi-code
// keeps credentials/kimi-code.json and kimi-code-env-<hex>.json; revoked
// logins can leave a tombstone with both tokens "". Only boolean/undefined
// escapes; content and byte totals stay here. The answer reveals a coarse
// predicate about parsed content, not zero information.
// A local writer controlling the credentials entry or an ancestor can redirect
// reads under the server's filesystem permissions. Planting a token before the
// initial identity observation, or writing inside that directory, already yields
// true. A lasting replacement fails sameNode and answers undefined. A redirect
// before candidate lstat, held through open and restored before folder recheck,
// can evade every identity observation and yield true from an outside file.
// These observations detect some changes; they do not bind pathname reads to
// a directory handle. Final-component O_NOFOLLOW protection is platform-dependent.
// Operational errors collapse in readKimiCandidate; deadline stops collapse in
// kimiSignedIn. Caps, deadline and cleanup bound work, not pathname races.
const KIMI_CREDENTIAL_NAME = /^kimi-code(?:-env-[0-9a-f]{8,64})?\.json$/;
const KIMI_SCAN_MAX_ENTRIES = 256;
const KIMI_SCAN_MAX_OPENS = 32;
const KIMI_CREDENTIAL_MAX_BYTES = 64 * 1024;
const KIMI_SCAN_DEADLINE_MS = 2000;
const KIMI_FILE_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const KIMI_DIR_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_DIRECTORY ?? 0);
const kimiScans = new Map<string, Promise<boolean | undefined>>();

class KimiScanStop extends Error {}

export interface KimiSignedInOptions {
  /** Test seam: the deadline (default 2 s). */
  deadlineMs?: number;
  /** Test seam: awaited between filesystem operations. */
  pause?: () => Promise<void>;
  /** Test seam: called once the scan itself has finished and closed its handles. */
  settled?: () => void;
}

function errCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : undefined;
}

function missing(err: unknown): boolean {
  const code = errCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

function sameNode(a: { dev: number | bigint; ino: number | bigint }, b: { dev: number | bigint; ino: number | bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Deliberate exclusions are ignored; filesystem failures cannot prove sign-out. */
async function readKimiCandidate(path: string, dir: string, pin: { dev: number | bigint; ino: number | bigint }, step: () => Promise<void>): Promise<"held" | "ignored" | "moved" | "uncertain"> {
  let pre: Stats;
  try { pre = await lstat(path); } catch { return "uncertain"; }
  if (!pre.isFile() || pre.nlink !== 1 || pre.size > KIMI_CREDENTIAL_MAX_BYTES) return "ignored";
  await step();
  let handle: FileHandle;
  try { handle = await open(path, KIMI_FILE_FLAGS); } catch { return "uncertain"; }
  try {
    await step();
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > KIMI_CREDENTIAL_MAX_BYTES) return "ignored";
    if (!sameNode(pre, st)) return "uncertain";
    // Identity observation only: a transient parent substitution can evade it.
    const now = await lstat(dir);
    if (!now.isDirectory() || !sameNode(now, pin)) return "moved";
    await step();
    const buf = Buffer.alloc(KIMI_CREDENTIAL_MAX_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > KIMI_CREDENTIAL_MAX_BYTES) return "ignored";
    let parsed: unknown;
    try { parsed = registerBusyloopPayloadSite("read", JSON.parse(buf.subarray(0, total).toString("utf8"))); } catch { return "ignored"; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "ignored";
    const token = parsed as { access_token?: unknown; refresh_token?: unknown };
    if (token.access_token === "" && token.refresh_token === "") return "ignored";
    return [token.access_token, token.refresh_token].some(value => typeof value === "string" && value.trim())
      ? "held" : "uncertain";
  } catch (err) {
    if (err instanceof KimiScanStop) throw err;
    return "uncertain";
  } finally {
    await handle.close().catch(() => {});
  }
}

async function scanKimiCredentials(root: string, stop: { stopped: boolean }, pause?: () => Promise<void>): Promise<boolean | undefined> {
  const step = async () => {
    if (pause) await pause();
    if (stop.stopped) throw new KimiScanStop();
  };
  const dir = join(root, "credentials");
  let first: Stats;
  try { first = await lstat(dir); } catch (err) { return missing(err) ? false : undefined; }
  if (!first.isDirectory()) return false;
  await step();

  // Observe folder identity through fstat where supported; no relative opens.
  let pin: { dev: number | bigint; ino: number | bigint } = first;
  if (process.platform !== "win32") {
    let dh: FileHandle;
    try { dh = await open(dir, KIMI_DIR_FLAGS); } catch { return undefined; }
    try { pin = await dh.stat(); } finally { await dh.close().catch(() => {}); }
    if (!sameNode(pin, first)) return undefined;
    await step();
  }

  const names: string[] = [];
  let capHit = false;
  let handle: Dir;
  try { handle = await opendir(dir); } catch { return undefined; }
  try {
    for (let seen = 0; ; seen++) {
      const entry = await handle.read();
      if (!entry) break;
      if (seen >= KIMI_SCAN_MAX_ENTRIES) { capHit = true; break; }
      if (KIMI_CREDENTIAL_NAME.test(entry.name)) names.push(entry.name);
    }
  } finally {
    await handle.close().catch(() => {});
  }
  // Identity observation after listing, not a binding of the listed folder.
  const listed = await lstat(dir);
  if (!listed.isDirectory() || !sameNode(listed, pin)) return undefined;
  await step();

  names.sort((a, b) => (a === "kimi-code.json" ? -1 : b === "kimi-code.json" ? 1 : a < b ? -1 : a > b ? 1 : 0));
  if (names.length > KIMI_SCAN_MAX_OPENS) { capHit = true; names.length = KIMI_SCAN_MAX_OPENS; }
  let held = false;
  for (const name of names) {
    const verdict = await readKimiCandidate(join(dir, name), dir, pin, step);
    if (verdict === "moved" || verdict === "uncertain") return undefined;
    if (verdict === "held") held = true;
    await step();
  }
  const final = await lstat(dir);
  if (!final.isDirectory() || !sameNode(final, pin)) return undefined;
  return held ? true : capHit ? undefined : false;
}

/** Local credential-shape hint for this env. Undefined: could not tell. */
export function kimiSignedIn(env: Record<string, string | undefined>, options: KimiSignedInOptions = {}): Promise<boolean | undefined> {
  const root = kimiDataRoot(env);
  const running = kimiScans.get(root);
  if (running) return running;
  const stop = { stopped: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => { stop.stopped = true; resolve(undefined); }, options.deadlineMs ?? KIMI_SCAN_DEADLINE_MS);
    timer.unref?.();
  });
  let scan: Promise<boolean | undefined>;
  try {
    scan = scanKimiCredentials(root, stop, options.pause).catch(() => undefined);
  } catch {
    scan = Promise.resolve(undefined);
  }
  const result = Promise.race([scan, deadline]).catch(() => undefined);
  kimiScans.set(root, result);
  // Later callers share this answer until the scan itself has closed everything.
  void scan.finally(() => {
    clearTimeout(timer);
    if (kimiScans.get(root) === result) kimiScans.delete(root);
    try { options.settled?.(); } catch { console.debug("[kimi] sign-in scan settled callback failed"); }
  });
  return result;
}

/** Quote a TOML string value. */
export function quoteToml(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Quote a TOML key when it is not a bare identifier. */
export function quoteTomlKey(key: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return quoteToml(key);
}

/** Strip a `#` comment that is not inside a quoted string. */
function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (quote === '"' && c === "\\") {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "#") return line.slice(0, i);
    if (c === '"' || c === "'") quote = c;
  }
  return line;
}

/** Decode a TOML basic-string escape at `text[i]` (`i` points at the `\\`).
 *  Invalid / unknown / surrogate / out-of-range sequences return ok:false so
 *  the heading is not canonicalized to a colliding alias. */
function takeTomlBasicEscape(
  text: string,
  i: number,
): { ok: true; value: string; next: number } | { ok: false } {
  const code = text[i + 1];
  if (code === undefined) return { ok: false };
  if (code === "u") {
    const hex = text.slice(i + 2, i + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { ok: false };
    const point = parseInt(hex, 16);
    if (point >= 0xd800 && point <= 0xdfff) return { ok: false };
    return { ok: true, value: String.fromCharCode(point), next: i + 6 };
  }
  if (code === "U") {
    const hex = text.slice(i + 2, i + 10);
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) return { ok: false };
    const point = parseInt(hex, 16);
    if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return { ok: false };
    return { ok: true, value: String.fromCodePoint(point), next: i + 10 };
  }
  const named: Record<string, string> = {
    b: "\b",
    t: "\t",
    n: "\n",
    f: "\f",
    r: "\r",
    '"': '"',
    "\\": "\\",
  };
  if (!(code in named)) return { ok: false };
  return { ok: true, value: named[code]!, next: i + 2 };
}

/** Canonical `a.b.c` form of a `[table]` heading, quotes and comments removed. */
export function canonicalizeTomlHeading(heading: string): string | null {
  const trimmed = stripTomlLineComment(heading).trim();
  const match = trimmed.match(/^\[([^[\]]+)\]$/);
  if (!match) return null;
  const parts: string[] = [];
  const inner = match[1]!;
  let i = 0;
  const skipSep = () => {
    while (i < inner.length && (inner[i] === "." || inner[i] === " " || inner[i] === "\t")) i += 1;
  };
  skipSep();
  while (i < inner.length) {
    const q = inner[i];
    if (q === '"' || q === "'") {
      i += 1;
      let value = "";
      while (i < inner.length && inner[i] !== q) {
        if (q === '"' && inner[i] === "\\") {
          const taken = takeTomlBasicEscape(inner, i);
          if (!taken.ok) return null;
          value += taken.value;
          i = taken.next;
          continue;
        }
        value += inner[i];
        i += 1;
      }
      if (inner[i] === q) i += 1;
      parts.push(value);
      skipSep();
      continue;
    }
    let value = "";
    while (i < inner.length && inner[i] !== ".") {
      value += inner[i];
      i += 1;
    }
    const part = value.trim();
    if (part) parts.push(part);
    skipSep();
  }
  return parts.length ? parts.join(".") : null;
}

/** Unwrap `"key"` / `'key'` so a quoted assignment matches the bare name. */
function unquoteTomlKey(raw: string): string {
  const key = raw.trim();
  if (key.length >= 2 && ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))) {
    return key.slice(1, -1);
  }
  return key;
}

/** Bare key on the left of `key = value`. */
function tomlRowKey(row: string): string {
  const eq = row.indexOf("=");
  return unquoteTomlKey(eq < 0 ? row : row.slice(0, eq));
}

/** Walk `text` and yield `[table]` spans. `[[array]]` headings bound a table
 *  but are not themselves patchable. `#` comments in `out` mode are skipped
 *  so an apostrophe in a comment cannot open a phantom string. */
export function tomlTables(text: string): Array<{ name: string; headingStart: number; bodyStart: number; end: number }> {
  type Mode = "out" | "basic" | "literal" | "mlbasic" | "mllit";
  const headings: Array<{ name: string | null; patchable: boolean; lineStart: number; lineEnd: number }> = [];
  let mode: Mode = "out";
  let i = 0;
  const atLineStart = (idx: number) => idx === 0 || text[idx - 1] === "\n";
  while (i < text.length) {
    if (mode === "mlbasic") {
      if (text.startsWith('"""', i)) {
        mode = "out";
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "mllit") {
      if (text.startsWith("'''", i)) {
        mode = "out";
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "basic") {
      if (text[i] === "\n") {
        mode = "out";
        i += 1;
        continue;
      }
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === '"') mode = "out";
      i += 1;
      continue;
    }
    if (mode === "literal") {
      if (text[i] === "\n") {
        mode = "out";
        i += 1;
        continue;
      }
      if (text[i] === "'") mode = "out";
      i += 1;
      continue;
    }
    if (text.startsWith('"""', i)) {
      mode = "mlbasic";
      i += 3;
      continue;
    }
    if (text.startsWith("'''", i)) {
      mode = "mllit";
      i += 3;
      continue;
    }
    if (text[i] === '"') {
      mode = "basic";
      i += 1;
      continue;
    }
    if (text[i] === "'") {
      mode = "literal";
      i += 1;
      continue;
    }
    if (text[i] === "#") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (atLineStart(i)) {
      let j = i;
      while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
      if (text[j] === "[") {
        const nl = text.indexOf("\n", j);
        const lineEnd = nl < 0 ? text.length : nl;
        const raw = text.slice(j, lineEnd).replace(/\r$/, "");
        const stripped = stripTomlLineComment(raw).trim();
        const array = stripped.startsWith("[[");
        const name = array
          ? canonicalizeTomlHeading(`[${stripped.replace(/^\s*\[\[/, "").replace(/\]\]\s*$/, "")}]`)
          : canonicalizeTomlHeading(raw);
        headings.push({ name, patchable: !array && name !== null, lineStart: i, lineEnd });
        i = lineEnd + (nl < 0 ? 0 : 1);
        continue;
      }
    }
    i += 1;
  }
  return headings
    .map((heading, index) => ({
      heading,
      end: index + 1 < headings.length ? headings[index + 1]!.lineStart : text.length,
    }))
    .filter((entry) => entry.heading.patchable && entry.heading.name)
    .map((entry) => ({
      name: entry.heading.name!,
      headingStart: entry.heading.lineStart,
      bodyStart: entry.heading.lineEnd + (text[entry.heading.lineEnd] === "\n" ? 1 : 0),
      end: entry.end,
    }));
}

/** Keys assigned at line start in a table body, including `"quoted"` keys. */
function tomlKeys(block: string): Set<string> {
  const keys = new Set<string>();
  type Mode = "out" | "basic" | "literal" | "mlbasic" | "mllit";
  let mode: Mode = "out";
  let lineStart = 0;
  let lineStartMode: Mode = "out";
  const take = (end: number) => {
    if (lineStartMode !== "out") return;
    const line = stripTomlLineComment(block.slice(lineStart, end));
    const eq = line.indexOf("=");
    if (eq > 0) keys.add(unquoteTomlKey(line.slice(0, eq)));
  };
  for (let i = 0; i < block.length; i++) {
    if (mode === "mlbasic") {
      if (block.startsWith('"""', i)) {
        mode = "out";
        i += 2;
      }
    } else if (mode === "mllit") {
      if (block.startsWith("'''", i)) {
        mode = "out";
        i += 2;
      }
    } else if (mode === "basic") {
      if (block[i] === "\\") i += 1;
      else if (block[i] === '"') mode = "out";
    } else if (mode === "literal") {
      if (block[i] === "'") mode = "out";
    } else if (block[i] === "#") {
      const nl = block.indexOf("\n", i);
      i = nl < 0 ? block.length : nl;
      if (nl < 0) break;
    } else if (block.startsWith('"""', i)) {
      mode = "mlbasic";
      i += 2;
    } else if (block.startsWith("'''", i)) {
      mode = "mllit";
      i += 2;
    } else if (block[i] === '"') {
      mode = "basic";
    } else if (block[i] === "'") {
      mode = "literal";
    }
    if (i < block.length && block[i] === "\n") {
      take(i);
      lineStart = i + 1;
      if (mode === "basic" || mode === "literal") mode = "out";
      lineStartMode = mode;
    }
  }
  take(block.length);
  return keys;
}

/** Whether `text` already has this table, ignoring quotes and trailing comments. */
function hasTomlTable(text: string, heading: string): boolean {
  const name = canonicalizeTomlHeading(heading);
  return name !== null && tomlTables(text).some((table) => table.name === name);
}

/** Insert missing keys into an existing table. Does not overwrite set values. */
function patchTomlTable(text: string, heading: string, rows: string[]): string {
  const name = canonicalizeTomlHeading(heading);
  if (!name) return text;
  const table = tomlTables(text).find((entry) => entry.name === name);
  if (!table) return text;
  const keys = tomlKeys(text.slice(table.bodyStart, table.end));
  const missing = rows.filter((row) => !keys.has(tomlRowKey(row)));
  if (!missing.length) return text;
  let insertAt = table.end;
  while (insertAt > table.bodyStart && (text[insertAt - 1] === "\n" || text[insertAt - 1] === "\r")) insertAt -= 1;
  const before = text.slice(0, insertAt);
  const after = text.slice(insertAt);
  const pad = before.endsWith("\n") || before.length === 0 ? "" : "\n";
  return `${before}${pad}${missing.join("\n")}${after.startsWith("\n") ? "" : "\n"}${after}`;
}

/** Cut every `[table]` whose canonical name (and body) match, heading to the
 *  next heading. Tables are cut from the end so earlier offsets stay valid. */
export function removeTomlTables(
  text: string,
  match: (name: string, body: string) => boolean,
): { text: string; removed: number } {
  const doomed = tomlTables(text).filter((table) => match(table.name, text.slice(table.bodyStart, table.end)));
  let next = text;
  for (const table of [...doomed].reverse()) next = next.slice(0, table.headingStart) + next.slice(table.end);
  return { text: doomed.length ? next.replace(/\n{3,}/g, "\n\n") : text, removed: doomed.length };
}

/** Read a TOML config Murage is about to edit; unreadable means refuse, not "empty". */
export function readTomlConfigForEdit(path: string, home: string): string | null {
  return readNativeConfigText(path, home);
}

/** Spec A3: drop the provider and model aliases written for a removed server. */
export function removeKimiLocalHost(host: LocalHost, env: Record<string, string | undefined> = process.env): "removed" | "absent" {
  const path = join(kimiDataRoot(env), "config.toml");
  const text = readTomlConfigForEdit(path, env.HOME || env.USERPROFILE || homedir());
  if (text === null) return "absent";
  const { text: next, removed } = removeTomlTables(
    text,
    (name) => name === `providers.${host.id}` || name.startsWith(`models.${host.id}/`),
  );
  if (!removed) return "absent";
  writeNativeConfigPrivate(path, next, env.HOME || env.USERPROFILE || homedir());
  return "removed";
}

/** Write [providers.host] + [models."host/alias"] so `kimi -m` hits the local host. */
export function ensureKimiInjectAlias(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  // Cloud home: the launcher renders config.toml without provider or model tables
  // (CLOUD-ENGINES-DESIGN.md r2 H1); the KIMI_MODEL_* overlay (applyKimiLocalModelEnv)
  // carries the route and session/new runs on it, so the turn passes no -m (spawnArgs).
  if (process.env.MURAGE_CLOUD_ROLE === "home") return modelId;
  const alias = `${inject.host}/${inject.model.replace(/\//g, "-")}`;
  const dataRoot = kimiDataRoot(env);
  mkdirSync(dataRoot, { recursive: true });
  const path = join(dataRoot, "config.toml");
  const home = env.HOME || env.USERPROFILE || homedir();
  let text = readNativeConfigText(path, home) ?? "";
  const original = text;
  const route = [`base_url = ${quoteToml(host.baseUrl)}`, `api_key = ${quoteToml(hostApiKey(host, env))}`];
  // A server the owner moved or gave another key: the table Murage wrote for it is written again, in whichever home this Kimi has.
  if (host.source === "added") {
    const name = `providers.${inject.host}`, own = tomlTables(text).find((table) => table.name === name);
    if (own && !route.every((row) => text.slice(own.bodyStart, own.end).split(/\r?\n/).includes(row))) text = removeTomlTables(text, (table) => table === name).text;
  }

  const providerHeading = `[providers.${inject.host}]`;
  const modelHeading = `[models.${quoteTomlKey(alias)}]`;
  const blocks: string[] = [];
  if (!hasTomlTable(text, providerHeading)) {
    blocks.push(
      [
        providerHeading,
        `type = "openai_legacy"`,
        ...route,
        "",
      ].join("\n"),
    );
  }
  // Kimi 0.36+ refuses openai_legacy as a wire protocol; ACP then
  // skips default-model binding and falls through to OAuth. Patch
  // aliases written before those keys existed; do not overwrite a
  // user's protocol or context size.
  // Spec T2: the window the server actually loaded, not a fixed 262k. A
  // model table the user (or an older Murage) already sized is left alone.
  const contextSize = localContextWindow(inject.host, inject.model) ?? KIMI_UNKNOWN_CONTEXT;
  if (hasTomlTable(text, modelHeading)) {
    text = patchTomlTable(text, modelHeading, [`protocol = "openai"`, `max_context_size = ${contextSize}`]);
  } else {
    blocks.push(
      [
        modelHeading,
        `provider = ${quoteToml(inject.host)}`,
        `model = ${quoteToml(inject.model)}`,
        `protocol = "openai"`,
        `max_context_size = ${contextSize}`,
        "",
      ].join("\n"),
    );
  }
  if (blocks.length) {
    const prefix = text && !text.endsWith("\n") ? `${text}\n\n` : text ? `${text}\n` : "";
    const contents = `${prefix}${blocks.join("\n")}`;
    writeNativeConfigPrivate(path, contents, home);
  } else if (text !== original) {
    writeNativeConfigPrivate(path, text, home);
  } else {
    keepNativeConfigPrivate(path);
  }
  return alias;
}

/** Kimi's argv. r3 M2: on a Cloud home a routed (local inject) turn passes no -m; the
 *  KIMI_MODEL_* variables name the model and session/new uses it (the launcher renders
 *  no [models] table there). An ordinary model keeps -m. */
export function kimiSpawnArgs(model: string | undefined): string[] {
  if (model && process.env.MURAGE_CLOUD_ROLE === "home" && decodeInjectId(model)) return ["acp"];
  return [...(model ? ["-m", model] : []), "acp"];
}

/** Env keys Kimi 0.36+ reads to synthesize an in-memory default model.
 *  ACP `session/new` runs auth readiness against `default_model`, not `-m`.
 *  Without a default, a missing/expired `kimi login` becomes
 *  "Authentication required" even when the picker is a local host. */
const KIMI_MODEL_ENV = [
  "KIMI_MODEL_NAME",
  "KIMI_MODEL_API_KEY",
  "KIMI_MODEL_BASE_URL",
  "KIMI_MODEL_PROVIDER_TYPE",
  "KIMI_MODEL_DISPLAY_NAME",
] as const;

/** Overlay a local inject as Kimi's in-memory default. Does not write
 *  config.toml — Kimi strips these reserved entries on persist. */
export function applyKimiLocalModelEnv(
  env: Record<string, string | undefined>,
  modelId: string | undefined,
): void {
  const inject = decodeInjectId(modelId);
  if (!inject) return;
  const host = localHost(inject.host);
  if (!host) return;
  env.KIMI_MODEL_NAME = inject.model;
  env.KIMI_MODEL_API_KEY = hostApiKey(host, env);
  env.KIMI_MODEL_BASE_URL = host.baseUrl;
  // Env overlay accepts openai | anthropic | kimi — not the toml
  // openai_legacy type we write for the on-disk provider row.
  env.KIMI_MODEL_PROVIDER_TYPE = "openai";
  env.KIMI_MODEL_DISPLAY_NAME = `${inject.model} (${host.label})`;
}

/** Drop leftover shell `KIMI_MODEL_*` so they cannot steal a cloud turn. */
function stripKimiModelEnv(env: Record<string, string | undefined>): void {
  for (const key of KIMI_MODEL_ENV) delete env[key];
}

function readKimiModelCatalog(env: Record<string, string | undefined>): ModelCatalog {
  const dataRoot = kimiDataRoot(env);
  let text = "";
  try {
    text = readFileSync(join(dataRoot, "config.toml"), "utf8");
  } catch {
    return STATIC_KIMI_MODELS;
  }
  const options = STATIC_KIMI_MODELS.options.map((o) => ({ ...o }));
  const seen = new Set(options.map((o) => o.id));
  let current: { slug: string; name?: string } | null = null;
  const flush = () => {
    if (!current || !SLUG.test(current.slug) || seen.has(current.slug) || isLocalInjectAlias(current.slug)) {
      current = null;
      return;
    }
    seen.add(current.slug);
    options.push({ id: current.slug, label: current.name || current.slug, custom: true });
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    if ((stripped.startsWith("[model.") || stripped.startsWith("[models.")) && stripped.endsWith("]")) {
      flush();
      let inner = stripped.replace(/^\[models?\./, "").slice(0, -1);
      if (inner.startsWith('"') && inner.endsWith('"')) inner = inner.slice(1, -1);
      current = { slug: inner };
      continue;
    }
    if (stripped.startsWith("[")) {
      flush();
      continue;
    }
    if (!stripped || stripped.startsWith("#") || !stripped.includes("=")) continue;
    const eq = stripped.indexOf("=");
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (current && (key === "name" || key === "label") && value) current.name = value;
  }
  flush();
  return { default: STATIC_KIMI_MODELS.default, options };
}

export const KIMI_LOGIN_NOTE = "Kimi Code CLI is not signed in. Outside mainland China: kimi login --region global. Mainland China: kimi login --region mainland-cn. Run one in a terminal.";

const support: AcpSupport = {
  driverKind: "kimiAgent",
  // U05: KIMI_MODEL_BASE_URL, else the providers in the Kimi data root config.toml, else Kimi's own backend.
  fluxReach: (env) => engineReach(env, { hostEnv: ["KIMI_MODEL_BASE_URL"], configFiles: [join(kimiDataRoot(env), "config.toml")], compiledDefault: "https://api.kimi.com/coding/v1" }),
  // Kimi answers initialize with mcpCapabilities and takes the servers handed
  // at session/new (kimi-code 0.29.1, file header), with no readiness signal.
  mcpListedWait: true,
  sessionMcpServers: servers => budgetMcpServers(servers, KIMI_SCHEMA_LIMIT),
  displayName: "Kimi",
  // Aliases from the CLI's own catalog (~/.kimi-code/config.toml
  // [models."kimi-code/…"] — `kimi provider list` reports the same four).
  models: STATIC_KIMI_MODELS,
  resolveModels: (env) => mergeLocalInject(readKimiModelCatalog(env), env),
  defaultCli: "kimi",
  nativeSource: "kimi.acp",
  // Kimi Code 2.2.0 signs in to the mainland-cn region (kimi.com) by default, so
  // a user outside China needs --region global (kimi.ai). Both are offered.
  loginNote: KIMI_LOGIN_NOTE,

  // Official installers put the binary on PATH without requiring an existing
  // Node install. Keep the commands platform-specific so Windows never gets a
  // POSIX-only curl|bash instruction.
  install: {
    command: {
      darwin: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
      linux: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
      win32: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    },
    docsUrl: "https://moonshotai.github.io/kimi-code/en/guides/getting-started.html",
    // Murage types this command for the person, so it defaults to global (kimi.ai).
    signInCommand: "kimi login --region global",
  },

  // -m is a global commander option and must precede the `acp` subcommand
  // (verified against 0.29.1).
  resolveTurnModel: (model, env) => (model ? ensureKimiInjectAlias(model, env) : model),
  spawnArgs: (_config, turn) => kimiSpawnArgs(turn.model),

  // Subscription CLI: a leaked Moonshot/Kimi API key must not flip billing
  // to pay-as-you-go inside the spawned agent (mirrors claude/grok).
  transformEnv: (env) => {
    delete env.MOONSHOT_API_KEY;
    delete env.KIMI_API_KEY;
    // A leftover shell overlay would steal every Kimi turn, including
    // subscription models. applyTurnEnv puts the inject back per turn.
    stripKimiModelEnv(env);
  },
  applyTurnEnv: (env, { requestedModel }) => {
    applyKimiLocalModelEnv(env, requestedModel);
  },

  // The only advertised authMethod is {id:"login", type:"terminal"} — a
  // device-code flow that cannot be driven over ACP. Never pick it; ride
  // the ambient login from a prior `kimi login` instead.
  pickAuthMethod: () => null,
  authFailure: "continue",
  // Match the child CLI's own data-root precedence. A custom instance HOME or
  // KIMI_CODE_HOME must not be checked against the server user's home instead.
  isAuthenticated: (env) => kimiSignedIn(env),
  // kimiSignedIn's undefined means the check could not tell (unreadable folder,
  // a cap or the deadline): show unverified, never signed in.
  authUnknownIsUnverified: true,
  signInAnswerIsLocalHint: true,

  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

/** The support table, for the per-engine Flux reach tests (U05). */
export const kimiAcpSupport = support;
export const KimiAgentDriver = createAcpDriver(support);
