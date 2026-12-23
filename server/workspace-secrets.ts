// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The server's half of electron/launch-secret.mjs moveWorkspaceSecrets (H110 F1). The packaged desktop hands every
// saved secret over the private parent port in ONE message, never as fork environment: a start environment stays
// readable at /proc/<server>/environ for the server's whole life, by every same-user command a bot runs. The map is
// held here, in memory, and every reader and writer of those names goes through `credentialEnv`, never process.env.
//
// No top-level await here (q1026-foldkey): config.ts imports this module, so nearly every bundled command in dist-server
// would turn async at load, and the bundled --memory-reset-hidden-rules exited 0 with its work never started. The take
// starts at import (the port listener and the scrub of the _VIA name happen as early as before); the server entry
// (index.ts) awaits workspaceSecretsReady before its first loadConfig. Only the server is ever started with the _VIA.
// Three cases:
//   no _VIA          headless, Docker, development: they keep their environment (named limit H110b, a separate user
//                    for bots), and credentialEnv IS process.env, exactly as before.
//   delivered        credentialEnv is the delivered map; process.env never holds a key.
//   never delivered  (timeout, an old parent) the keys read as "could not read your keys"
//                    (MURAGE_CREDENTIAL_STORE=unavailable), never as "no keys", and credentialsUndelivered fences
//                    every save that would replace the stored copy with this empty view (server/index.ts).
// Deleting a name from process.env after reading it would not help: /proc/<pid>/environ shows the start block.
import { takeLaunchSecret } from "./launch-secret.ts";

export const WORKSPACE_SECRETS = "MURAGE_WORKSPACE_SECRETS";

function parseSecrets(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const map: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) if (typeof value === "string") map[name] = value;
    return map;
  } catch { return undefined; }
}

const viaPort = process.env[`${WORKSPACE_SECRETS}_VIA`] !== undefined;

/** Where every workspace secret name (config.ts WORKSPACE_CREDENTIAL_ENV) is read and written. Filled in place once
 * the port delivers (empty until then: index.ts awaits workspaceSecretsReady before anything reads a key). */
export const credentialEnv: NodeJS.ProcessEnv = viaPort ? {} : process.env;

/** True when the parent named the port and the secrets never came: nothing may be saved from this empty view. */
export let credentialsUndelivered = false;

export const workspaceSecretsReady: Promise<void> = viaPort
  ? takeLaunchSecret(WORKSPACE_SECRETS).then((raw) => {
    const delivered = parseSecrets(raw);
    if (delivered) { Object.assign(credentialEnv, delivered); return; }
    credentialsUndelivered = true;
    process.env.MURAGE_CREDENTIAL_STORE = "unavailable";
    process.env.MURAGE_CREDENTIAL_STORE_CAUSE = "timeout";
  })
  : Promise.resolve();
