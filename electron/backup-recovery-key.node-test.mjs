import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { backupAgePinForTarget } from "../shared/backup-age-pins.mjs";
import { testAgeKeys } from "../server/testing/backup-fixture.ts";
import { readBackupIdentity } from "./backup-mode.mjs";
import { ageIdentityRecipient, bech32Decode, bech32Encode, cloudNoticeStore, cloudSyncedFolder, copyRecoveryKeyFile, createRecoveryKeyFile, createRecoveryKeyFlow, createRecoveryKeyIn, generateAgeIdentity, recoveryKeyFolderStore, settleRecoveryKeyRequest, suggestRecoveryKeyPath } from "./backup-recovery-key.mjs";

// BIP-173 test vectors.
const valid=["A12UEL5L","a12uel5l","an83characterlonghumanreadablepartthatcontainsthenumber1andtheexcludedcharactersbio1tt5tgs",
  "abcdef1qpzry9x8gf2tvdw0s3jn54khce6mua7lmqqqxw","11"+"q".repeat(82)+"c8247j","split1checkupstagehandshakeupstreamerranterredcaperred2y9e3w","?1ezyfcl"];
const invalid=["\x201nwldj5","\x7f1axkwrx","\x801eym55h","an84characterslonghumanreadablepartthatcontainsthenumber1andtheexcludedcharactersbio1569pvx",
  "pzry9x0s0muk","1pzry9x0s0muk","x1b4n0q5v","li1dgmt3","de1lg7wt\xff","A1G7SGD8","10a06t8","1qzzfhee",
  // Mixed case, and a valid bech32m string: age keys are plain bech32.
  "A12uEL5L","a1lqfn3a"];
// The real-tool checks need this host's verified age tools from
// MURAGE_BACKUP_TEST_AGE_DIR. Windows has no pinned age build, as in
// backup-schedule-host.node-test.mjs; the in-process checks still run there.
const noRealAge=!backupAgePinForTarget(process.platform,process.arch)&&"no pinned age build for this host";
const ageTools=()=>{const keys=testAgeKeys();return{...keys,keygen:path.join(path.dirname(keys.ageExecutable),"age-keygen")};};
function place(){
  const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"murage-recovery-key-"))),installation=path.join(root,"installation"),destination=path.join(root,"backups"),safe=path.join(root,"usb");
  for(const folder of [installation,destination,safe])mkdirSync(folder);
  return{root,installation,destination,safe,cleanup:()=>safeWipeSync(root)};
}

test("bech32 follows BIP-173 exactly, including its checksum constant and limits",()=>{
  for(const vector of valid){const decoded=bech32Decode(vector);assert.equal(bech32Encode(decoded.hrp,decoded.words,{words:true}),vector.toLowerCase(),vector);}
  for(const vector of invalid)assert.throws(()=>bech32Decode(vector),/BECH32_INVALID/,JSON.stringify(vector));
});

test("a real age-keygen identity re-derives to the recipient age-keygen printed",{skip:noRealAge},()=>{
  const {identity,recipient}=ageTools();const secret=identity.split("\n").find(line=>line.startsWith("AGE-SECRET-KEY-1"));
  assert.equal(ageIdentityRecipient(secret),recipient);
  assert.throws(()=>ageIdentityRecipient(secret.replace(/.$/,last=>last==="Q"?"P":"Q")),/BECH32_INVALID/);
  assert.throws(()=>ageIdentityRecipient(recipient),/AGE_IDENTITY_INVALID/);
});

test("generated identities are age's own encoding",()=>{
  const key=generateAgeIdentity();try{
    assert.match(key.secret,/^AGE-SECRET-KEY-1[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58}$/);assert.match(key.recipient,/^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/);
    assert.equal(ageIdentityRecipient(key.secret),key.recipient);assert.notEqual(generateAgeIdentity().recipient,key.recipient);
  }finally{key.dispose();}
});

