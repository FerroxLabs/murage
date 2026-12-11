// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-l4delrecall: isMemoryOverviewQuery moved from relevance.ts (deleted) to the word index that uses it (index.ts search).
import { expect, it } from "vitest";
import { isMemoryOverviewQuery } from "./index.ts";

it("treats topic-free scope overviews as listings without admitting topical queries",()=>{
  for(const query of ["List our active constraints", "นโยบายปัจจุบันมีอะไรบ้าง", "当前规则有哪些"])expect(isMemoryOverviewQuery(query)).toBe(true);
  for(const query of ["What is the current policy for overseas shipping?", "Show the rules for orbital flight", "Which replacement was approved?"])expect(isMemoryOverviewQuery(query)).toBe(false);
});
