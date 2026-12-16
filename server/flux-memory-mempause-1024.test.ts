// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 10 (Flux side): with a Flux key, Paused and Off upload nothing to Flux memory and take nothing from it.
// The capture gate is the one index.ts hands FluxMemoryCapture (threadMemoryCaptures on the real memory_meta row); the
// inject gate is the owner decision every engine's Flux headers come from.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { FluxMemoryCapture, setFluxMemoryCaptureVault } from "./flux-memory-capture.ts";
import { setFluxExternalMemory } from "./flux-memory-envelope.ts";
import * as headers from "./flux-memory-headers.ts";
import { closeMessageDb } from "./message-db.ts";
import * as capture from "./memory/capture.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const SPACE = `bot:${"a".repeat(64)}`;
const owner = { botId: "b1", audience: "owner" as const, decidedOwner: true };
const BASE = { killSwitch: false, inject: "on" as const, ownerMemory: "on" as const, spaces: false, external: true };
// The registration index.ts makes at startup (absent on a build without the gate: then the decision ignores the mode).
const wire = () => (headers as { setFluxLocalMemory?: (read: () => { capture: boolean; recall: boolean }) => void }).setFluxLocalMemory?.(() => (capture as unknown as { localMemory: (db: unknown) => { capture: boolean; recall: boolean } }).localMemory(database()));

function rig() {
  const sent: string[] = [];
  const flux = new FluxMemoryCapture({
    key: () => "sk-flux-mempause-test-key",
    threadCaptures: (threadId) => capture.threadMemoryCaptures(database(), threadId),
    userText: () => "a private thing said while memory was set aside",
    asksFirst: () => false,
    ledger: { noteUsed: () => ({ space: SPACE, tag: "d".repeat(64) }), keyOff: () => false, setKeyOff: () => {}, accepted: () => {}, threadForgotten: () => {}, spaceGone: () => {}, limit: () => {} },
    sleep: async () => {},
    log: () => {},
    fetch: (async (url: string) => { sent.push(String(url)); return new Response(null, { status: 202 }); }) as typeof fetch,
  });
  return { flux, sent };
}
function runTurn(flux: FluxMemoryCapture, threadId: string) {
  flux.begin({ threadId, warmIdentity: owner });
  flux.observe({ type: "turn.started", threadId, turnId: "u1", provider: "claudeAgent" } as never);
  flux.observe({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Understood.", threadId, turnId: "u1", provider: "claudeAgent" } as never);
  flux.observe({ type: "turn.completed", ok: true, threadId, turnId: "u1", provider: "claudeAgent" } as never);
}

beforeEach(() => {
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  headers.setFluxMemorySettings({}); setFluxExternalMemory(undefined); setFluxMemoryCaptureVault(undefined);
  wire();
});

it.each(["active", "capture"] as const)("control: mode %s uploads the owner turn to Flux memory once", async (mode) => {
  setMemoryMode(mode);
  const { flux, sent } = rig();
  runTurn(flux, `thread-${mode}`);
  await Promise.all([...flux.inflight]);
  expect(sent).toHaveLength(1);
});

it.each(["paused", "off"] as const)("W1 mode %s: zero Flux memory uploads for an owner turn", async (mode) => {
  setMemoryMode(mode);
  const { flux, sent } = rig();
  runTurn(flux, `thread-${mode}`);
  await Promise.all([...flux.inflight]);
  expect(sent).toEqual([]);
});

it.each([
  ["active", "on", "on"],
  ["capture", "on", "off"],
  ["paused", "off", "off"],
  ["off", "off", "off"],
] as const)("W2 mode %s: the owner's Flux decision is capture %s, inject %s", (mode, wantCapture, wantInject) => {
  setMemoryMode(mode);
  const decision = headers.fluxMemoryDecision({ audience: "owner" }, { settings: BASE });
  expect([decision.capture, decision.inject]).toEqual([wantCapture, wantInject]);
  if (wantInject === "off") expect(decision.headers["x-flux-memory-inject"]).toBe("off");
});
