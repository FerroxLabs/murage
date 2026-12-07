# q1024-memgate-xos: the memory gate on Linux and Windows

Owners: Linux runner, generated-store filler, guard, Windows kit = lane q1024-memgate-xos; the real-store rig it wraps (`_small/memgate.sh`, `_small/bannergate-rig`) and the verdict script = lane q1024-memgate;
Windows machine access (Vultr key, WINRUN relay) = MAIN. OPEN NO-OWNER: none.

## Linux (done, runs on the build host)
`XOS_WORK=<scratch dir> POST=1 bash scripts/memgate/xos/xos-memgate.sh <sha|ref>`  prints/posts `MEMGATE-LINUX-1024 <sha10> PASS|FAIL ...`.
- Same container as the real-store gate (`node:24-bookworm`, Debian, `--network none`), same rig; only the store differs.
- The store is GENERATED inside the container (`synth-fill.ts`): 200,000 message rows over 700 threads (one thread 12,000), 85% tool rows, 12% text rows,
  with the memory tables written in the product's own column shapes: every tool row already captured, every text row owed = about 24,500 pending capture jobs.
  No owner data is read or copied. It is a fixture of the reported shape, not a copy.
- `xos-guard.py`: a verdict only counts when rows >= 200,000 and pendingCaptureAtSave >= 20,000; otherwise it is a FAIL rig-error.
  (The first xos run seeded only messages, got pendingCaptureAtSave=3 and printed a PASS: exactly the false green the guard now rejects. `xos-selfcheck.py`.)
- Known limits of the fixture: no memory-index.db (the no-index variant), no lineage/deny tables (the product builds what it needs), no old-record recall rows (old1/old2 = na).

## Windows (kit only, NOT RUN)
`windows/memgate-xos-win.rig.ts` + `windows/memgate-stop-probe.mjs` + `windows/memgate-exit-summary.mjs` + `windows/memgate-search-class.mjs` + `windows/memgate-childexit-preload.mjs` (all five go into `server/`; the rig imports the probe, the exit summary and the search classifier, and spawns children with the preload; the engine-exclusion native addon the Linux rig ships (memgate.sh) is NOT in this kit: a Windows build needs its own, first-run unknown; regenerate after any change of the live rig with `XOS_EMIT_ONLY=1 XOS_WORK=<dir> bash xos-memgate.sh <sha>`, run from the lane tree, and copy `memgate-xos.test.ts` to `windows/memgate-xos-win.rig.ts`) = the same rig with the OS-specific points made portable by `portable-rig.py` (`MG_DATA` root instead of `/data`; the `/proc` reads are skipped on win32, and the process-tree walk is replaced by one CIM query when the live rig has one).
On Linux the portable rig is byte-for-byte behaviour-identical (the Linux gate runs it). On Windows it is UNTESTED and two points are known to need a first-run fix: the fake engine is a `.ts` with a shebang
(Windows needs a `.cmd`/node wrapper as the `cli`), and SIGTERM does not stop a Windows process cleanly, so the clean-exit receipts (verdict `server-exit`) will read differently there.
Run on a Windows box with Node 24 and the repo checked out at the sha: copy the rig to `server/memgate-1024.test.ts` and the probe to `server/memgate-stop-probe.mjs`, set `MG_DATA=<empty dir>`, `BG_SYNTH=1`, `MG_INDEX=0`, run `npx vitest run server/memgate-1024.test.ts`,
then feed `result.json` to `memgate-verdict.py` (store=synth) and apply `XOS_PLATFORM=win xos-guard.py` (drops the unmeasurable `server-exit` receipt and names it; the roster stop in the rig is not required to exit 0 on win32). The filler `synth-fill.ts` is already inlined in the rig file.
Billable resources created by this lane: none (no Vultr or any other instance; hz holds no Vultr key, it is only ever piped on stdin by MAIN).

Selfcheck and receipts: `python3 -I xos-selfcheck.py` (20 cases, incl. a committed-kit-vs-fresh-emit diff and a positive-control emit: guard, the wrapper entry point with a stub rig, the emit-time helper-import check (stop probe, exit-summary and search-class exports, spawned childexit preload present), and one case fed the REAL unwrapped rig verdict via XOS_REAL_DIR; XOS_BASE=1 = pre-fix behaviour), `python3 -I xos-receipts.py <dir>` (21 mutants, 39 receipt rows). On Windows the stop probe reads the process table by CIM and SIGTERM is a hard kill, so its stop timings are not the Linux clean-shutdown receipt: on win32 the probe cannot read command lines, so the worker-stop receipts are empty and the guard names them `worker-stop-receipts=not-measured-on-windows` next to `shutdown-receipt=not-measured-on-windows`.
