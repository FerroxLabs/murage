import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 7 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 176-200, started from the stored chain boundary 7 and required to end at boundary 8 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 7/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(7); }, 1_200_000);