test("a created key file is age-keygen's format and works with the real age tools",{skip:noRealAge},()=>{
  const p=place(),{ageExecutable,keygen}=ageTools();try{
    const file=path.join(p.safe,"murage-recovery-key.txt"),created=createRecoveryKeyFile({file,installation:p.installation,destination:p.destination,now:Date.parse("2026-09-18T01:02:03.456Z")});
    const text=readFileSync(file,"utf8");
    assert.match(text,/^# created: 2026-09-18T01:02:03Z\n# public key: (age1[a-z0-9]{58})\n(AGE-SECRET-KEY-1[A-Z0-9]{58})\n$/);
    assert.equal(text.split("\n")[1],"# public key: "+created.publicKey);assert.equal(created.label,"murage-recovery-key.txt");assert.equal(created.file,file);
    if(process.platform!=="win32")assert.equal(lstatSync(file).mode&0o777,0o600);
    assert.equal(readBackupIdentity(file,p.installation).recipient,created.publicKey);
    assert.equal(execFileSync(keygen,["-y",file],{ windowsHide: true,encoding:"utf8",env:{PATH:""}}).trim(),created.publicKey);
    const secret="A fixture archive only this key opens.\n",encrypted=execFileSync(ageExecutable,["-r",created.publicKey],{ windowsHide: true,input:secret,env:{PATH:""}});
    assert.equal(encrypted.includes(Buffer.from(secret)),false);
    assert.equal(execFileSync(ageExecutable,["-d","-i",file],{ windowsHide: true,input:encrypted,encoding:"utf8",env:{PATH:""}}),secret);
  }finally{p.cleanup();}
});

test("key files are refused inside the installation or the backup folder and never overwrite",()=>{
  const p=place();try{
    for(const [file,code] of [[path.join(p.installation,"key.txt"),/MUST_BE_INDEPENDENT/],[path.join(p.destination,"key.txt"),/INSIDE_DESTINATION/],[path.join(p.destination,"nested","key.txt"),/LOCATION_INVALID/],["relative-key.txt",/LOCATION_INVALID/]]){
      assert.throws(()=>createRecoveryKeyFile({file,installation:p.installation,destination:p.destination}),code,file);
    }
    // A link into the installation is judged by where it resolves.
    symlinkSync(p.installation,path.join(p.safe,"looks-safe"));
    assert.throws(()=>createRecoveryKeyFile({file:path.join(p.safe,"looks-safe","key.txt"),installation:p.installation,destination:null}),/MUST_BE_INDEPENDENT/);
    assert.equal(lstatSync(p.installation).isDirectory(),true);assert.throws(()=>lstatSync(path.join(p.installation,"key.txt")));
    const existing=path.join(p.safe,"existing.txt");writeFileSync(existing,"keep me");
    assert.throws(()=>createRecoveryKeyFile({file:existing,installation:p.installation,destination:null}),/BACKUP_RECOVERY_KEY_EXISTS/);assert.equal(readFileSync(existing,"utf8"),"keep me");
    const target=path.join(p.safe,"target.txt");writeFileSync(target,"linked");symlinkSync(target,path.join(p.safe,"link.txt"));
    assert.throws(()=>createRecoveryKeyFile({file:path.join(p.safe,"link.txt"),installation:p.installation,destination:null}),/BACKUP_RECOVERY_KEY_EXISTS/);assert.equal(readFileSync(target,"utf8"),"linked");
  }finally{p.cleanup();}
});

test("the dialog flow returns only a label and public key, remembers the folder and fails closed",async()=>{
  const p=place();try{
    let chosen=null;const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,chooseFile:async()=>chosen});
    assert.deepEqual(await flow.create(),{cancelled:true});assert.equal(flow.lastFolder(),null);
    chosen=path.join(p.safe,"murage-recovery-key.txt");const result=await flow.create();
    assert.deepEqual(Object.keys(result).sort(),["label","publicKey","saved"]);assert.equal(result.label,"murage-recovery-key.txt");
    assert.equal(JSON.stringify(result).includes("AGE-SECRET"),false);assert.equal(JSON.stringify(result).includes(p.root),false);
    assert.equal(flow.lastFolder(),p.safe);
    chosen=path.join(p.destination,"key.txt");await assert.rejects(flow.create(),/INSIDE_DESTINATION/);
    const dialogs=[];const slow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>null,chooseFile:()=>new Promise(resolve=>{dialogs.push(resolve);})});
    const first=slow.create(),second=slow.create();assert.equal(dialogs.length,1,"one save dialog at a time");for(const close of dialogs)close(null);
    await assert.rejects(second,/BACKUP_BUSY/);assert.deepEqual(await first,{cancelled:true});
    const locked=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>{throw Error("locked");},chooseFile:async()=>path.join(p.safe,"locked.txt")});
    await assert.rejects(locked.create(),/BACKUP_BINDINGS_UNAVAILABLE/);assert.throws(()=>lstatSync(path.join(p.safe,"locked.txt")));
    let asked=false;const off=createRecoveryKeyFlow({isUsable:()=>false,installation:()=>p.installation,selectedDestination:async()=>null,chooseFile:async()=>{asked=true;return null;}});
    await assert.rejects(off.create(),/BACKUP_UNAVAILABLE/);assert.equal(asked,false);
  }finally{p.cleanup();}
});

test("the save dialog suggests a key name that is not taken yet",()=>{
  const p=place();try{
    assert.equal(suggestRecoveryKeyPath(p.safe),path.join(p.safe,"murage-recovery-key.txt"));
    writeFileSync(path.join(p.safe,"murage-recovery-key.txt"),"first");
    assert.equal(suggestRecoveryKeyPath(p.safe),path.join(p.safe,"murage-recovery-key-2.txt"));
    writeFileSync(path.join(p.safe,"murage-recovery-key-2.txt"),"second");
    assert.equal(suggestRecoveryKeyPath(p.safe),path.join(p.safe,"murage-recovery-key-3.txt"));
    assert.equal(suggestRecoveryKeyPath(null),null);
  }finally{p.cleanup();}
});

