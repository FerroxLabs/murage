// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VoiceNotesStatus } from "./TranscriptionSettings";

afterEach(() => { vi.useRealTimers(); });

describe("dictation on an own OpenAI key", () => {
  it("says the new price in Settings from the day the model changes, and only on an OpenAI key", () => {
    const line = (day: string, route: string) => { vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${day}T12:00:00Z`) }); return renderToStaticMarkup(createElement(VoiceNotesStatus, { route })).includes("costs about $0.0045 a minute instead of $0.003"); };
    expect([line("2027-02-25", "openai"), line("2027-02-26", "openai"), line("2027-02-26", "flux")]).toEqual([false, true, false]);
  });
});
