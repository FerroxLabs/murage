// Throwaway: what the wipe guard's fast path costs on this machine, part by part. Every variant ends in the real rm on a file that is not there.
import { spawn } from "node:child_process"; import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, realpathSync } from "node:fs"; import { tmpdir, cpus } from "node:os"; import { join } from "node:path";
const dir = realpathSync(mkdtempSync(join(tmpdir(), "wg-"))), src = "server/wipe-guard/shim", ROUNDS = Number(process.env.ROUNDS ?? 100);
const roots = ["/", ...Array.from({ length: 63 }, (_, i) => `/Users/somebody/projects/project-number-${i}`)], guard = join(dir, "guard.json");
writeFileSync(guard, JSON.stringify({ v: 1, socket: join(dir, "s"), threadId: "t", token: "k", roots, client: ["/usr/bin/false"], realTools: { rm: "/bin/rm" }, off: false }), { mode: 0o600 });
const make = (name, change = {}) => { const d = join(dir, name); cpSync(src, d, { recursive: true, dereference: true }); for (const [f, fn] of Object.entries(change)) writeFileSync(join(d, f), fn(readFileSync(join(d, f), "utf8"))); chmodSync(join(d, "rm"), 0o755); return join(d, "rm"); };
const small = (name, text) => { mkdirSync(join(dir, name)); const f = join(dir, name, "rm"); writeFileSync(f, text, { mode: 0o755 }); return f; };
const line = to => t => t.replace("#!/bin/sh\n", `#!${to}\n`), slim = t => t.split("\n").filter(l => !/^\s*#/.test(l) && l.trim()).join("\n") + "\n";
const V = { "real rm": "/bin/rm", "sh, nothing, rm": small("a", '#!/bin/sh\nexec /bin/rm "$@"\n'), "bash posix, nothing, rm": small("b", '#!/bin/bash --posix\nexec /bin/rm "$@"\n'),
  "sh, start of the shim, no library": make("c", { rm: t => t.replace('if [ -n "$wg_dir" ] && [ -r "$wg_dir/guard-lib.sh" ]; then', 'exec /bin/rm "$@"\nif [ -n "$wg_dir" ] && [ -r "$wg_dir/guard-lib.sh" ]; then') }),
  "sh, library read, not run": make("d", { rm: t => t.replace('    wg_main "$@"', '    exec /bin/rm "$@"') }), "whole guard as shipped": make("e"),
  "whole guard, library without comments": make("f", { "guard-lib.sh": slim }), "whole guard, bash posix": make("g", { rm: line("/bin/bash --posix") }), "whole guard, bash posix, no comments": make("h", { rm: line("/bin/bash --posix"), "guard-lib.sh": slim }) };
if (existsSync("/bin/dash")) { V["dash, nothing, rm"] = small("i", '#!/bin/dash\nexec /bin/rm "$@"\n'); V["whole guard, dash"] = make("j", { rm: line("/bin/dash") }); }
const run = f => new Promise((ok, bad) => { const at = performance.now(), c = spawn(f, ["-f", join(dir, "missing")], { env: { PATH: "/usr/bin:/bin", MURAGE_WIPE_GUARD: guard }, stdio: ["ignore", "pipe", "pipe"] }); let out = ""; c.stdout.on("data", d => out += d); c.stderr.on("data", d => out += d); c.on("error", bad); c.on("close", code => code === 0 && !out ? ok(performance.now() - at) : bad(Error(`${f}: ${code} ${out}`))); });
const names = Object.keys(V), T = Object.fromEntries(names.map(n => [n, []])), mid = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1];
for (let i = 0; i < ROUNDS + 5; i++) for (const n of i % 2 ? names : [...names].reverse()) { const ms = await run(V[n]); if (i >= 5) T[n].push(ms); }
console.log(`WG ${process.platform} ${cpus()[0].model} rounds ${ROUNDS}`); for (const n of names) console.log(`WG ${mid(T[n]).toFixed(2).padStart(6)} ms  over rm ${(mid(T[n]) - mid(T["real rm"])).toFixed(2).padStart(6)}  ${n}`);
