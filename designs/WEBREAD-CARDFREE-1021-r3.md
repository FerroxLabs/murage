# N1 (1.0.21): card-free web_read of this turn's own search results — DESIGN r3 (redesign)

OWNERS (each side of every contract):
- Design: fconv-N1-r3 (this lane, Fable racer; r2 was webread-design-1021-r2, r1 webread-design-1021). Ruling owner: MAIN (MAIN-RULING 03:10Z, int-1020q-late-n4/QUESTIONS-FOR-MAIN.md:297).
- Mint side, result ids in `/api/internal/web-search` (server/index.ts) and the new `server/web-results.ts` ledger: the N1 builder lane MAIN seats after AGREE. Base search behaviour owner: CODEX-WEB-1020 (merged 7616d004d0).
- Spend side, the `result` branch of `/api/internal/web-read` and the guarded transport (new `server/web-read-guard.ts`): the N1 builder lane.
- Verdict side, one shape predicate in shared/own-servers.ts read at server/auto-approve.ts:1915: the N1 builder lane. Approval policy owner: MAIN.
- Tool-schema side, `result` on web_read and `result_id` on search results (server/drivers/agents-proxy.ts): the N1 builder lane.
- Turn-admission side, the owner-direct proof recorded next to `ownerStartedRuns` (server/owner-started.ts, index.ts:16797): the N1 builder lane; the No limits proof itself (owner: NOLIMITS-MEANS-IT) is not changed.
- Settings side, the page-reading switch `webReadEnabled()`: **settings-truth-1021** (fix/settings-truth-1021 e3d9679cf6). N1 only reads it.
- NO-OWNER: none found.

Code read at hub dev/1021 **068a595c9a** (all anchors are for that sha). `webReadEnabled()` is NOT on that sha (e3d9679cf6 is not an ancestor): MAIN holds the builder seat until settings-truth-1021 lands; the builder re-checks anchors on its base.

r2 failed two reviews (frev-N1-r2 Fable: 1 High; arev2-dsg-N1-r2 Astra: 10 High). r3 does not patch r2. §0 says where the findings clustered and what was replaced. The CHANGES table is §7.

## PURPOSE
When the bot searches with Murage's own web_search and then opens one of the results that search returned, the page opens with no Ask card. Every other web_read keeps today's card.

## USER PROMISES
- P1. On an owner's direct-chat turn at Ask or Auto, whose search is Murage's web_search, "look it up" finishes with no card when the bot opens results of this turn's own search. This holds on a clean install where the owner never accepted the No limits terms. Engine scope as r2: Codex, and any engine turn that uses Murage web_search; reads of Claude/Gemini native-search results keep the card (parked G-P2). Rooms, routines and unattended turns keep the card (parked G-P3).
- P2. Murage never opens, without a card, an address the model wrote, an address the model fed in through the search query, an address from page text, or anything from another turn, bot or chat.
- P3. A card-free read never sends the owner's cookies or logins, and never connects to the owner's own machine, to a private, loopback, link-local or metadata address, or to any network the machine is directly attached to. When Murage can't check that, there is no card-free read and the bot is told to use the carded path. (Internal networks reached through a router with public-range addresses are outside this promise: parked G-P8, for Sean.)
- P3b. A result id never opens an address that today's guards would hold as a `url` (a key file path, a key-shaped value): such a result gets no id.
- P4. Card-free reads are bounded for the whole turn: one network fetch per search result, 20 fetches per turn. The bound never refills.
- P5. A card-free read that Murage refuses is never a dead end: the same address opens on the next try through today's card.
- P6. Once a Stop is confirmed, or page reading is turned Off, no new connection starts for a card-free read and nothing it fetched is returned.
- P7. On a turn Full access or No limits covers, search output and every `url`/`handle` read are exactly today's.
- P8. Settings stay the truth: with Search Off or page reading Off, nothing is card-free.
- P9. The owner can see every page that was opened (the activity row shows the URL) and the decision log says why no card was shown.

## 0. Where r2's findings clustered, and what r3 replaces
r2 made the *verdict* decide, by looking a URL up in per-turn state and changing that state. Twelve of the sixteen findings come from that one choice:

