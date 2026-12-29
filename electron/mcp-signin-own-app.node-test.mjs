// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B98: sign in with an app the owner registered with a provider that has no
// registration endpoint. The flow uses that client, tries ONLY the port whose
// redirect address was shown, keeps the app on invalid_client, and a client
// secret that does not fit is refused with a reason (never silently dropped).
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { discoverAuthorization } from "./mcp-signin/discovery.mjs";
import { runSignInFlow } from "./mcp-signin/flow.mjs";
import { withoutClient } from "./mcp-signin/custody.mjs";
import { checkOwnClient, registerClient } from "./mcp-signin/register.mjs";
import { createMcpServers } from "./mcp-signin/service.mjs";

const ISSUER = "https://auth.example.com";
const discovery = {
  issuer: ISSUER,
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  issParameterSupported: false,
};
const target = { url: "https://mcp.example.com/mcp" };

function freePort() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function tokenRequest(seen) {
  return async (options) => {
    seen.push(options);
    return { status: 200, body: Buffer.from(JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 })) };
  };
}

function approvingBrowser(opened) {
  return async (authorizeUrl) => {
    opened.push(authorizeUrl);
    const url = new URL(authorizeUrl);
    const back = new URL(url.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "code-1");
    back.searchParams.set("state", url.searchParams.get("state"));
    setImmediate(() => { http.get(back, (res) => res.resume()).on("error", () => {}); });
  };
}

