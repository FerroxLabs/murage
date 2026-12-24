// Fixture for the real-state load gate: a data dir carrying a 17-day-old engine-session deletion backlog
// (the Nov 30 RC field state: ~53 records owed, each attempt planning every engine home from scratch).
// node load-fixture.mjs <dataDir> <homesDir> [records=53] [rollouts=3000] [days=17]
// Writes <dataDir>/pending-deletions.json (the journal format of server/conversation-deletion.ts) and two
// engine homes under <homesDir> (a Codex home with <rollouts> rollout files, a Claude home with projects and
// history) that every record names. Neutral ids only; nothing is read from any real profile.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const uuid = (n, salt) => `${salt}-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function buildBacklog(dataDir, homesDir, { records = 53, rollouts = 3000, days = 17, now = Date.now() } = {}) {
  const data = resolve(dataDir), homes = resolve(homesDir);
  if (existsSync(join(data, "pending-deletions.json"))) throw new Error("LOAD_FIXTURE_EXISTS pending-deletions.json");
  const codex = join(homes, "codex"), claude = join(homes, "claude");
  for (let n = 0; n < rollouts; n++) {
    const day = join(codex, "sessions", "2026", "11", String(1 + (n % 28)).padStart(2, "0"));
    mkdirSync(day, { recursive: true });
    const line = JSON.stringify({ type: "session_meta", payload: { id: uuid(n, "0000c0de"), cwd: `/fixture/work/${n % 40}` } });
    writeFileSync(join(day, `rollout-2026-11-01T00-00-00-${uuid(n, "0000c0de")}.jsonl`), `${line}\n${'{"type":"event"}\n'.repeat(20)}`);
  }
  mkdirSync(join(claude, "projects", "-fixture-work"), { recursive: true });
  writeFileSync(join(claude, "history.jsonl"), Array.from({ length: 2000 }, (_, n) => JSON.stringify({ display: "fixture", project: `/fixture/work/${n % 40}` })).join("\n") + "\n");
  mkdirSync(data, { recursive: true });
  for (let n = 0; n < records; n++) {
    const folder = join(data, "workspaces", "fixturebot", "threads", uuid(n, "00007ead"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.md"), "fixture\n");
  }
  const createdAt = now - days * 86_400_000;
  const list = Array.from({ length: records }, (_, n) => ({
    id: uuid(n, "0000de1e"),
    createdAt: createdAt + n * 1000,
    threadIds: [uuid(n, "00007ead")],
    // a desk per record with its thread folder on disk, so the server's start-up pass has folders to remove and engine homes to plan
    desks: [{ botId: "fixturebot", threadId: uuid(n, "00007ead") }],
    botIds: [],
    engineSessions: { codex: [uuid(n * 7, "0000c0de")] },
    engineHomes: [{ engine: "codex", home: codex }, { engine: "claude", home: claude }],
    attachments: [],
    artifactBlobs: [],
    leftovers: [],
  }));
  writeFileSync(join(data, "pending-deletions.json"), JSON.stringify(list));
  return { records: list.length, rollouts, oldestAgeDays: days, journal: join(data, "pending-deletions.json") };
}

// The real-data copy keeps its queues, and those name the owner's REAL engine homes: launching on it would run the
// owner's queued deletions against them. Copy every home the journal names (outside the copy) into <homesDir>/<n>
// and rewrite that path in every JSON file of the copy (top level and engine-redo/), so the gate touches copies only.
export function sandboxRealCopy(copyDir, homesDir) {
  const copy = resolve(copyDir), homes = resolve(homesDir);
  const journal = join(copy, "pending-deletions.json");
  const files = readdirSync(copy).filter((f) => f.endsWith(".json")).map((f) => join(copy, f));
  if (existsSync(join(copy, "engine-redo"))) files.push(...readdirSync(join(copy, "engine-redo")).filter((f) => f.endsWith(".json")).map((f) => join(copy, "engine-redo", f)));
  // The engine paths the app acts on, read by the shape the app writes (never by key name anywhere: transcripts carry "db"/"home" args):
  // journal (server/conversation-deletion.ts:514, a list) entries[].engineHomes[] {home, sqliteHome, secondary = Qwen/Cursor, db = OpenCode
  // file} (:59-68) and entries[].owed.items[].home = "<engine>\0<home>" (:154); each redo record's top-level home (engine-redo.ts:52, also
  // join records): a redo record may name a home the journal does not.
  const PATH_KEYS = ["home", "sqliteHome", "secondary", "db"];
  // a queue that does not parse names homes nobody can see: refuse the launch rather than run with them unsandboxed (Fable 3f7fc16299 M2)
  const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { throw new Error(`LOAD_SANDBOX_UNREADABLE ${basename(file)}`); } };
  const enginePaths = () => {
    const found = [];
    const add = (path, key, move = true) => {
      if (typeof path !== "string") return;
      // a relative path resolves against the server's cwd, not the copy: refuse rather than guess
      if (!isAbsolute(path)) throw new Error(`LOAD_SANDBOX_RELATIVE ${key}`);
      found.push({ path, key, move });
    };
    const list = existsSync(journal) ? readJson(journal) : [];
    for (const entry of Array.isArray(list) ? list : []) {
      for (const home of Array.isArray(entry?.engineHomes) ? entry.engineHomes : []) for (const key of PATH_KEYS) add(home?.[key], key);
      for (const item of Array.isArray(entry?.owed?.items) ? entry.owed.items : []) if (typeof item?.home === "string" && item.home.includes("\0")) add(item.home.slice(item.home.indexOf("\0") + 1), "owed home");
    }
    for (const file of files.filter((f) => f !== journal && f.startsWith(join(copy, "engine-redo")))) {
      const record = readJson(file);
      add(record?.home, "redo home");
      // the files recovery opens (engine-redo.ts:48, :69-70) lie in that home and move with it: checked after the rewrite, never copied alone
      for (const path of [record?.path, record?.into?.path, record?.from?.path]) add(path, "redo path", false);
    }
    return found;
  };
  // The app also derives engine homes from config.json instances[].environment (merged over its own env, server/index.ts:6897 ->
  // engineHomeFor conversation-deletion.ts:364-392, hermesRoot hermes-profiles.ts:55) and instances[].config.configDir (claude-accounts.ts:25):
  // a copied config setting any of them points the launch back at real homes. Refuse (Astra 48aca80d77 High); the kit clears the process env.
  const ENGINE_ENV = ["HOME", "USERPROFILE", "FUIGO_HOME", "GROK_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_SQLITE_HOME", "GEMINI_CLI_HOME", "QWEN_RUNTIME_DIR", "XDG_DATA_HOME", "OPENCODE_DB", "KIMI_CODE_HOME", "FACTORY_HOME_OVERRIDE", "HERMES_HOME", "CURSOR_DATA_DIR", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"];
  const config = existsSync(join(copy, "config.json")) ? readJson(join(copy, "config.json")) : undefined;
  for (const entry of Object.values(config?.instances && typeof config.instances === "object" ? config.instances : {})) {
    const key = ENGINE_ENV.find((name) => entry?.environment && Object.hasOwn(entry.environment, name)) ?? (entry?.config?.configDir !== undefined ? "configDir" : undefined);
    if (key) throw new Error(`LOAD_SANDBOX_INSTANCE_ENV ${key}`);
  }
  // outside = above the copy, or on another drive (Windows: relative() then returns an absolute path)
  const isOutside = (path, root) => relative(root, path).startsWith("..") || isAbsolute(relative(root, path));
  const outside = new Map();
  for (const { path, key, move } of enginePaths()) if (move && isOutside(path, copy) && !outside.has(path)) outside.set(path, key === "db");
  const moved = {};
  [...outside.keys()].sort((a, b) => b.length - a.length).forEach((path, n) => {
    const dir = join(homes, String(n));
    mkdirSync(dir, { recursive: true });
    // a db (OpenCode) is a file: it keeps its name, with its -wal/-shm; links are followed, so nothing in the copy points back into a real home
    const to = outside.get(path) ? join(dir, basename(path)) : dir;
    for (const side of outside.get(path) ? ["", "-wal", "-shm"] : [""]) if (existsSync(path + side)) cpSync(path + side, to + side, { recursive: true, dereference: true });
    moved[path] = to;
  });
  for (const file of files) {
    let text = readFileSync(file, "utf8");
    for (const [from, to] of Object.entries(moved)) text = text.split(JSON.stringify(from).slice(1, -1)).join(JSON.stringify(to).slice(1, -1));
    writeFileSync(file, text);
  }
  // a path written another way (case, slashes) was not rewritten: refuse the launch rather than run it against a real home
  const left = enginePaths().find(({ path }) => isOutside(path, copy) && isOutside(path, homes));
  if (left) throw new Error(`LOAD_SANDBOX_LEFT ${left.key}`);
  // Recovery finds a redo record's file by its IDENTITY (dev+ino, lstat) under the names the app tries (server/engine-exec.ts:1369-1373
  // rows: path, plain name, aside; :1191-1199 join: into.path, base, aside(base); from.path, its plain name). A copied file has a new
  // identity, so the app would judge it gone and drop or redo the journal: write the copy's identity wherever the real file matched.
  const ASIDE = ".murage-deleting", REJOIN = ".murage-rejoining";
  const strip = (path, suffix) => (path.endsWith(suffix) ? path.slice(0, -suffix.length) : path);
  const names = (path) => [...new Set([path, strip(path, ASIDE), strip(path, ASIDE) + ASIDE, strip(path, REJOIN), strip(strip(path, REJOIN), ASIDE), strip(strip(path, REJOIN), ASIDE) + ASIDE])];
  const realOf = (path) => { for (const [from, to] of Object.entries(moved)) if (path === to || path.startsWith(to + sep)) return from + path.slice(to.length); return undefined; };
  const idOf = (path) => { try { const s = lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino) }; } catch { return undefined; } };
  for (const file of files.filter((f) => f.startsWith(join(copy, "engine-redo")))) {
    const record = readJson(file);
    const ids = record?.kind === "join" ? [record.into, record.from] : [record];
    let changed = false;
    for (const id of ids) {
      if (typeof id?.path !== "string" || typeof id.dev !== "string" || typeof id.ino !== "string") continue;
      for (const name of names(id.path)) {
        const real = realOf(name), was = real && idOf(real), now = was && was.dev === id.dev && was.ino === id.ino && idOf(name);
        if (now) { id.dev = now.dev; id.ino = now.ino; changed = true; break; }
      }
    }
    if (changed) writeFileSync(file, JSON.stringify(record));
  }
  return { homes: Object.keys(moved).length, files: files.length };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop());
if (isMain && process.argv[2] === "--sandbox") {
  console.log(JSON.stringify(sandboxRealCopy(process.argv[3], process.argv[4])));
} else if (isMain) {
  const [dataDir, homesDir, records, rollouts, days] = process.argv.slice(2);
  if (!dataDir || !homesDir) { console.error("usage: load-fixture.mjs <dataDir> <homesDir> [records] [rollouts] [days]"); process.exit(2); }
  const opts = Object.fromEntries(Object.entries({ records, rollouts, days }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, Number(v)]));
  console.log(JSON.stringify(buildBacklog(dataDir, homesDir, opts)));
}
