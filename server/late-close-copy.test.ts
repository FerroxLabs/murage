// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// U45: the retained-run line and the later "Engine closed" line agree (the conversation continues once the engine
// exits; a restart is only the way out if it never does), and the 1.0.3 changelog page reads like the release body.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ENGINE_CLOSED_LATE_NOTE, PROVIDER_STOP_UNCONFIRMED_LINE } from "./direct-late-close.ts";
import { W1_LINE } from "./testing/sr11-words.ts";

describe("late-close wording", () => {
  it("says the conversation continues once the engine exits", () => {
    expect(PROVIDER_STOP_UNCONFIRMED_LINE).toBe(W1_LINE);
    expect(PROVIDER_STOP_UNCONFIRMED_LINE).not.toContain("restart Murage before continuing");
    expect(ENGINE_CLOSED_LATE_NOTE).toContain("you can continue this conversation");
  });

  it("the server writes that line, not the old one", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index).not.toContain("restart Murage before continuing this thread");
    // q1026-busyresendfix 2d06736f74: the line is written through noteDirectClose, which keeps a pending busy resend on its leaf.
    expect(index).toContain("noteDirectClose(threadId, generation, PROVIDER_STOP_UNCONFIRMED_LINE, false);");
    const note = index.slice(index.indexOf("function noteDirectClose("), index.indexOf("function unconfirmedDirectStop("));
    expect(note).toContain("store.appendMessage(threadId, murageLine({ role: \"bot\", kind: \"activity\", tool: { name, ok } }));");
  });
});

describe("the 1.0.3 changelog page", () => {
  const page = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-3.mdx", import.meta.url), "utf8");
  it("matches the published release body", () => {
    for (const line of [
      "Setup checks both records before it finishes.",
      "- **Rooms run with memory off.**",
      "A reply from a turn that began after a change goes straight to the channel when it is sent.",
      "- **Replies held in 1.0.2 are restored.**",
      "- **First paint is quicker,** with the engine sign-in work moved out of the way.",
    ]) expect(page).toContain(line);
    for (const old of ["no longer lets setup finish early", "works as it should", "is no longer caught", "Earlier replies come back", "back under budget"]) expect(page).not.toContain(old);
  });
});