| Cluster | r2 cause | Findings | r3 replacement |
|---|---|---|---|
| A. Who authorised this call | The verdict mutates state (`claimUrl`), yet one ask is judged several times; the route then guesses the transport from a turn+URL marker | Fable 1, Astra 1, 2, 6, 10 (W21), Fable 10, 11 | **The verdict is a pure function of the call's shape. All state lives at the route, which runs once per call.** The transport is chosen by the input field (`result` vs `url`), never by a marker |
| B. Is this address the model's | Eligibility by URL text match; echo filter compares raw text with canonical hosts; record made before the reply | Astra 5, 9, Fable 8, Astra 10 (W4) | **Eligibility is a server-minted result id, not a URL.** No URL matching exists. Ids go live only when the reply is accepted. The echo filter compares canonical hosts on both sides |
| C. Who is the owner | `ownerStarted` needs No limits terms; exception placed before the guards | Astra 3, 4 | An owner-direct proof without the terms clause; the exception sits where web_search's already sits, after every guard |
| D. Transport | In-flight work not cancelled; global-unicast local addresses; single-address dial; wrong rebinding oracle | Astra 7, 8, Fable 12, Astra 10 (W6b), Fable 13 | Abort signal through connector and body; owner-local interface check; ordered dial; corrected oracle; seams by constructor only |

## 1. Base facts (dev/1021 068a595c9a)
- `web_read` and `web_search` are both `OWN_ALWAYS_ASK` rows (shared/own-servers.ts:157-160). web_search's one exception, `ownWebSearchRunsUnasked`, is read at auto-approve.ts:1915 inside `verdictWithGrants`, **after** the destructive, unread-call, sensitive and stop-line guards (`!destructive && !sensitive && !context?.scope`, :1911). `verdictPastAlwaysAsk` (:1372-1380) returns that approval as-is.
- One ask is judged more than once: `decide` (index.ts:2930), `refresh` at delivery (decision/implementation.ts:416-423, :595), `executeService`, `onLevelChange`, restart replay. So a verdict must have no side effect.
- `/api/internal/web-read` (index.ts:30974) runs once per tool call (agents-proxy.ts:1186). It reads through `readWithBrowserAuthority` on Node's global fetch, with no address check. web_read takes `url`, `handle`, `offset`, `length`.
- `/api/internal/web-search` (index.ts:30990) answers with `localJson`. The consuming writer's `res.end` is synchronous and throws when the reply is not accepted (consuming-turn-response.ts:255-294, busy path :369).
- `ownerStartedTurn` (owner-started.ts:32) requires `termsAccepted` (No limits terms). It is recorded at index.ts:16798 and deleted in `directRuns.onReleased` (index.ts:4783).
- A generation is one admission, never reused; `internalCapabilities.activeGeneration(threadId)` (internal-capabilities.ts:240) names the live one. Both routes get `internalClaim` (botId, threadId, generation) from the server, never from engine input.
- The search route already cancels on revocation with a 100 ms `isActive` watcher and an `AbortController` (index.ts:30997-31000).

## 2. The design
One sentence: **web_search hands each result a short id; `web_read {result: id}` runs with no card and is the only card-free read; the route spends the id once and reads it on a guarded transport. `web_read {url}` and `{handle}` are today's, untouched.**

### 2.1 Result ledger (`server/web-results.ts`, server memory only)
Per generation: `{ botId, threadId, nonce, searches: number, fetches: number, minted: number, results: Map<id, {url, state, handle?}>, urls: Map<normalizedUrl, id>, closed: Set<normalizedUrl> }`.
- `state`: `staged → live → reading → read | refused`. There is no way back.
- `id = <nonce>-<search#>-<index>`, e.g. `7f3a-2-3`; `nonce` is 4 random hex chars per generation, so an id remembered from an earlier turn names nothing. Ids are not secrets: an id only ever names a result this turn's own search returned to this turn.
- `normalizedUrl = new URL(u)` with the fragment removed, `.href`. It is used only to de-duplicate results; nothing is authorised by URL.
- **Monotonic (P4, Astra 6):** nothing is ever evicted from a live generation's entry. `fetches`, `closed` and every state only grow. Caps: 200 ids minted per generation and 512 live entries. At a cap, minting stops (results come back with no id, so reads card). A URL already in `urls` gets its existing id back, whatever its state; a URL in `closed` gets no id. So a repeated search can't refill anything.
- **Identity (the only enforcement state):** the map is keyed by generation. `stage` and `spend` do `entry = map.get(claim.generation)`, then require `entry.botId === claim.botId` and `internalCapabilities.activeGeneration(entry.threadId) === claim.generation`. Nothing else decides whose ledger a call reaches.
- **Lifetime:** the entry is deleted in `directRuns.onReleased` (index.ts:4783, beside `ownerStartedRuns.delete`). A failed identity check behaves as "no entry". Restart empties the map.

