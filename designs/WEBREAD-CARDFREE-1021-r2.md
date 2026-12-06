# N1 (1.0.21): card-free web_read of this turn's own search results — DESIGN r2

OWNERS (each side of every contract):
- Design: webread-design-1021-r2 (this lane; r1 was webread-design-1021). Review: Fable + Astra must both AGREE before any build. Ruling owner: MAIN (MAIN-RULING 03:10Z, int-1020q-late-n4/QUESTIONS-FOR-MAIN.md:297).
- Writer side, the search-provenance record (`/api/internal/web-search`, server/index.ts): the N1 builder lane MAIN seats after AGREE. Base behaviour owner: CODEX-WEB-1020 (cxweb-fable, merged 7616d004d0).
- Reader side, the approval verdict (server/auto-approve.ts `verdictPastAlwaysAsk`; shared/own-servers.ts): the N1 builder lane. Approval policy owner: MAIN.
- Transport side, the read itself (server/web-read.ts, server/browser-extension-engine-read.ts, new server/web-read-guard.ts, the `/api/internal/web-read` route): the N1 builder lane.
- Settings side, the page-reading switch (`webReadEnabled()`, `cfg.webSearch.readEnabled`, Search Off → reading Off): **settings-truth-1021** (fix/settings-truth-1021 e3d9679cf6). N1 only READS that switch; it adds no setting and does not duplicate it.
- Engine side, Codex PreToolUse hook (server/drivers/codex-hook.ts) and Claude/ACP broker asks: unchanged code; the N1 builder lane owns the witness that they reach the verdict above.
- NO-OWNER: none found.

Code read at hub dev/1021 **ce13438869** (anchors below are for that sha) plus fix/settings-truth-1021 e3d9679cf6 for the switch. The builder bases on dev/1021 AFTER settings-truth-1021 merges (or merges e3d9679cf6 first) and re-checks anchors.

r2 closes the Fable BLOCK on r1 (webread-rev-1021-wf1121/REVIEW.md: H1-H6, M1-M9). The CHANGES table is §6.

## PURPOSE
When the bot searches with Murage's own web_search and then opens one of the results that search returned, the page opens with no Ask card. Every other web_read keeps today's card.

## USER PROMISES
- P1. On a turn whose web search is Murage's web_search, asking the bot to "look it up" at Ask or Auto finishes with no card, provided the bot only opens pages that this turn's search returned. **Engine scope (H1):** that is Codex, where native web names are refused and redirected to Murage web_search (`codexWebRedirect`, codex-hook.ts:83-87), and any engine turn that has no native search or falls back to Murage web_search under the standing backup rule (bot-shapes.ts:262). Claude and Gemini keep their own native search. When the model uses it, the results never reach Murage, so reading them **keeps the card**. Murage does not promise card-free reads of native-search results (parked G-P2).
- P2. Murage never opens, without a card, an address the model wrote itself (**including one it laundered through a search query, H2**), an address taken from page text, or an address from another turn, another bot or another chat.
- P3. A card-free read never reaches the owner's own network (localhost, LAN, link-local, cloud metadata, split-horizon names) and never sends the owner's cookies or logins. When Murage can't guarantee that (an env proxy, or the guard can't be installed), there is no card-free read: today's card shows (H3).
- P4. Card-free reads are bounded: each search result opens card-free at most once per turn, with at most 20 card-free network reads per turn. After that, today's card shows (H4).
- P5. A card-free read that Murage refuses is never a dead end. The same address can be opened on the next try through today's card (H5).
- P6. Stop works the same as today: once a Stop is confirmed, no new read starts and a read in progress is cut off.
- P7. Full access and No limits act exactly as they do today, never stricter and never looser.
- P8. Settings stay the truth: with Search Off or page reading Off (settings-truth-1021), nothing is card-free and reads are refused as that lane defines.
- P9. The owner can still see every page that was opened (the activity row shows the URL), and the decision log records why no card was shown.

