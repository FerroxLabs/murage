import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough,Readable } from "node:stream";
import { expect,it,vi } from "vitest";
import { backupIdentity,backupRecipient,encryptBackupStream,decryptBackupFile,stopBackupAgeProcess } from "./installation-backup-encryption.ts";
import { testAgeKeys,rawAgeHost } from "./testing/backup-fixture.ts";
import { MAX_BACKUP_DURATION_MS } from "../shared/backup-budget.mjs";
import { removeTempDirSync } from "./testing/cleanup.ts";
it.skipIf(!rawAgeHost)("round trips through pinned age with private identity on stdin; wrong key and tampering refuse",async()=>{
  const keys=testAgeKeys(),other=testAgeKeys(),root=mkdtempSync(join(tmpdir(),"murage-age-roundtrip-test-"));
  try{
    const encrypted=join(root,"backup.age"),plain=join(root,"restored.txt");
    await encryptBackupStream(keys.ageExecutable,keys.recipient,Readable.from(["FAKE-PRIVATE-CONTENT"]),encrypted,{maxBytes:4096});
    expect(readFileSync(encrypted).includes(Buffer.from("FAKE-PRIVATE-CONTENT"))).toBe(false);
    await decryptBackupFile(keys.ageExecutable,keys.identity,encrypted,plain,{maxBytes:4096});expect(readFileSync(plain,"utf8")).toBe("FAKE-PRIVATE-CONTENT");
    await expect(decryptBackupFile(keys.ageExecutable,other.identity,encrypted,join(root,"wrong"),{maxBytes:4096})).rejects.toThrow("AGE_PROCESS_FAILED");
    const bytes=readFileSync(encrypted);bytes[bytes.length-1]^=1;writeFileSync(join(root,"tampered.age"),bytes);
    await expect(decryptBackupFile(keys.ageExecutable,keys.identity,join(root,"tampered.age"),join(root,"tampered"),{maxBytes:4096})).rejects.toThrow("AGE_PROCESS_FAILED");
  }finally{removeTempDirSync(root);}
});
it.skipIf(!rawAgeHost)("an age process takes a limit up to 4 hours and no more",async()=>{
  const keys=testAgeKeys(),root=mkdtempSync(join(tmpdir(),"murage-age-limit-test-"));
  try{
    await encryptBackupStream(keys.ageExecutable,keys.recipient,Readable.from(["FAKE"]),join(root,"long.age"),{maxBytes:4096,timeoutMs:MAX_BACKUP_DURATION_MS});
    expect(existsSync(join(root,"long.age"))).toBe(true);
    await expect(encryptBackupStream(keys.ageExecutable,keys.recipient,Readable.from(["FAKE"]),join(root,"over.age"),{maxBytes:4096,timeoutMs:MAX_BACKUP_DURATION_MS+1})).rejects.toThrow("INVALID_AGE_PROCESS_LIMITS");
  }finally{removeTempDirSync(root);}
});
it("rejects plugin, passphrase and malformed recipient/identity inputs before execution",()=>{
  for(const key of ["AGE-PLUGIN-1COMMAND","ssh-private-key", "AGE-SECRET-KEY-1ABC\nAGE-SECRET-KEY-1DEF"])expect(()=>backupIdentity(key)).toThrow();
  for(const recipient of ["-p","ssh-rsa AAAA","age1\n--plugin"])expect(()=>backupRecipient(recipient)).toThrow();
});
it.skipIf(!rawAgeHost)("bounds an actual tool waiting forever on input and removes output only after close",async()=>{
  const keys=testAgeKeys(),root=mkdtempSync(join(tmpdir(),"murage-age-timeout-test-")),input=new PassThrough(),output=join(root,"partial.age");
  try{
    await expect(encryptBackupStream(keys.ageExecutable,keys.recipient,input,output,{maxBytes:4096,timeoutMs:50,closeTimeoutMs:1000})).rejects.toMatchObject({code:"AGE_TOOL_TIMEOUT"});
    expect(existsSync(output)).toBe(false);expect(input.destroyed).toBe(true);
  }finally{input.destroy();removeTempDirSync(root);}
});
it("never reports an unobserved close after bounded TERM and KILL attempts",async()=>{
  const signals:NodeJS.Signals[]=[];
  const result=await stopBackupAgeProcess({kill:signal=>signals.push(signal)},()=>false,new Promise(()=>{}),2);
  expect(result).toBe(false);expect(signals).toEqual(["SIGTERM","SIGKILL"]);
});

it.skipIf(!rawAgeHost)("large recovery keeps a moving pinned decrypt alive beyond fifteen minutes",async()=>{
  const keys=testAgeKeys(),root=mkdtempSync(join(tmpdir(),"murage-age-progress-"));
  const file=join(root,"copy.age"),plain=join(root,"plain"),bytes=Buffer.alloc(4*1024**2,23);
  try{
    const maxBytes=bytes.length+4096;
    await encryptBackupStream(keys.ageExecutable,keys.recipient,Readable.from([bytes]),file,{maxBytes});
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
    let ticks=0;
    const outcome=await decryptBackupFile(keys.ageExecutable,keys.identity,file,plain,{maxBytes,onBytes:()=>{
      ticks++;vi.advanceTimersByTime(60_000);
    }}).then(()=>"finished",error=>error.code);
    expect(outcome).toBe("finished");
    expect(ticks).toBeGreaterThan(15);
    expect(readFileSync(plain).equals(bytes)).toBe(true);
  }finally{vi.useRealTimers();removeTempDirSync(root);}
});