### 2.2 Minting (in `/api/internal/web-search`)
After the provider returns and `requireActiveInternal()` passes, the route calls `stage(claim, query, results)`. It mints ids only if ALL hold; otherwise the reply is byte-for-byte today's (no ids):
1. **Owner-direct turn (Astra 3):** `ownerDirectRuns.get(claim.generation) === claim.botId`. `ownerDirectRuns` is a second map filled at index.ts:16798 from the same facts as `ownerStartedTurn` **without `termsAccepted`**: `ownerStartedTurn(f) = ownerDirectTurn(f) && f.termsAccepted`. Same delete sites (rebuild, `onReleased`). Scope: the owner's direct chat only; never a room (`sharedWork`), routine, hand-off, channel or unattended turn.
2. **Level (P7):** the turn is not one Full access or No limits covers: `!fullAccessCovers(bot, fullAccessTurnOrigin(threadId))`, the same call the ask site makes, and for a No limits bot the same `noLimitsAppliesTo` test `autoVerdict` uses (auto-approve.ts:1084) is false.
3. **Settings (P8):** `webReadEnabled()` is true.
4. **Transport ready (P3):** `guard.ready` (§2.5) and `envProxyOn()` is false (provider-dispatcher.ts:23, needs an export).
5. **Query carries no address (P2, Astra 5, Fable 8).** `q` = the query with `%XX` decoded once, then `normalize("NFKC")`, then U+3002, U+FF0E, U+FF61 turned into `.`. Trailing dots are stripped from hosts on both sides. Then:
   - if `q` contains `://`, or `[`…`:`…`]`, the search mints nothing;
   - every dotted run in `q` (`(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}_-]+`) is parsed as `new URL("http://" + run + "/").hostname`, the same WHATWG host parser that produced the result's host (IDNA to ASCII, IPv4 forms normalised). A run that does not parse makes the whole search mint nothing;
   - a result gets no id when its hostname equals a query host, or either is a dot-suffix of the other (`a.evil.example` vs `evil.example`).
   Both sides are compared as canonical ASCII hosts, so Unicode/punycode and alternative IPv4 spellings are the same identity.
6. Per result: http(s) only, no userinfo, at most 2048 chars, hostname not an IP literal, not in `closed`.
7. **No guard would hold the address (P3b, Astra R1-1, R2-1).** For each result the route judges the synthetic call `web_read {url: <result url>}` on this turn's own mount, with this bot at its current level, no grants, and `stopLine` computed for that call by the same function the ask site uses (index.ts:3190). It uses `autoVerdictOf` (auto-approve.ts:1114, the inner judgment that `autoVerdict` calls at :1095), exported for this purpose: it does **not** call `logAsked`, so no "asked" line or asked-window entry is made. The result gets an id only if `stopLine` is null AND the judgment is either an approval (Auto's own answer for an ordinary page) or the plain card (`approve: null`, source `always-ask`, rule `own-always-ask own:agents/web_read`). Every other answer (sensitive-guard, unread-call, stop-line, destructive, local hold, unreadable) means a guard would hold that address, so no id: the bot must use `url` and meets that hold as today. Because the real judgment is called, every guard that reads the `url` today, and any added later, applies with no second copy of the tables. The same judgment is repeated at spend (§2.4) and for every redirect hop (§2.5).

The reply carries `result_id` on each minted result. **Publish with the reply (Astra 9):**
```
const batch = webResults.stage(...);          // state staged: not readable
try { localJson(res, 200, body(batch)); batch.commit(); }   // staged → live, same tick as the accepted write
catch (e) { batch.drop(); throw e; }          // unaccepted reply: its staged ids are deleted and don't count toward the 200
```
`res.end` is synchronous, so the ids are live before the engine can act on the reply, and a refused or busy reply leaves nothing eligible. The search counter still advances, so a dropped batch's ids are never reissued.

### 2.3 Verdict: a pure shape rule
New shared predicate next to `ownWebSearchRunsUnasked` (shared/own-servers.ts):
```
ownWebReadResultRunsUnasked(mountId, tool, input) =
  mountId === "own:agents" && tool === "web_read"
  && input is a plain object whose keys ⊆ {result, offset, length}
  && typeof input.result === "string" && /^[0-9a-f]{4}-\d{1,3}-\d{1,2}$/.test(input.result)
```
It is OR-ed into the existing `read` expression at auto-approve.ts:1915. That is **after** the destructive, unread/cut-call, sensitive, key-shape and stop-line guards and inside `!context?.scope` (Astra 4): it can only replace the plain always-ask card, never a hold on the call itself. A hold on the *address* is kept by mint clause 7 (§2.2): an id exists only for an address no guard would hold as a `url` call. Verdict: `{ approve, source: "own-unasked", rule: "own:agents/web_read result" }`.
- It reads no turn state and changes none, so judging one ask five times gives one answer (Fable 1, Astra 2). There is no `context.webRead`, no claim, no request key.
- Why approving on shape alone is fail closed: a `result` call can do exactly two things at the route, read a live result of this turn's own search on the guarded transport, or return a refusal text with no network request. Every condition that r2 put in the verdict (audience, level, settings, budget, liveness) is enforced at the one place that runs once per call.
- Rule 55: the builder adds `result` to web_read's contract row if `requiredFields` needs it, so a `result`-only call is not "unread". W1 runs the real `autoVerdict`.
- The table is unchanged: web_read stays `OWN_ALWAYS_ASK`; no engine pre-allow list changes; the Codex hook still sends web_read through `ask` (codex-hook.ts:1109).

