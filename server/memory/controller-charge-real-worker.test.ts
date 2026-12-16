// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The production controller and its real helper agree on the opening checkpoint charge's identity.
// MAIN :25558, 918340aea0 and b15fd9d34f retired the helper boot grant and time-based refusal.
import type { ChildProcess, ForkOptions } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

type Msg = { type: string; [key: string]: unknown };
const fixture = vi.hoisted(() => ({ seen: [] as Msg[], acks: [] as Msg[], debits: [] as number[], before: 0, stderr: "", invalid: false }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    const child = actual.fork(file, args, options);
    child.stderr!.on("data", data => { fixture.stderr = (fixture.stderr + data).slice(-2000); });
    child.on("message", (message: Msg) => {
      fixture.seen.push({ ...message });
      if (message.type === "charge") {
        fixture.before = workerBytes();
        if (fixture.invalid) message.bytes = -1;
      }
    });
    child.send = new Proxy(child.send, { apply(send, receiver, args) {
      const message = args[0] as Msg;
      if (message.type === "charge-ack") {
        fixture.acks.push(message);
        fixture.debits.push(workerBytes() - fixture.before);
      }
      return Reflect.apply(send, receiver, args);
    } });
    return child;
  } };
});

let controller: MemoryWorkerController;
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  setMemoryMode("active");
  fixture.seen = [];
  fixture.acks = [];
  fixture.debits = [];
  fixture.stderr = "";
  fixture.invalid = false;
  controller = new MemoryWorkerController({ startHoldMs: 0 });
});
afterEach(async () => { await controller.stop(); closeDatabase(); });

const charges = () => fixture.seen.filter(event => event.type === "charge");
const initialised = () => fixture.seen.some(event => event.type === "initialised");
const workerBytes = () => (controller as unknown as { workerBytes: number }).workerBytes;
async function start() {
  controller.start();
  controller.warmForIntent();
  await vi.waitFor(() => expect(charges().length, fixture.stderr).toBeGreaterThan(0), { timeout: 15_000 });
  return charges()[0]!;
}

it("a real helper's open charge is granted by the controller's handler, and the ack names the charge", async () => {
  const charge = await start();
  expect(charge).toMatchObject({ opening: true, helperRunId: expect.any(String), fileId: expect.any(String), attempt: expect.any(Number) });
  expect(fixture.acks[0]).toEqual({ type: "charge-ack", helperRunId: charge.helperRunId, fileId: charge.fileId, attempt: charge.attempt, granted: true });
  await vi.waitFor(() => expect(initialised(), fixture.stderr).toBe(true), { timeout: 20_000 });
  expect(fixture.debits).toEqual(charges().map(message => Number(message.bytes)));
}, 60_000);

it("control: an invalid open charge is refused, and the helper still owes the open check", async () => {
  fixture.invalid = true;
  const charge = await start();
  expect(fixture.acks[0]).toEqual({ type: "charge-ack", helperRunId: charge.helperRunId, fileId: charge.fileId, attempt: charge.attempt, granted: false });
  await vi.waitFor(() => expect(charges().length, fixture.stderr).toBeGreaterThan(1), { timeout: 10_000 });
  expect(fixture.acks.every(event => event.granted === false)).toBe(true);
  expect(initialised()).toBe(false);
  expect(fixture.debits).toEqual(charges().map(() => 0));
}, 60_000);
