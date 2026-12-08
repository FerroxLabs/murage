# N1 (1.0.21): card-free web_read of this turn's own search results — DESIGN

OWNERS (each side of every contract):
- Design: webread-design-1021 (this lane). Review: Fable + Astra must both AGREE before any build. Ruling owner: MAIN (MAIN-RULING 03:10Z, int-1020q-late-n4/QUESTIONS-FOR-MAIN.md:297).
- Writer side, the search-provenance record (`/api/internal/web-search` in server/index.ts): the N1 builder lane MAIN seats after AGREE. Base behaviour owner: CODEX-WEB-1020 (cxweb-fable, merged 7616d004d0).
- Reader side, the approval verdict (server/auto-approve.ts `verdictPastAlwaysAsk` / own-tool branch; shared/own-servers.ts table): the N1 builder lane. Approval policy owner: MAIN.
- Transport side, the read itself (server/web-read.ts, server/browser-extension-engine-read.ts, the `/api/internal/web-read` route): the N1 builder lane.
- Engine side, Codex PreToolUse hook (server/drivers/codex-hook.ts:1109) and Claude/ACP broker asks: unchanged code; the N1 builder lane owns the witness that they reach the verdict above.
- NO-OWNER: none found.

Code read at hub dev/1021 ba809ef34de24c669bedefb055c1788e5a79cc53 (int-1021-n1/TIP.txt). dev/1021 does not yet hold int/1020-final10 183ec9be4b; nothing below depends on it, and the builder must re-check the line anchors after the rebase.

## PURPOSE
When the bot searches the web with Murage's own web_search and then opens one of the results it got back, the page opens with no Ask card. Any other web_read keeps today's card.

## USER PROMISES
- P1. Asking the bot to "look it up" at Ask or Auto gives an answer with no card, as long as the bot only opens pages that this turn's own search returned.
- P2. Murage never opens, without a card, an address the model wrote itself, an address taken from page text, or an address from another turn, another bot or another chat.
- P3. A card-free read never reaches the owner's own network (localhost, LAN, link-local, cloud metadata) and never sends the owner's cookies or logins.
- P4. Stop works the same as today: once a Stop is confirmed, no new read starts and a read in progress is cut off.
- P5. Full access and No limits act exactly as they do today, never stricter and never looser.
- P6. The owner can still see every page that was opened (the activity row shows the URL), and the decision log records why no card was shown.

## 1. What happens today (base facts)
- `web_read` is an `OWN_ALWAYS_ASK` row (shared/own-servers.ts:167). Below Full access, `verdictPastAlwaysAsk` (auto-approve.ts:1377-1387) removes every remembered grant and shows the card `own-always-ask own:agents/web_read`. At Full access and No limits, `fullAccessCovers` skips the always-ask row, so there is no card there today.
- `web_search` has a per-call exception `ownWebSearchRunsUnasked` (own-servers.ts:48), so it runs with no card on the free default provider. It is used in the own-tool branch of autoVerdict (auto-approve.ts:1920) and in the Codex hook (codex-hook.ts:1109). For web_read, the Codex hook returns `ask(...)` with the tool input, so the decision goes through the same broker verdict.
- The read: `/api/internal/web-read` (index.ts:31068) calls `readWebPage` and then `readWithBrowserAuthority` with `credentials: "omit"`, `redirect: "manual"`, up to 10 redirects, a 2 MiB body limit and a 10 s timeout. Every hop goes through `admitUrl`, but in this route `admitUrl` only checks that the turn is still live. **Nothing checks for private or loopback addresses.** The fetch comes from the Murage host's own network position. That position is the "owner browser authority" the ruling refers to, and today only the card guards it.
- Search results: `searchFreeWeb` returns `{title,url,snippet}`. `safeResult` keeps only http(s) URLs of at most 2048 characters with no userinfo. DuckDuckGo `/l/?uddg=` wrappers are already unwrapped (free-web-search.ts). Paid providers (`searchWeb`, `searchFlux`) return the same kind of url list, and those searches are carded per call.

## 2. The design

