import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 1 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 26-50, started from the stored chain boundary 1 and required to end at boundary 2 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 1/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(1); }, 1_200_000);