test("the key folder is remembered across launches, and only the folder",async()=>{
  const p=place();try{
    const store=recoveryKeyFolderStore(path.join(p.root,"backup-key-folder.json"));
    const suggested=[];let chosen=null;
    const flow=()=>createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,folderStore:store,defaultFolder:()=>p.root,chooseFile:async suggestion=>{suggested.push(suggestion);return chosen;}});
    const first=flow();
    await first.create();assert.equal(suggested.at(-1),path.join(p.root,"murage-recovery-key.txt"),"first run starts in the default folder");
    chosen=path.join(p.safe,"murage-recovery-key.txt");await first.create();
    // A new flow is a new launch: it starts where the last key went, with a name not taken there.
    const second=flow();assert.equal(second.lastFolder(),p.safe);
    chosen=null;await second.create();assert.equal(suggested.at(-1),path.join(p.safe,"murage-recovery-key-2.txt"));
    const saved=readFileSync(path.join(p.root,"backup-key-folder.json"),"utf8");
    // A location, and nothing that was in the file at it.
    assert.deepEqual(JSON.parse(saved),{version:1,folder:p.safe,file:path.join(p.safe,"murage-recovery-key.txt")});
    assert.equal(saved.includes("AGE-SECRET"),false);assert.equal(saved.includes("age1"),false);
    if(process.platform!=="win32")assert.equal(lstatSync(path.join(p.root,"backup-key-folder.json")).mode&0o077,0);
    // Picking an existing key file in "Choose backup folder and recovery key" remembers its folder too.
    const usb2=path.join(p.root,"usb2");mkdirSync(usb2);second.rememberKeyFile(path.join(usb2,"old-key.txt"));assert.equal(flow().lastFolder(),usb2);
    // A stored value that is not an existing absolute folder is ignored.
    for(const folder of ["relative/folder",path.join(p.root,"gone"),path.join(p.safe,"murage-recovery-key.txt"),42]){
      writeFileSync(path.join(p.root,"backup-key-folder.json"),JSON.stringify({version:1,folder}));assert.equal(flow().lastFolder(),null,String(folder));
    }
    writeFileSync(path.join(p.root,"backup-key-folder.json"),"not json");assert.equal(flow().lastFolder(),null);
  }finally{p.cleanup();}
});

// ---- "Save a copy" across a restart.
//
// The offer held the key's location in process state, so it was true only in
// the launch that wrote the key. Quit Murage, come back, press the button the
// next morning and it could not find the key it was offering to copy — and
// the key is the one thing that can open the backups. The location is now
// written down beside the folder that was already remembered: a path, never
// anything the file contains.
test("a copy can still be saved in a later launch, from a remembered location",async()=>{
  const p=place();try{
    const store=recoveryKeyFolderStore(path.join(p.root,"backup-key-folder.json"));
    let copyTo=path.join(p.root,"usb-copy.txt");
    const flow=()=>createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      folderStore:store,defaultFolders:()=>[p.safe],defaultFolder:()=>p.safe,
      chooseFile:async()=>null,chooseCopyFile:async()=>copyTo});
    const created=flow().createFor(p.destination);
    assert.equal(path.dirname(created.file),p.safe);

    // A new flow is a new launch: nothing is held over in memory.
    const relaunched=flow();
    assert.equal(relaunched.lastKeyFile(),created.file,"the location outlives the process that wrote it");
    const copied=await relaunched.saveCopy();
    assert.equal(copied.saved,true);
    assert.equal(copied.publicKey,created.publicKey);
    assert.equal(readFileSync(copyTo,"utf8"),readFileSync(created.file,"utf8"));
    assert.equal(JSON.stringify(copied).includes("AGE-SECRET"),false);

    // The same rules still hold for the copy: never into the backup folder.
    copyTo=path.join(p.destination,"beside-the-archives.txt");
    await assert.rejects(flow().saveCopy(),/BACKUP_RECOVERY_KEY_INSIDE_DESTINATION/);
    assert.deepEqual(readdirSync(p.destination),[]);

    // The person moved the key, or put something else there. The offer says
    // it does not know where the key is, rather than failing on plumbing.
    copyTo=path.join(p.root,"another-copy.txt");
    writeFileSync(created.file,"this is not a key\n");
    await assert.rejects(flow().saveCopy(),/BACKUP_RECOVERY_KEY_UNKNOWN/);
    rmSync(created.file);
    assert.equal(flow().lastKeyFile(),null);
    await assert.rejects(flow().saveCopy(),/BACKUP_RECOVERY_KEY_UNKNOWN/);
    // The folder it lived in is still remembered, so the pickers start there.
    assert.equal(flow().lastFolder(),p.safe);
  }finally{p.cleanup();}
});

test("a remembered location is a location, and is checked before it is trusted",()=>{
  const p=place();try{
    const file=path.join(p.root,"backup-key-folder.json"),store=recoveryKeyFolderStore(file);
    const key=path.join(p.safe,"murage-recovery-key.txt");
    writeFileSync(key,"placeholder");
    store.write(p.safe,key);
    assert.deepEqual(store.read(),{folder:p.safe,file:key});
    // A file the person no longer has, a file that belongs to another folder,
    // a directory, a relative path and a non-string all read as "no file".
    for(const value of [path.join(p.safe,"gone.txt"),path.join(p.root,"elsewhere.txt"),p.safe,"relative/key.txt",42,null]){
      writeFileSync(file,JSON.stringify({version:1,folder:p.safe,file:value}));
      assert.deepEqual(store.read(),{folder:p.safe,file:null},String(value));
    }
    // A record written before the file was remembered still gives its folder.
    writeFileSync(file,JSON.stringify({version:1,folder:p.safe}));
    assert.deepEqual(store.read(),{folder:p.safe,file:null});
    // A key file outside the folder being written is not written down at all.
    store.write(p.safe,path.join(p.root,"stray.txt"));
    assert.deepEqual(JSON.parse(readFileSync(file,"utf8")),{version:1,folder:p.safe});
  }finally{p.cleanup();}
});