### 2.1 Provenance record (writer)
- New module `server/web-read-provenance.ts`. It is a server-memory-only map: key `turnKey = JSON.stringify([botId, threadId, generation])`, taken from the route's `internalClaim`, never from engine input. Value: a Set of normalized URLs (2.2).
- In `/api/internal/web-search`, after the provider returns AND after the existing `requireActiveInternal()` passes, the route calls `recordSearched(turnKey, result.results.map(r => r.url))`. Only then does it reply to the engine, so the engine cannot call web_read before the record exists. All providers count: the free default (no card) and a paid provider (whose search the owner already approved on its card).
- What counts: ONLY urls in the `results` array of Murage's own web_search handler. These do NOT count: links inside a page web_read returned (no transitive provenance), engine-native search (Claude WebSearch, Gemini/ACP native search, Codex apps; the server cannot see those results reliably), memory, attachments, other bots' replies, earlier turns.
- Bounds: at most 64 searches x 10 results per turnKey. Past that, the oldest search's urls are dropped, and those urls get the card again (fail closed).
- Lifetime: an entry is deleted when its claim stops being active (turn end, confirmed Stop, generation change, engine swap). This uses the same `internalCapabilities` revocation the routes already use. A restart empties the map, and a restarted turn is a new generation anyway. A lookup also re-checks `internalCapabilities.isActive(claim)`, so an entry that missed deletion is never used.

### 2.2 Exact URL match (no fuzzy match)
- `normalize(u) = (x = new URL(u), x.hash = "", x.href)`. This is the WHATWG serialization, the same one the transport uses (`url.hash = ""` before fetch). The read fetches `x.href`, which is exactly what was compared.
- Nothing else is normalized: no case folding of path or query, no trailing-slash fix, no query reordering, no http→https, no tracking-param stripping. If the model changes one character, the address is model-written, so it gets the card.
- A URL that is not http(s), has userinfo, or is longer than 2048 characters is never recorded and never matches.

### 2.3 Verdict (reader)
New shared predicate `ownWebReadRunsUnasked(resolved, context)` in shared/own-servers.ts, next to `ownWebSearchRunsUnasked`. It is used ONLY in `verdictPastAlwaysAsk` (one place): when `own === "own:agents/web_read"` and the predicate is true, it returns `{ approve: "auto-approved web_read (this turn's own search result)", source: "own-unasked", rule: "own:agents/web_read searched-result" }`. Otherwise the code path is exactly today's.

The predicate is true only if ALL of these hold (each one fails closed when absent):
1. `resolved.kind === "mcp"`, `provenance === "own"`, `mountId === "own:agents"`, `tool === "web_read"`. The call is proven on this turn's mount record (Rule 11/54), not by its name.
2. Input is fully read: not `inputCut`, not `inputTruncated`, no `inputMissing`.
3. Either (a) `input.url` is a string, and `context.searchedUrl?.(normalize(input.url)) === true`, or (b) `input.url` is absent and `input.handle` is a string (a saved-range read of a copy already saved in this bot+thread scope; web-read.ts:11-14 returns it with no network request).
4. Audience is the owner: `turnAudienceIsOwner(...)` is true, `ownerStarted === true`, and none of `unattended`, `automated`, `channelOwner`, `routineLevel`, `scope` is set. A webhook, a channel message from someone else, a routine run, or a shared-audience turn keeps the card. This is today's behaviour, unchanged.
5. `!destructive && !sensitive`. The existing guards still run first, as they do for web_search.

`context.searchedUrl` is a new `AutoContext` field. The server fills it in at each ask from the live bound provider turn's claim (the same source as `ownerStarted`: "read from the server's own run record at each ask"). It is never copied to a held item, a message or disk. If it is absent, the predicate is false, so the card shows.

