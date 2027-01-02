import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeMessageTables } from "../message-tables.ts";
import { initializeImageOperations } from "../image-operations-schema.ts";
import { migrateMemorySchema } from "../memory/schema.ts";
import { backupAgePinForTarget } from "../../shared/backup-age-pin.ts";
import { vi } from "vitest";
import type { WindowsBackupRequest } from "../installation-windows-backup-transport.ts";

/** Pass-through for tests of archive contents and stage errors. Native tool custody has its own round-trip suite. */
export async function passThroughWindowsBackup() {
  if (process.platform !== "win32") return () => {};
  const encryption = await import("../installation-backup-encryption.ts");
  const transport = await import("../installation-windows-backup-transport.ts");
  const ageExecutable = "fixture";
  const proof = vi.spyOn(encryption, "resolveWindowsBackupRuntime").mockResolvedValue({
    ageExecutable, verifyHelper: async () => ({ executable: ageExecutable }),
  });
  const helper = vi.spyOn(transport, "runWindowsBackupTransport").mockImplementation(async <T>(request: WindowsBackupRequest<T>) => {
    const directory = mkdtempSync(join(request.parentDirectory, ".murage-backup-"));
    const plaintext = request.operation === "decrypt" ? join(directory, "authenticated.zip") : undefined;
    if (plaintext) copyFileSync(request.ciphertext!, plaintext);
    const identity = { volumeSerial: "fixture", fileId: "fixture" };
    const { value, ciphertextSha256 } = await request.validate({
      directory, plaintext, sourceIdentity: identity, stageIdentity: identity,
      sourceBytes: plaintext ? statSync(plaintext).size : 0, signal: new AbortController().signal,
    });
    return { value, directory, plaintext, ciphertextSha256, guardsClosed: true, helperClosed: true };
  });
  return () => { helper.mockRestore(); proof.mockRestore(); };
}
/** Hosts where the product runs a raw pinned age (macOS, Linux). Windows only
 * runs age.exe beside its signed helper (resolveWindowsBackupRuntime), so the
 * raw-age suites skip there; its path is covered by the Windows transport
 * suites. A target with no pinned age has no raw age in the product either,
 * so it skips too. A pinned host without MURAGE_BACKUP_TEST_AGE_DIR still
 * fails loudly. */
export const rawAgeHost = backupAgePinForTarget(process.platform, process.arch) !== null;
/** Local unsupported hosts may skip; CI and release runs on pinned hosts
 * must exercise encryption or fail for missing fixture tools. */
export function optionalBackupAgeUnavailable(env:NodeJS.ProcessEnv=process.env,pinnedHost=rawAgeHost):boolean {
  return !pinnedHost || (!env.MURAGE_BACKUP_TEST_AGE_DIR && !env.CI && env.MURAGE_RELEASE_GATE !== '1');
}
export function testAgeKeys(){
  const directory=process.env.MURAGE_BACKUP_TEST_AGE_DIR;
  if(!directory)throw Error("MURAGE_BACKUP_TEST_AGE_DIR must name the verified fixture tool directory");
  const keygen=join(directory,"age-keygen");
  const pin=backupAgePinForTarget(process.platform,process.arch);
  if(!pin||createHash("sha256").update(readFileSync(keygen)).digest("hex")!==pin.keygenSha256)throw Error("Unverified fixture key generator");
  const identity=execFileSync(keygen,[],{ windowsHide: true,encoding:"utf8",env:{PATH:""},stdio:["ignore","pipe","pipe"],maxBuffer:4096});
  const recipient=execFileSync(keygen,["-y"],{ windowsHide: true,input:identity,encoding:"utf8",env:{PATH:""},stdio:["pipe","pipe","pipe"],maxBuffer:4096}).trim();
  return{ageExecutable:join(directory,"age"),identity,recipient};
}
export function backupFixture(){
  const parent=mkdtempSync(join(tmpdir(),"murage-encrypted-backup-test-")),data=join(parent,"installation");mkdirSync(data);
  writeFileSync(join(data,"config.json"),JSON.stringify({profile:{name:"Fixture"},instances:{fixture:{driver:"fuigoAgent",enabled:true,config:{apiKey:"FAKE-CREDENTIAL-CANARY"}}},appearance:{skin:"light"}})+"\n");
  writeFileSync(join(data,"bots.json"),JSON.stringify([{id:"bot",threadId:"thread",name:"Fixture",resumeCursors:{fixture:"native-cursor"},autoApprove:true,notifications:true}])+"\n");
  writeFileSync(join(data,"groups.json"),"[]\n");
  mkdirSync(join(data,"workspaces"));writeFileSync(join(data,"workspaces","report.md"),"# Saved output\n");
  const db=new DatabaseSync(join(data,"messages.db"));db.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;");initializeMessageTables(db);initializeImageOperations(db);migrateMemorySchema(db,"active");
  const message={id:"message",at:1,role:"user",kind:"text",text:"WAL-visible transcript"};
  db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("thread","message",1,"user","text",message.text,JSON.stringify(message));db.exec("INSERT INTO thread_state VALUES('thread','message')");
  db.exec("INSERT INTO image_operations VALUES('operation','generation','request-hash','publish-pending',NULL,1)");
  db.exec("INSERT INTO memory_tombstones VALUES('tombstone','record','forgotten',1,NULL,1,'forgotten',1); UPDATE memory_meta SET deletion_epoch=1");
  return{parent,data,db};
}
