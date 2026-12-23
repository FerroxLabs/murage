import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 6 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 151-175, started from the stored chain boundary 6 and required to end at boundary 7 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 6/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(6); }, 1_200_000);
