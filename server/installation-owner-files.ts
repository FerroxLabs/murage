import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, lstatSync, openSync, opendirSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";
import { openSqlite } from "./sqlite-open.ts";
import { writeSync } from "./counted-fs.ts";
import { InstallationSnapshotError } from "./installation-database-snapshot.ts";

// ZIP writers and readers retain one object per member. Beyond this prefix,
// one hashed member carries a sequence of [path, size] lines and file bytes.
export const OWNER_STREAM = ".murage-owner-files";
export const INLINE_FILES = 4096;

/** Private, disposable working data. Never opened from the backup. */
function scratchIndex(path: string) {
  const db = openSqlite(path);
  try {
    db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; BEGIN");
    return db;
  } catch (error) { db.close(); throw error; }
}

const stamp = (s: Stats) => JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);

/** Keep the directory sort and source fences on disk, including a single wide folder. */
export function ownerInventory(stage: string, root: string) {
  const path = join(stage, "inventory.sqlite");
  const db = scratchIndex(path);
  try {
    db.exec(`CREATE TABLE names(id INTEGER, name TEXT, PRIMARY KEY(id,name)) WITHOUT ROWID;
      CREATE TABLE taken(id INTEGER, name TEXT, PRIMARY KEY(id,name)) WITHOUT ROWID;
      CREATE TABLE files(path TEXT, stamp TEXT);
      CREATE TABLE dirs(path TEXT, id INTEGER, entries INTEGER);
      CREATE TABLE retry(source TEXT, stored TEXT)`);
    const add = db.prepare("INSERT INTO names VALUES(?,?)");
    const claim = db.prepare("INSERT OR IGNORE INTO taken VALUES(?,?)");
    const observe = db.prepare("INSERT INTO files VALUES(?,?)");
    const defer = db.prepare("INSERT INTO retry VALUES(?,?)");
    let id = 0;
    return {
      folder(path: string, check: () => void) {
        const key = ++id, dir = opendirSync(path);
        let count = 0;
        try {
          for (let entry; (entry = dir.readSync());) { check(); add.run(key,entry.name); count++; }
        } finally { dir.closeSync(); }
        db.prepare("INSERT INTO dirs VALUES(?,?,?)").run(path,key,count);
        return {
          entries: db.prepare("SELECT name FROM names WHERE id=? ORDER BY name").iterate(key),
          take: (name: string) => claim.run(key,name.toLowerCase()).changes === 1,
        };
      },
      observe: (path: string, stat: Stats) => observe.run(path,stamp(stat)),
      defer: (source: string, stored: string) => defer.run(source,stored),
      retries: () => db.prepare("SELECT * FROM retry ORDER BY rowid").iterate(),
      close() { if (db.isOpen) try { db.exec("COMMIT"); } finally { db.close(); } },
      verify(check: () => void) {
        const reader = openSqlite(path,{readOnly:true});
        try {
          for (const row of reader.prepare("SELECT * FROM files").iterate()) {
            check();
            if (stamp(lstatSync(String(row.path))) !== row.stamp) throw new InstallationSnapshotError("SOURCE_CHANGED",{path:relative(root,String(row.path)).split(sep).join("/")});
          }
          const has = reader.prepare("SELECT 1 FROM names WHERE id=? AND name=?");
          for (const row of reader.prepare("SELECT * FROM dirs").iterate()) {
            const dir = opendirSync(String(row.path));
            let count = 0;
            try {
              for (let entry; (entry = dir.readSync());) {
                check();
                if (!has.get(row.id!,entry.name)) throw new InstallationSnapshotError("SOURCE_CHANGED",{path:relative(root,String(row.path)).split(sep).join("/")});
                count++;
              }
            } finally { dir.closeSync(); }
            if (count !== row.entries) throw new InstallationSnapshotError("SOURCE_CHANGED",{path:relative(root,String(row.path)).split(sep).join("/")});
          }
        } finally { reader.close(); }
      },
    };
  } catch (error) { db.close(); throw error; }
}

/** A read shared with another application can succeed once and be denied
 * later. Freeze those bytes under the private stage while the handle is open. */
