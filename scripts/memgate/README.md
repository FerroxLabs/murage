# q1024-memgate: real-data memory gate (rig sources)

Owners: rig, verdict, kit step 05m = lane q1024-memgate; the fix it gates = lane q1024-memsave; Sean's store snapshot, rulings, waivers = MAIN.
The live copies run from `_small/` on the build host (`_small/memgate.sh`, `_small/bannergate-rig/memgate-1024.test.ts`, `_small/kit-publish-1024/05m-memgate.sh`);
these are reviewable copies. The test is named `.rig.ts` so no CI tier picks it up: it needs the private store copy and runs only inside `memgate.sh`.

## What it does
On a COPY of the owner's real store (never the live one), in a `--network none` container, with start-up background work running (no settle wait after listen):
1. START 1: memory turned on through the Settings call (`POST /api/memory/action configure active`), the owner's busiest real bot raised to no-limits, one real engine turn (fake engine executable, real server, real mounted MCP shim).
2. While that turn is held, the 3 saves go through the mounted `memory_save` tool (fixture tool mailbox of the fake engine, as server/memory/field-replay/harness.ts): one attempt each; any refusal fails the gate.
3. Recall of each fact through the mounted `memory_search` until FULL search answers (hit, not partial, no keyword recallMode, nothing missed) within 30 s; each call within 5 s.
4. Turn released: the scripted engine reads the search results back and answers by quoting them, so the bot's ACTUAL ANSWER must state all 3 saved facts (3/3), 0 approval cards, 0 own-write hold lines. SIGTERM, START 2 on the same store, a new held turn, the same 3 searches.
Verdict line (counts and codes only): `MEMGATE-1024 <sha10> PASS|FAIL saved=a/3 refused=n cards=n recall1=a/3 recall2=a/3 keywordFirst=n maxSearchMs=n pendingCaptureAtSave=n [fails=...]`.

## DECISIONS (fail-closed, MAIN need not answer)
- D1 zero refusals means the FIRST attempt: a save that succeeds only after a retry is a FAIL (the retry loop only measures how long it keeps refusing).
- D2 "full search" is waited for up to 30 s after a save and after a start (the word index may still be warming); `keywordFirst` reports how many first searches were still keyword. Never-full inside the window = FAIL.
- D3 the bot is raised to no-limits (Sean's setup) so a held own-write card is a defect, not the expected path. `MG_NO_RAISE=1` (rig self-test) leaves the default level and must turn the gate FAIL with approval-card + own-write-hold-lines + turn not completed.
- D6 (MAIN memsweep J, RULINGS.md) the `turn dispatch recall=` log line is recorded but NOT gated; the gate is the bot's answer containing the saved facts plus the search outcomes.
- D4 `BG_SYNTH=1` runs the rig on a store it makes itself; never a gate result.
- D5 no local embedding model exists in the container, so "full" there means the lexical path answered (`degraded=local-model-unavailable` is not a failure); keyword fallback / MEMORY_RECALL_* partial is.

## CHECKLIST (requirement -> file:line, entry point = production route/tool)
| requirement | where | entry point |
|---|---|---|
| real engine turn on the data copy, start-up work running | memgate-1024.rig.ts:216-229 (no settle wait, pendingCapture counted) | POST /api/bots/:id/messages |
| 3 saves via the bot's own save tool, zero refusals | memgate-1024.rig.ts:230-247, verdict `save-refused` memgate-verdict.py:12 | mounted memory_save over the engine MCP shim |
| no approval card | rig.ts:133, verdict.py:16 | transcript rows |
| the bot's answer contains the saved facts (turn 1 and after restart) | rig.ts waitReply answerFacts, verdict.py `turnN-answer-facts` | scripted engine quoting the real memory_search results |
| no turn stop / own-write hold abort | rig.ts:249-252, verdict.py:17-20 | held turn must end with its reply |
| recall by FULL search within budget | rig.ts:98-123 (recall loop), verdict.py:27-30 | mounted memory_search |
| again after a restart | rig.ts:254-267, verdict.py:27,32 | START 2 same store |
| FAILS on dev/1024 33ca3f5410 | MEMGATE-1024 board lines (real store: save-refused CAPTURE_PENDING=3) | memgate.sh 33ca3f5410 |
| kit step 05m | 05m-memgate.sh, run-all.sh loop + HARD GATE, 00-preflight.sh | kit-publish-1024 |
| MG_NO_RAISE=1 on the REAL store copy, base 33ca3f5410: approval-card=1, turn1-not-completed, save MAILBOX_TIMEOUT x3 (own-write hold) | MEMGATE-1024 run 33ca3f5410-20261127T211249Z | memgate.sh |
| recall after the 30 s window fails | memgate-verdict.py `full-after-deadline`, selfcheck case `late` | verdict |
| receipts (machine-checked) | receipts.py -> receipts.tsv, RECEIPT-CHECK PASS 11/11 | memgate-selfcheck.py |

## Known findings the gate reports (not gate defects)
- Real store, base 33ca3f5410: 3/3 saves refused with "Source capture is still pending" (23076 capture jobs queued); recall finds 0/3 (keyword fallback / MEMORY_RECALL_UNAVAILABLE).
- Real store, fix/1024-q1024-memsave-fable 2844c3997d: saves refused on the first call with the mounted memory server closing its output (MCP_SERVER_CLOSED); the synthetic store PASSes. Cause not diagnosed here (MAIN rulings F/I class: a memory route error must never close the mount).
- Synthetic store (BG_SYNTH=1) prints SYNTH-PASS, never PASS; 05m accepts only `PASS store=real`.

## OLD FACTS (MAIN-RULING memint-6 (3))
Fresh saves sit at the front of a newest-first scan, so 3/3 on them alone does not prove full search. The rig also picks 3 OLD active records of the
owner's own store (older than 30 days, from the busiest thread's own conversation scope, each opening with 6 words no other active record opens with,
spread oldest / middle / newest) and recalls each by `memory_search` (query = the record's first 14 words, kept in memory only; match = the record's id)
until FULL search answers, before (`old1`) and after (`old2`) the restart. Logs and `result.json` carry 8-char hashes of the ids only, never text.
Fewer than 3 usable picks, a partial / keyword / missed answer, or a miss fails the gate (`old1-full-search=a/3`, `old2-full-search=a/3`).