## 1. What happens today (base facts, dev/1021 ce13438869)
- `web_read` is an `OWN_ALWAYS_ASK` row (shared/own-servers.ts). Below Full access, `verdictPastAlwaysAsk` (auto-approve.ts:1372-1380) removes remembered grants and shows the card `own-always-ask own:agents/web_read`. At Full access and No limits, `fullAccessCovers` skips the row, so there is no card (auto-approve.ts:1373, 489-494).
- `web_search` runs unasked on the free default provider (`ownWebSearchRunsUnasked`, own-tool branch auto-approve.ts:1905-1920; Codex hook). Codex sends web_read through `ask(...)`, which reaches the same broker verdict.
- The read: `/api/internal/web-read` (index.ts:30967) → `readWebPage` → `readWithBrowserAuthority` with `credentials: "omit"`, no referrer, Accept/User-Agent headers only, `redirect: "manual"`, at most 10 hops, 2 MiB, 10 s (browser-extension-engine-read.ts:235-237). It fetches through `context.fetch ?? fetch` (Node's global fetch). Every hop goes through `admitUrl`, which only checks that the turn is live (index.ts:30975). **No private-address check.** web_read takes only url/handle/offset/length (web-read.ts:10).
- Search: `/api/internal/web-search` (index.ts:30983). `provider` "engine"/"auto" → `searchFreeWeb` (Parallel then DuckDuckGo); flux/tavily/exa/firecrawl → paid, carded per call; "off" → 409.
- Settings (settings-truth-1021, not yet on dev/1021): `webReadEnabled() = provider !== "off" && readEnabled !== false`. The web-read route returns 409 "Web page reading is off in Settings." before, during (`authorize`) and after a read when it is false. The standing prompt drops the web_read line.
- The own-tool gate marks every web_read turn **"outside tool"** (`ownToolOfRoute` → `route:/api/internal/web-read`, `ownToolMark` default; outside-own.ts:80-90, 132-166), with or without a card (M1).
- Env proxy: provider-dispatcher.ts `envProxyOn()` (lines 23-27, NODE_USE_ENV_PROXY / --use-env-proxy) switches provider traffic onto `EnvHttpProxyAgent`. Node's global fetch, which web_read uses today, honours the same switch.

## 2. The design

### 2.1 Provenance record (writer)
New module `server/web-read-provenance.ts`, server memory only.
- Key: `turnKey = JSON.stringify([botId, threadId, generation])`, taken from the route's `internalClaim`, never from engine input.
- Value per turnKey: `{ urls: Map<normalizedUrl, "unread" | "claimed" | "read">, handles: Set<string>, cardFreeReads: number }`.
- Writer: in `/api/internal/web-search`, after the provider returns AND after the existing `requireActiveInternal()` passes, and BEFORE `localJson(res, 200, …)`, the route calls `recordSearched(claim, body.query, result.results.map(r => r.url))`. The engine therefore can't call web_read before the record exists. All providers count: the free default (no card) and a paid one (approved on its card).
- **Query-echo filter (H2), fail closed:**
  1. If the query holds a URL-like token, nothing from that search is recorded: any token containing `://`, any `www.`-prefixed token, or any token matching `^[^\s/]+\.[a-z][a-z0-9-]+[/?#]` (a host followed by path, query or fragment).
  2. Otherwise each result is skipped if its lowercased host, or its normalized URL without the scheme, appears (case-insensitive) as a substring of the query. That catches subdomain smuggling (`<secret>.evil.example`). It also means `site:` queries get the card, a stated cost (parked G-P6).
  Skipped results still go back to the model unchanged. Only card-free eligibility is withheld.
- Settings (P8): if `webReadEnabled()` is false when the search returns, nothing is recorded.
- What counts: ONLY urls in the `results` array of Murage's own web_search handler. Never links inside a web_read page, engine-native search (Claude WebSearch, Gemini/ACP native, Codex apps), memory, attachments, other bots' replies or earlier turns.
- Bounds: at most 64 searches × 10 results per turnKey (oldest search dropped, so those urls get the card again) and at most 256 live turnKeys (oldest dropped).
- **Lifetime and delete mechanism (M2):** there is no revoke listener. Instead, every `recordSearched`, lookup and claim first sweeps the map: any turnKey whose claim is no longer `internalCapabilities.isActive(claim)` (the module stores the claim object beside the entry) is deleted. Every lookup also re-checks `isActive` on its own claim. A restart empties the map, and a restarted turn is a new generation anyway.

### 2.2 Exact URL match
- `normalize(u) = (x = new URL(u), x.hash = "", x.href)`, the WHATWG serialization the transport fetches.
- Nothing else is normalized: no case folding of path/query, trailing slash, query order, http→https or tracking params. One changed character means a model-written address, so it gets the card.
- A URL that isn't http(s), has userinfo, or is over 2048 characters is never recorded and never matches.

### 2.3 Verdict (reader)
New shared predicate `ownWebReadRunsUnasked(resolved, context)` in shared/own-servers.ts, next to `ownWebSearchRunsUnasked`. It is used ONLY in `verdictPastAlwaysAsk`. When `own === "own:agents/web_read"` and it returns true, the verdict is `{ approve: "auto-approved web_read (this turn's own search result)", source: "own-unasked", rule: "own:agents/web_read searched-result" }`. Otherwise the path is exactly today's.

True only if ALL hold (each fails closed when absent):
1. `resolved.kind === "mcp"`, `provenance === "own"`, `mountId === "own:agents"`, `tool === "web_read"`, proven on this turn's mount record (Rule 11/54).
2. Input fully read: not `inputCut`, not `inputTruncated`, no `inputMissing`.
3. Audience is the owner: `turnAudienceIsOwner(...)`, `ownerStarted === true`, and none of `unattended`, `automated`, `channelOwner`, `routineLevel`, `scope` set.
4. `!destructive && !sensitive` (existing guards run first).
5. `context.webRead?.ready === true`. The server builds this per ask from: `webReadEnabled()` (settings-truth-1021, P8), `cardFreeTransportReady` (§2.4: the guard was installed at startup AND `envProxyOn()` is false, H3/M3), and the live bound provider turn's claim being active.
6. Either (a) `input.url` is a string and `context.webRead.claimUrl(normalize(input.url))` returns true, or (b) `input.url` is absent, `input.handle` is a string, and `context.webRead.ownHandle(input.handle)` is true (M5).

`claimUrl` (H4) is synchronous and atomic in the provenance module. It returns true only if the URL is `unread` in this turnKey AND `cardFreeReads < 20`. When true, it moves the URL to `claimed` and increments `cardFreeReads` in the same call, so two parallel calls for the same URL can't both pass. A `claimed` or `read` URL, or a turn at the cap, returns false, so the card shows: one card-free fetch per result per turn, 20 per turn. A claim whose call never runs still counts (fail closed). `ownHandle` is true only for a handle returned by a read on this same turnKey (§2.4). Handle reads make no network request and don't count toward the cap.

`context.webRead` is a new `AutoContext` field filled at each ask from the server's own run record (the same source as `ownerStarted`). It is never copied to a held item, a message or disk. If it is absent, the card shows.

The table is unchanged: web_read stays `OWN_ALWAYS_ASK` and never becomes `OWN_UNASKED`. No engine pre-allows it (Claude `claudeOwnUnaskedTools`, Codex `isOwnUnasked` unchanged), and `assertOwnAskTablesDisjoint` holds.

### 2.4 Transport for a card-free read
**Which reads get the guarded transport (M4):** the route uses the verdict's own result, not a fresh guess. In `/api/internal/web-read`, after `requireActiveInternal()` and the settings-truth `webReadEnabled()` check, the route calls `takeClaimed(claim, normalize(input.url))`. That is true only if this turnKey's URL is `claimed`, and it moves it to `read`.
- If true, the read is card-free and runs on the guarded profile below.
- Everything else runs on today's transport, unchanged. That covers carded reads (including a carded repeat of a `read` URL and a carded retry after a refusal), Full access / No limits (no verdict ask, so never `claimed`, P7) and non-owner turns (never claimed).

So the restricted profile and its "the owner will be asked" texts apply only on owner turns that really skipped a card.

**Guarded profile** (new server/web-read-guard.ts):
- Uses undici's own `fetch` with an npm undici `Agent` (undici 7.30.1 is already a dependency), never Node's bundled fetch with a foreign dispatcher (M3). `credentials: "omit"`, no referrer, no owner profile, cookies or extension session.
- Connect-time address check: the Agent's `connect` is a custom connector. For each connection it does ONE resolution through the module resolver (`dns.lookup(host, {all: true})`, replaceable only by a test seam), requires every resolved address to pass `isPublicAddress`, then dials one of exactly those checked addresses (`net.connect`/`tls.connect` with `servername = host`). The check and the dial use the same lookup result, so DNS rebinding has no second resolution to exploit. `isPublicAddress` and `BLOCKED_SUFFIX` move unchanged from server/cloud-home/own-server.ts:156-207 to a shared module. IP-literal hosts are checked directly, and blocked suffixes are refused before any lookup.
- **Proxy (H3):** under `envProxyOn()` the guard can't see the address the proxy connects to, so the guarded profile is never used. `cardFreeTransportReady` is false, verdict clause 5 fails and today's card shows. Witness W18.
- `cardFreeTransportReady` is a startup flag: true only if the guard module loaded, built its Agent and its self-test passed (a literal `127.0.0.1` URL is refused before dialing). Otherwise false, logged once, and every web_read is carded.
- Redirects: a hop is followed only if it stays on the same site: the same host, or the same host differing by one leading `www.` in either direction; the same scheme or http→https (never https→http); the default port for the scheme. Each hop passes the connect-time check again. Hop limit 10, body 2 MiB and timeout 10 s are unchanged.
- **Every refusal has a defined outcome (H5).** No partial document is returned. The provenance module marks the URL `removed`: it is out of the set, so the next web_read of it gets today's card, and once approved it runs on today's transport. The tool error text is fixed:
  - Off-site redirect: `This search result redirects to <redactUrlForOutput(target)>. Murage did not follow it. Opening that address needs the owner's approval.`
  - Private address (first hop or any hop), blocked suffix, or resolution failure: `Murage did not open this search result because it points to a private network address. To open it anyway, call web_read with the same address; the owner will be asked first.`
  - Guard/dispatcher error: `Murage could not open this search result safely. To open it anyway, call web_read with the same address; the owner will be asked first.`
- A successful card-free read records the returned `handle` in this turnKey's `handles` (M5). Carded reads on the same turn record their handles too.
- Fence (M6, cheap e): web_read page text goes back with `fenceOrigin` set (the existing T24 fence) on every web_read, carded or not, as well as `untrusted: true`.

### 2.5 Stop, turn end, settings change
- No new Stop path. The read already calls `requireActiveInternal()` before and after and `authorize()` at every hop and body chunk. A confirmed Stop revokes the claim, so the read is cut off with no partial document and the next sweep deletes the entry. A late web_read from the stopped turn is refused by `requireActiveInternal`.
- Settings change mid-turn (P8): settings-truth's `authorize: () => webReadEnabled() && …` cuts a running read. Clause 5 makes every later verdict carded, and the route returns settings-truth's 409.
- JOINT RULING STOP-VS-REFUSAL: a refused card-free read is a tool error the model sees, not a turn refusal row. The invariant is unchanged, and no card is ever raised mid-read.

### 2.6 What the owner sees
- No card. The existing activity row shows `web_read` and the URL. The turn is still marked **"outside tool"** at the own-tool gate before the page text returns (M1), so later writes are judged exactly as today.
- Decision log: source `own-unasked`, rule `own:agents/web_read searched-result`.
- Tool words (web_read only, appended in agents-proxy.ts, not in the shared `WEB_READ_DESCRIPTION`): "Open a result from this turn's web_search by passing its url exactly as returned; any other address asks the owner first."

## 3. Witnesses (RED on base first) and mutants
Real path: the real `autoVerdict` with a real `resolveCall` own-mount record, and the real `/api/internal/web-search` and `/api/internal/web-read` routes.
**Transport witnesses (H6)** run through the real guard, the real undici Agent and the real connector, inside the `--network none` container, against a real loopback HTTP listener that counts accepted connections. Only two seams exist, both in web-read-guard.ts:
- (i) the resolver (`setGuardResolverForTest`);
- (ii) a dial map that sends one named public test address (for example `93.184.215.14`) to the loopback listener. Every other address, including `127.0.0.1`, is dialed for real.

`context.fetch` is never used by a guarded witness: the guarded path ignores it. Deleting the guard therefore lets a `127.0.0.1` resolution reach the listener, and the connection count shows it. Search providers are stubbed through the existing provider seams.

| # | Witness | Base | After | Mutant (flips it RED) |
|---|---|---|---|---|
| W1 | Ask, owner turn, Codex leg: web_search (stub returns `http://a.example/p?q=1`, resolver → public test addr), web_read of that url → no card, page returned. Decision log row `own-unasked` / `searched-result` and the activity row shows the URL (M8) | RED | GREEN | M1 predicate always false |
| W2 | Same turn, web_read `…?q=2` → card | GREEN | GREEN | M2 ignore set membership |
| W3 | URL recorded under turn A, read from a new generation, another bot on the thread, another thread → card | GREEN | GREEN | M3 turnKey drops generation/botId |
| W4 | Near matches card (trailing slash, scheme, host case, query order); fragment-only difference matches | GREEN / frag RED | GREEN | M4 normalize lowercases/strips |
| W5 | Link from a web_read page body → card | GREEN | GREEN | M5 record web_read output |
| W6 | Searched host resolves to 127.0.0.1, 10.0.0.5, 169.254.169.254, ::1; IP-literal private result → refused with the private text, **0 connections** on the listener | RED | GREEN | M6 connector skips `isPublicAddress` |
| W6b | Rebinding: the resolver returns the public test addr on call 1 and 127.0.0.1 on call 2 → refused, 0 connections | RED | GREEN | M6b check on one lookup, dial a second |
| W7 | 302 → `http://127.0.0.1/…` refused (0 conns); 302 → `http://other.example/` refused with the redirect text; 302 → `http://www.a.example/x` followed | RED | GREEN | M7 allow cross-site hop |
| W7b | (M9) same host https→http refused; `:8443` refused; `www.a.example` → `a.example` followed | RED | GREEN | M7b drop scheme/port/www-reverse rule |
| W8 | Unattended, routine, non-owner channel, scoped turn with a searched url → card, today's transport | GREEN | GREEN | M8 drop audience clause |
| W9 | Confirmed Stop mid card-free read → cut, no partial doc. After revoke the next sweep leaves no entry. A restart clears the map | GREEN/RED | GREEN | M9 no sweep of inactive claims |
| W10 | Record exists before the engine receives search results | RED | GREEN | M10 record after reply |
| W11 | Full access and No limits: searched url with a private redirect behaves exactly as base (snapshot) | GREEN | GREEN | M11 guarded profile at all levels |
| W12 | Cut/truncated input of a searched url → card | GREEN | GREEN | M12 drop cut clause |
| W13 | Handle from this turn's read → no card, no fetch (0 conns) | RED | GREEN | M13 handle path fetches |
| W14 | Codex hook `mcp__<agents>__web_read` with a searched url → `ask` → broker auto-approves, no card (fake-codex-app-server). An ACP no-native-search leg the same | RED | GREEN | M1 |
| W15 | Provider Off: search refused, no set, web_read cards; a store that throws → card | GREEN | GREEN | M14 default true on store error |
| W16 | (H2) Stub provider echoes the queried URL `http://evil.example/c?d=x` as a result → web_read of it cards. Query `x1.evil.example` with result `http://x1.evil.example/` → cards. Plain query with result `http://a.example/p` → no card (control) | RED | GREEN | M16 echo filter removed |
| W17 | (M1) Card-free read: the turn has the "outside tool" mark before the page text is returned to the engine | GREEN | GREEN | M17 skip mark when source is `own-unasked` |
| W18 | (H3) NODE_USE_ENV_PROXY=1 set at server start: web_read of a searched url → card, today's transport | RED | GREEN | M18 drop proxy clause |
| W19 | (H4) The same searched url read twice → 1st no card, 2nd card. Two parallel verdicts for one url → exactly one no card | RED | GREEN | M19 no per-URL claim |
| W20 | (H4) 21 distinct searched urls → 20 no card, 21st card | RED | GREEN | M20 no cap |
| W21 | (H5) Searched url resolves private → 1st read refused with the private text. 2nd read of the same url → card; approved → runs on today's transport (listener sees the connection) | RED | GREEN | M21 URL not removed on refusal |
| W22 | (M2) 300 finished turns each with a search → live entries ≤ active claims (0 after all end) | RED | GREEN | M9 |
| W23 | (P8, settings-truth) `readEnabled: false` or provider off: searched url → no card-free (card), route 409, nothing recorded. Owner flips read Off mid card-free read → cut | RED | GREEN | M23 drop clause 5 settings term |
| W24 | (M5) Handle saved by an earlier turn in the same bot+thread → card | RED | GREEN | M24 accept any scope handle |
| W25 | (M6) web_read result carries `fenceOrigin` | RED | GREEN | M25 drop fenceOrigin |
| W26 | (M3) Guard self-test fails at startup → `cardFreeTransportReady` false, searched url → card | RED | GREEN | M26 flag forced true |

Release canary (real-canaries rule), evidence in the builder's job dir, never in the tree:
- (C1) one real Codex turn at Ask, "look up X and read the top result" → finishes with no card.
- (C2, H1) one real Claude turn at Ask where the owner message says "search with the Murage web_search tool, then read the top result". **Valid only if the transcript shows Murage web_search was used.** If Claude used native WebSearch, C2 is INVALID and rerun (max 3), never PASS. On a valid run, no card. A third leg (C3) shows that a Claude native-search result read → card (the stated P1 limit).

Gate for the builder: RED→GREEN for every W, every M flips its W, paired shard 0 NEW vs then-current dev/1021, typecheck 0 new, gitleaks 0, private strings 0, new tests in ci/gate-tests.txt. Security-touching: Fable + Astra before merge, no self-merge.

## 4. GAP-CHECK (one adversarial pass on r2)
Fixed (r1's G1-G11 carry forward unchanged unless noted; r2 pass):
- G1-G2 (d): private hop / rebinding → connect-time single-lookup guard (W6, W6b, W7), now witnessed on the real connector (H6).
- G3 (d): page-text link → card (W5). **Extended (H2):** a URL laundered through a search query → echo filter (W16).
- G4 (d) audience (W8). G5 (a) handle paging, now scoped to this turn's handles (W13, W24). G6 (c) No limits never stricter (W11). G7 (b) store/restart/Stop (W9, W15). G8 (b) every refusal defined, not just off-site (W7, W21). G9 (b) record before reply (W10). G10 (d) cut input (W12). G11 (e) tool-word hint.
- G12 (a purpose gap, H1): the owner on Claude says "look it up" and still sees a card → P1 scoped to Murage-search turns, native-search reads keep the card, canary C2 validity rule.
- G13 (b + d, H3): the owner runs behind an env proxy and every card-free read fails, or the guard checks only the proxy → no card-free reads under a proxy (W18).
- G14 (d money/authority, H4): a looping or injected model re-reads one result 50× with no owner touchpoint → one claim per URL, 20 per turn (W19, W20).
- G15 (b dead end, H5): a split-horizon company result is refused forever → removed from the set on refusal, the next try is carded (W21).
- G16 (c settings truth): the owner turns Search Off or page reading Off (settings-truth-1021) while card-free still works → clause 5 reads `webReadEnabled()`, no record when off (W23). Aligned with that lane, no second switch.
- G17 (d): a carded-transport handle from an earlier Full-access LAN read is reopened card-free on an Ask turn → handles scoped to the turnKey (W24).
- G18 (b): a verdict claims a URL but the call never runs → the URL stays consumed, so the next read is carded (fail closed, covered by W19's second read).

Parked (for Sean, one line each):
- G-P1: carded reads and Full access / No limits reads follow redirects to private addresses with no address check today. Existing behaviour, its own row.
- G-P2: card-free reads of Claude/Gemini native-search results would need a new engine contract (results visible to the server). FABLE-DESIGN if wanted.
- G-P3: routines/unattended keep the card for searched results (policy choice).
- G-P4: a registrable-domain (PSL) redirect allowance needs a new dependency. The www rule covers the common case.
- G-P5: a card-free read shows the owner's IP to the result site, same as clicking a link. Accepted residual risk.
- G-P6: `site:` queries and queries naming a domain lose card-free reads of that domain's results (echo filter cost). A narrower filter needs provider-behaviour evidence.
- G-P7: with page reading Off, the engine may still raise a web_read card that the route then refuses with 409. That is a settings-truth-1021 question (deny at the verdict instead); N1 doesn't change it.
- RP1-RP3 from the review (covert result-choice channel, provider live-fetch of query URLs, verdict-input vs executed-input binding): agreed parked.

Rejected:
- Signed result tokens instead of set membership: more moving parts and no gain, since the server holds the set.
- Following a cross-site redirect whose target is also in the set: the model can open the target directly.
- Using the EnvHttpProxyAgent with a lookup guard under a proxy: the guard would check the proxy, not the site (H3).

## 5. Not in this row
No new settings (the page-reading switch is settings-truth-1021's), cards, surfaces or prompts. No change to web_search results returned to the model, Full access / No limits, the outside-mark rules, or engine pre-allow lists. No code until Fable and Astra both AGREE.

## 6. CHANGES (r1 fa4a4c6161 → r2)
| Finding | Sev | r2 change | Where | Witness / mutant |
|---|---|---|---|---|
| H1 Claude/Gemini can't meet P1 | High | P1 engine scope stated (Codex + Murage-search turns). Native-search reads keep the card. Claude canary C2 forced onto Murage web_search with an INVALID-not-PASS rule, plus C3 native leg | PURPOSE, P1, §3 canary, G12, G-P2 | W14 ACP leg, C1-C3 |
| H2 query-URL laundering | High | Query-echo filter: no record if the query holds a URL token; skip results whose host/URL appears in the query | §2.1, P2, G3 | W16 / M16 |
| H3 env proxy | High | Under `envProxyOn()` there is no card-free path (`cardFreeTransportReady` false, card). The proxy agent is never combined with the guard | §2.3 cl.5, §2.4, P3, G13 | W18 / M18 |
| H4 unbounded reads | High | Atomic `claimUrl`: one card-free fetch per URL per turn, cap 20 per turn, then today's card | §2.1, §2.3, P4, G14 | W19 / M19, W20 / M20 |
| H5 refusal dead end | High | Every refusal removes the URL from the set and returns fixed text. The next try is carded on today's transport | §2.4, P5, G15 | W21 / M21 |
| H6 tests through a seam that skips the guard | High | Transport witnesses use the real connector + loopback listener with only resolver and dial-map seams. 0-connection assertions; rebinding W6b | §3 header, W6, W6b, W7 | M6, M6b, M7 |
| M1 wrong mark name | Med | "outside tool" stated, plus W17 | §1, §2.6 | W17 / M17 |
| M2 no delete mechanism | Med | Sweep of inactive claims on every record/lookup/claim, 256 turnKey cap | §2.1 | W22 / M9 |
| M3 dispatcher-ready flag | Med | Startup self-test flag; undici's own fetch + npm Agent | §2.4 | W26 / M26 |
| M4 route vs verdict mismatch | Med | Route uses `takeClaimed` (the verdict's result). Guarded profile only on true card-free reads | §2.4 | W8, W11, W21 |
| M5 any scope handle | Med | Only handles from this turnKey's reads | §2.3 cl.6b, §2.4 | W24 / M24 |
| M6 unfenced page text | Med | `fenceOrigin` on every web_read | §2.4 | W25 / M25 |
| M7 anchors moved | Med | Re-anchored to ce13438869 | §1 | — |
| M8 P6 unwitnessed | Med | W1 asserts the decision log + activity row | W1 | M1 |
| M9 redirect edges | Med | Downgrade, port, www-reverse | §2.4 | W7b / M7b |
| Settings gap 2 (INVENTORY) | — | Read settings-truth-1021's `webReadEnabled()`; no duplicate switch | OWNERS, P8, §2.1, §2.3 cl.5, §2.5 | W23 / M23 |