The table is unchanged: web_read stays an `OWN_ALWAYS_ASK` row and never becomes `OWN_UNASKED`, so no engine pre-allows it (Claude's `claudeOwnUnaskedTools` list and the Codex `isOwnUnasked` check stay as they are). `assertOwnAskTablesDisjoint` keeps holding.

### 2.4 Browser authority used by a card-free read (transport)
A card-free read gets LESS authority than a carded read. In `/api/internal/web-read`, when (`input.url` normalizes into this claim's searched set) AND (the bot is below Full access at handler time), the route passes a `searched` transport profile to `readWebPage`:
- Credentials: `credentials: "omit"`, no referrer, no owner browser profile, cookies or extension session. Same as today, but now required by a witness.
- Public addresses only, checked at CONNECT time: the fetch uses an undici `Agent` (undici 7.30.1 is already a dependency) with `connect.lookup`. That lookup resolves the host and rejects the connection unless every resolved address passes `isPublicAddress`. Move that function from server/cloud-home/own-server.ts:203 to a shared module, unchanged. IP-literal hosts are checked directly. Host suffixes `localhost|local|localdomain|internal|lan|home|corp|intranet|home.arpa` are refused (the same `BLOCKED_SUFFIX` list). Because the check runs on the address that is actually connected, DNS rebinding cannot get around it. If the runtime cannot install the guarded dispatcher, the card-free path is off and the verdict shows the card.
- Redirects: a hop is followed with no card only if it stays on the same site. That means the same host, or the same host differing only by one leading `www.`; the same scheme, or http→https; the default port; and it passes the public-address check. Any other hop stops the read with no partial document, and the tool returns: `This search result redirects to <redactUrlForOutput(target)>. Murage did not follow it. To open it, call web_read with that address; the owner will be asked first.` The model's next call uses a model-written URL, so the card shows. Hop limit (10), body limit (2 MiB) and timeout (10 s) are unchanged.
- At Full access / No limits the route keeps today's transport, unchanged (P5). A carded read (URL not in the set) keeps today's transport, unchanged. (See Parked G-P1.)

### 2.5 Stop and turn end
- No new Stop path. The read already calls `requireActiveInternal()` before and after, and `authorize()` at every hop and body chunk (`valid()`). A confirmed Stop revokes the claim, so a read in progress is cut off with "Browser authority changed during reading." and returns no partial document. The provenance entry for that claim is deleted, so a late web_read from the stopped turn would get the card, but `requireActiveInternal` refuses it first anyway.
- JOINT RULING STOP-VS-REFUSAL: a refused card-free read (redirect off-site, private address) is a tool error that the model sees. It is not a turn refusal row, so the ruling's invariant does not change. No card is ever raised mid-read, so a Stop never has to withdraw one.

### 2.6 What the owner sees
- No card. The existing tool activity row shows `web_read` and the URL (P6). The "web page" outside mark is unchanged, so later writes on this turn are judged exactly as today.
- Decision log: source `own-unasked`, rule `own:agents/web_read searched-result`, so an audit can tell these reads apart from carded ones.
- Tool words (cheap, web_read only): the agents-proxy web_read description gets this sentence appended: "Open a result from this turn's web_search by passing its url exactly as returned; any other address asks the owner first." `WEB_READ_DESCRIPTION` is shared with agent_browser_read (browser-engine-policy.ts:125), so the sentence is appended in agents-proxy.ts:367 only.

## 3. Witnesses (RED on base first) and mutants
All witnesses use the real path: the real `autoVerdict` with a real `resolveCall` own-mount record, and the real `/api/internal/web-search` and `/api/internal/web-read` routes. Only the remote side (the search provider and page servers, through the existing fetch seams and server/testing/fake-web-read.ts) is stubbed. No mock of the thing under test.

| # | Witness | Base | After | Mutant that flips it RED |
|---|---|---|---|---|
| W1 | Ask level, owner turn: web_search (stub returns `https://a.example/p?q=1`), then web_read of that exact url → no card, verdict rule `searched-result`, page returned | RED (card) | GREEN | M1: predicate always false |
| W2 | Same turn, web_read of `https://a.example/p?q=2` (model-written) → card `own-always-ask` | GREEN (guard) | GREEN | M2: predicate ignores set membership |
| W3 | URL recorded under turn A: read from turn B (new generation), from bot B on the same thread, and from another thread → card | GREEN | GREEN | M3: turnKey drops generation / botId |
| W4 | Near matches all card: trailing slash added, scheme changed, host case changed, query reordered, fragment-only difference = MATCH (fragment is dropped) | GREEN except fragment case RED | GREEN | M4: normalize lowercases or strips query |
| W5 | Link found in a web_read page body, then web_read of it → card | GREEN | GREEN | M5: record urls from web_read output |
| W6 | Searched url whose host resolves to 127.0.0.1 / 10.x / 169.254.169.254 / ::1, and an IP-literal private url in results → read refused, no fetch reaches the stub listener | RED (fetched) | GREEN | M6: drop connect-time lookup guard |
| W7 | Searched url 302 → `http://127.0.0.1/…` and 302 → `https://other.example/` → refused with the redirect text, no partial doc; 302 → `https://www.a.example/x` followed | RED | GREEN | M7: allow cross-site hop |
| W8 | Audience: unattended, routine run, channel turn from a non-owner, scoped turn, each with a searched url → card | GREEN | GREEN | M8: drop audience clause |
| W9 | Confirmed Stop during a card-free read → read cut off, no partial doc; the entry is gone after claim revoke; a restart clears the map | GREEN (cut) / RED (entry) | GREEN | M9: no delete on revoke |
| W10 | Search reply ordering: the record exists before the engine receives the results (web_read issued on receipt → no card) | RED | GREEN | M10: record after reply |
| W11 | Full access and No limits: a searched url to a private redirect behaves exactly as base (snapshot of base outcome) | GREEN | GREEN | M11: apply searched profile at all levels |
| W12 | Input cut/truncated web_read of a searched url → card | GREEN | GREEN | M12: drop the cut clause |
| W13 | Handle-only web_read on an eligible turn → no card, no fetch made | RED | GREEN | M13: handle path calls fetch |
| W14 | Codex hook: `mcp__<agents>__web_read` with a searched url goes `ask` → broker verdict auto-approves with no card (fake-codex-app-server leg); Claude broker leg the same | RED | GREEN | M1 |
| W15 | Provider Off: web_search refused, so no set and web_read cards; a probe or store that throws → card | GREEN | GREEN | M14: default true on store error |

Release canary (real-canaries rule): one real Codex turn and one real Claude turn at Ask, "look up X and read the top result", must finish with no card. Run them the way cxweb-fable ran its real Codex leg. Evidence goes in the builder's job dir, never in the tree.

Gate for the builder: RED→GREEN for every W, every M flips its W, paired shard 0 NEW vs the then-current dev/1021, typecheck 0 new, gitleaks 0, private strings 0, new tests listed in ci/gate-tests.txt. Security-touching: Fable + Astra review before merge, no self-merge.

## 4. GAP-CHECK (one adversarial pass)
Fixed:
- G1 (d safety): a searched result 302s to `http://192.168.1.1/admin` or the cloud metadata IP, and with the card gone nobody sees it. → 2.4: public addresses checked at connect time on every hop + same-site redirect rule (W6, W7).
- G2 (d safety): an attacker domain in results resolves first to a public IP, then to 127.0.0.1 (DNS rebinding). → the check runs on the connected address via `connect.lookup`, not on a separate earlier lookup (W6).
- G3 (d safety): an injected page tells the model "open https://evil/?d=<secret>". The link came from page text, not a search result. → no transitive provenance; it gets the card (W5, W2).
- G4 (d safety): a non-owner in a channel, or a webhook payload, steers a search+open from the owner's network with nobody present. → owner-audience clause, today's card kept (W8).
- G5 (a purpose gap): the bot opens a long searched page and then pages with `handle`+`offset`. A card on page 2 breaks P1. → handle-only reads are card-free on eligible turns; they make no network request (W13).
- G6 (c rule conflict, No limits never stricter than Full access): applying the searched transport at No limits would refuse reads that work today. → the searched profile applies only below Full access; Full access / No limits unchanged (W11).
- G7 (b failure path): the store is missing or throws, a restart, a Stop, a generation change. → each one gives the card or a refused read, never a card-free read with a stale record (W9, W15).
- G8 (b failure path): an off-site redirect mid-read has no defined outcome. → refused, no partial doc, fixed text telling the model the next call will ask (W7).
- G9 (b failure path): race, the engine calls web_read before the search reply is fully handled. → record before reply (W10).
- G10 (d safety): a cut card input hides the real url. → cut/truncated/missing input gets the card (W12).
- G11 (e cheap): the model adds a trailing slash, misses the match and gets an unexpected card. → one-line tool-word hint, web_read only (2.6).

Parked (for Sean, one line each):
- G-P1: carded reads (and Full access/No limits reads) also follow redirects to private addresses with no address check today. That is existing behaviour, outside this row, and worth its own row.
- G-P2: results of engine-native search (Claude WebSearch, ACP native) cannot be proven server-side, so they keep the card. Card-free for them would need a new engine contract.
- G-P3: routines and unattended runs keep the card for searched results. Opening that is a policy choice for Sean.
- G-P4: a registrable-domain (public-suffix list) redirect allowance would need a PSL dependency. The www-only rule covers the common case.
- G-P5: a card-free read shows the owner's IP to the result site, the same as clicking a search link. Accepted residual risk, stated here.

Rejected:
- Signed or HMAC result tokens instead of exact-url set membership: more moving parts and no safety gain, because the server already holds the set.
- Following cross-site redirects when the target is also in the set: an extra branch for a rare case. The model can open the target directly, and that read is card-free if it is in the set.

## 5. Not in this row
No new settings, cards, surfaces or prompts. No change to web_search, to Full access or No limits, to the outside-mark rules, or to any engine's pre-allow lists. No code is written until Fable and Astra both AGREE.
