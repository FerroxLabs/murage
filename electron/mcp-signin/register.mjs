// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Dynamic client registration (RFC 7591, MCP-LINK 3.7 step 4). Murage is a
// public native client: no secret asked for unless the server takes only apps
// that have one, one loopback redirect. A stored
// registration is reused for the same issuer while the loopback port is the one
// it was registered with; a different port means a new registration, because
// many servers match the redirect exactly.
import { guardedRequest } from "../../shared/guarded-http.mjs";
import { LIMITS } from "../../shared/remote-mcp-url.mjs";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const clientText = (value) => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\0]/.test(value);

/** The stored registration if it can be used for this issuer and port. One that has a secret is used only while the
 * token and sign-out addresses are the ones it was issued for: a moved address gets a new registration, never the old secret. */
export function reusableClient(oauth, discovery, port) {
  if (!isRecord(oauth) || oauth.issuer !== discovery.issuer || oauth.redirectPort !== port || !clientText(oauth.clientId)) return null;
  if (oauth.clientSecret && (oauth.tokenEndpoint !== discovery.tokenEndpoint || (oauth.revocationEndpoint ?? null) !== (discovery.revocationEndpoint ?? null))) return null;
  return { clientId: oauth.clientId, ...(clientText(oauth.clientSecret) ? { clientSecret: oauth.clientSecret } : {}) };
}

/** Client details the owner typed for an app they registered themselves (B98).
 * Never trims or shortens: a value that does not fit is refused with a reason. */
export function checkOwnClient(input) {
  const clientId = input?.clientId, clientSecret = input?.clientSecret;
  if (typeof clientId !== "string" || !clientId) return { ok: false, field: "clientId", reason: "empty" };
  if (!clientText(clientId)) return { ok: false, field: "clientId", reason: clientId.length > 512 ? "long" : "characters" };
  if (clientSecret === undefined || clientSecret === "") return { ok: true, clientId };
  if (typeof clientSecret !== "string" || !clientText(clientSecret)) {
    return { ok: false, field: "clientSecret", reason: typeof clientSecret === "string" && clientSecret.length > 512 ? "long" : "characters" };
  }
  return { ok: true, clientId, clientSecret };
}

const trimSlash = (value) => typeof value === "string" ? value.replace(/\/$/, "") : value;

/** The owner's own app when it was saved for exactly these sign-in addresses
 * (issuer, authorize, token and revocation endpoints, pinned at enrollment), with
 * the one port its redirect was shown for; else null. A server that moves its
 * token endpoint never receives the owner's secret. */
export function preRegisteredClient(oauth, discovery) {
  if (!isRecord(oauth) || oauth.preRegistered !== true || !isRecord(discovery) || !clientText(oauth.clientId)) return null;
  if (trimSlash(oauth.issuer) !== trimSlash(discovery.issuer)) return null;
  if (oauth.authorizationEndpoint !== discovery.authorizationEndpoint || oauth.tokenEndpoint !== discovery.tokenEndpoint) return null;
  if ((oauth.pinnedRevocationEndpoint ?? null) !== (discovery.revocationEndpoint ?? null)) return null;
  const port = oauth.redirectPort;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (oauth.clientSecret !== undefined && !clientText(oauth.clientSecret)) return null;
  return { clientId: oauth.clientId, redirectPort: port, ...(oauth.clientSecret ? { clientSecret: oauth.clientSecret } : {}) };
}

export function registrationBody(redirectUri, wantsSecret = false) {
  return {
    client_name: "Murage",
    application_type: "native",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: wantsSecret ? "client_secret_post" : "none",
  };
}

/**
 * @returns {Promise<{ ok: true, clientId: string, clientSecret?: string } | { ok: false, error: "no-registration" | "network" | "bad-client" }>}
 */
export async function registerClient({ registrationEndpoint, redirectUri, wantsSecret, local, request = guardedRequest, signal }) {
  let response;
  try {
    response = await request({
      url: registrationEndpoint, method: "POST", kind: "register", mode: "request", confirmed: local ?? null,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(registrationBody(redirectUri, wantsSecret)), maxBytes: LIMITS.registerBytes, signal,
    });
  } catch {
    return { ok: false, error: "network" };
  }
  if (response.status >= 500) return { ok: false, error: "network" };
  if (response.status !== 200 && response.status !== 201) return { ok: false, error: "no-registration" };
  let json = null;
  try { json = JSON.parse(Buffer.from(response.body).toString("utf8")); } catch { json = null; }
  if (!isRecord(json) || !clientText(json.client_id)) return { ok: false, error: "no-registration" };
  // A secret Murage cannot hold is refused, never dropped: signing in without it
  // would fail later at the token step with no reason shown.
  if (json.client_secret !== undefined && json.client_secret !== null && json.client_secret !== "" && !clientText(json.client_secret)) {
    return { ok: false, error: "bad-client" };
  }
  return { ok: true, clientId: json.client_id, ...(json.client_secret ? { clientSecret: json.client_secret } : {}) };
}
