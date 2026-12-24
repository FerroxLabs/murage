// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";

import { createCloudLinkQueue } from "./cloud-link-queue.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness({ ready = false, live = false, loaded = false, probe } = {}) {
  const state = { ready, live, loaded };
  const handled = [], told = [];
  let probes = 0;
  const queue = createCloudLinkQueue({
    ready: () => state.ready, live: () => state.live, windowLoaded: () => state.loaded,
    handle: (link) => { handled.push(link); },
    probe: async () => { probes++; return probe ? probe(state) : false; },
    notLive: (link) => { told.push(link.kind); },
  });
  return { state, queue, handled, told, probes: () => probes };
}
const door = (n) => ({ kind: "door", url: `murage://door?n=${n}` });

// door2s (DESIGN3 4.8, changed by intent): links wait in a list. Identical links are one entry; different links drain in order.
test("queue: links wait in a list, identical ones once, different ones in arrival order", async () => {
  const h = harness();
  h.queue.enqueue(door(1));
  h.queue.enqueue({ kind: "connect-cloud", url: "murage://connect-cloud" });
  h.queue.enqueue(door(1));
  h.queue.enqueue(door(3));
  assert.equal(h.queue.pendingKind(), "door");
  Object.assign(h.state, { ready: true, live: true, loaded: true });
  h.queue.drain();
  await tick(); await tick();
  assert.deepEqual(h.handled.map((link) => link.url), ["murage://door?n=1", "murage://connect-cloud", "murage://door?n=3"]);
  h.queue.drain(); await tick();
  assert.equal(h.handled.length, 3, "a link is handled once");
});

test("queue: the next link waits until the one before it is handled", async () => {
  const state = { ready: true, live: true, loaded: true };
  const order = [];
  let release;
  const queue = createCloudLinkQueue({
    ready: () => state.ready, live: () => state.live, windowLoaded: () => state.loaded,
    handle: async (link) => { order.push(`start ${link.url}`); if (link.url.endsWith("1")) await new Promise((resolve) => { release = resolve; }); order.push(`end ${link.url}`); },
  });
  queue.enqueue(door(1)); await tick();
  queue.enqueue(door(2)); await tick();
  assert.deepEqual(order, ["start murage://door?n=1"]);
  release(); await tick(); await tick();
  assert.deepEqual(order, ["start murage://door?n=1", "end murage://door?n=1", "start murage://door?n=2", "end murage://door?n=2"]);
});

test("queue: drains once after ready and window", async () => {
  const h = harness({ live: true });
  h.queue.enqueue(door(1)); // before ready (macOS open-url on a cold start, or argv at module load)
  await tick();
  assert.equal(h.handled.length, 0);
  assert.equal(h.probes(), 0, "nothing probes before ready");
  h.state.ready = true;
  h.queue.drain(); await tick(); // end of desktopStartup: the window has not loaded yet
  assert.equal(h.handled.length, 0);
  h.state.loaded = true;
  h.queue.drain(); h.queue.drain(); await tick(); // did-finish-load, twice
  assert.equal(h.handled.length, 1);
  assert.equal(h.queue.pendingKind(), null);
  // open-cloud and connect-cloud wait for the window too.
  h.state.loaded = false;
  h.queue.enqueue({ kind: "open-cloud", url: "murage://open-cloud?h=x" }); await tick();
  assert.equal(h.handled.length, 1);
  h.state.loaded = true; h.queue.drain(); await tick();
  assert.equal(h.handled.at(-1).kind, "open-cloud");
});

test("queue: drains on live flip", async () => {
  const h = harness({ ready: true, loaded: true, probe: () => false });
  h.queue.enqueue(door(1));
  await tick(); await tick();
  // Not live and the one probe said no: the person is told once and the link is dropped.
  assert.deepEqual(h.told, ["door"]);
  assert.equal(h.handled.length, 0);
  assert.equal(h.queue.pendingKind(), null);
  // The probe flips the gate: the queue drains in the same process.
  const g = harness({ ready: true, loaded: true, probe: (state) => { state.live = true; return true; } });
  g.queue.enqueue(door(2));
  await tick(); await tick(); await tick();
  assert.deepEqual(g.handled.map((link) => link.url), ["murage://door?n=2"]);
  assert.deepEqual(g.told, []);
  // A link that arrives before ready waits; the gate's onChange(true) drains it with no probe at all.
  const w = harness({ loaded: true });
  w.queue.enqueue(door(4));
  w.state.ready = true; w.state.live = true;
  w.queue.drain(); await tick();
  assert.equal(w.handled.length, 1);
  assert.equal(w.probes(), 0);
});

// door2s (DESIGN3 4.8, changed by intent): a link that arrives while probing waits behind the first one instead of replacing it.
test("queue: one probe at a time; a link that arrives while probing waits behind the first", async () => {
  let release;
  const h = harness({ ready: true, loaded: true, probe: (state) => new Promise((resolve) => { release = () => { state.live = true; resolve(true); }; }) });
  h.queue.enqueue(door(1));
  await tick();
  h.queue.enqueue(door(2));
  await tick();
  assert.equal(h.probes(), 1);
  release();
  await tick(); await tick(); await tick();
  assert.deepEqual(h.handled.map((link) => link.url), ["murage://door?n=1", "murage://door?n=2"]);
});

