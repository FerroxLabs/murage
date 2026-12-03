import { it } from "vitest";
import { costSearch } from "./redact-cost-search-lib.ts";

// Slice 5 of 8 of the ONE 200-generation search that used to be a 65-minute test: generations 126-150, started from the stored chain boundary 5 and required to end at boundary 6 (redact-cost-search-lib.ts).
it("T41-COST-SEARCH shard 5/8: 16 seeds, 25 generations x 64 mutations", () => { costSearch(5); }, 1_200_000);