## FULL means full (MAIN-RULING memint-6 (1)) and clean helper stop (ruling L)
- A recall counts as FULL only if it is a hit, not partial, no keyword recallMode, not missed, and not paged (nextCursor / `semantic-capacity-paged`), not the recent fallback, coverage not incomplete. The rig records the flags per row and the verdict re-checks them. DECISION (fail-closed): this applies to the fresh facts too, so a product that answers every search paged or from the recent fallback cannot PASS.
- After SIGTERM every descendant of the server (helpers, capture worker) must be gone, none later than 4.5 s (the controller SIGKILLs a helper at its 5 s stop grace): `startN-helper-stop(leftover=a,maxMs=b)`.
- `sweep-selfcheck.sh <memgate.sh>`: the stale-run sweep removes only dirs this rig marked (`.memgate-run`).
- Forced helper death (Astra 901fcaa203): a helper SIGKILLed early vanishes as fast as a clean one, so the /proc probe cannot tell. `childexit-preload.mjs` (`node --import`, rig only) logs how every child of the server really ended (signal / SIGKILL sent); `exit-summary.mjs` counts the forced helpers; the verdict fails `startN-helper-forced(...)` and `startN-exit-log-missing`. Real-process witness: `stop-selfcheck.mjs` (a parent that SIGKILLs its helper on SIGTERM vs one whose helper ends by itself).
- `sweep-selfcheck.sh` takes `SC_ONLY=1|3` so the Docker-outage scenario has its own base run (the old loop of fc8d58263e is RED at its own assertion, not stopped by scenario 1 first).

## MEMGATE-2 (MAIN-RULING memgate-2): what the customer feels
After the full restart the rig creates a BRAND-NEW conversation of the same bot (`POST /api/bots/:id/tasks`) and, inside one held turn of it, asks natural questions that never name a fixture token:
- `new1` 3 fresh facts (saved in thread A), `newold` 3 old facts of the owner's store (the question is built from a different slice of the record's words), by FULL search.
- `corrected`: a fact saved and then corrected through the owner's Settings action (`/api/memory/action` `correct`); the hit must hold the new form and not the old one.
- `forgotten`: a fact saved and then forgotten (`forget`, kind record); a FULL search must find nothing of it (a paged / partial answer proves nothing and fails).
- `sibling-survives-forget` (MAIN-RULING memroot): the (d) fixture and a second fact (wren7712) are saved from ONE owner message in their own thread (the facts and (c) ride in another); the owner forgets (d) only; the sibling must still be found by FULL search. RED until the product's Forget ends one record, not its whole source message.
- Index sidecars (MAIN-RULING memroot): `index=with+walok` is the gate; memgate.sh copies the live app's `-walok`/`-walattempt` next to the index copy (MG_WALOK=1 default). A result with `index=with` fails `index-without-walok` (the writer stopped at open: that was a keyword run). The paged check no longer keys on one degradedReason label (any `*paged*` reason).
- the turn's reply (the fake engine echoes what the search returned) must hold every found fact and neither the forgotten fact nor the old form (`turnB-answer-included`, `-has-forgotten-or-old-form`).
- `paused`: the owner pauses memory in the same turn: the 3 facts must not surface; resumed, all 3 are back by full search (CLAIMS row 10).
Limits, stated: the engine is the fake engine (it echoes tool results, so the model's own wording is not tested); a "natural" old-fact question is a different slice of the record's own words, not a human paraphrase.

## CLAIMS-1024 (`claims-1024.py`, MAIN-RULING claims)
`python3 -I claims-1024.py <GAPCHECK.md> <result.json> <sha10> <board.md> <store> <vitest-rc>` prints one `CLAIMS-1024 <sha> row=<id> PASS|FAIL|NO-TEST sev=<..> checks=...` per GAPCHECK row and a SUMMARY with the Critical/High rows that block. A check without a test is NO-TEST (never a pass); an unknown row is NO-TEST. Row 15 needs the real vitest exit code (an omitted rc is no pass), a readable board (an omitted or unreadable board blocks) and no non-synthetic FAIL line for the sha under `MEMGATE-1024` / `MEMGATE-LINUX-1024` / `MEMGATE-WIN-1024` (the store field is the 4th token of the line). memgate.sh does not call this runner: the operator runs it with `$RC` from the run's vitest-tail. Rows 6 read the board for `MEMGATE-LINUX-1024` / `MEMGATE-WIN-1024 <sha> PASS store=real`. `claims-selfcheck.py` + `claims-receipts.py` (17 mutants) witness the runner.
- Search-answer reading (Astra/Opus 9c0d3f2e2f): `search-class.mjs` (copied beside the rig as `memgate-search-class.mjs`) is the ONE place the rig turns a mounted memory_search reply into hits/error. A successful reply without a hits array is `INVALID_RESPONSE` (never zero hits, so it can no longer prove a forgotten fact absent); while paused, any record in the answer is a leak. Witness: `search-class-selfcheck.mjs` (base RED on `base-search-class-9c0d3f2e2f.mjs`), receipts: `receipts3.py`.