export function ownerStream(path: string) {
  const fd = openSync(path,"wx",0o600);
  let hash = createHash("sha256"), bytes = 0, count = 0, closed = false;
  return {
    append(name: string, size: number, copy: (write: (chunk: Buffer) => void) => void) {
      const start = bytes, next = size ? hash.copy() : hash;
      const write = (chunk: Buffer) => {
        let offset = 0;
        while (offset < chunk.length) offset += writeSync(fd,chunk,offset,chunk.length-offset,bytes+offset);
        bytes += chunk.length;
        next.update(chunk);
      };
      try {
        // An empty file can still be locked. Check it before adding its header.
        if (!size) copy(() => { throw new InstallationSnapshotError("SOURCE_CHANGED"); });
        write(Buffer.from(JSON.stringify([name,size])+"\n"));
        if (size) copy(write);
        hash = next;
        count++;
      } catch (error) { bytes = start; ftruncateSync(fd,start); throw error; }
    },
    finish() { return { count, bytes, sha256: hash.digest("hex") }; },
    close() { if (!closed) { closed = true; closeSync(fd); } },
  };
}

/** One record at a time. Never interpret a packed name as a record, a link
 * or a request to write outside one of the owner's folders. */
export function ownerReader(directory: string, count: number, siblings: Iterable<string>, valid: (path: string) => boolean, create?: (path: string) => number) {
  const db = scratchIndex(join(directory,"paths.sqlite"));
  let fd: number | undefined;
  const fail = (code: string): never => { throw new InstallationSnapshotError(code); };
  try {
    db.exec("CREATE TABLE paths(name TEXT PRIMARY KEY, folder INTEGER, packed TEXT) WITHOUT ROWID");
    const insert = db.prepare("INSERT OR IGNORE INTO paths VALUES(?,?,?)");
    const find = db.prepare("SELECT folder FROM paths WHERE name=?");
    let lastParent = "";
    const claim = (path: string, packed = false) => {
      const key = path.toLowerCase(), parent = key.slice(0,Math.max(0,key.lastIndexOf("/")));
      if (parent !== lastParent) {
        for (let at = key.indexOf("/"); at >= 0; at = key.indexOf("/",at+1)) {
          const folder = key.slice(0,at);
          if (!insert.run(folder,1,null).changes && !find.get(folder)?.folder) fail("UNSAFE_ARCHIVE_PATH");
        }
        lastParent = parent;
      }
      if (!insert.run(key,0,packed && create ? path : null).changes) fail("UNSAFE_ARCHIVE_PATH");
    };
    for (const name of siblings) claim(name);
    let header = Buffer.alloc(0), left = 0;
    return {
      consume(chunk: Buffer) {
        let start = 0;
        while (start < chunk.length) {
          if (!left) {
            const end = chunk.indexOf(10,start);
            const part = chunk.subarray(start,end < 0 ? chunk.length : end);
            if (header.length + part.length > 2048) fail("INVALID_ARCHIVE_MANIFEST");
            if (end < 0) { header = Buffer.concat([header,part]); return; }
            let value;
            try { value = JSON.parse((header.length ? Buffer.concat([header,part]) : part).toString("utf8")); }
            catch { fail("INVALID_ARCHIVE_MANIFEST"); }
            header = Buffer.alloc(0);
            if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || !valid(value[0])) fail("UNSAFE_ARCHIVE_PATH");
            if (--count < 0 || !Number.isSafeInteger(value[1]) || value[1] < 0) fail("ARCHIVE_LIMIT_EXCEEDED");
            claim(value[0],true);
            fd = create?.(value[0]);
            left = value[1];
            start = end+1;
          }
          const end = Math.min(chunk.length,start+left);
          left -= end-start;
          if (fd !== undefined) {
            while (start < end) start += writeSync(fd,chunk,start,end-start);
            if (!left) { closeSync(fd); fd = undefined; }
          } else start = end;
        }
      },
      finish() {
        if (left || count || header.length) fail("ARCHIVE_SIZE_MISMATCH");
        if (create) db.exec("COMMIT");
      },
      close() { try { if (fd !== undefined) closeSync(fd); } finally { db.close(); } },
    };
  } catch (error) { db.close(); throw error; }
}

/** Reuse the private extraction index so restore need not retain a million paths in memory. */
export function* packedOwnerPaths(directory: string) {
  const db = openSqlite(join(directory,"paths.sqlite"), { readOnly: true });
  try {
    for (const row of db.prepare("SELECT packed FROM paths WHERE packed IS NOT NULL").iterate()) yield String(row.packed);
  } finally { db.close(); }
}
