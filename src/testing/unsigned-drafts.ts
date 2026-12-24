// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
export const oldBox = "murage-send-outbox";
export const oldIndex = oldBox + ":indexing";
export const command = { commandHandle: "c." + "a".repeat(16) + ".1", args: "hidden argument" };
export const attachment = { id: "piece", kind: "paste" as const, lines: 1, size: 12, text: "hidden piece" };

export function action(sendId = "fresh") {
  return { sendId, kind: "bot" as const, botId: "blue", threadId: "main", text: "continue", at: Date.now(), attempts: 0 };
}

export const markers = ["draft", "legacyDraft", "displayCommand"] as const;
export function unsigned(marker: typeof markers[number], sendId: string = marker) {
  const text = "hidden words", draftId = "bot:blue:main";
  const values = {
    draft: { draftId, text, requestText: text, attachments: [attachment], replyToId: "hidden target" },
    legacyDraft: { draftId, fp: "legacy", replyToId: "hidden target" },
    displayCommand: command,
  };
  return { ...action(sendId), text, [marker]: values[marker], extra: { retain: [1, null] } };
}
