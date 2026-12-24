// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Replace only the linked-device processes in the isolated verification server.
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const dir = process.env.MURAGE_DATA_DIR;
const sent = text => process.send({ op: "send", text });

export async function whatsapp() {
  const { BridgeHost } = await import("../channels/whatsapp/bridge-host.ts");
  const pn = "15550001111@s.whatsapp.net";
  Object.assign(BridgeHost.prototype, {
    async start() {
      const out = join(dir, "whatsapp", "outbound");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, this.opts.connectionId + ".json"), JSON.stringify({ records: [] }));
      process.on("message", event => {
        if (event.kind === "whatsapp-note") this.opts.onMessage({ kind: "inbound", seq: 1, envelope: {
          chatJid: pn, fromMe: true, upsertType: "append", messageId: "note", timestampMs: Date.now(), mentionedJids: [], text: event.text,
        } });
      });
    },
    async link() {
      this.opts.onMessage({ kind: "connection", state: "connected", self: { pn } });
      return true;
    },
    async reserve() { return [randomUUID()]; },
    async send(_chat, ids, payload) { sent(payload.text); return ids; },
  });
}

export async function signal() {
  // As in chief-transfer-signal-api, the live G0 pin is absent and the container has no Signal child to discover.
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url.endsWith("/signal/runtime-pin.json")) {
      const pin = JSON.parse(String(loaded.source));
      pin.g0 = { signalCliVersion: pin.signalCliVersion };
      return { ...loaded, source: JSON.stringify(pin) };
    }
    if (url.endsWith("/signal/boot.ts")) return { ...loaded, source:
      'import { createSourceDerivedLinkProtocol } from "./adapters.ts";\n' + String(loaded.source).replace(
        "adapters: loadSignalAdapters(pin, fixtureDir)",
        "adapters: { ...loadSignalAdapters(pin, fixtureDir), verified: true, linkProtocol: createSourceDerivedLinkProtocol() }") };
    if (url.endsWith("/signal/park-fence.ts")) return { ...loaded, source: String(loaded.source).replace(
      "platform === 'linux' && discoverSignalChildren(join(io.root, 'signal/auth'), deadline)", "true") };
    return loaded;
  } });
  const { SignalProcessHost, readAccountIdentity } = await import("../channels/signal/process-host.ts");
  const aci = randomUUID(), number = "+15550001234";
  Object.assign(SignalProcessHost.prototype, {
    async spawn({ generation, account }) {
      const spawnToken = Symbol(), identity = account ? readAccountIdentity(dir) : null;
      Object.defineProperties(this, { generation: { value: generation, configurable: true },
        spawnToken: { value: spawnToken, configurable: true }, identity: { value: identity, configurable: true } });
      this.options.onEvent({ kind: "ready", generation, spawnToken, identity });
      if (account) process.on("message", event => {
        if (event.kind !== "signal-note") return;
        const timestamp = Date.now();
        const envelope = { source: number, sourceNumber: number, sourceUuid: aci, sourceName: null, sourceDevice: 1,
          timestamp, serverReceivedTimestamp: timestamp, serverDeliveredTimestamp: timestamp,
          syncMessage: { sentMessage: { destination: number, destinationNumber: number, destinationUuid: aci,
            timestamp, expiresInSeconds: 0, message: event.text } } };
        for (const listener of this.listeners) listener({ generation, spawnToken, notification: {
          jsonrpc: "2.0", method: "receive", params: { account, envelope },
        } });
      });
    },
    async request({ id, method, params }, options) {
      if (options.spawnToken !== this.spawnToken || options.beforeWrite?.() === false) throw new Error("Offline");
      let result;
      if (method === "startLink") result = { deviceLinkUri: "sgnl://linkdevice?uuid=fixture&pub_key=fixture" };
      else if (method === "finishLink") {
        const data = join(dir, "signal", "auth", "data");
        mkdirSync(data, { recursive: true, mode: 0o700 });
        writeFileSync(join(data, "accounts.json"), JSON.stringify({ accounts: [{ path: "account", uuid: aci, number }] }), { mode: 0o600 });
        writeFileSync(join(data, "account"), JSON.stringify({ storage: { deviceId: 2 } }), { mode: 0o600 });
        result = { number, aci };
      } else if (method === "send") {
        sent(params.message);
        result = { timestamp: Date.now(), results: [{ recipientAddress: { uuid: aci, number: null }, type: "SUCCESS" }] };
      } else throw new Error(method);
      return { jsonrpc: "2.0", id, result };
    },
  });
}
