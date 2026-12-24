// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// BUYCONNECT (MC63 2026-12-02) desktop witnesses. G1: a staging qualification build is a BAKED channel; a release build
// (what customers get) is unchanged and no environment variable can turn staging on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudLiveGate, evaluateCloudLive } from "./cloud-live.mjs";
import { CLOUD_HOME_CP, resolveCloudControlPlane } from "./cloud-control-plane.mjs";
import { CLOUD_BUILD_CHANNEL, RELEASE, STAGING_QUALIFICATION } from "./cloud-build-channel.mjs";
import { cloudHomesDirectoryName, createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";
import { createCloudHomeClient } from "./cloud-home-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const staging = { environment: "staging", baseUrl: CLOUD_HOME_CP.staging.baseUrl, jwk };
const prod = { environment: "prod", baseUrl: CLOUD_HOME_CP.prod.baseUrl, jwk };

test("G1: a staging qualification build turns Cloud on from the staging control plane; a release build never does", () => {
  const yes = { live: true, origin: staging.baseUrl };
  assert.equal(evaluateCloudLive(staging, yes, Date.now(), STAGING_QUALIFICATION), true, "qualification build: staging live:true opens Cloud");
  assert.equal(evaluateCloudLive(staging, yes, Date.now(), RELEASE), false, "release build: staging is never customer facing");
  assert.equal(evaluateCloudLive(staging, yes), false, "default is the baked release channel");
  assert.equal(evaluateCloudLive(prod, { live: true, origin: prod.baseUrl }, Date.now(), STAGING_QUALIFICATION), false, "a qualification build never opens from production");
  assert.equal(evaluateCloudLive(prod, { live: true, origin: prod.baseUrl }, Date.now(), RELEASE), true, "release build unchanged");
  assert.equal(evaluateCloudLive({ ...staging, jwk: null }, yes, Date.now(), STAGING_QUALIFICATION), false, "qualification still needs the pinned key");
});

test("G1: the qualification channel pins the staging control plane, whatever the environment says", () => {
  for (const env of [{}, { MURAGE_CLOUD_CP: "prod" }, { MURAGE_CONTROL_PLANE_URL: prod.baseUrl }]) {
    const cp = resolveCloudControlPlane({ env, channel: STAGING_QUALIFICATION });
    assert.equal(cp?.environment, "staging", JSON.stringify(env));
    assert.equal(cp?.baseUrl, CLOUD_HOME_CP.staging.baseUrl);
  }
  // Release (customer) build: env asking for staging does not move a packaged app off production.
  assert.equal(resolveCloudControlPlane({ env: { MURAGE_CLOUD_CP: "staging" }, channel: RELEASE })?.environment, "prod");
  assert.equal(resolveCloudControlPlane({ env: {} })?.environment, "prod");
});

test("G1: the live gate of a qualification build goes live on a staging live:true", async () => {
  const gate = createCloudLiveGate({ resolve: () => resolveCloudControlPlane({ env: {}, channel: STAGING_QUALIFICATION }), channel: STAGING_QUALIFICATION,
    cloudLiveStatus: async () => ({ live: true, origin: CLOUD_HOME_CP.staging.baseUrl }) });
  assert.equal(await gate.refresh(), true);
  const release = createCloudLiveGate({ resolve: () => staging, cloudLiveStatus: async () => ({ live: true, origin: staging.baseUrl }) });
  assert.equal(await release.refresh(), false, "the default (baked release) gate refuses staging");
});

test("G1: the shipped source is the release channel and nothing at run time reads a channel", () => {
  assert.equal(CLOUD_BUILD_CHANNEL, RELEASE);
  const source = fs.readFileSync(path.join(here, "cloud-build-channel.mjs"), "utf8");
  assert.equal(/process|import\s|require\(|readFile/.test(source.replace(/^\/\/.*$/gm, "")), false, "the channel is a constant, never read from env or disk");
  assert.match(source, /^export const CLOUD_BUILD_CHANNEL = RELEASE;$/m, "the one line the release lane rewrites");
});

// ---- BCAPP2 item 2: saved device credentials never cross build channels -----------------------------------------------------
const fakeSafeStorage = () => ({
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (s) => Buffer.from("ENC1:" + Buffer.from(s).toString("base64")),
  decryptString: (b) => Buffer.from(b.toString().slice(5), "base64").toString(),
});
const deviceRecord = (cpEnvironment, homeId, keys = generateDeviceKeys()) => ({ homeId, cpEnvironment, publicOrigin: "https://home.example.test", environmentId: "env-a", homeKey: "home-key-a",
  generation: 1, deviceId: `device-${homeId}`, account: "acct-a", sessionPrivateKey: keys.sessionPrivateKey, assertionPrivateKey: keys.assertionPrivateKey, pinnedAt: 1 });
const pendingOf = (cpEnvironment, keys = generateDeviceKeys()) => ({ ...keys, cpEnvironment, startedAt: Date.now() });

test("BCAPP2 item 2: each control plane keeps its Cloud files in its own folder; production keeps the folder it always had", () => {
  assert.equal(cloudHomesDirectoryName("prod"), "cloud-homes", "existing production pairings stay where they are");
  assert.equal(cloudHomesDirectoryName("staging"), "cloud-homes-staging");
  assert.throws(() => cloudHomesDirectoryName("../prod"));
  const main = fs.readFileSync(path.join(here, "main.mjs"), "utf8");
  assert.match(main, /const cloudHomesDirectory = \(\) => path\.join\(app\.getPath\("userData"\), cloudHomesDirectoryName\(CLOUD_CP_ENVIRONMENT\)\);/);
  // the desktop grant journals (b13c777a2f) sit in the production folder under the same credential path protections
  assert.match(main, /createCloudHomeStore\(\{ safeStorage, directory: cloudHomesDirectory\(\), environment: CLOUD_CP_ENVIRONMENT,\s*desktopGrantDirectory: path\.join\(app\.getPath\("userData"\), cloudHomesDirectoryName\("prod"\)\) \}\)/);
});

test("BCAPP2 item 2: a release (prod) store never reads a staging pairing, pending key or revocation left in its folder, and keeps them", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bcapp2-store-"));
  try {
    const legacy = createCloudHomeStore({ safeStorage: fakeSafeStorage(), directory, platform: "darwin" }); // what a staging build wrote before
    await legacy.save(deviceRecord("staging", "home-staging"));
    await legacy.save(deviceRecord("prod", "home-prod"));
    await legacy.savePending(pendingOf("staging"));
    const stagingEntry = { ...deviceRecord("staging", "home-gone"), cancelledAt: 5 };
    await legacy.saveRevocations([stagingEntry]);

    const prodStore = createCloudHomeStore({ safeStorage: fakeSafeStorage(), directory, platform: "darwin", environment: "prod" });
    assert.equal(await prodStore.load("home-staging"), null, "a staging pairing is not this build's");
    assert.equal((await prodStore.load("home-prod"))?.homeId, "home-prod", "production pairings still open");
    assert.equal(await prodStore.loadPending(), null);
    assert.deepEqual(await prodStore.loadRevocations(), []);
    const client = createCloudHomeClient({ store: prodStore, appVersion: "1.9.0", confirmStepUp: async () => true, cpEnvironment: "prod", fetch: async () => { throw new Error("no network"); } });
    assert.deepEqual((await client.pairedHomes()).map((home) => home.homeId), ["home-prod"], "waking the computer enumerates production pairings only");

    const prodEntry = { ...deviceRecord("prod", "home-prod-gone"), cancelledAt: 6 };
    await prodStore.saveRevocations([prodEntry]);
    assert.deepEqual((await prodStore.loadRevocations()).map((entry) => entry.homeId), ["home-prod-gone"]);
    await prodStore.saveRevocations([]);
    const stagingStore = createCloudHomeStore({ safeStorage: fakeSafeStorage(), directory, platform: "darwin", environment: "staging" });
    assert.deepEqual((await stagingStore.loadRevocations()).map((entry) => entry.homeId), ["home-gone"], "the staging entry and its credentials are kept");
    assert.equal((await stagingStore.loadPending())?.cpEnvironment, "staging");
    assert.equal(await stagingStore.load("home-prod"), null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
