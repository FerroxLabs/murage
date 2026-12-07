import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 2 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 51-75, started from the stored chain boundary 2 and required to end at boundary 3 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 2/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(2); }, 1_200_000);
