// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H15 (Sean 11-15, "Yes Copyreb"): MurageSite's copy reviewer, muragesite-copyrev, is on copy-lint/reviewers.json, so
// a review record it signs counts in the copy lint (the same ledgerProblems the GATE copy-final.test.ts runs), read
// against the reviewers.json that ships.
import { describe, expect, it } from "vitest";
import { exactHash } from "../../scripts/locale-partitions.mjs";
import { ledgerProblems, readReviewInputs, recordId } from "../../scripts/copy-lint.mjs";

const SITE = { kind: "agent", name: "muragesite-copyrev", account: "claude opus 5.5, MurageSite copy owner" } as const;

describe("MurageSite copy reviewer", () => {
  it("a review muragesite-copyrev signs is accepted by the copy lint", () => {
    const text = "Get the setup guide and every new release";
    const record = `${JSON.stringify({
      version: 1, reviewer: SITE, author: "murage-site-writer", date: "2026-12-01", base: "86ed1c00b7",
      strings: { "en:news.title": { text, en: text, verdict: "pass" } }, files: {},
    }, null, 2)}\n`;
    const id = recordId("2026-12-01", "site-news", record);
    const problems = ledgerProblems({
      reviewersText: readReviewInputs().reviewersText,
      records: { [id]: record },
      ledgerText: JSON.stringify({ version: 1, strings: { "en:news.title": { review: id, sha256: exactHash(text) } }, files: {} }),
      shipped: new Map([["en:news.title", text]]),
      english: { "news.title": text },
      files: {},
      required: false,
    });
    expect(problems.filter((problem) => problem.includes(id) || problem.includes("en:news.title"))).toEqual([]);
  });
});
