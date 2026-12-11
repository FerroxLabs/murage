// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SE32 (SWEEP-1210): the Telegram "pairing code expired" reply names the page the owner can actually open. Telegram lives on the
// Messaging apps settings page (settings/pages/ChannelsPage.tsx, card heading "Telegram"); there is no page called "Channels".
// Driven through the real channel poll: an expired /pair code arrives and the reply goes out through the transport.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import en from "../src/locales/en.json" with { type: "json" };
import { setChannelReplyLanguage } from "./channels/reply-text.ts";
import { TelegramChannel } from "./telegram-channel.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); setChannelReplyLanguage(() => undefined); });
// A label counts only as a whole word: "メモリー" does not name the page "メモリ".
const names = (text: string, label: string) => new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}])`, "u").test(text);
const pack = (code: string): Record<string, string> => JSON.parse(readFileSync(new URL(`../src/locales/${code}.json`, import.meta.url), "utf8"));
function channel() {
  const root = mkdtempSync(join(tmpdir(), "telegram-expired-")); roots.push(root);
  let updates: unknown[] = [], now = 1000;
  const transport = { getUpdates: vi.fn(async () => updates), sendMessage: vi.fn(async (_message: { chatId: string; text: string }) => ({ chatId: "7", messageId: 1 })) };
  const live = new TelegramChannel({ file: join(root, "channel.json"), transport, botIdentityId: "123", targetBotId: "fixture-bot", enqueue: vi.fn(), runResult: () => ({ status: "completed", output: "Done" }), now: () => now } as never);
  const send = async (code: string) => {
    updates = [{ update_id: 1, message: { message_id: 2, date: 1, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, text: `/pair ${code}` } }];
    await live.pollOnce();
  };
  return { live, transport, send, expire: (at: number) => { now = at; } };
}

it("SE32 the expired pairing reply sends the owner to Settings, Messaging apps, Telegram", async () => {
  const { live, transport, send, expire } = channel();
  const pairing = live.beginPairing(); expire(pairing.expiresAt);
  await send(pairing.code);
  expect(transport.sendMessage).toHaveBeenCalledOnce();
  const text: string = transport.sendMessage.mock.calls[0]?.[0].text ?? "";
  const pages = new Set(Object.entries(en).filter(([key]) => key.startsWith("settings.page.")).map(([, label]) => label));
  const named = [...text.matchAll(/Settings → ([^→]+?) →/g)].map(match => match[1]);
  expect(named.length).toBeGreaterThan(0);
  for (const page of named) expect(pages, `"${page}" is a Settings page`).toContain(page);
  expect(text).toContain(`Settings → ${en["settings.page.channels"]} → Telegram`);
});

// Every language names the same place with the app's own labels for that language: its Settings root and its Messaging apps
// page for the expired code, its Memory page for the pairing confirmation. hi already did on the base and is kept as a guard.
const LANGUAGES = ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"];
it.each(LANGUAGES)("SE32 [%s] the expired pairing reply uses that language's own Settings and Messaging apps labels", async code => {
  setChannelReplyLanguage(() => code);
  const labels = pack(code), { live, transport, send, expire } = channel();
  const pairing = live.beginPairing(); expire(pairing.expiresAt);
  await send(pairing.code);
  const text: string = transport.sendMessage.mock.calls[0]?.[0].text ?? "";
  expect([names(text, labels["settings.title"]), names(text, labels["settings.page.channels"])]).toEqual([true, true]);
});
it.each(LANGUAGES)("SE32 [%s] the pairing confirmation uses that language's own Settings and Memory labels", async code => {
  setChannelReplyLanguage(() => code);
  const labels = pack(code), { live, transport, send } = channel();
  await send(live.beginPairing().code);
  const text: string = transport.sendMessage.mock.calls[0]?.[0].text ?? "";
  expect([names(text, labels["settings.title"]), names(text, labels["settings.page.memory"])]).toEqual([true, true]);
});
