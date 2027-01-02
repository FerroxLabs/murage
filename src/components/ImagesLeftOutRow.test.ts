// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// G11: a picture a text-only model cannot see is left out with a plain note,
// and a raw provider error reads as a sentence naming the bot.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImagesLeftOutRow } from "./ImagesLeftOutRow";
import { RuntimeErrorCard } from "./RuntimeErrorCard";
import { timelineEvents } from "@/lib/taskTimeline";
import { setLocale } from "@/lib/i18n";
import { localeChoices } from "@/locales";
import { imagesLeftOutActivityName } from "../../shared/images-left-out";

const RAW = "API error (status 400): {\"error\":{\"message\":\"image input is not supported for this model\",\"type\":\"invalid_request_error\"}}";

describe("images left out (G11)", () => {
  it("is one quiet status line naming the bot, never a card or an action", () => {
    const markup = renderToStaticMarkup(createElement(ImagesLeftOutRow, { botName: "Dax", count: 1 }));
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Dax can&#x27;t see images, so I left the picture out.");
    expect(markup).not.toContain("<button");
    expect(renderToStaticMarkup(createElement(ImagesLeftOutRow, { botName: "Dax", count: 2 }))).toContain("left the pictures out.");
  });

  it("reads as an observed note in the task timeline", () => {
    const [event] = timelineEvents([{ id: "m1", at: 1, kind: "activity", role: "bot", tool: { name: imagesLeftOutActivityName(1), ok: true } }]);
    expect(event).toMatchObject({ label: "This bot can't see images, so I left the picture out.", state: "observed" });
  });

  it("an error card leads with a plain sentence naming the bot, and keeps the raw text in details", () => {
    const markup = renderToStaticMarkup(createElement(RuntimeErrorCard, { message: RAW, botName: "Dax", onOpenProviderSettings: () => {} }));
    const lead = markup.split("<details")[0];
    expect(lead).toContain("Dax&#x27;s model can&#x27;t read images, so it couldn&#x27;t answer.");
    expect(lead).not.toContain("invalid_request_error");
    expect(markup.split("<details")[1]).toContain("invalid_request_error");
  });

  it("an error card without a bot name, or with Murage's own sentence, is unchanged", () => {
    expect(renderToStaticMarkup(createElement(RuntimeErrorCard, { message: RAW, onOpenProviderSettings: () => {} })).split("<details")[0]).toContain("invalid_request_error");
    const own = "Selected provider connection changed before dispatch";
    expect(renderToStaticMarkup(createElement(RuntimeErrorCard, { message: own, botName: "Dax", onOpenProviderSettings: () => {} })).split("<details")[0]).toContain(own);
  });
});

describe("audit round: a typed engine error still reads plainly", () => {
  it.each<[number, string]>([
    [400, "image format is not supported"],
    [500, "image format is not supported"],
    [400, "This image is not supported. Use PNG"],
    [413, "That image is too large. Images can be up to 3.8 MB."],
  ])("explains a refused picture (%i, %s) without blaming the model", (status, reason) => {
    const message = `API error (status ${status}): ${reason}`;
    const [lead, details] = renderToStaticMarkup(createElement(RuntimeErrorCard, { message, botName: "Dax" })).split("<details");
    expect(lead).toContain("Dax&#x27;s AI service couldn&#x27;t use the picture. Send it again, or send the message without it.");
    expect(details).toContain(reason);
  });

  it("explains a refused picture in every chat language", async () => {
    try {
      for (const { code } of localeChoices) {
        await setLocale(code);
        const lead = renderToStaticMarkup(createElement(RuntimeErrorCard, {
          message: "HTTP 500: image format is not supported", botName: "Dax",
        })).split("<details")[0];
        expect(lead).toContain("Dax");
        if (code !== "en") expect(lead).not.toContain("Dax&#x27;s");
      }
    } finally { await setLocale("en"); }
  });

  it("explains an explicit image refusal even when the local server returns 500", () => {
    const lead = (reason: string) => renderToStaticMarkup(createElement(RuntimeErrorCard, {
      message: `API error (status 500): ${JSON.stringify({ error: reason })}`, errorKind: "api", botName: "Dax",
    })).split("<details")[0];
    const refusal = lead("image input is not supported");
    expect(refusal).toContain("model can&#x27;t read images");
    expect(refusal).toContain("choose a model that reads images");
    expect(refusal).not.toContain("problem on its side");
    expect(lead("image processing failed")).toContain("problem on its side");
  });

  it("keeps the raw text out of the card's lead when the engine gave a kind", () => {
    const raw = "API error (status 402): Monthly limit $10 reached";
    const markup = renderToStaticMarkup(createElement(RuntimeErrorCard, { message: raw, errorKind: "http", botName: "Dax", onOpenProviderSettings: () => {} }));
    const lead = markup.split("<details")[0];
    expect(lead).not.toContain("$10");
    expect(lead).toContain("Dax&#x27;s AI service turned this request down.");
    expect(markup.split("<details")[1]).toContain("$10");
  });
});