test("an expected refusal is answered as a value with one log line, not a stack trace",async()=>{
  for(const code of ["BACKUP_RECOVERY_KEY_EXISTS","BACKUP_RECOVERY_KEY_INSIDE_DESTINATION","BACKUP_RECOVERY_KEY_MUST_BE_INDEPENDENT","BACKUP_RECOVERY_KEY_LOCATION_INVALID","BACKUP_BUSY"]){
    const lines=[];
    assert.deepEqual(await settleRecoveryKeyRequest(async()=>{throw new Error(code);},line=>lines.push(line)),{refused:code});
    assert.equal(lines.length,1,code);assert.equal(lines[0].includes("\n"),false);assert.match(lines[0],new RegExp(code));assert.equal(lines[0].includes(" at "),false);
  }
  // Anything unexpected still fails loudly, and success passes through untouched.
  const lines=[];
  await assert.rejects(settleRecoveryKeyRequest(async()=>{throw new Error("BACKUP_RECOVERY_KEY_WRITE_FAILED");},line=>lines.push(line)),/WRITE_FAILED/);
  assert.deepEqual(lines,[]);
  assert.deepEqual(await settleRecoveryKeyRequest(async()=>({cancelled:true}),line=>lines.push(line)),{cancelled:true});
});

test("the desktop app wires the refusal, the name suggestion and the folder memory",()=>{
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  assert.match(main,/ipcMain\.handle\("backup-mode:create-recovery-key",[^\n]*settleRecoveryKeyRequest\(\(\)=>backupRecoveryKeys\.create\(\)/);
  assert.match(main,/folderStore:recoveryKeyFolderStore\(path\.join\(app\.getPath\("userData"\),"backup-key-folder\.json"\)\)/);
  assert.doesNotMatch(main,/chooseKey:[^\n]*backupRecoveryKeys\.rememberKeyFile\(/);
  assert.match(main,/rememberKeyFile:file=>backupRecoveryKeys\.rememberKeyFile\(file\)/);
  assert.match(main,/chooseFile:async suggested=>/);assert.match(main,/defaultPath:suggested/);
  for(const jargon of ["Choose independent age recovery key","authorize a restart","Save references","owning-user"])assert.equal(main.includes(jargon),false,jargon);
});

// ---- The key is created for the person, and kept somewhere else.
//
// Setting up backups used to open a save dialog before anything else, and the
// person then had to find the file again in a second picker. The key is now
// written without a dialog — but never into the backup folder, because a key
// stored beside the archives is lost with them.
test("the key is created without a dialog, in the first folder allowed to hold it",()=>{
  const p=place();try{
    const inside=path.join(p.destination,"nested");mkdirSync(inside);
    // Both refused folders are skipped, and the first safe one is used.
    const created=createRecoveryKeyIn([p.installation,p.destination,inside,p.safe],{installation:p.installation,destination:p.destination});
    assert.equal(path.dirname(created.file),p.safe);
    assert.equal(created.label,"murage-recovery-key.txt");
    assert.match(created.publicKey,/^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/);
    assert.equal(readBackupIdentity(created.file,p.installation).recipient,created.publicKey);
    if(process.platform!=="win32")assert.equal(lstatSync(created.file).mode&0o777,0o600);
    // A second call never replaces the first; it takes the next free name.
    const again=createRecoveryKeyIn([p.safe],{installation:p.installation});
    assert.equal(again.label,"murage-recovery-key-2.txt");
    assert.notEqual(again.publicKey,created.publicKey);
  }finally{p.cleanup();}
});

test("no folder may hold the key inside the installation or inside the backup folder",()=>{
  const p=place();try{
    // With the backup folder declared, it is refused even though it is writable.
    assert.throws(()=>createRecoveryKeyIn([p.destination],{installation:p.installation,destination:p.destination}),/BACKUP_RECOVERY_KEY_INSIDE_DESTINATION/);
    assert.throws(()=>createRecoveryKeyIn([p.installation],{installation:p.installation}),/BACKUP_RECOVERY_KEY_MUST_BE_INDEPENDENT/);
    assert.throws(()=>createRecoveryKeyIn([path.join(p.root,"absent")],{installation:p.installation}),/BACKUP_RECOVERY_KEY_LOCATION_INVALID/);
    assert.deepEqual(readdirSync(p.destination),[]);
    assert.deepEqual(readdirSync(p.installation),[]);
  }finally{p.cleanup();}
});

test("a copy of the key is byte-identical, owner-only, and held to the same placement rules",()=>{
  const p=place();try{
    const created=createRecoveryKeyIn([p.safe],{installation:p.installation});
    const elsewhere=path.join(p.root,"usb-copy");mkdirSync(elsewhere);
    const copy=copyRecoveryKeyFile({from:created.file,to:path.join(elsewhere,"my-key.txt"),installation:p.installation,destination:p.destination});
    assert.equal(copy.label,"my-key.txt");
    assert.equal(copy.publicKey,created.publicKey);
    assert.equal(readFileSync(copy.file,"utf8"),readFileSync(created.file,"utf8"));
    if(process.platform!=="win32")assert.equal(lstatSync(copy.file).mode&0o777,0o600);
    // The same rules: not inside the backup folder, not inside the installation,
    // and never replacing a file that is already there.
    assert.throws(()=>copyRecoveryKeyFile({from:created.file,to:path.join(p.destination,"k.txt"),installation:p.installation,destination:p.destination}),/BACKUP_RECOVERY_KEY_INSIDE_DESTINATION/);
    assert.throws(()=>copyRecoveryKeyFile({from:created.file,to:path.join(p.installation,"k.txt"),installation:p.installation}),/BACKUP_RECOVERY_KEY_MUST_BE_INDEPENDENT/);
    assert.throws(()=>copyRecoveryKeyFile({from:created.file,to:copy.file,installation:p.installation}),/BACKUP_RECOVERY_KEY_EXISTS/);
    assert.deepEqual(readdirSync(p.destination),[]);
    assert.deepEqual(readdirSync(elsewhere),["my-key.txt"]);
  }finally{p.cleanup();}
});

test("the flow creates and copies without a file dialog for the key it just wrote",async()=>{
  const p=place();try{
    const asked=[];
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      defaultFolders:()=>[p.destination,p.safe],
      chooseFile:async()=>{asked.push("save");return null;},
      chooseCopyFile:async()=>{asked.push("copy");return path.join(p.root,"second-copy.txt");}});
    const created=flow.createFor(p.destination);
    // No dialog was opened to create it, and it did not land in the backups.
    assert.deepEqual(asked,[]);
    assert.equal(path.dirname(created.file),p.safe);
    assert.equal(flow.lastKeyFile(),created.file);
    assert.equal(flow.lastFolder(),p.safe);
    const copied=await flow.saveCopy();
    assert.deepEqual(asked,["copy"]);
    assert.equal(copied.saved,true);
    assert.equal(copied.publicKey,created.publicKey);
    assert.equal(JSON.stringify(copied).includes("AGE-SECRET"),false);
    assert.equal(readFileSync(path.join(p.root,"second-copy.txt"),"utf8"),readFileSync(created.file,"utf8"));
  }finally{p.cleanup();}
});

// D10: the retry after a cancelled setup reuses the plain name, never -2.
test("discard removes only the unchanged key this flow made, and the next key takes the plain name",async()=>{
  const p=place();try{
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,defaultFolders:()=>[p.safe],chooseFile:async()=>null});
    const first=flow.createFor(p.destination);
    assert.equal(flow.discard(first.file),true);
    assert.deepEqual(readdirSync(p.safe),[]);
    assert.equal(flow.lastKeyFile(),null);
    const second=flow.createFor(p.destination);
    assert.equal(path.basename(second.file),path.basename(first.file));
    assert.deepEqual(readdirSync(p.safe),[path.basename(first.file)]);
    // Not twice, not a file it did not make, not one changed since.
    assert.equal(flow.discard(first.file.replace(/\.txt$/,"-other.txt")),false);
    writeFileSync(second.file,readFileSync(second.file,"utf8")+"# the owner's note\n");
    assert.equal(flow.discard(second.file),false);
    assert.deepEqual(readdirSync(p.safe),[path.basename(second.file)]);
    assert.equal(flow.discard(second.file),false);
  }finally{p.cleanup();}
});

