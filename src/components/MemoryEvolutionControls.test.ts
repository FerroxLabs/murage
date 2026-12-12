import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MemoryEvolutionControls } from "./MemoryEvolutionControls";
import type { MemoryEvolutionStatus } from "@/lib/memory-evolution-controls";
const initial:MemoryEvolutionStatus={authorized:false,corpus:{id:"memory-classification-groups",version:"1",kind:"synthetic"},policy:{revision:"baseline"},job:null};
// q1026-l4delrecall (MAIN-RULING :18122 option (a), WAITING-SEAN): the recall-evolution control is removed; the one control
// MemorySettings mounts (no kind prop) is the classification check.
it("W-L4-UI-CHILD the evolution control is the sorting check only, never recall, and offers no model or private-data selection",()=>{
  const html=renderToStaticMarkup(createElement(MemoryEvolutionControls,{status:initial,onRefresh:vi.fn()}));
  expect(html).not.toContain('aria-label="Tested recall improvements"');expect(html).not.toContain("Enable tested recall improvements");
  expect(html).toContain("Tested improvements to sorting memory statements into categories");expect(html).toContain("Enable tested sorting improvements");expect(html).toContain("how artificial source statements are sorted into categories");
  expect(html).not.toContain("memory-classification-groups");expect(html).not.toContain("API key");
});
it("started failures expose an explicit retry without an automatic success claim",()=>{
  const html=renderToStaticMarkup(createElement(MemoryEvolutionControls,{status:{...initial,authorized:true,job:{id:"job",status:"deferred",reason:"MEMORY_EVOLUTION_INTERRUPTED",started:true,decision:null,publishedRevision:null,heldout:null}},onRefresh:vi.fn()}));
  expect(html).toContain("Retry interrupted check");expect(html).not.toContain("Cost unavailable");expect(html).not.toContain("$0.00");expect(html).not.toContain("improved recall policy was applied");
});
it("last held-out scores are labelled synthetic without a monetary display",()=>{
  const html=renderToStaticMarkup(createElement(MemoryEvolutionControls,{status:{...initial,authorized:true,job:{id:"job",status:"complete",reason:"accepted",started:true,decision:"accepted",publishedRevision:"evaluated-one",heldout:{corpusDigest:"a".repeat(64),untouched:true,cases:4,baseline:0.5,candidate:0.75,regressions:0}}},onRefresh:vi.fn()}));
  expect(html).toContain("Last result on examples kept separate for testing");expect(html).toContain("0.500");expect(html).toContain("0.750");expect(html).toContain("Scores describe the artificial examples");expect(html).not.toContain("Cost unavailable");expect(html).not.toContain("$0.00");
});
