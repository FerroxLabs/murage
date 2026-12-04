import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 3 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 76-100, started from the stored chain boundary 3 and required to end at boundary 4 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 3/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(3); }, 1_200_000);