test("the key is written even though the setup that asked for it is in progress",async()=>{
  // main.mjs's isUsable() refuses while backupScheduleHost.isPreparing(), and
  // setUpBackups() holds that flag for the whole act — so the guard used while
  // creating the key must exclude the host's own setup, or the one thing the
  // setup exists to do is refused.
  const p=place();try{
    let settingUp=false;
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      defaultFolders:()=>[p.safe],chooseFile:async()=>null,chooseCopyFile:async()=>path.join(p.root,"copy.txt"),
      isUsable:()=>!settingUp,isUsableDuringSetup:()=>true});
    settingUp=true;
    const created=flow.createFor(p.destination);
    assert.equal(path.dirname(created.file),p.safe);
    // The ordinary guard still governs everything outside that act.
    await assert.rejects(flow.saveCopy(),/BACKUP_UNAVAILABLE/);
    settingUp=false;
    assert.equal((await flow.saveCopy()).saved,true);
  }finally{p.cleanup();}
});

test("without a setup guard the flow falls back to the ordinary one",async()=>{
  const p=place();try{
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      defaultFolders:()=>[p.safe],chooseFile:async()=>null,isUsable:()=>false});
    assert.throws(()=>flow.createFor(p.destination),/BACKUP_UNAVAILABLE/);
    assert.deepEqual(readdirSync(p.safe),[]);
  }finally{p.cleanup();}
});

// ---- 0.1.61 final check 2, N3: on a Windows profile whose Documents folder
// is moved into OneDrive, the key was written to OneDrive\Documents, so the
// only thing that opens the backups went to the cloud with nobody told. The
// key is now made on this computer, and a folder the person picks that syncs
// to the cloud is named before anything is saved there.
test("folders that sync to the cloud are recognized by name on every platform",()=>{
  const env={OneDrive:"C:\\Users\\ExampleUser\\OneDrive",OneDriveCommercial:"C:\\Users\\ExampleUser\\OneDrive - Ferrox Labs"};
  const win=folder=>cloudSyncedFolder(folder,{platform:"win32",env});
  assert.equal(win("C:\\Users\\ExampleUser\\OneDrive\\Documents"),"OneDrive");
  assert.equal(win("c:\\users\\exampleuser\\onedrive\\documents"),"OneDrive");
  assert.equal(win("C:\\Users\\ExampleUser\\OneDrive - Ferrox Labs\\Keys"),"OneDrive");
  assert.equal(win("D:\\Sync\\OneDrive\\Keys"),"OneDrive");
  assert.equal(win("C:\\Users\\ExampleUser\\iCloudDrive"),"iCloud Drive");
  assert.equal(win("C:\\Users\\ExampleUser\\Dropbox\\Keys"),"Dropbox");
  assert.equal(win("C:\\Users\\ExampleUser\\Dropbox (Ferrox)"),"Dropbox");
  assert.equal(win("G:\\My Drive\\Keys"),"Google Drive");
  // Astra: a Google shared drive on the mounted G: drive.
  assert.equal(win("G:\\Shared drives\\Finance"),"Google Drive");
  assert.equal(win("C:\\Users\\ExampleUser"),null);
  assert.equal(win("C:\\Users\\ExampleUser\\Documents"),null);
  assert.equal(win("C:\\Users\\ExampleUser\\AppData\\Local\\Murage"),null);
  const mac=folder=>cloudSyncedFolder(folder,{platform:"darwin",env:{}});
  assert.equal(mac("/Users/exampleuser/Library/Mobile Documents/com~apple~CloudDocs/Keys"),"iCloud Drive");
  assert.equal(mac("/Users/exampleuser/Library/CloudStorage/GoogleDrive-sean@example.com/My Drive"),"Google Drive");
  assert.equal(mac("/Users/exampleuser/Library/CloudStorage/OneDrive-Personal"),"OneDrive");
  assert.equal(mac("/Users/exampleuser/Library/CloudStorage/Dropbox"),"Dropbox");
  assert.equal(mac("/Users/exampleuser/Dropbox/Keys"),"Dropbox");
  assert.equal(mac("/Users/exampleuser/Documents"),null);
  assert.equal(mac("/Users/exampleuser"),null);
  assert.equal(cloudSyncedFolder("/home/exampleuser/Dropbox",{platform:"linux",env:{}}),"Dropbox");
  assert.equal(cloudSyncedFolder("/home/exampleuser",{platform:"linux",env:{}}),null);
  assert.equal(cloudSyncedFolder(null),null);
});