test("queue: refuses what is not a link and never throws from a failing handler", async () => {
  const handled = [];
  const queue = createCloudLinkQueue({ ready: () => true, live: () => true, windowLoaded: () => true, handle: async (link) => { handled.push(link); throw new Error("boom"); } });
  assert.equal(queue.enqueue(null), false);
  assert.equal(queue.enqueue({ url: "murage://door" }), false);
  assert.equal(queue.enqueue(door(1)), true);
  await tick(); await tick();
  assert.equal(handled.length, 1);
});

// SE07 (SWEEP-deadend-1210): a Cloud link that met a probe with no answer (offline, a timeout, an outage) was dropped with "Murage Cloud isn't
// available for this app yet. Update Murage and try again." Driven through main's own queue block (electron/main.mjs cloudLinks) and the real
// live gate: no answer says it is the connection, keeps the link and offers Try again; an answered "not live" still drops it as before.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { createCloudLiveGate } from "./cloud-live.mjs";
import { COPY } from "./cloud-home-client.mjs";

const mainSource = fs.readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const queueBlock = (() => { const start = mainSource.indexOf("const cloudLinks = createCloudLinkQueue({"); return mainSource.slice(start, mainSource.indexOf("\n});", start) + 4); })();
const prodPin = { environment: "prod", baseUrl: "https://accounts.murage.ai", jwk: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" }) };
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };

function mainQueue(cloudLiveStatus, { replies = [], probeNowTimeoutMs = 5000 } = {}) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "se07-"));
  const gate = createCloudLiveGate({ resolve: () => prodPin, cloudLiveStatus, cacheDir, probeNowTimeoutMs });
  const shown = [], handled = [];
  const scope = {
    createCloudLinkQueue, cloudLinkReady: true, cloudLinkWindowLoaded: () => true, handleQueuedCloudLink: (link) => { handled.push(link); },
    cloudHome: { active: () => gate.isLive() }, cloudLive: gate, console: { log() {} }, CLOUD_COPY: COPY, mainWindow: null,
    dialog: { showMessageBox: (options) => { shown.push(options); return Promise.resolve({ response: replies.shift() ?? 1 }); } },
  };
  const queue = new Function(...Object.keys(scope), `${queueBlock}\nreturn cloudLinks;`)(...Object.values(scope));
  return { queue, gate, shown, handled, cleanup: () => fs.rmSync(cacheDir, { recursive: true, force: true }) };
}

test("SE07 offline: the link is kept, the words name the connection, and Try again sends it once Cloud answers", async () => {
  let online = false;
  const status = async () => { if (!online) throw new Error("getaddrinfo ENOTFOUND"); return { live: true, origin: prodPin.baseUrl }; };
  const h = mainQueue(status, { replies: [0] });
  try {
    h.queue.enqueue(door(1));
    await settle();
    assert.doesNotMatch(h.shown[0].message, /Update Murage/);
    assert.equal(h.shown[0].message, "Murage couldn't reach Murage Cloud. Check your internet connection, then choose Try again. Your link is kept.");
    assert.deepEqual(h.shown[0].buttons, ["Try again", "Close"]);
    // the first reply was Try again: it probed once more, still offline, so the same words again (then Close) and the link still waits
    assert.deepEqual(h.shown.map((options) => options.message), [COPY.cloudUnreachable, COPY.cloudUnreachable]);
    assert.equal(h.queue.pendingKind(), "door");
    // closed: an automatic drain (window load, end of startup) opens no second box while still offline
    h.queue.drain();
    await settle();
    assert.equal(h.shown.length, 2);
    // the connection is back: the gate's next probe flips live and main's live-flip drain sends the kept link
    online = true;
    await h.gate.refresh();
    h.queue.drain();
    await settle();
    assert.deepEqual(h.handled, [door(1)]);
  } finally { h.cleanup(); }
});

test("SE07 a probe that never answers is the connection too, never an update", async () => {
  const h = mainQueue(() => new Promise(() => {}), { probeNowTimeoutMs: 20 });
  try {
    h.queue.enqueue(door(2));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await settle();
    assert.equal(h.shown.length, 1);
    assert.equal(h.shown[0].message, COPY.cloudUnreachable);
    assert.equal(h.queue.pendingKind(), "door");
  } finally { h.cleanup(); }
});

test("SE07 Cloud answered that it is not open for this app: the not-live words and the link is dropped, as before", async () => {
  const h = mainQueue(async () => ({ live: false, origin: prodPin.baseUrl }));
  try {
    h.queue.enqueue(door(3));
    await settle();
    assert.equal(h.shown.length, 1);
    assert.equal(h.shown[0].message, COPY.notLive);
    assert.equal(h.queue.pendingKind(), null);
  } finally { h.cleanup(); }
});
