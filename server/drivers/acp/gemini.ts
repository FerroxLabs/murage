import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
// Gemini CLI harness support — Google's `gemini` CLI over ACP stdio
// (`gemini --acp`). Rides the generic runtime in acp/core.ts.
//
// RETIRED FROM THE DEFAULT FLEET: Google stopped serving Gemini CLI requests
// for the free/Pro/Ultra tiers on 2026-06-18 and pointed everyone at the
// Antigravity CLI (see drivers/antigravity.ts), so this only reaches a model
// on an enterprise licence. Kept registered for exactly that case — add
// {"instances": {"gemini": {"driver": "geminiAgent"}}} to config.json.
//
// Auth reality since 2026-06-18 (#28): consumer "Login with Google" no
// longer serves the Gemini CLI — consumer tiers route through Antigravity,
// and the login that produced ~/.gemini/oauth_creds.json stopped working
// for them. The remaining paths are a GEMINI_API_KEY, Vertex, or an
// enterprise Code Assist licence (whose OAuth refresh still works). The
// driver cannot tell a consumer from an enterprise file locally, so the
// file check only counts a *live-looking* credential (unexpired access
// token, or a refresh token the CLI may still be able to use) and the
// login note names the three real paths instead of the retired login.
//
// Auth is intentionally lenient (authFailure "continue"): the CLI may run
// off an ambient login, so we attempt the advertised authenticate method
// but never hard-fail the turn on it, unlike Grok's subscription-bound
// cached_token.
//
// NOTE: untested against a live `gemini` CLI on this machine (not installed);
// the ACP flag + auth method ids follow the published Gemini CLI ACP contract
// and should be re-verified end-to-end once the CLI is present.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createAcpDriver, type AcpSupport } from "./core.ts";
import { loginFileThere } from "../../engine-account-env.ts";
import { isolateGeminiFromPersonalSetup, ownerGeminiHome } from "./gemini-isolation.ts";
import { engineReach } from "../../flux-engine-reach.ts";

// Prefer an explicit key method, then personal OAuth, then Vertex — but fall
// back to whatever the CLI advertises so a new method id still works.
const AUTH_PREFERENCE = ["gemini-api-key", "oauth-personal", "vertex-ai"];

/** A stored oauth_creds.json only counts when it looks alive: the access
 * token has not passed its expiry_date, or a refresh token is present that
 * an enterprise licence may still redeem. A stale consumer credential —
 * the common case since 2026-06-18 — reads as not signed in, which is the
 * truthful answer for an engine that would fail its first turn anyway. */
function liveOauthCredential(env: Record<string, string | undefined>): boolean | undefined {
  const path = join(ownerGeminiHome(env), ".gemini", "oauth_creds.json");
  const there = loginFileThere(path);
  if (!there) return there;
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return undefined; }
  try {
    const creds = registerBusyloopPayloadSite("read", JSON.parse(raw)) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expiry_date?: unknown;
    };
    if (typeof creds.access_token !== "string" || creds.access_token.trim().length === 0) return false;
    const hasRefresh = typeof creds.refresh_token === "string" && creds.refresh_token.trim().length > 0;
    if (creds.expiry_date !== undefined) {
      if (typeof creds.expiry_date !== "number" || !Number.isFinite(creds.expiry_date)) return false;
      return Date.now() < creds.expiry_date || hasRefresh;
    }
    // no recorded expiry — treat possession of the credential as the signal
    return true;
  } catch {
    return false;
  }
}

const nonBlank = (value: string | undefined): boolean => Boolean(value?.trim());

/** The credential check as a named function, so the support entry and the
 * exported test surface are the same implementation, not a self-call.
 * Config is unused — kept to match the AcpSupport signature. */
export function geminiIsAuthenticated(env: Record<string, string | undefined>): boolean | undefined {
  return nonBlank(env.GEMINI_API_KEY) || nonBlank(env.GOOGLE_API_KEY) || liveOauthCredential(env);
}