test("the key made without a dialog skips folders that sync to the cloud, a remembered one included",()=>{
  const p=place();try{
    const synced=path.join(p.root,"OneDrive","Documents");mkdirSync(synced,{recursive:true});
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      defaultFolders:()=>[synced,p.safe],chooseFile:async()=>null});
    const created=flow.createFor(p.destination);
    assert.equal(path.dirname(created.file),p.safe);
    assert.deepEqual(readdirSync(synced),[]);
    // A folder remembered from an earlier key (0.1.60 wrote them to OneDrive) is skipped too.
    const store=recoveryKeyFolderStore(path.join(p.root,"remembered.json"));store.write(synced);
    const later=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,folderStore:store,
      defaultFolders:()=>[p.safe],chooseFile:async()=>null});
    assert.equal(path.dirname(later.createFor(p.destination).file),p.safe);
    assert.deepEqual(readdirSync(synced),[]);
    // With nowhere local to put it, nothing is written to the cloud folder.
    const none=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,defaultFolders:()=>[synced],chooseFile:async()=>null});
    assert.throws(()=>none.createFor(p.destination),/BACKUP_RECOVERY_KEY_LOCATION_INVALID/);
    assert.deepEqual(readdirSync(synced),[]);
  }finally{p.cleanup();}
});

test("a picked folder that syncs to the cloud is named before the key or its copy is saved there",async()=>{
  const p=place();try{
    const synced=path.join(p.root,"Dropbox");mkdirSync(synced);
    const asked=[];let answer=false;const picks=[];
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,
      chooseFile:async()=>picks.shift()??null,chooseCopyFile:async()=>picks.shift()??null,
      confirmCloudFolder:async provider=>{asked.push(provider);return answer;}});
    // "Choose another place" opens the picker again; nothing was written.
    picks.push(path.join(synced,"key.txt"),path.join(p.safe,"key.txt"));
    const saved=await flow.create();
    assert.deepEqual(asked,["Dropbox"]);assert.equal(saved.saved,true);
    assert.deepEqual(readdirSync(synced),[]);assert.deepEqual(readdirSync(p.safe),["key.txt"]);
    // Closing the picker after declining saves nothing.
    picks.push(path.join(synced,"key.txt"));
    assert.deepEqual(await flow.create(),{cancelled:true});assert.deepEqual(readdirSync(synced),[]);
    // "Save here" saves there, told.
    answer=true;picks.push(path.join(synced,"copy.txt"));
    assert.equal((await flow.saveCopy()).saved,true);
    assert.deepEqual(asked,["Dropbox","Dropbox","Dropbox"]);
    assert.deepEqual(readdirSync(synced),["copy.txt"]);
    // A folder on this computer is not asked about.
    picks.push(path.join(p.safe,"copy-2.txt"));await flow.saveCopy();
    assert.equal(asked.length,3);
  }finally{p.cleanup();}
});

test("the desktop app names a cloud folder in plain words and keeps a local default key folder",()=>{
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const flow=main.slice(main.indexOf("const backupRecoveryKeys=createRecoveryKeyFlow({"),main.indexOf("ipcMain.handle(\"backup-mode:create-recovery-key\""));
  assert.match(flow,/confirmCloudFolder:async provider=>/);
  assert.match(flow,/defaultFolders:\(\)=>[^\n]*process\.env\.LOCALAPPDATA/);
  // Astra: Documents is what sync clients take over (OneDrive, iCloud Desktop
  // and Documents, a Google Drive computer folder), often under its usual name,
  // so the key made without asking never goes there; home is first.
  const defaults=flow.slice(flow.indexOf("defaultFolders:"),flow.indexOf("\n",flow.indexOf("defaultFolders:")));
  assert.equal(defaults.includes("documents"),false);
  assert.match(defaults,/\["home"\]/);
  const confirm=flow.slice(flow.indexOf("confirmCloudFolder:"));
  assert.match(confirm,/syncs to \$\{provider\}/);
  assert.match(confirm,/buttons:\["Choose another place","Save here"\]/);
  assert.match(confirm,/title:"Murage"/);
  assert.equal(/—|\bsafe(ly|ty)?\b|unsafe/i.test(confirm.slice(0,confirm.indexOf("\n  },"))),false);
});

