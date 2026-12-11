// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR19 (SWEEP-1210): one unreadable channel file made every button fail the same way. Telegram: a damaged
// telegram/<bot id>.json made Revoke leave it in place and every later Pair of the same Telegram bot throw "Telegram channel
// state is invalid or unavailable" for good. Driven through TelegramService (the object the /api/telegram routes call).
import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelegramService } from "./telegram-service.ts";
import type { TelegramTransport } from "./telegram-transport.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) removeTempDirSync(root); });

describe("SR19 Telegram: a damaged state file", () => {
  it("Revoke completes and a new pairing of the same Telegram bot works", async () => {
    vi.useFakeTimers();
    const dataDir = mkdtempSync(join(tmpdir(), "murage-sr19-telegram-")); roots.push(dataDir);
    let updates: unknown[] = [];
    const transport = { getMe: vi.fn(async () => ({ id: "123", username: "fixture_bot" })), getUpdates: vi.fn(async () => updates), sendMessage: vi.fn(async () => ({ chatId: "7", messageId: 9 })) };
    const revokeRuns = vi.fn(async (_id: string) => {});
    const make = () => new TelegramService({ dataDir, transport: () => transport as unknown as TelegramTransport, enqueue: vi.fn(() => ({ id: "run" })), revokeRuns, runResult: () => ({ status: "completed", output: "Done" }) });
    const update = (id: number, text: string) => ({ update_id: id, message: { message_id: id, date: 1, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, text } });
    const first = make();
    const paired = await first.pair("FAKE_TOKEN_NOT_REAL", "chief");
    updates = [update(1, "/pair " + paired.code)];
    await vi.advanceTimersByTimeAsync(1500);
    expect(first.status().paired).toBe(true);
    first.stop();
    // a crash mid-write or a disk error damages the channel's state file
    writeFileSync(join(dataDir, "telegram", "123.json"), "{\"version\":1,\"botIdentityId\":");

    const after = make();
    try {
      // a file that cannot be read just now is not damaged: Pair refuses and sets nothing aside
      if (process.getuid?.() !== 0) {
        chmodSync(join(dataDir, "telegram", "123.json"), 0o000);
        await expect(after.pair("FAKE_TOKEN_NOT_REAL", "chief")).rejects.toThrow();
        expect(readdirSync(join(dataDir, "telegram")).some(name => name.includes(".damaged-"))).toBe(false);
        chmodSync(join(dataDir, "telegram", "123.json"), 0o600);
      }
      await after.revoke();
      revokeRuns.mockClear();
      const again = await after.pair("FAKE_TOKEN_NOT_REAL", "chief").then(value => value, (error: Error) => error);
      expect(again).toMatchObject({ code: expect.any(String) });
      // the set-aside file's pairing was old authority: its runs are cancelled
      expect(revokeRuns).toHaveBeenCalledWith("123");
      updates = [update(2, "/pair " + (again as { code: string }).code)];
      await vi.advanceTimersByTimeAsync(1500);
      expect(after.status().paired).toBe(true);
      // the damaged file is kept for support, never deleted
      expect(readdirSync(join(dataDir, "telegram")).some(name => name.startsWith("123.json.damaged-"))).toBe(true);
      expect(existsSync(join(dataDir, "telegram", "123.json"))).toBe(true);
    } finally { after.stop(); }
  });
});
