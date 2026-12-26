// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { ATTENTION_CHANNELS, validateAttentionArgs } from "./attention-ipc.mjs";

const DRAFT = "0f8fad5b-d9cb-469f-a165-70867728950e";
test("preload exposes only gated methods and a payload-less change subscription", async () => {
  const source = readFileSync(new URL("./attention-window-preload.cjs", import.meta.url), "utf8");
  const channels = [...source.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual([...new Set(channels)].sort(), [...ATTENTION_CHANNELS.all].sort());
  let bridge, listener, removed; const calls = [];
  runInNewContext(source, { require: name => {
    assert.equal(name, "electron"); return {
      contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, "attentionWindow"); bridge = value; } },
      ipcRenderer: { invoke: (channel, ...args) => { calls.push([channel, ...args]); return Promise.resolve({ ok: true }); },
        on: (channel, cb) => { assert.match(channel, /^attention-window:(changed|panel)$/); listener = cb; },
        removeListener: (channel, cb) => { removed = channel; assert.equal(cb, listener); } },
    };
  } });
  assert.deepEqual(Object.keys(bridge).sort(), ["items", "act", "open", "sendToChief", "pauseAutomations", "sendToPinned", "hideForAnHour", "setExpanded", "fitHeight", "resizeFloat", "sendToFloatBot", "onChange", "onPanelState"].sort());
  await bridge.items(); await bridge.act("a".repeat(32), "allow"); await bridge.act("a".repeat(32), "reply", "hi");
  await bridge.open("a".repeat(32)); await bridge.sendToChief("hi", DRAFT); await bridge.pauseAutomations(); await bridge.sendToPinned("hi", DRAFT);
  await bridge.hideForAnHour(); await bridge.setExpanded(true); await bridge.fitHeight(240);
  await bridge.resizeFloat(222); await bridge.sendToFloatBot("a".repeat(32), "hello", DRAFT);
  for (const [channel, ...args] of calls) assert.equal(validateAttentionArgs(channel, args).ok, true);
  let received; const unsubscribe = bridge.onChange((...args) => { received = args; });
  listener({ sender: "private" }, "private"); assert.deepEqual(received, []);
  unsubscribe(); assert.equal(removed, "attention-window:changed");
  const stop = bridge.onPanelState((...args) => { received = args; });
  listener({ sender: "private" }, true, "private"); assert.deepEqual(received, [true]);
  listener({ sender: "private" }, false, "private"); assert.deepEqual(received, [false]);
  stop(); assert.equal(removed, "attention-window:panel");
});
