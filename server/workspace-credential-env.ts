// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The workspace credential names and the strip that keeps them out of child environments. No imports and no side
// effects: env-path.ts is its own bundle entry and must not load config.ts (H110). config.ts re-exports all of it.

/** Env names of every workspace credential this process may be holding —
 * injected at boot by the desktop shell or exported by a developer. Spawned
 * engine CLIs must never inherit them: the one driver that consumes a given
 * secret receives it through instanceConfigs() narrowing, and to every other
 * child these are someone else's keys riding along in `...process.env`. */
export const WORKSPACE_CREDENTIAL_ENV = [
  // An explicitly pinned developer proof is still operator authority, not an
  // engine credential. Never pass it into tool/agent child environments.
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
  // Muse Code's Meta key. On both strip lists so no other engine or tool
  // child inherits it; the museCode driver adds it back from its own
  // instance env only.
  "META_API_KEY",
  "MURAGE_TTS_KEY",
  "MURAGE_OPENAI_IMAGE_KEY",
  "MURAGE_MODEL_PROVIDER_CONNECTIONS",
  "MURAGE_MODEL_PROVIDER_COMMIT_TOKEN",
  "MURAGE_TELEGRAM_BOT_TOKEN",
  "MURAGE_DISCORD_BOT_TOKEN",
  "MURAGE_SLACK_APP_TOKEN",
  "MURAGE_SLACK_BOT_TOKEN",
  // The WhatsApp auth key reaches the bridge over IPC only. A developer's exported copy must never ride into an engine child
  // (design 3.3). Deliberately not a WORKSPACE_CREDENTIALS row: it has no config home.
  "MURAGE_WHATSAPP_AUTH_KEY",
  "MURAGE_TAVILY_SEARCH_KEY",
  "MURAGE_EXA_SEARCH_KEY",
  "MURAGE_FIRECRAWL_SEARCH_KEY",
  // Flux Router. The whole point of listing it: the raw workspace key must
  // never ride into a spawned CLI's env. Routing injects it post-strip.
  "FLUX_API_KEY",
  "MURAGE_FLUX_AMBIENT_KEY",
  "MURAGE_FLUX_CONNECTION_ALIASES",
  "COMPOSIO_API_KEY",
  "MURAGE_COMPOSIO_BROKER_TOKEN",
  // The FluxRouter connected-apps broker token. Engines DO receive the Flux
  // API key (it routes their models), so the connected-apps credential is a
  // separate token that stays in the harness; per-bot app policy is enforced
  // only there.
  "MURAGE_FLUX_COMPOSIO_BROKER_TOKEN",
  // Header values, link secrets and access tokens of servers added by link.
  // The harness reads them once at boot and deletes the variable; no child
  // process ever inherits it (spec MCP-LINK 3.4).
  "MURAGE_MCP_SERVER_SECRETS",
  "MURAGE_MCP_COMMIT_TOKEN",
  // The email keys and the email:owner token (server/email/email-secrets.ts): read once at boot and deleted.
  "MURAGE_EMAIL_SECRETS",
  // The phone-call key (server/phone-calls/phone-secrets.ts, BOT-CALLS-1020 3a): desktop shell only, read once and deleted.
  "MURAGE_PHONE_CALL_SECRETS",
  // Harness-private filesystem hints are not credentials themselves, but
  // exposing them to a shell-capable agent points straight at app-owned
  // state. The built-in browser master is delivered privately in memory.
  "MURAGE_BROWSER_CONNECTION",
  "MURAGE_USER_DATA",
] as const;

/** Delete `names` from a child-process env (in place). Windows environment
 * names are case-insensitive: `{ ...process.env }` keeps whatever casing the
 * variable was set with, so a `Flux_Api_Key` would survive an exact-name
 * delete and reach the child as FLUX_API_KEY (upstream #1620). */
export function deleteEnvNames(env: Record<string, string | undefined>, names: Iterable<string>, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") { for (const key of names) delete env[key]; return; }
  const folded = new Set(Array.from(names, name => name.toUpperCase()));
  for (const key of Object.keys(env)) if (folded.has(key.toUpperCase())) delete env[key];
}

/** Drop every workspace credential from a child-process env (in place). */
export function stripWorkspaceCredentialEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  deleteEnvNames(env, WORKSPACE_CREDENTIAL_ENV, platform);
}