### 2.4 Spending (the `result` branch of `/api/internal/web-read`)
The route looks at the input field, nothing else (Astra 1):
- `input.url` or `input.handle` present → today's code path, unchanged. If `result` is also present → 400 "Pass result or url, not both."
- only `input.result` → `spend(claim, id)`, one synchronous call:
  - no live entry, unknown id, `staged`, `reading`, or `refused` → refusal text R1, no network;
  - `read` → serve `offset/length` from the saved document by the stored handle (no network, no budget); if the saved copy is gone → R1;
  - `live` and `fetches < 20` and clauses 3, 4 and 7 of §2.2 still hold → `reading`, `fetches += 1`, URL added to `closed`, then the guarded read (§2.5);
  - `live` but the turn is at 20, or settings/transport/clause 7 no longer allow → `refused`, URL added to `closed`, R2.
- A carded `url` call can never take a result's authority, and a `result` call can never reach today's transport: there is no shared marker (Astra 1). Two calls with one id: the first spends, the second gets R1.
- After the guarded read: success → `read`, handle stored, page returned with `untrusted: true` and `fenceOrigin`; any failure → `refused`.
- Refusal texts (fixed; the URL comes from the ledger through `redactUrlForOutput`):
  - R1 `That result id is not open on this turn. To read a page, call web_read with its url; the owner will be asked first.`
  - R2 `Murage did not open this search result without asking. Call web_read with url <url>; the owner will be asked first.`
  - R3 (off-site redirect) `This search result redirects to <target>. Murage did not follow it. Call web_read with that url; the owner will be asked first.`
  - R4 (private or owner-local address, resolution failure, guard error) `Murage did not open this search result because it may point into a private network. Call web_read with url <url>; the owner will be asked first.`
- No dead end (P5): after any refusal the URL is in `closed`, a new search won't hand it an id, and `web_read {url}` gets today's card and today's transport.

### 2.5 Guarded transport (`server/web-read-guard.ts`)
- `createGuard({ resolver?, dial?, interfaces? })`. `dial` is called for every connection attempt with the address, so a witness can record attempts as well as map one address to a listener. Production builds one instance with no arguments at server start. The three seams exist only as constructor arguments: no env var, config key or route reaches them, and `guard.seams` reports `"default"` (Fable 13).
- undici's own `fetch` with an npm undici `Agent` (dependency already present), `credentials: "omit"`, no referrer, no cookies, no owner profile. **One Agent per card-free read**, no keep-alive reuse, destroyed when the read ends: every connection of every hop is opened by this read's connector and none is inherited.
- Connector, per connection: ONE `dns.lookup(host, {all: true})`. Every returned address must pass `isPublicAddress` (moved unchanged from server/cloud-home/own-server.ts:156-207 to a shared module) **and** `notOwnerLocal`. If any fails, refuse (R4). Then dial the checked addresses **in the order returned, one after another, until one connects** (Fable 12), with `servername = host`. Each attempt gets at most 3 s, inside the unchanged 10 s limit for the whole read, so a black-holed first address can't use up the read. There is no second lookup.
- **`notOwnerLocal` (Astra 8):** read `os.networkInterfaces()` at dial time. Refuse when the address equals any interface address, or falls inside any interface's own prefix (address + netmask), IPv4 or IPv6. That covers a globally scoped address of the owner's machine and of devices on its links. If the interface list can't be read, refuse.
- **Cancellation (P6, Astra 7):** each card-free read has an `AbortController`. `authorize = () => internalCapabilities.isActive(claim) && webReadEpoch === startEpoch`. `webReadEpoch` is a counter bumped on every settings write that changes `webReadEnabled()`, so Off then On within a moment still cancels. The signal is aborted by the same 100 ms watcher the search route uses, and by `res.close`. The signal goes to the lookup wrapper, the connector and `fetch`. The connector calls `authorize()` synchronously **immediately before each dial**; the route calls it immediately before `localJson`. A cancelled read is terminal: state `refused`, no document. An established connection is torn down by the `fetch` signal and by nothing else; the Agent is destroyed only in the read's `finally`, after `fetch` has settled. Confirmation of the Stop itself is unchanged (JOINT RULING: a refused read is a tool error, never a turn refusal row).
- Redirects (as r2, agreed): followed only on the same host or one leading `www.` either way; same scheme or http→https; default port. Each hop's URL must pass §2.2 clause 7 (else R3) and each hop passes the connector again. 10 hops, 2 MiB, 10 s.
- `guard.ready`: true only if the module loaded, built its Agent, and a startup self-test refused a literal `127.0.0.1` URL before dialing.

