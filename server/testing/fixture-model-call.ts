// SPDX-License-Identifier: AGPL-3.0-or-later
// A stand-in engine that calls its model as a real one does: FAKE_ENGINE_MODEL_PORT_FILE names a file holding the loopback port of the test's
// own model service. Each prompt is posted there once and the engine answers only after that reply, so a test counts what an owner would pay
// for (requests) and sees whether each one ran to its end (an engine that is ended first leaves its request cut off). Unset: no call.
import { readFileSync } from "node:fs";

export const callsModel = (): boolean => Boolean(process.env.FAKE_ENGINE_MODEL_PORT_FILE);
export async function callModel(prompt: unknown): Promise<void> {
  const port = readFileSync(process.env.FAKE_ENGINE_MODEL_PORT_FILE!, "utf8").trim();
  await (await fetch(`http://127.0.0.1:${port}/v1/model`, { method: "POST", body: JSON.stringify(prompt), headers: { "x-engine-pid": String(process.pid) } })).text();
}
