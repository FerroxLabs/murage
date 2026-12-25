// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { fenceProviderDocumentUpdate } from "./provider-connection-control.mjs";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  FLUX_DESKTOP_CLIENT_ID, FluxSigninError, buildAuthorizeUrl, cancelFluxDesktopSignin, interpretOutcome,
  keyFromTokenResponse, redirectUriFor, runFluxDesktopSignin, tokenRequest,
} from "./flux-desktop-signin.mjs";
import { createPkce, s256Challenge } from "./oauth/pkce.mjs";

const FAKE_KEY = "sk-flux-" + "a1b2c3d4e5f6".repeat(4);
const rejects = (promise, code) => assert.rejects(promise, (e) => e instanceof FluxSigninError && e.code === code);

test("PKCE challenge is S256 of the verifier, state is unguessable and fresh", () => {
  const a = createPkce(), b = createPkce();
  assert.equal(a.challenge, createHash("sha256").update(a.verifier).digest("base64url"));
  assert.equal(s256Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.notEqual(a.state, b.state);
  assert.ok(a.state.length >= 43);
});

test("authorize URL carries client, S256 challenge, state and loopback redirect", () => {
  const url = new URL(buildAuthorizeUrl({ redirectUri: redirectUriFor(5555), challenge: "ch", state: "st" }));
  assert.equal(url.origin + url.pathname, "https://fluxrouter.ai/desktop/authorize");
  assert.equal(url.searchParams.get("client_id"), FLUX_DESKTOP_CLIENT_ID);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:5555/callback");
  assert.equal(url.searchParams.get("state"), "st");
  assert.equal(url.searchParams.has("code_verifier"), false);
});

test("redirect parser: code, access_denied, missing code, other errors", () => {
  assert.equal(interpretOutcome({ code: "abc", port: 1 }), "abc");
  assert.throws(() => interpretOutcome({ error: "cancelled", providerError: "access_denied" }), (e) => e.code === "cancelled");
  assert.throws(() => interpretOutcome({ error: "cancelled" }), (e) => e.code === "no_code");
  assert.throws(() => interpretOutcome({ error: "cancelled", providerError: "server_error" }), (e) => e.code === "rejected");
  assert.throws(() => interpretOutcome({ error: "timeout" }), (e) => e.code === "timeout");
});

test("token request and response shapes; only a Flux key shape is accepted", () => {
  const request = tokenRequest({ code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1/callback" });
  assert.deepEqual(JSON.parse(request.body), { code: "c", code_verifier: "v", redirect_uri: "http://127.0.0.1:1/callback" });
  assert.equal(keyFromTokenResponse({ api_key: FAKE_KEY }), FAKE_KEY);
  assert.equal(keyFromTokenResponse({ api_key: "sk-other-123" }), null);
  assert.equal(keyFromTokenResponse(null), null);
});

/** A stub Flux: the consent page redirects (via fetch) as the browser would. */
async function stubFlux({ decision = "allow", tokenStatus = 200, wrongState = false, noCode = false } = {}) {
  const seen = { token: null, authorize: null, tokenCalls: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://stub");
    if (url.pathname === "/desktop/authorize") {
      seen.authorize = url.searchParams;
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.searchParams.set("state", wrongState ? "forged" : url.searchParams.get("state"));
      if (decision === "deny") back.searchParams.set("error", "access_denied");
      else if (!noCode) back.searchParams.set("code", "stub-code-1");
      await fetch(back).catch(() => {});
      res.end("ok");
    } else if (url.pathname === "/api/desktop/token") {
      seen.tokenCalls++;
      let body = ""; for await (const chunk of req) body += chunk;
      seen.token = JSON.parse(body);
      const verified = s256Challenge(seen.token.code_verifier) === seen.authorize.get("code_challenge") && seen.token.code === "stub-code-1";
      res.writeHead(verified ? tokenStatus : 400, { "content-type": "application/json" });
      res.end(JSON.stringify(verified && tokenStatus === 200 ? { api_key: FAKE_KEY } : { error: "invalid_grant" }));
    } else res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { seen, base, close: () => new Promise((r) => server.close(r)), options: {
    authorizeUrl: `${base}/desktop/authorize`, tokenUrl: `${base}/api/desktop/token`,
    openExternal: (url) => { void fetch(url); },
  } };
}

test("full exchange against a stub Flux returns the key and verifies PKCE", async () => {
  const flux = await stubFlux();
  try {
    const { key } = await runFluxDesktopSignin(flux.options);
    assert.equal(key, FAKE_KEY);
    assert.deepEqual(Object.keys(flux.seen.token).sort(), ["code", "code_verifier", "redirect_uri"]);
    assert.equal(flux.seen.token.redirect_uri, flux.seen.authorize.get("redirect_uri"));
    assert.equal(flux.seen.tokenCalls, 1);
  } finally { await flux.close(); }
});

test("Cancel on the consent page (access_denied) ends cleanly with no token call", async () => {
  const flux = await stubFlux({ decision: "deny" });
  try {
    await rejects(runFluxDesktopSignin(flux.options), "cancelled");
    assert.equal(flux.seen.tokenCalls, 0);
  } finally { await flux.close(); }
});

test("a redirect with the wrong state is refused and never exchanged", async () => {
  const flux = await stubFlux({ wrongState: true });
  try {
    await rejects(runFluxDesktopSignin({ ...flux.options, timeoutMs: 400 }), "timeout");
    assert.equal(flux.seen.tokenCalls, 0);
  } finally { await flux.close(); }
});

test("a redirect with no code is refused", async () => {
  const flux = await stubFlux({ noCode: true });
  try { await rejects(runFluxDesktopSignin(flux.options), "no_code"); assert.equal(flux.seen.tokenCalls, 0); }
  finally { await flux.close(); }
});

test("nobody completes the browser step: times out and frees the listener", async () => {
  await rejects(runFluxDesktopSignin({ openExternal: () => {}, timeoutMs: 50 }), "timeout");
  await rejects(runFluxDesktopSignin({ openExternal: () => {}, timeoutMs: 50 }), "timeout");
});

test("browser cannot open, and Cancel button, are coded", async () => {
  await rejects(runFluxDesktopSignin({ openExternal: () => { throw new Error("no browser"); } }), "browser");
  const pending = runFluxDesktopSignin({ openExternal: () => { setTimeout(cancelFluxDesktopSignin, 10); } });
  await rejects(pending, "cancelled");
});

test("a token endpoint refusal or a non-key answer is coded and carries no key", async () => {
  const flux = await stubFlux({ tokenStatus: 500 });
  try { await rejects(runFluxDesktopSignin(flux.options), "exchange"); } finally { await flux.close(); }
  const bad = await stubFlux();
  try {
    await rejects(runFluxDesktopSignin({ ...bad.options, fetchImpl: async () => new Response(JSON.stringify({ api_key: "nope" })) }), "bad_key");
  } finally { await bad.close(); }
});

test("feature switch: on by default (1.0.11); explicit off still refuses with FLUX_SIGNIN_UNAVAILABLE, explicit on allows", async () => {
  const { assertFluxDesktopSigninEnabled, fluxDesktopSigninEnabledIn } = await import("./flux-desktop-signin.mjs");
  const { FLUX_DESKTOP_SIGNIN_DEFAULT } = await import("../shared/flux-desktop-signin-default.mjs");
  assert.throws(() => assertFluxDesktopSigninEnabled({ features: { fluxDesktopSignin: false } }), (e) => e instanceof FluxSigninError && e.code === "FLUX_SIGNIN_UNAVAILABLE");
  assert.doesNotThrow(() => assertFluxDesktopSigninEnabled({ features: { fluxDesktopSignin: true } }));
  assert.equal(FLUX_DESKTOP_SIGNIN_DEFAULT, true);
  for (const config of [null, {}, { features: {} }, { features: { fluxDesktopSignin: "false" } }]) {
    assert.equal(fluxDesktopSigninEnabledIn(config), true);
    assert.doesNotThrow(() => assertFluxDesktopSigninEnabled(config));
  }
  assert.equal(fluxDesktopSigninEnabledIn({ features: { fluxDesktopSignin: false } }), false);
});

test("production token body shape (Flux live 2026-10-30): plain sign-in keeps the key, bot email gets the owner credential", async () => {
  const { readEmailOwnerToken } = await import("./flux-desktop-signin.mjs");
  const { emailOwnerFromTokenResponse } = await import("./email-secrets.mjs");
  // Exact production field set, fake values only: a sk-flux- key and a UUID key_id.
  const prod = { api_key: FAKE_KEY, key_prefix: FAKE_KEY.slice(0, 12), name: "Murage Desktop", key_id: "3f2b8c1e-9a4d-4e7b-8c6f-1d2e3f4a5b6c", scopes: ["email:owner"] };
  assert.equal(keyFromTokenResponse(prod), FAKE_KEY);
  assert.deepEqual(emailOwnerFromTokenResponse(prod), { token: FAKE_KEY, keyId: prod.key_id });
  assert.deepEqual(readEmailOwnerToken(prod), { token: FAKE_KEY, keyId: prod.key_id });
  const flux = await stubFlux();
  try {
    const { key } = await runFluxDesktopSignin({ ...flux.options, scope: "email:owner", readToken: readEmailOwnerToken,
      fetchImpl: async (url, init) => { await fetch(url, init); return new Response(JSON.stringify(prod)); } });
    assert.deepEqual(key, { token: FAKE_KEY, keyId: prod.key_id });
  } finally { await flux.close(); }
  const plain = await stubFlux();
  try {
    const { key } = await runFluxDesktopSignin({ ...plain.options,
      fetchImpl: async (url, init) => { await fetch(url, init); return new Response(JSON.stringify({ ...prod, scopes: [] })); } });
    assert.equal(key, FAKE_KEY);
  } finally { await plain.close(); }
});

test("bot email (2.4, contract r2.5): the token request asks scope email:owner and returns the owner credential, never a plain key", async () => {
  const { readEmailOwnerToken } = await import("./flux-desktop-signin.mjs");
  const { EMAIL_OWNER_SCOPE } = await import("./email-secrets.mjs");
  const plain = new URL(buildAuthorizeUrl({ redirectUri: redirectUriFor(1), challenge: "c", state: "s" }));
  assert.equal(plain.searchParams.has("scope"), false);
  assert.equal(JSON.parse(tokenRequest({ code: "c", verifier: "v", redirectUri: "r" }).body).scope, undefined);
  const flux = await stubFlux();
  try {
    const owner = { api_key: "flux-owner-token-fixture", key_prefix: "sk-flux-x", name: "Murage Desktop", key_id: "key_owner_1", scopes: [EMAIL_OWNER_SCOPE] };
    const { key } = await runFluxDesktopSignin({ ...flux.options, scope: EMAIL_OWNER_SCOPE, readToken: readEmailOwnerToken,
      fetchImpl: async (url, init) => { await fetch(url, init); return new Response(JSON.stringify(owner)); } });
    // r2.5: the scope rides the token request body, not the authorize URL
    assert.equal(flux.seen.token.scope, "email:owner");
    assert.equal(flux.seen.authorize.has("scope"), false);
    assert.deepEqual(key, { token: "flux-owner-token-fixture", keyId: "key_owner_1" });
  } finally { await flux.close(); }
  for (const scopes of [[], ["email:bot"], undefined]) {
    const dark = await stubFlux();
    try {
      // scopes [] (Flux's bot key switch off) or no email:owner: owner email stays dark, the calm email_dark line, nothing stored
      await rejects(runFluxDesktopSignin({ ...dark.options, scope: EMAIL_OWNER_SCOPE, readToken: readEmailOwnerToken,
        fetchImpl: async () => new Response(JSON.stringify({ api_key: "flux-owner-token-fixture", key_id: "key_owner_1", ...(scopes ? { scopes } : {}) })) }), "email_dark");
    } finally { await dark.close(); }
  }
  const noId = await stubFlux();
  try {
    await rejects(runFluxDesktopSignin({ ...noId.options, scope: EMAIL_OWNER_SCOPE, readToken: readEmailOwnerToken,
      fetchImpl: async () => new Response(JSON.stringify({ api_key: "flux-owner-token-fixture", scopes: [EMAIL_OWNER_SCOPE] })) }), "bad_key");
  } finally { await noId.close(); }
});

// A key that cannot be kept must never be made: the store's own refusal is
// asked for before the browser opens, not after Flux has issued the key.
test("a computer that cannot keep the key is refused before the browser opens, and no key is made", async () => {
  const flux = await stubFlux();
  let opened = 0;
  try {
    await assert.rejects(runFluxDesktopSignin({ ...flux.options, openExternal: (url) => { opened++; return flux.options.openExternal(url); },
      canKeep: async () => { throw new Error("no unlocked keyring"); } }), /no unlocked keyring/);
    assert.equal(opened, 0);
    assert.equal(flux.seen.tokenCalls, 0);
    assert.equal((await runFluxDesktopSignin(flux.options)).key, FAKE_KEY, "the next sign-in is not blocked by the refused one");
  } finally { await flux.close(); }
});

test("Cancel pressed while that check is still running opens no browser", async () => {
  let opened = 0;
  await rejects(runFluxDesktopSignin({ openExternal: () => { opened++; }, timeoutMs: 50, canKeep: async () => { cancelFluxDesktopSignin(); } }), "cancelled");
  assert.equal(opened, 0);
});

test("a key that stopped being keepable while the browser was open is not made, and Cancel still counts until it is", async () => {
  const flux = await stubFlux();
  let asked = 0;
  try {
    await assert.rejects(runFluxDesktopSignin({ ...flux.options, canKeep: async () => { if (++asked === 2) throw new Error("Flux is already saved."); } }), /already saved/);
    assert.equal(asked, 2);
    asked = 0;
    await rejects(runFluxDesktopSignin({ ...flux.options, canKeep: async () => { if (++asked === 2) cancelFluxDesktopSignin(); } }), "cancelled");
    assert.equal(flux.seen.tokenCalls, 0);
  } finally { await flux.close(); }
});

/** The real `flux-signin:start` of main.mjs, with the real checks it calls, against a stub Flux. */
async function desktop() {
  const { readFileSync } = await import("node:fs");
  const signin = await import("./flux-desktop-signin.mjs");
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const at = source.indexOf('ipcMain.handle("flux-signin:start"');
  const handler = source.slice(at, source.indexOf("\nipcMain.handle(", at + 1));
  const check = source.slice(source.indexOf("async function assertFluxKeyCanBeKept"), source.indexOf("async function mutateFluxConnectionInMain"));
  const writable = source.slice(source.indexOf("async function assertSecretStorageWritable"), source.indexOf("/** LINUX-NOKEYRING-ENV-KEY: the reason code for the Flux panel"));
  let order = [], invoke;
  const run = new Function("ipcMain", "deps", `const { fs, path, ownedDesktopDataDir, assertFluxDesktopSigninEnabled, FluxSigninError, osShell, mutateFluxConnectionInMain, runFluxDesktopSignin, ensureDesktopSurfaceSecret, safeStorage, secretWriteRefusal, app, modelProviderCommitRequest, providerBankReconciliation, fenceProviderDocumentUpdate, updateSecureCredentialDocument, postModelProviderCommit, unsavedKeyError, slog } = deps;
    let { credentialStoreUnavailable, secureCredentials } = deps; deps.loseStore = () => { credentialStoreUnavailable = true; }; deps.keep = (key) => { secureCredentials = { fluxApiKey: key }; };
    ${writable}
${check}\n${handler}`);
  const flux = await stubFlux();
  /** `keyring` refuses in the store; `unreadable` is a credential file this launch could not read, from the start or once the
   *  browser is open; `save` is the write itself; `server(n)` is the harness's answer to the nth question. */
  const start = async ({ keyring = "", unreadable = "", save = () => {}, server = () => ({ revision: "r1", flux: "f1" }), packaged = true, uncertain = false }, input) => {
    let asked = 0;
    order = [];
    const deps = {
      credentialStoreUnavailable: unreadable === "launch", secureCredentials: {}, safeStorage: {}, slog: (line) => { order.push("log"); assert.ok(!line.includes(FAKE_KEY)); },
      unsavedKeyError: signin.unsavedKeyError,
      fs: { readFileSync: () => "{}" }, path: { join: (...parts) => parts.join("/") }, ownedDesktopDataDir: () => "/data", assertFluxDesktopSigninEnabled: () => {}, FluxSigninError,
      osShell: { openExternal: async (url) => { order.push("browser"); if (unreadable === "later") deps.loseStore(); void fetch(flux.base + new URL(url).pathname + new URL(url).search); } },
      mutateFluxConnectionInMain: async ({ action, revision, key }) => { order.push("store"); assert.equal(key, FAKE_KEY); await save(deps); return { configured: true, revision, action }; },
      runFluxDesktopSignin: (options) => runFluxDesktopSignin({ ...options, tokenUrl: flux.options.tokenUrl }),
      ensureDesktopSurfaceSecret: async () => "proof", app: { isPackaged: packaged },
      providerBankReconciliation: { get uncertain() { return uncertain; }, settle: async () => { order.push("settle"); uncertain = false; } }, fenceProviderDocumentUpdate, updateSecureCredentialDocument: async (derive) => { await derive({}); }, postModelProviderCommit: async () => {},
      secretWriteRefusal: async () => { order.push("keyring"); return keyring || null; },
      modelProviderCommitRequest: async (route, { body }) => { order.push("server"); assert.equal(route, "/api/flux-connection/replace"); assert.deepEqual(body, { phase: "check", action: input.action }); return server(++asked); },
    };
    run({ handle: (_name, fn) => { invoke = fn; } }, deps);
    return invoke({}, input);
  };
  return { flux, start, order: () => order };
}
test("the desktop asks for those refusals on the sign-in that stores a Flux key, and saves at the revision of then", async () => {
  const { flux, start, order } = await desktop();
  const saved = (n) => { if (n === 2) throw new Error("Flux is already saved."); return { revision: "r1", flux: "f1" }; };
  try {
    await assert.rejects(start({ keyring: "no unlocked keyring" }, { action: "connect", revision: "r1" }), /no unlocked keyring/);
    assert.deepEqual(order(), ["keyring"]);
    await assert.rejects(start({ server: () => { throw new Error("work is running"); } }, { action: "connect", revision: "r1" }), /work is running/);
    assert.deepEqual(order(), ["keyring", "server"]);
    await assert.rejects(start({ server: saved }, { action: "connect", revision: "r1" }), /already saved/);
    assert.deepEqual(order(), ["keyring", "server", "browser", "keyring", "server"]);
    assert.equal(flux.seen.tokenCalls, 0);
    // Another connection was added while the browser was open: the key is kept, at the revision of now.
    assert.deepEqual(await start({ server: (n) => ({ revision: `r${n}`, flux: "f1" }) }, { action: "replace", revision: "r1" }), { ok: true, status: { configured: true, revision: "r2", action: "replace" } });
    assert.deepEqual(order(), ["keyring", "server", "browser", "keyring", "server", "store"]);
    // Another Flux key was saved while the browser was open: it is not overwritten, and no second one is made.
    const made = flux.seen.tokenCalls;
    await assert.rejects(start({ server: (n) => ({ revision: `r${n}`, flux: `f${n}` }) }, { action: "replace", revision: "r1" }), /Flux connections changed/);
    assert.equal(flux.seen.tokenCalls, made);
    // A model connection save nobody could confirm is settled first, as the save itself does.
    await start({ uncertain: true }, { action: "replace", revision: "r1" });
    assert.deepEqual(order(), ["keyring", "settle", "server", "browser", "keyring", "server", "store"]);
    // A development window's server has no private route: the window's own revision counts, as for a pasted key.
    assert.equal((await start({ packaged: false }, { action: "replace", revision: "r7" })).status.revision, "r7");
    assert.deepEqual(order(), ["browser", "store"]);
  } finally { await flux.close(); }
});

test("a credential file this launch could not read is found before the browser opens, and again before the key is made", async () => {
  const { flux, start, order } = await desktop();
  try {
    await assert.rejects(start({ unreadable: "launch" }, { action: "connect", revision: "r1" }), { message: "Murage could not keep the key on this computer." });
    assert.ok(!order().includes("browser"));
    await assert.rejects(start({ unreadable: "later" }, { action: "connect", revision: "r1" }), { message: "Murage could not keep the key on this computer." });
    assert.ok(order().includes("browser"));
    assert.equal(flux.seen.tokenCalls, 0);
  } finally { await flux.close(); }
});

test("a page that still shows an older connection cannot replace the key saved since: refused before the browser opens", async () => {
  const { flux, start, order } = await desktop();
  try {
    await assert.rejects(start({ server: () => ({ revision: "r2", flux: "f2" }) }, { action: "replace", revision: "r1" }), { message: "Flux connections changed. Refresh before saving." });
    assert.deepEqual(order(), ["keyring", "server"]);
    assert.equal(flux.seen.tokenCalls, 0);
  } finally { await flux.close(); }
});

test("a key Flux made that could not be saved is said, with what to do about it", async () => {
  const { flux, start, order } = await desktop();
  const busy = () => { throw new Error("Finish running work before changing Flux credentials."); };
  try {
    const told = await start({ save: busy }, { action: "connect", revision: "r1" });
    assert.deepEqual(told, { ok: false, code: "unsaved", message: "Flux Router made a key, but Murage could not save it on this computer. Remove that key in your Flux Router account, then try again. If this keeps happening, restart Murage." });
    assert.equal(order().at(-1), "log");
    assert.equal(flux.seen.tokenCalls, 1);
    // Saved after all, and only what comes after it failed: nobody is sent to remove a key that is in use.
    await assert.rejects(start({ save: (deps) => { deps.keep(FAKE_KEY); throw new Error("fetch failed"); } }, { action: "connect", revision: "r1" }), /fetch failed/);
  } finally { await flux.close(); }
});

// A new person makes an account and waits for a mail in between, so the browser step has an hour (the website holds its
// side open as long). An hour is also how long a sign-in whose window or page is gone would otherwise block the next one.
test("the browser step has an hour", async () => {
  const { FLUX_DESKTOP_SIGNIN_TIMEOUT_MS } = await import("./flux-desktop-signin.mjs");
  assert.equal(FLUX_DESKTOP_SIGNIN_TIMEOUT_MS, 60 * 60 * 1000);
});

test("a new sign-in ends one still waiting for the browser, instead of being refused by it", async () => {
  const flux = await stubFlux();
  let opened;
  const browser = new Promise((resolve) => { opened = resolve; });
  try {
    const left = runFluxDesktopSignin({ ...flux.options, openExternal: (url) => { opened(url); } }).catch((error) => error);
    const redirect = new URL(await browser).searchParams.get("redirect_uri");
    const [next, twin] = await Promise.allSettled([runFluxDesktopSignin(flux.options), runFluxDesktopSignin(flux.options)]);
    assert.equal(next.value?.key, FAKE_KEY);
    assert.equal(twin.reason?.code, "busy", "two at once still open one browser");
    assert.equal((await left).code, "cancelled");
    assert.equal(flux.seen.tokenCalls, 1);
    await assert.rejects(fetch(redirect), "the old listener is closed");
  } finally { cancelFluxDesktopSignin(); await flux.close(); }
});

test("a sign-in already collecting its key is never cut off by a new one", async () => {
  const flux = await stubFlux(), other = await stubFlux();
  try {
    let second;
    const first = await runFluxDesktopSignin({ ...flux.options, fetchImpl: async (url, init) => {
      second = await runFluxDesktopSignin(other.options).catch((error) => error);
      return fetch(url, init);
    } });
    assert.equal(first.key, FAKE_KEY);
    assert.equal(second.code, "busy");
    assert.equal(flux.seen.tokenCalls, 1);
    assert.equal(other.seen.tokenCalls, 0);
  } finally { await flux.close(); await other.close(); }
});