### 2.6 What the bot and the owner see
- Search results gain `result_id`. web_read's schema gains `result` ("A result_id from this turn's web_search. Use it instead of url to open a search result."). The standing web line (bot-shapes.ts:355) gains: "Open a search result by its result_id." Paging words match §2.4: `WEB_READ_DESCRIPTION` and the `offset` schema text (web-documents.ts:6-11) say "continue with the same handle, or the same result, and next_offset", so a long search result pages by `result` + `offset` and never falls onto the carded `handle` path.
- Owner: no card. **Activity row (P9, Astra R1-M1, R2-M6):** the chip's summary comes from the call's input (shared/tool-activity.ts), which for a `result` call reads `result: <id>`, and `completedToolRow` (called at index.ts:13314) carries it over. Some engines send no summary at all (Codex, drivers/codex.ts:2434-2444). New helper `webResultSummary(threadId, toolName, input, summary)`, applied by the caller where the tool row is opened (with the opened event's input, which the caller keeps for the completion) and where it is completed: when the bare tool name is `web_read`, `input.result` is an id, and that id is in the ledger of `turnGenerationFor(threadId)`, the summary becomes that ledger URL. The URL comes from server state, never from the engine's result. Otherwise the summary is unchanged. ChatView shows `summary` as today. W1 asserts the chip text is the URL. The decision log shows `own-unasked` / `own:agents/web_read result`. The "outside tool" mark is unchanged code: `ownToolGate` (outside-own.ts:256) runs in the middleware before the route for every call, whatever the verdict was, so a card-free read is marked exactly as a carded one.

## 3. Witnesses (RED on base first) and mutants
Real path everywhere: real `/api/internal/web-search` and `/api/internal/web-read` routes, real `autoVerdict` on a real own-mount record, and for W1/W2 the real `decide` + `deliverRequest` pair. Transport witnesses use the real guard, undici Agent and connector inside the `--network none` container against loopback listeners that count connections; the three constructor seams of §2.5 (`resolver`, `dial`, `interfaces`) are the only fakes. `dial` logs every connection attempt (the **dial log**) and maps one named public test address to listener A; every other address is dialed for real. "0 dials" below means the dial log is empty, which a failed real connection can't fake. Each mutant is ONE edit, named exactly.

| # | Witness | Mutant (flips it RED) |
|---|---|---|
| W1 | Clean install, **No limits terms never accepted**, owner direct chat, Codex leg (fake-codex-app-server), once at Ask and once at Auto: search → ids minted → `web_read {result}` → no card after `decide` AND after `deliverRequest`; page returned; decision log row; the chip text is the URL when the row opens and when it completes | M1 predicate returns false (Ask leg flips); M1b `ownerDirectTurn` requires `termsAccepted`; M1c `webResultSummary` not applied; M1d clause 7 accepts only the plain card (Auto leg gets no ids) |
| W2 | (a) Engine ask: `decide`, then `deliverRequest` (its `refresh` re-judges), then `refresh` three more times → the same approval each time, no card, ledger deep-equal before and after, `fetches === 0` until the route runs and `1` after one call. (b) `autoVerdict` called 5× with the same inputs → identical verdicts, ledger unchanged | M2 the predicate calls `spend` |
| W3 | A live id names `http://localhost:<port>/p`; listener B is real loopback on that port and counts connections (today's transport is Node's global fetch, outside the guard's dial seam). `web_read {url}` of that URL → card; approved → **B counts 1** (today's unguarded transport); the id is still `live`, `fetches === 0`. Then `web_read {result}` → R4, B still 1, 0 dials | M3 a `url` read whose URL is in the ledger is sent through `spend` (B stays 0, id not live) |
| W4 | Ledger module: (i) gen A's entry still present while `activeGeneration(T)` has moved to B; `spend` with A's claim → R1. (ii) A live, claim for gen A with bot Y → R1. 0 dials each. (iii) Route level: an id from a finished turn used on the next turn → R1 | M4a drop the botId compare (flips ii); M4b drop the `activeGeneration` compare (flips i) |
| W5 | One id called twice in parallel → one fetch, one R1. Second call after success with `offset` → served from the saved copy, 0 new connections | M5 no `reading` state |
| W6 | 21 results read → 20 fetched, 21st R2. Then 30 more searches (same and new URLs, past the 200 cap) → `fetches` stays 20, no closed URL gets an id | M6 evict/reset on new search |
| W7 | `interfaces` seam reports one unrelated interface (so `notOwnerLocal` passes). Result resolves to 10.0.0.5, 192.168.1.9, 169.254.169.254, fd00::1, 127.0.0.1, ::1, or a mixed list `[test address, 10.0.0.5]` → R4 and **0 dials** | M7 connector skips `isPublicAddress` → dial log non-empty |
| W8 | Rebinding: resolver gives the public test address on call 1 and 127.0.0.1 afterwards; listener B is real loopback. Correct: exactly 1 lookup, 1 connection on A, 0 on B, page returned | M8 second lookup at dial → B > 0 |
| W9 | The witness first asserts `isPublicAddress` accepts fixture addresses G6 (global-unicast IPv6) and G4 (public-range IPv4). `interfaces` seam then reports interfaces holding G6's /64 and G4's /24: results resolving to another address in either prefix, or to the interface's own address → R4, 0 dials. Interface read throws → R4, 0 dials. Control: same addresses with an unrelated interface list → dialed | M9 drop `notOwnerLocal` (IPv6 and IPv4 cases both flip) |
| W10 | Result resolves to `[X, test address]`: X refuses at once → connects to the second; X black-holes (dial never settles) → second address is tried after 3 s (fake timers) and the page returns inside 10 s | M10 dial only the first; M10b no per-attempt limit |
| W11 | Redirects: → 127.0.0.1 refused (0 conns); → other host R3; https→http and `:8443` refused; `www.` either way followed | M11 allow cross-site hop |
| W12 | After an R4 refusal: search again returns the same URL → **no `result_id`** for it; `web_read {url}` → card → approved → today's transport connects. Same after an R2 (cap) refusal | M12 no insert into `closed` at spend or at refusal (one flag, both sites) |
| W13 | (a) Pre-dial check alone: with timers frozen (the 100 ms watcher can't fire), the claim is revoked and the stalled resolver then answers in the same tick → 0 dials, state `refused`. (b) Signal alone: body stalled after headers, Stop confirmed, watcher runs → listener sees the socket close within 1 s and the route answers within 1 s, no document. Nothing but the `fetch` signal may close that socket (§2.5), so without it the socket stays open until the 10 s limit | M13 remove `authorize()` before dial (flips a); M13b signal not passed to `fetch` (flips b) |
| W14 | Page reading Off then On within 20 ms while the body is stalled; the listener then **sends the rest of the body** at once → the route still answers with the refusal (no document), state `refused`, well inside the 10 s limit. Off before search → reply has no ids. Search Off → 409 as today | M14 `authorize` compares the boolean, not the epoch (the document is returned) |
| W15 | The test reply writer probes `spend(id)` from inside `end()` → R1 (still `staged`). Writer then refuses (busy): the generation continues and the ids answer R1 for good. After 30 refused replies of 10 results each, an accepted search still mints ids (dropped batches don't use the 200) | M15 commit before the write (probe succeeds); M15b no `drop` on throw (cap reached, no ids) |
| W16 | Straight after the synchronous write-and-commit, in the same tick and before any await, `spend(id)` succeeds | M16 commit deferred to a later tick |
| W17 | Query echo: `http://evil.example/c?d=x`; `x1.evil.example`; `évil.example` with a punycode result; `%65vil.example`; `ｅvil．example`; `0x7f.1` → no id for those results (or none at all). Control `node.js release notes` with a result on another host → id | M17 raw substring compare |
| W18 | One fixture per mint clause, each satisfying every other clause: Full access; No limits; room; routine; unattended; hand-off turn; page reading Off; env proxy on; `guard.ready` false → no ids and reply bytes identical to base; a `result` call there → R1. (At Full access the clause 7 judgment is an approval, so only clause 2 stops the mint.) | M18a drop clause 1; M18b drop clause 2; M18c drop clause 3; M18d drop clause 4 (each makes its own fixture mint) |
| W19 | Guards keep their hold, compared through the real broker at Ask and at Auto: for each URL in a fixture list (`…/.env.example`, a key-file path, a key-shaped query value) `web_read {url}` is held by a guard, and a search returning that URL gives **no id** for it; a synthetic context with a non-null `stopLine` gives no id; a same-host redirect to such a URL → R3, 0 further dials; an ordinary public page (control) gets an id at both levels. The mint leaves the asked log and asked windows unchanged. Also: `{result}` on a cut call, with an extra key, or with `url` too → the base hold/card, never `own-unasked` | M19 drop mint clause 7; M19b drop the hop check; M19c exception OR-ed before the guards; M19d mint calls `autoVerdict` (asked log grows) |
| W20 | A card-free read's result carries `fenceOrigin` and `untrusted: true`; `turnOutsideRead(threadId)` is set after it (unchanged gate) | M20 drop `fenceOrigin` on the `result` branch |
| W21 | 600 finished turns → 0 entries. Production guard reports `seams: "default"`; no `process.env` read in web-read-guard.ts | M21 no delete on release |

Release canary (evidence in the builder's job dir): C1 real Codex turn at Ask on a profile without No limits terms, "look up X and read the top result" → no card. C2 real Claude turn told to use Murage web_search: valid only if the transcript shows Murage web_search and a `result` read; else INVALID and rerun (max 3). C3 Claude native-search read → card.

Gate for the builder: RED→GREEN for every W, every M flips its W, paired shard 0 NEW vs then-current dev/1021, typecheck 0 new, gitleaks 0, private strings 0, new tests in ci/gate-tests.txt. Security-touching: Fable + Astra before merge.

## 4. GAP-CHECK (one adversarial pass on r3)
Fixed:
- G1 (a) owner at Ask sees a card on every "card-free" read because the ask is judged twice → pure verdict, state at the route (W1, W2).
- G2 (d) a card-free verdict whose marker was taken or evicted runs unguarded → transport chosen by input field; `result` never reaches today's transport (W3, W5).
- G3 (a) fresh-install owner who never accepted No limits terms always gets the card → `ownerDirectRuns` (W1).
- G4 (c) a searched call the guards would hold is auto-approved → exception at :1915 after the guards, for the call (W19).
- G14 (c, Astra R1-1) owner at Ask searches for an env example; the result is `…/.env.example`; today's `url` read is held by the key-file rule, but an id would hide the address from that rule → an id is minted only when the real judgment for the `url` call is not a guard hold; re-checked at spend and per hop (W19).
- G15 (a, P9) the chip of a card-free read shows an id, not the page → completed row summary is the URL (W1).
- G5 (d) model launders `évil.example` or `0x7f.1` through the query → canonical host compare both sides (W17).
- G6 (d) looping model re-searches to refill 20 reads → monotonic ledger, no eviction (W6).
- G7 (b) owner presses Stop or turns reading Off; a pending lookup still dials → signal + recheck before dial + epoch (W13, W14).
- G8 (d) a result name resolves to a global IPv6 address of the owner's NAS → `notOwnerLocal` (W9).
- G9 (b) search reply is refused as busy but its URLs stay eligible → stage/commit/drop with the reply (W15, W16).
- G10 (b) IPv4-only network, dual-stack site: first address fails and the owner gets a card for an ordinary site → ordered dial (W10).
- G11 (b) refused result re-enrolled by a second search, then refused again forever → `closed` set; url path is carded and works (W12).
- G12 (c) Full access output changed by ids → no minting at covered levels (W18).
- G13 (b) long page: second chunk would card → `result` + `offset` serves the saved copy (W5).
- Carried from r2 and still closed: native-search scope (C2/C3), env proxy, page-text links (no id exists for them), cross-turn reuse (W4), settings truth (W14), fence (W20).

Parked (for Sean, one line each):
- G-P1: carded and Full access reads follow redirects to private addresses today, and are not cancelled mid-flight. Existing behaviour, its own row.
- G-P2: card-free reads of Claude/Gemini native-search results need a new engine contract.
- G-P3: rooms, routines and unattended turns keep the card (policy choice).
- G-P4: registrable-domain redirect allowance needs a new dependency.
- G-P5: a card-free read shows the owner's IP to the result site, as a click would.
- G-P6: a query naming a host (`site:docs.example`) loses card-free reads of that host's results.
- G-P7: with page reading Off, a `url` read may card and then get 409: settings-truth-1021's call.
- G-P8: owner-network protection stops at private ranges plus the machine's own addresses and directly attached prefixes (P3 says so). A public-range address on a routed internal network (another VLAN, hairpin NAT) is not detected: that needs routing-table or policy input per OS, more than 20% of this design. Scope question for Sean.
- G-P11: query spellings beyond those in W17 (other percent-encoded Unicode forms) are unproven against real providers; needs provider-path evidence.
- G-P9: a level raised to Full access mid-turn leaves earlier ids on the guarded transport (stricter by one retry with `url`, which then runs uncarded).
- G-P10: a model that ignores `result_id` and passes the url gets today's card; the canaries measure this.
- RP1-RP3 from the r1 review (covert result-choice channel, provider live-fetch of query URLs, engine-wide verdict-input vs executed-input binding): agreed parked by both r2 reviewers.

Rejected:
- Request-keyed idempotent claims in the verdict (Fable 1's suggested fix): correct but keeps state in a re-evaluated function and still needs a verdict→route binding; the shape rule removes both.
- A carded-grant ledger so today's transport also needs positive authority: changes the carded path for every read; out of this row.
- Secret (unguessable) ids: unnecessary once a dropped batch's ids don't exist.

## 5. Not in this row
No new settings, cards or surfaces. No change to `url`/`handle` reads at any level beyond `fenceOrigin`, to web_search providers, to Full access / No limits, to the outside-mark rules or to engine pre-allow lists. No code until Fable and Astra both AGREE.

## 6. State machine (one terminal path)
```
search reply accepted ──► live ──spend──► reading ──ok──► read (pages from saved copy)
        │ (reply refused: dropped)  │                └─any failure / Stop / Off──► refused
        staged                      └─cap, settings, transport──► refused
generation released or not active ──► entry gone (every id answers R1)
```
Fence: every access is keyed by `internalClaim.generation` and re-checks `activeGeneration`.

## 7. CHANGES (r2 0bbca71618 → r3)
| Finding | Sev | r3 change | Where | Witness / mutant |
|---|---|---|---|---|
| Fable 1 / Astra 2: verdict judged twice spends the claim | High | Verdict is a pure shape rule; no claim; spend happens once at the route | §2.3, §2.4 | W1, W2 / M1, M2 |
| Astra 1: no per-call authority; marker selects transport | High | Transport chosen by input field; `result` always guarded + must spend a live id; `url` always today's; no shared marker | §2.4 | W3, W5 / M3, M5 |
| Astra 3: `ownerStarted` needs No limits terms | High | `ownerDirectRuns` = same facts without `termsAccepted`; direct chat only | §2.2 cl.1, P1 | W1 / M1b |
| Astra 4: exception before the guards | High | OR-ed at auto-approve.ts:1915, after every guard, inside `!scope` | §2.3 | W19 / M19 |
| Astra 5 / Fable 8: echo filter mixes representations | High | NFKC + dot variants + one percent-decode; WHATWG host parse both sides; suffix relation; unparsable → mint nothing | §2.2 cl.5 | W17 / M17 |
| Astra 6: eviction refills the budget | High | No eviction in a live generation; monotonic `fetches`, `closed`; caps stop minting | §2.1 | W6 / M6 |
| Astra 7: Stop / Off don't cancel in flight | High | AbortSignal through lookup, connector, fetch; `authorize()` before each dial and before reply; settings epoch | §2.5 | W13, W14 / M13, M13b, M14 |
| Astra 8: global-unicast owner-local addresses | High | `notOwnerLocal` from `os.networkInterfaces()`, both families, fail closed | §2.5 | W9 / M9 |
| Astra 9: record before the reply is accepted | High | stage → write → commit, drop on throw; ids not reissued | §2.2 | W15, W16 / M15, M16 |
| Astra 10: W6b, W21, W4 contradict the spec | High | W8 oracle = 1 lookup, 1 conn on A, 0 on B; W12 targets re-search; URL matching removed, so r2 W4 is gone | §3 | W8 / M8, W12 / M12 |
| Astra R1-1: result id hides the address from the guards | High (conv round 1) | Mint clause 7: the real judgment for the `url` call must not be a guard hold; repeated at spend and per hop | §2.2 cl.7, §2.4, §2.5, P3b | W19 / M19, M19b, M19c |
| Astra R1-2: mutants that don't flip, impossible W2 | High (conv round 1) | Dial-log oracle; W2 split into real re-judging paths; M12 at both sites; W13 split; W15 in-write probe; each mutant one named edit | §3 | W2, W7, W12, W13, W15 |
| Astra R1 M1-M6 | Med (conv round 1) | Chip summary = URL; valid IPv6 fixture; 3 s per dial attempt; one Agent per read; W16/W20/W3/W4 tightened | §2.5, §2.6, §3 | W1, W9, W10, W16, W20 |
| Astra R2-1: clause 7 mints nothing at Auto; W3 can't see today's transport; M18 masked | High (conv round 2) | Clause 7 accepts an approval or the plain card, rejects every guard answer; W3 observes a loopback listener; one fixture and one mutant per mint clause | §2.2 cl.7, §3 | W1 / M1d, W3 / M3, W18 / M18a-d |
| Astra R2 M1-M7 | Med (conv round 2) | `autoVerdictOf` (no asked log); explicit `stopLine`; signal is the only mid-flight teardown; W14 releases the body; mark is unchanged code; `webResultSummary` at the caller from ledger state; identity state named, M4a/M4b, M15b by cap | §2.1, §2.2, §2.5, §2.6, §3 | W4, W13, W14, W15, W19, W20 |
| Astra R3 M1-M3 (verdict AGREE) | Med (conv round 3) | Chip id read from the opened event's input; paging words cover `result` + `offset`; preamble lists all three seams | §2.6, §3 | W1, W5 |
| Fable 10: sweep on one claim object | Med | Entry keyed by generation; `onReleased` delete + `activeGeneration` check | §2.1 | W21, W4 / M4b |
| Fable 11: verdict turnKey source unnamed | Med | Verdict has no turn key; both routes use `internalClaim` | §2.3 | W4 |
| Fable 12: single-address dial | Med | Ordered dial over checked addresses | §2.5 | W10 / M10 |
| Fable 13: test seams | Med | Constructor-only seams; `seams: "default"` check | §2.5 | W21 |
| Fable 9: settings switch not on the train | Med | MAIN holds the builder seat until settings-truth-1021 lands | header | W14 |
