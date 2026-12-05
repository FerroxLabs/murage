import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 0 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 1-25, started from the stored chain boundary 0 and required to end at boundary 1 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 0/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(0); }, 1_200_000);
