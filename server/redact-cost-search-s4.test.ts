import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 4 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 101-125, started from the stored chain boundary 4 and required to end at boundary 5 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 4/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(4); }, 1_200_000);