// 0.1.61 (Sean, 2026-09-29): a key 0.1.60 made in a folder that syncs to the
// cloud (Documents under OneDrive) is named once on the Backups page. Move
// puts a verified copy on this computer, points the backups at it, then
// deletes the old file; Keep here silences the notice for that file.
function cloudKey(p){
  const synced=path.join(p.root,"OneDrive","Documents");mkdirSync(synced,{recursive:true});
  const old=createRecoveryKeyFile({file:path.join(synced,"murage-recovery-key.txt"),installation:p.installation,destination:p.destination}).file;
  const bindings={keyFile:old};const rebinds=[];
  const flow=(extra={})=>createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,chooseFile:async()=>null,
    defaultFolders:()=>[synced,p.safe],noticeStore:cloudNoticeStore(path.join(p.root,"notice.json")),
    boundKeyFile:async()=>bindings.keyFile,rebindKeyFile:async file=>{rebinds.push(file);bindings.keyFile=file;},...extra});
  return{synced,old,bindings,rebinds,flow};
}
test("a key left in a folder that syncs is named once: the service and the file name, never the path",async()=>{
  const p=place();try{
    const c=cloudKey(p);
    assert.deepEqual(await c.flow().cloudNotice(),{provider:"OneDrive",label:"murage-recovery-key.txt"});
    // Keep here: not shown again for this file, in this launch or the next.
    assert.deepEqual(await c.flow().keepInCloud(),{kept:true});
    assert.equal(await c.flow().cloudNotice(),null);
    assert.equal(readFileSync(path.join(p.root,"notice.json"),"utf8").includes("AGE-SECRET"),false);
    // A key on this computer is not named at all.
    const local=createRecoveryKeyFile({file:path.join(p.safe,"k.txt"),installation:p.installation,destination:p.destination}).file;
    c.bindings.keyFile=local;assert.equal(await c.flow().cloudNotice(),null);
  }finally{p.cleanup();}
});
test("Move writes a verified copy on this computer, points the backups at it, then deletes the old file",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");
    const moved=await c.flow().moveOffCloud();
    const fresh=path.join(p.safe,"murage-recovery-key.txt");
    assert.deepEqual(moved,{moved:true,provider:"OneDrive",label:"murage-recovery-key.txt",folder:"usb",oldRemoved:true});
    assert.equal(readFileSync(fresh,"utf8"),before);
    assert.deepEqual(c.rebinds,[fresh]);
    assert.deepEqual(readdirSync(c.synced),[]);
    if(process.platform!=="win32")assert.equal(lstatSync(fresh).mode&0o077,0);
    assert.equal(await c.flow().cloudNotice(),null);
  }finally{p.cleanup();}
});
test("Move changes nothing when the backups cannot be pointed at the copy",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");
    await assert.rejects(c.flow({rebindKeyFile:async()=>{throw new Error("BACKUP_BUSY");}}).moveOffCloud(),/BACKUP_BUSY/);
    assert.equal(readFileSync(c.old,"utf8"),before);
    assert.deepEqual(readdirSync(p.safe),[]);
    assert.equal(c.bindings.keyFile,c.old);
    // With nowhere on this computer to go, nothing moves either.
    await assert.rejects(c.flow({defaultFolders:()=>[c.synced]}).moveOffCloud(),/BACKUP_RECOVERY_KEY_LOCATION_INVALID/);
    assert.equal(readFileSync(c.old,"utf8"),before);assert.deepEqual(c.rebinds,[]);
  }finally{p.cleanup();}
});
test("the desktop app wires the cloud-key notice, Move and Keep here, names only",()=>{
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8"),preload=readFileSync(new URL("./preload.cjs",import.meta.url),"utf8");
  for(const channel of ["backup-mode:recovery-key-cloud-notice","backup-mode:move-recovery-key","backup-mode:keep-recovery-key"]){assert.ok(main.includes(`ipcMain.handle("${channel}"`),channel);assert.ok(preload.includes(`"${channel}"`),channel);}
  assert.match(main,/rebindKeyFile:file=>backupScheduleHost\.rebindKeyFile\(file\)/);
  assert.match(main,/noticeStore:cloudNoticeStore\(path\.join\(app\.getPath\("userData"\),"backup-key-cloud-notice\.json"\)\)/);
});
test("with backups set up on a key that is gone, another remembered key in a synced folder is neither named nor moved",async()=>{
  const p=place();try{
    const c=cloudKey(p);
    const store=recoveryKeyFolderStore(path.join(p.root,"remembered.json"));store.write(c.synced,c.old);
    c.bindings.keyFile=path.join(p.safe,"gone.txt");
    const flow=c.flow({folderStore:store});
    assert.equal(await flow.cloudNotice(),null);
    await assert.rejects(flow.moveOffCloud(),/BACKUP_RECOVERY_KEY_UNKNOWN/);
    assert.ok(lstatSync(c.old).isFile());assert.deepEqual(c.rebinds,[]);
    // With no backups set up, the remembered key is the one named.
    c.bindings.keyFile=null;
    assert.deepEqual(await c.flow({folderStore:store}).cloudNotice(),{provider:"OneDrive",label:"murage-recovery-key.txt"});
  }finally{p.cleanup();}
});
// Astra r2 #2-#4: Move reads the saved references once and strictly, deletes
// only the key it copied, and nothing is made in Documents without asking.
test("Move refuses when the saved references cannot be read, and changes nothing",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");
    await assert.rejects(c.flow({boundKeyFile:async()=>{throw new Error("BACKUP_BINDINGS_INVALID");}}).moveOffCloud(),/BACKUP_BINDINGS_UNAVAILABLE/);
    assert.equal(readFileSync(c.old,"utf8"),before);assert.deepEqual(readdirSync(p.safe),[]);assert.deepEqual(c.rebinds,[]);
  }finally{p.cleanup();}
});
test("Move leaves alone a file put in the key's place while the backups were being pointed at the copy",async()=>{
  const p=place();try{
    const c=cloudKey(p);
    const flow=c.flow({rebindKeyFile:async file=>{c.rebinds.push(file);c.bindings.keyFile=file;rmSync(c.old);writeFileSync(c.old,"a document the person saved here\n");}});
    const moved=await flow.moveOffCloud();
    assert.equal(moved.oldRemoved,false);
    assert.equal(readFileSync(c.old,"utf8"),"a document the person saved here\n");
    assert.deepEqual(readdirSync(p.safe),["murage-recovery-key.txt"]);
  }finally{p.cleanup();}
});
test("a key is never made in a folder set aside for asking (Documents), even when an earlier key was remembered there",()=>{
  const p=place();try{
    const documents=path.join(p.root,"Documents");mkdirSync(documents);
    const store=recoveryKeyFolderStore(path.join(p.root,"remembered.json"));store.write(documents);
    const flow=createRecoveryKeyFlow({installation:()=>p.installation,selectedDestination:async()=>p.destination,folderStore:store,chooseFile:async()=>null,
      defaultFolders:()=>[documents,p.safe],neverAutomatic:()=>[documents]});
    assert.equal(path.dirname(flow.createFor(p.destination).file),p.safe);
    assert.deepEqual(readdirSync(documents),[]);
    const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
    assert.match(main,/neverAutomatic:\(\)=>recoveryKeyAutomaticExclusions\(name=>app\.getPath\(name\)\)/);
  }finally{p.cleanup();}
});
// Astra r3 #1 and #3: the copy the backups now read must still be the one
// made, or they go back to the original; the page only ever gets a code.
test("Move keeps the original and points the backups back at it when the copy changes during the switch",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");
    const flow=c.flow({rebindKeyFile:async file=>{c.rebinds.push(file);c.bindings.keyFile=file;if(file!==c.old)rmSync(file);}});
    await assert.rejects(flow.moveOffCloud(),/^Error: BACKUP_RECOVERY_KEY_UNVERIFIED$/);
    assert.equal(readFileSync(c.old,"utf8"),before);
    assert.equal(c.bindings.keyFile,c.old);
  }finally{p.cleanup();}
});
test("Move keeps the original when another file takes the copy's place during the switch, and leaves that file alone",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");let swapped=null;
    const flow=c.flow({rebindKeyFile:async file=>{c.rebinds.push(file);c.bindings.keyFile=file;if(file!==c.old){rmSync(file);writeFileSync(file,"not the key\n");swapped=file;}}});
    await assert.rejects(flow.moveOffCloud(),/^Error: BACKUP_RECOVERY_KEY_UNVERIFIED$/);
    assert.equal(readFileSync(c.old,"utf8"),before);assert.equal(c.bindings.keyFile,c.old);
    assert.equal(readFileSync(swapped,"utf8"),"not the key\n");
  }finally{p.cleanup();}
});
test("Move says it can't confirm the backups' key when pointing them back at the original fails",async()=>{
  const p=place();try{
    const c=cloudKey(p);const before=readFileSync(c.old,"utf8");
    const flow=c.flow({rebindKeyFile:async file=>{if(file===c.old)throw new Error("BACKUP_BUSY");c.rebinds.push(file);c.bindings.keyFile=file;rmSync(file);}});
    await assert.rejects(flow.moveOffCloud(),/^Error: BACKUP_RECOVERY_KEY_MOVE_INCOMPLETE$/);
    assert.equal(readFileSync(c.old,"utf8"),before);
  }finally{p.cleanup();}
});
test("a Move failure reaches the page as a code, never a message with a path",async()=>{
  const p=place();try{
    const c=cloudKey(p);
    const flow=c.flow({rebindKeyFile:async()=>{throw new Error(`ENOSPC: no space left on device, write '${p.root}/credentials.json'`);}});
    await assert.rejects(flow.moveOffCloud(),error=>error.message==="BACKUP_RECOVERY_KEY_MOVE_FAILED");
    assert.ok(lstatSync(c.old).isFile());assert.deepEqual(readdirSync(p.safe),[]);
  }finally{p.cleanup();}
});

test("a cancelled key pick cannot replace the bound key in Save a copy",async()=>{
  const p=place();try{
    const c=cloudKey(p),target=path.join(p.safe,"copy.txt");
    const flow=c.flow({chooseCopyFile:async()=>target});
    flow.rememberKeyFile(createRecoveryKeyFile({file:path.join(p.safe,"other.txt"),installation:p.installation,destination:p.destination}).file);
    await flow.saveCopy();
    assert.equal(readFileSync(target).equals(readFileSync(c.old)),true);
  }finally{safeWipeSync(p.root);}
});
