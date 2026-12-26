// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The fixture's stand-in for the desktop shell's two messages (windows-screen-driver-live.mjs): the real gate opens for the
// driver the connection file names, and stays shut for any other.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createHostGateState, hostGateRefusal } from "../host-computer-gate.ts";
import { hostDesktopMessage, liveMessage } from "../../shared/cua-host-messages.mjs";
import { removeTempDirSync } from "./cleanup.ts";

const { LIVE_SOURCE, fixtureGeneration } = await import("./windows-screen-driver-live.mjs" as string);
const dir = mkdtempSync(join(tmpdir(), "murage-screen-live-"));
afterAll(() => removeTempDirSync(dir));

it("the two messages open the real gate for the fixture's own driver and for no other", async () => {
  expect(fixtureGeneration({ MURAGE_USER_DATA: dir })).toBeUndefined();
  const generation = "0123456789ab";
  writeFileSync(join(dir, "cua-connection.json"), JSON.stringify({ generation }));
  expect(fixtureGeneration({ MURAGE_USER_DATA: dir })).toBe(generation);

  const state = createHostGateState();
  const refusal = (named: string) => hostGateRefusal({ state, method: "tools/call", connection: { platform: "win32", generation: named } as never,
    currentGeneration: () => named, botComputer: () => "local", boundComputer: "local", hostPlatform: "win32" });
  expect(refusal(generation)).toEqual({ code: "host-off", cause: "restart" });
  // the source the fixture appends, run against this state instead of the server's own
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
  const body = LIVE_SOURCE.replace(/^.*await import.*$/mu, "").replace("globalThis.__fixtureScreenDriver()", "generation");
  await new AsyncFunction("hostGate", "hostDesktopMessage", "liveMessage", "generation", body)(state, hostDesktopMessage, liveMessage, generation);
  expect(refusal(generation)).toBeNull();
  expect(refusal("ba9876543210")).toEqual({ code: "host-off", cause: "restart" });
});