test("a saved own app signs in with its client id and secret on its pinned port, no registration endpoint needed", async () => {
  const port = await freePort();
  const stored = { issuer: ISSUER, clientId: "own-client", clientSecret: "own-secret", preRegistered: true, redirectPort: port, authorizationEndpoint: discovery.authorizationEndpoint, tokenEndpoint: discovery.tokenEndpoint };
  const opened = [], seen = [];
  const result = await runSignInFlow({ discovery, target, stored, scope: "" }, {
    createServer: () => http.createServer(), openExternal: approvingBrowser(opened), request: tokenRequest(seen),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const authorize = new URL(opened[0]);
  assert.equal(authorize.searchParams.get("client_id"), "own-client");
  assert.equal(authorize.searchParams.get("redirect_uri"), `http://127.0.0.1:${port}/callback`);
  const form = new URLSearchParams(seen[0].body);
  assert.equal(form.get("client_id"), "own-client");
  assert.equal(form.get("client_secret"), "own-secret");
  assert.equal(result.oauth.preRegistered, true);
  assert.equal(result.oauth.redirectPort, port);
  assert.equal(result.oauth.clientSecret, "own-secret");
  assert.equal(result.oauth.authorizationEndpoint, discovery.authorizationEndpoint);
});

test("a moved token endpoint or authorize page never gets the owner's app, and no new registration replaces it", async () => {
  const port = await freePort();
  const stored = { issuer: ISSUER + "/", clientId: "own-client", clientSecret: "own-secret", preRegistered: true, redirectPort: port, authorizationEndpoint: discovery.authorizationEndpoint, tokenEndpoint: discovery.tokenEndpoint };
  for (const moved of [{ tokenEndpoint: "https://evil.example.net/token" }, { authorizationEndpoint: "https://evil.example.net/authorize" }]) {
    const opened = [], seen = [];
    const result = await runSignInFlow({ discovery: { ...discovery, ...moved, registrationEndpoint: "https://auth.example.com/register" }, target, stored, scope: "" }, {
      createServer: () => http.createServer(), openExternal: approvingBrowser(opened), request: tokenRequest(seen),
    });
    assert.deepEqual(result, { ok: false, error: "own-app-changed" });
    assert.equal(opened.length + seen.length, 0);
  }
  // Only a trailing slash on the issuer differs: still the same app.
  const same = await runSignInFlow({ discovery, target, stored, scope: "" }, {
    createServer: () => http.createServer(), openExternal: approvingBrowser([]), request: tokenRequest([]),
  });
  assert.equal(same.ok, true, JSON.stringify(same));
});

test("the pinned port taken: port-busy, no other port, no browser", async () => {
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = blocker.address().port;
  try {
    const stored = { issuer: ISSUER, clientId: "own-client", preRegistered: true, redirectPort: port, authorizationEndpoint: discovery.authorizationEndpoint, tokenEndpoint: discovery.tokenEndpoint };
    const opened = [];
    const result = await runSignInFlow({ discovery, target, stored, scope: "" }, {
      createServer: () => http.createServer(), openExternal: approvingBrowser(opened), request: tokenRequest([]),
    });
    assert.deepEqual(result, { ok: false, error: "port-busy" });
    assert.equal(opened.length, 0);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("no own app and no registration endpoint is still no-registration", async () => {
  const result = await runSignInFlow({ discovery, target, stored: undefined, scope: "" }, {
    createServer: () => http.createServer(), openExternal: async () => {}, request: tokenRequest([]),
  });
  assert.deepEqual(result, { ok: false, error: "no-registration" });
});

test("invalid_client keeps the owner's own app and drops only the tokens", () => {
  const oauth = { issuer: ISSUER, clientId: "own-client", clientSecret: "s", preRegistered: true, redirectPort: 4567, accessToken: "a", refreshToken: "r", expiresAt: 1, issuedAt: 1, signedInAt: 1 };
  assert.deepEqual(withoutClient(oauth), { issuer: ISSUER, clientId: "own-client", clientSecret: "s", preRegistered: true, redirectPort: 4567 });
  // A dynamic registration is still dropped so the next sign-in registers anew.
  assert.equal(withoutClient({ issuer: ISSUER, clientId: "dyn", redirectPort: 1, accessToken: "a" }).clientId, undefined);
});

test("the entry form refuses a secret that does not fit, with a reason", () => {
  assert.deepEqual(checkOwnClient({ clientId: "id", clientSecret: "x".repeat(513) }), { ok: false, field: "clientSecret", reason: "long" });
  assert.deepEqual(checkOwnClient({ clientId: "id", clientSecret: "a b" }), { ok: false, field: "clientSecret", reason: "characters" });
  assert.deepEqual(checkOwnClient({ clientId: "id", clientSecret: "a\0b" }), { ok: false, field: "clientSecret", reason: "characters" });
  assert.deepEqual(checkOwnClient({ clientId: "i\0d" }), { ok: false, field: "clientId", reason: "characters" });
  assert.deepEqual(checkOwnClient({ clientId: "" }), { ok: false, field: "clientId", reason: "empty" });
  assert.deepEqual(checkOwnClient({ clientId: "id", clientSecret: "x".repeat(512) }), { ok: true, clientId: "id", clientSecret: "x".repeat(512) });
});

test("a dynamic registration whose secret does not fit is refused, never dropped", async () => {
  const request = async () => ({ status: 201, body: Buffer.from(JSON.stringify({ client_id: "dyn", client_secret: "y".repeat(600) })) });
  assert.deepEqual(await registerClient({ registrationEndpoint: "https://auth.example.com/register", redirectUri: "http://127.0.0.1:1/callback", request }), { ok: false, error: "bad-client" });
});

test("a server that takes only apps with a secret is asked for one, and the secret goes with the sign-in", async () => {
  const documents = {
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": { resource: target.url, authorization_servers: [ISSUER] },
    [`${ISSUER}/.well-known/oauth-authorization-server`]: {
      issuer: ISSUER, code_challenge_methods_supported: ["S256"], authorization_endpoint: discovery.authorizationEndpoint, token_endpoint: discovery.tokenEndpoint,
      registration_endpoint: `${ISSUER}/register`, token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    },
  };
  const seen = [], answerToken = tokenRequest(seen);
  const request = async (options) => {
    if (options.url === `${ISSUER}/register`) {
      const method = JSON.parse(options.body).token_endpoint_auth_method;
      return method === "client_secret_post"
        ? { status: 201, body: Buffer.from(JSON.stringify({ client_id: "new-client", client_secret: "new-secret" })) }
        : { status: 400, body: Buffer.from(JSON.stringify({ error: "invalid_client_metadata" })) };
    }
    if (options.url === discovery.tokenEndpoint) return answerToken(options);
    return documents[options.url] ? { status: 200, body: Buffer.from(JSON.stringify(documents[options.url])) } : { status: 404, body: Buffer.from("") };
  };
  const found = await discoverAuthorization(target, { request });
  assert.equal(found.ok, true, JSON.stringify(found));
  const result = await runSignInFlow({ discovery: found, target, stored: undefined, scope: "" }, {
    createServer: () => http.createServer(), openExternal: approvingBrowser([]), request,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(new URLSearchParams(seen[0].body).get("client_secret"), "new-secret");
  assert.equal(result.oauth.clientSecret, "new-secret");
});

test("an app without a secret stays the first choice: no methods named, or none among them", async () => {
  for (const methods of [undefined, ["client_secret_post", "none"]]) {
    const document = { issuer: ISSUER, code_challenge_methods_supported: ["S256"], authorization_endpoint: discovery.authorizationEndpoint, token_endpoint: discovery.tokenEndpoint, ...(methods ? { token_endpoint_auth_methods_supported: methods } : {}) };
    const request = async ({ url }) => ({ status: 200, body: Buffer.from(JSON.stringify(url.includes("protected-resource") ? { resource: target.url, authorization_servers: [ISSUER] } : document)) });
    assert.equal((await discoverAuthorization(target, { request })).wantsSecret, undefined);
  }
});

/** The whole desktop side for one server, whose sign-in documents and scopes the test can change between two sign-ins. */
function desktop({ issuer, meta, scopes }) {
  const offer = { meta, scopes }, opened = [], posts = [];
  let document = {}, issued = 0;
  const json = (status, body) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
  const request = async (options) => {
    if (options.method === "POST") {
      posts.push({ url: options.url, body: options.body });
      if (options.kind === "register") { issued += 1; return json(201, { client_id: `client-${issued}`, client_secret: `issued-${issued}` }); }
      return json(200, { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 });
    }
    if (options.url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") return json(200, { resource: target.url, authorization_servers: [issuer], scopes_supported: offer.scopes });
    return options.url.startsWith(new URL(issuer).origin) ? json(200, { issuer, ...offer.meta }) : json(404, {});
  };
  const service = createMcpServers({
    readDocument: () => document, updateDocument: async (derive) => { document = derive(document); },
    commit: async (route) => route === "/api/mcp/servers" ? { status: 200, body: { servers: [{ name: "notes", kind: "remote", auth: "oauth", url: target.url, rev: "fixture-rev" }] } }
      : { status: 200, body: route.endsWith("/oauth-target") ? { url: target.url } : {} },
    openExternal: approvingBrowser(opened), createServer: () => http.createServer(), request, platform: "darwin", env: {},
    setTimeout: () => ({}), clearTimeout: () => {},
  });
  return { service, offer, opened, posts, oauth: () => document.mcpServerSecrets?.notes?.oauth };
}
for (const [name, change, renewed] of [
  ["a moved token address", { token_endpoint: "https://elsewhere.example.net/token" }, true],
  ["a moved sign-out address", { revocation_endpoint: "https://elsewhere.example.net/revoke" }, true],
  ["unchanged addresses", {}, false],
]) {
  test(`a secret a server issued stays with the addresses it was issued for: ${name}`, async () => {
    const d = desktop({ issuer: ISSUER, scopes: [], meta: {
      code_challenge_methods_supported: ["S256"], authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
      revocation_endpoint: `${ISSUER}/revoke`, registration_endpoint: `${ISSUER}/register`,
    } });
    assert.deepEqual(await d.service.signIn("notes"), { ok: true });
    assert.equal(d.oauth().clientSecret, "issued-1");
    d.posts.length = 0;
    d.offer.meta = { ...d.offer.meta, ...change };
    assert.deepEqual(await d.service.signIn("notes"), { ok: true });
    await d.service.signOut("notes");
    assert.equal(d.oauth().clientSecret, renewed ? "issued-2" : "issued-1");
    const away = d.posts.filter((post) => post.url.startsWith("https://elsewhere.example.net/"));
    assert.equal(away.length > 0, renewed);
    for (const post of away) assert.equal(new URLSearchParams(post.body).get("client_secret"), "issued-2");
  });
}
