// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { PushStore } from "./mobile-push-store.ts";

it.each([
  ["pause", "running"],
  ["delete", "running"],
  ["pause", "restarted"],
  ["delete", "restarted"],
] as const)("a routine the owner chooses to %s stops counting in the %s phone badge", async (change, instance) => {
  const now = Date.now();
  const due = now + 30 * 86_400_000;
  const bot = { id: "fixture-bot", name: "Fixture bot", threadId: "fixture-thread", createdAt: now - 86_400_000 };
  const names = ["older", "newer"];
  const fixture = await launchVerificationServer(process.env, undefined, { seedFiles: {
    "bots.json": JSON.stringify([bot]),
    "routines.json": JSON.stringify({
      version: 1,
      routines: names.map(id => ({
        id, botId: bot.id, name: id, prompt: "Check the mail.", target: "bot", runOn: "ember", enabled: true,
        schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
        durationMinutes: 30, nextRunAt: due, createdAt: now - 7_200_000, updatedAt: now - 7_200_000,
      })),
      runs: names.map((routineId, i) => ({
        id: `run-${routineId}`, routineId, routineName: routineId, target: "bot", botId: bot.id, threadId: bot.threadId,
        runOn: "ember", scheduledFor: now - 3_600_000 + i * 60_000, startedAt: now - 3_600_000 + i * 60_000,
        finishedAt: now - 3_599_000 + i * 60_000, status: "failed", manual: false, error: "401 Unauthorized",
      })),
    }),
  } });
  try {
    const device = randomUUID();
    const binding = randomUUID();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      new PushStore(db).putBinding({ bindingId: binding, deviceId: device, publisherToken: "fixture", createdAt: now });
    } finally { db.close(); }
    const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(response => response.json()) as { secret: string };
    const badge = async () => {
      const response = await fetch(fixture.info.url + "/api/mobile/push/pending", { headers: {
        "x-test-bare-loopback": "1",
        "x-murage-companion": "1",
        "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN!,
        "x-murage-push-device": device,
        "x-murage-push-binding": binding,
        "x-murage-push-scope": "detail",
      } });
      expect(response.status).toBe(200);
      return (await response.json() as { badge: number }).badge;
    };
    const changeRoutine = async (id: string, operation: typeof change) => {
      const response = await fetch(fixture.info.url + `/api/routines/${id}`, {
        method: operation === "pause" ? "PATCH" : "DELETE",
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret },
        ...(operation === "pause" ? { body: JSON.stringify({ enabled: false }) } : {}),
      });
      expect(response.status).toBe(200);
    };
    expect(await badge()).toBe(1);
    await changeRoutine("newer", change);
    expect(await badge(), "the older eligible failure still contributes").toBe(1);
    await changeRoutine("older", change);
    if (instance === "restarted") await fixture.restart();
    expect(await badge(), "neither changed routine contributes to the badge").toBe(0);
  } finally { await fixture.close(); }
}, 60_000);