const support: AcpSupport = {
  driverKind: "geminiAgent",
  // U05: Gemini CLI talks to Google unless GOOGLE_GEMINI_BASE_URL says otherwise (the personal setup is isolated).
  fluxReach: (env) => engineReach(env, { hostEnv: ["GOOGLE_GEMINI_BASE_URL"], compiledDefault: "https://generativelanguage.googleapis.com" }),
  // Gemini merges the servers handed at session/new into its own mcpServers and
  // starts them (gemini-isolation.ts, rig 0.47.0), with no readiness signal.
  mcpListedWait: true,
  displayName: "Gemini",
  asksBeforeReads: true,
  // Every id below was read back from Google's own
  // generativelanguage /v1beta/models on 2026-09-04, filtered to rows that
  // support generateContent -- not typed from a changelog. 3.8 Flash is the
  // newest and the default (Google already serves 3.7 requests with it). The 2.5 rows stay because Google
  // still serves them and a saved bot may still name one.
  models: {
    default: "gemini-3.8-flash",
    options: [
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
      { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
      { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
      { id: "gemini-3.1-pro-preview-customtools", label: "Gemini 3.1 Pro Custom Tools" },
      { id: "gemini-3-pro-preview", label: "Gemini 3 Pro Preview" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview" },
      { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      // Published in google-gemini/gemini-cli packages/core/src/config/models.ts.
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
      { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemma-4-31b-it", label: "Gemma 4 31B IT" },
      { id: "gemma-4-26b-a4b-it", label: "Gemma 4 26B A4B IT" },
    ],
  },
  defaultCli: "gemini",
  catalogArgs: () => ["--acp"],
  nativeSource: "gemini.acp",
  install: {
    command: {
      darwin: "npm install -g @google/gemini-cli",
      linux: "npm install -g @google/gemini-cli",
      win32: "npm install -g @google/gemini-cli",
    },
    docsUrl: "https://geminicli.com/docs/get-started/",
    needsNode: true,
    nodeMinimum: "20",
  },
  loginNote:
    "Gemini CLI needs a GEMINI_API_KEY, a Vertex AI setup, or an enterprise Code Assist login: consumer Google logins stopped working on 2026-06-18 (use the Antigravity engine for those accounts)",

  // --acp is the stable Gemini CLI surface. --experimental-acp remains an
  // alias for older releases, but using it now emits a deprecation warning.
  spawnArgs: (_config, turn) => ["--acp", ...(turn.noLimits ? ["--approval-mode", "default"] : []), ...(turn.model ? ["-m", turn.model] : [])],
  credentialEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  // The owner's personal MCP servers, hooks, skills, agents, policies, extensions
  // and instruction files stay out of bot turns (see gemini-isolation.ts).
  transformEnv: (env) => isolateGeminiFromPersonalSetup(env),
  // A turn's own bot gets its own scope (the shared one above serves probes with no bot).
  scopeKind: "gemini",
  applyMountEnv: (env, { botId, noLimits }) => isolateGeminiFromPersonalSetup(env, botId, true, noLimits),
  scopeRoot: (env) => env.GEMINI_CLI_HOME,

  pickAuthMethod: (methods) => {
    const ids = methods.map((m) => m.id).filter((id): id is string => typeof id === "string");
    for (const pref of AUTH_PREFERENCE) if (ids.includes(pref)) return pref;
    return ids[0] ?? null;
  },
  authFailure: "continue",

  // transformEnv has put the scope built from the desktop's folder here.
  accountRoot: { name: "GEMINI_CLI_HOME", of: (env) => env.GEMINI_CLI_HOME },
  isAuthenticated: geminiIsAuthenticated,
  authUnknownIsUnverified: true,

  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

/** The support table, for the per-engine Flux reach tests (U05). */
export const geminiAcpSupport = support;
export const GeminiAgentDriver = createAcpDriver(support);
