import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createInstallationRecoveryController } from "./installation-recovery-controller.mjs";

function fixture(overrides = {}) {
  const event = {}, calls = [];
  const host = { isTrustedSender: value => value === event, isAvailable: () => true,
    chooseBackup: async () => ({ path: "/operator/selected.zip", name: "Selected backup" }),
    chooseDestination: async () => "/operator/new.zip", confirm: async () => true,
    run: async (operation, options) => { calls.push({ operation, options }); return { ok: true, operation, sha256: "a".repeat(64), originalIdentity: "1:2", snapshotId: "snapshot", activationAvailable: false }; },
    relaunchAfterRestore: overrides.retry ?? (async () => {}), retry: async () => {}, openDiagnostics: async () => {}, ...overrides };
  return { event, calls, host, controller: createInstallationRecoveryController(host) };
}
test("rejects foreign frames and renderer-supplied paths before any host action", async () => {
  const f = fixture();
  await assert.rejects(f.controller.handle({}, { action: "backup" }), /UNTRUSTED/);
  await assert.rejects(f.controller.handle(f.event, { action: "restore", archive: "/arbitrary" }), /INVALID_RECOVERY_REQUEST/);
  assert.equal(f.calls.length, 0);
});
test("encrypted choices retain private input in host closures and bind only opaque selection IDs",async()=>{
  let restarted=0,restored=0;const key={recipient:"age1public",readIdentity:async()=>"PRIVATE-KEY-CANARY"};
  const f=fixture({encryptedAvailable:()=>true,chooseEncryptedBackup:async()=>({path:"/chosen.age",name:"Encrypted"}),chooseRecoveryIdentity:async()=>key,planSeparate:()=>({dataDirectory:"/new/data"}),
    run:async(operation)=>({ok:true,operation,sha256:"a".repeat(64),snapshotId:"snapshot",activationAvailable:false,coverage:{scope:"application-data",fullInstallation:false,includedCount:3,excludedCount:2}}),
    runEncryptedSeparate:async(params,plan)=>{assert.equal(params.archive,"/chosen.age");assert.equal(params.readIdentity,key.readIdentity);assert.equal(plan.dataDirectory,"/new/data");restored++;return{status:"restored-review-required",activationAvailable:false};},retry:async()=>{restarted++;}});
  const selected=await f.controller.handle(f.event,{action:"choose-encrypted-backup"});
  assert.equal(JSON.stringify(selected).includes("PRIVATE-KEY-CANARY"),false);assert.equal(selected.selection.path,undefined);
  await assert.rejects(f.controller.handle(f.event,{action:"restore-encrypted-new",selectionId:selected.selection.id,identity:"forged"}),/INVALID_RECOVERY_REQUEST/);
  assert.equal((await f.controller.handle(f.event,{action:"restore",selectionId:selected.selection.id})).error,"RECOVERY_SELECTION_EXPIRED");
  await f.controller.handle(f.event,{action:"restore-encrypted-new",selectionId:selected.selection.id});assert.equal(restored,1);assert.equal(restarted,1);
});
test("encrypted destination/key/confirmation cancellations never start capture",async()=>{
  for(const cancelled of ["destination","key","confirm"]){
    const f=fixture({encryptedAvailable:()=>true,chooseEncryptedDestination:async()=>cancelled==="destination"?null:"/new.age",chooseRecoveryIdentity:async()=>cancelled==="key"?null:{recipient:"age1public",readIdentity:async()=>"private"},confirm:async()=>cancelled!=="confirm"});
    await f.controller.handle(f.event,{action:"backup-encrypted"});assert.equal(f.calls.length,0);
  }
});
test("binds native confirmation to the main-owned selection and inspected hash", async () => {
  const f = fixture();
  const state = await f.controller.handle(f.event, { action: "choose-backup" });
  assert.equal(state.selection.path, undefined);
  assert.equal(state.busy, false);
  assert.equal((await f.controller.handle(f.event, { action: "restore", selectionId: "forged" })).error, "RECOVERY_SELECTION_EXPIRED");
  await f.controller.handle(f.event, { action: "restore", selectionId: state.selection.id });
  assert.deepEqual(f.calls[1], { operation: "restore", options: { archive: "/operator/selected.zip", sha256: "a".repeat(64), originalIdentity: "1:2" } });
  assert.equal((await f.controller.handle(f.event, { action: "restore", selectionId: state.selection.id })).error, "RECOVERY_SELECTION_EXPIRED");
});
test("navigation while a native dialog is open prevents subsequent work", async () => {
  let trusted = true;
  const f = fixture({ isTrustedSender: () => trusted, chooseBackup: async () => { trusted = false; return { path: "/selected", name: "Selected" }; } });
  const result = await f.controller.handle(f.event, { action: "choose-backup" });
  assert.equal(result.error, "UNTRUSTED_RECOVERY_SENDER");
  assert.equal(f.calls.length, 0);
});
test("confirmation cancellation leaves installation untouched", async () => {
  const f = fixture({ confirm: async () => false });
  const state = await f.controller.handle(f.event, { action: "choose-backup" });
  await f.controller.handle(f.event, { action: "restore", selectionId: state.selection.id });
  await f.controller.handle(f.event, { action: "rollback" });
  assert.equal(f.calls.length, 1);
});
test("single flight covers dialogs as well as worker execution", async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const f = fixture({ chooseDestination: () => waiting });
  const first = f.controller.handle(f.event, { action: "backup" });
  assert.equal((await f.controller.handle(f.event, { action: "rollback" })).error, "RECOVERY_BUSY");
  release(null); await first;
  assert.equal((await f.controller.handle(f.event, { action: "state" })).busy, false);
});
test("missing ownership fails closed and diagnostic errors never expose arbitrary details", async () => {
  const f = fixture({ isAvailable: () => false, openDiagnostics: async () => { throw new Error("private-content-canary"); } });
  assert.equal((await f.controller.handle(f.event, { action: "backup" })).error, "RECOVERY_OWNERSHIP_REQUIRED");
  assert.equal((await f.controller.handle(f.event, { action: "diagnostics" })).error, "RECOVERY_OPERATION_FAILED");
  assert.equal(f.calls.length, 0);
});
test("ownership lost while selecting a destination prevents backup", async () => {
  let available = true;
  const f = fixture({ isAvailable: () => available, chooseDestination: async () => { available = false; return "/selected"; } });
  assert.equal((await f.controller.handle(f.event, { action: "backup" })).error, "RECOVERY_OWNERSHIP_REQUIRED");
  assert.equal(f.calls.length, 0);
});
test("an uppercase private error message is not mistaken for a public error code", async () => {
  const f = fixture({ openDiagnostics: async () => { throw new Error("PRIVATESECRET123"); } });
  assert.equal((await f.controller.handle(f.event, { action: "diagnostics" })).error, "RECOVERY_OPERATION_FAILED");
});
test("separate recovery binds archive and destination without granting original ownership", async () => {
  const plan = { dataDirectory: "/new-owned/data", originalRoot: "/foreign/original" };
  const calls = [];
  const f = fixture({ isAvailable: () => false, canRestoreSeparate: () => true, planSeparate: () => plan,
    confirm: async (_event, action, name, destination) => { calls.push({ action, name, destination }); return true; },
    runSeparate: async (parameters, selected) => { assert.equal(selected, plan); calls.push(parameters); return { ok: true }; }, retry: async () => calls.push("retry") });
  for (const action of ["backup", "restore", "rollback", "activate", "review-installation", "choose-backup"]) assert.equal((await f.controller.handle(f.event, { action })).error, "RECOVERY_OWNERSHIP_REQUIRED");
  const selected = await f.controller.handle(f.event, { action: "choose-separate-backup" });
  assert.equal(selected.selection.destination, plan.dataDirectory);
  assert.equal(selected.selection.path, undefined);
  await assert.rejects(f.controller.handle(f.event, { action: "restore-separate", selectionId: selected.selection.id, destination: "/forged" }), /INVALID_RECOVERY_REQUEST/);
  assert.equal((await f.controller.handle(f.event, { action: "restore-separate", selectionId: "expired" })).error, "RECOVERY_SELECTION_EXPIRED");
  await f.controller.handle(f.event, { action: "restore-separate", selectionId: selected.selection.id });
  assert.deepEqual(calls, [{ action: "restore-separate", name: "Selected backup", destination: "/new-owned/data" }, { archive: "/operator/selected.zip", sha256: "a".repeat(64) }, "retry"]);
});
test("separate confirmation cancellation and changed capability never dispatch restore", async () => {
  let allowed = true, confirm = false, restored = 0;
  const f = fixture({ isAvailable: () => false, canRestoreSeparate: () => allowed, planSeparate: () => ({ dataDirectory: "/new/data" }),
    confirm: async () => { if (confirm) allowed = false; return confirm; }, runSeparate: async () => { restored++; } });
  const selected = await f.controller.handle(f.event, { action: "choose-separate-backup" });
  await f.controller.handle(f.event, { action: "restore-separate", selectionId: selected.selection.id });
  assert.equal(restored, 0);
  confirm = true;
  assert.equal((await f.controller.handle(f.event, { action: "restore-separate", selectionId: selected.selection.id })).error, "RECOVERY_OWNERSHIP_REQUIRED");
  assert.equal(restored, 0);
});
test("pathless snapshot action requires native confirmation and a paused restored result", async () => {
  const calls = [];
  const f = fixture({ isAvailable: () => false, canRestoreSeparate: () => true, canCaptureSeparate: () => true,
    runCaptureSeparate: async confirm => { calls.push("prepare"); assert.equal(await confirm({ destination: "/private/copy", installation: "/new/data" }), true); calls.push("capture-restore"); return { ok: true, status: "restored-review-required", activationAvailable: false }; },
    confirm: async (_event, action, _name, destination, installation) => { assert.equal(action, "capture-separate"); assert.equal(destination, "/private/copy"); assert.equal(installation, "/new/data"); calls.push("confirm"); return true; },
    retry: async () => calls.push("restart") });
  await assert.rejects(f.controller.handle(f.event, { action: "capture-separate", source: "/forged" }), /INVALID_RECOVERY_REQUEST/);
  assert.equal((await f.controller.handle(f.event, { action: "state" })).captureAvailable, true);
  assert.equal((await f.controller.handle(f.event, { action: "capture-separate" })).error, null);
  assert.deepEqual(calls, ["prepare", "confirm", "capture-restore", "restart"]);
});
test("snapshot confirmation cannot survive navigation or publish an incomplete result", async () => {
  let trusted = true, restarted = false;
  const f = fixture({ isTrustedSender: () => trusted, isAvailable: () => false, canRestoreSeparate: () => true, canCaptureSeparate: () => true,
    runCaptureSeparate: async confirm => { await confirm({ destination: "/private", installation: "/new" }); return { status: "copied", activationAvailable: false }; },
    confirm: async () => { trusted = false; return true; }, retry: async () => { restarted = true; } });
  assert.equal((await f.controller.handle(f.event, { action: "capture-separate" })).error, "UNTRUSTED_RECOVERY_SENDER"); assert.equal(restarted, false);
});

for(const action of ["choose-backup","choose-separate-backup","restore-separate","capture-separate","backup","restore","rollback","review-installation","activate","backup-encrypted","choose-encrypted-backup","restore-encrypted-new"])test(`T23 update pause denies ${action} before side effects`,async()=>{
  let calls=0;
  const f=fixture({updatePause:()=>true,isAvailable:()=>true,encryptedAvailable:()=>true,canRestoreSeparate:()=>true,canCaptureSeparate:()=>true,
    chooseBackup:()=>{calls++;},chooseDestination:()=>{calls++;},run:()=>{calls++;},confirm:()=>{calls++;},retry:()=>{calls++;},relaunchAfterRestore:()=>{calls++;}});
  const state=await f.controller.handle(f.event,{action});
  assert.equal(state.error,"BACKUP_UPGRADE_ACTION_UNAVAILABLE");assert.equal(state.busy,false);assert.equal(calls,0);
  assert.deepEqual(state.allowedActions,["state","diagnostics","retry"]);
});
test("T23 Quit disables Return but retains diagnostics",async()=>{
  let returned=0,diagnostics=0;
  const f=fixture({updatePause:()=>true,returnRevoked:()=>true,retry:()=>{returned++;},openDiagnostics:()=>{diagnostics++;}});
  assert.equal((await f.controller.handle(f.event,{action:"retry"})).error,"BACKUP_UPGRADE_ACTION_UNAVAILABLE");
  await f.controller.handle(f.event,{action:"diagnostics"});assert.equal(returned,0);assert.equal(diagnostics,1);
});
// 1.0.19 stuck users (RECOVERY-STUCK-FABLE T2): "This is my computer, continue" for a foreign data-folder lock.
test("set-aside-foreign runs only while the host offers it, then hands control to the host once", async () => {
  let offered = false, setAside = 0;
  const f = fixture({ isAvailable: () => false, canSetAsideForeign: () => offered, setAsideForeign: async () => { setAside++; } });
  const before = await f.controller.handle(f.event, { action: "state" });
  assert.equal(before.setAsideAvailable, false);
  assert.equal((await f.controller.handle(f.event, { action: "set-aside-foreign" })).error, "RECOVERY_OWNERSHIP_REQUIRED");
  assert.equal(setAside, 0);
  offered = true;
  const after = await f.controller.handle(f.event, { action: "set-aside-foreign" });
  assert.equal(after.error, null);
  assert.equal(after.setAsideAvailable, true);
  assert.equal(setAside, 1);
  await assert.rejects(f.controller.handle(f.event, { action: "set-aside-foreign", path: "/arbitrary" }), /INVALID_RECOVERY_REQUEST/);
  assert.equal(setAside, 1);
});
test("a refused set-aside reports its code and leaves the window usable", async () => {
  const f = fixture({ isAvailable: () => false, canSetAsideForeign: () => true,
    setAsideForeign: async () => { throw Object.assign(new Error("private detail"), { code: "LEASE_TAKEOVER_REFUSED" }); } });
  const state = await f.controller.handle(f.event, { action: "set-aside-foreign" });
  assert.equal(state.error, "LEASE_TAKEOVER_REFUSED");
  assert.equal(state.busy, false);
  assert.equal(JSON.stringify(state).includes("private detail"), false);
});
test("an update pause never offers set-aside-foreign", async () => {
  let setAside = 0;
  const f = fixture({ updatePause: () => true, canSetAsideForeign: () => true, setAsideForeign: async () => { setAside++; } });
  assert.equal((await f.controller.handle(f.event, { action: "set-aside-foreign" })).error, "BACKUP_UPGRADE_ACTION_UNAVAILABLE");
  assert.equal(setAside, 0);
});
test("a refused backup carries the database object it was about to the recovery page, only as a kind and a plain name", async () => {
  const object = { type: "table", name: "fixture_extra" };
  for (const [given, shown] of [[object, object], [{ ...object, sql: "private fixture value" }, object], [{ type: "table", name: "a\nb" }, null], [undefined, null]]) {
    const f = fixture({ run: async () => { throw Object.assign(new Error("refused"), { code: "DATABASE_SCHEMA_UNSUPPORTED", object: given }); } });
    const state = await f.controller.handle(f.event, { action: "backup" });
    assert.equal(state.error, "DATABASE_SCHEMA_UNSUPPORTED");
    assert.deepEqual(state.errorObject, shown);
  }
  // the page hands it to the sentence
  assert.match(readFileSync(new URL("./recovery/renderer.js", import.meta.url), "utf8"), /object: state\.errorObject/);
});

for (const stage of ["choose", "restore", "confirm backup", "confirm restore", "preview"]) {
  test(`encrypted recovery rechecks a lost tool at ${stage}`, async () => {
    let ready = stage !== "choose", restored = false;
    const checks = [];
    const f = fixture({
      encryptedAvailable: () => ready,
      verifyEncrypted: async () => { checks.push("verified"); ready = true; },
      chooseEncryptedDestination: () => "/copy.age",
      chooseEncryptedBackup: () => ({ path: "/copy.age", name: "copy" }),
      chooseRecoveryIdentity: () => ({ recipient: "fixture" }),
      planSeparate: () => ({ dataDirectory: "/copy" }),
      confirm: () => { if (stage.startsWith("confirm")) ready = false; return true; },
      run: operation => {
        if (stage === "preview") ready = false;
        return { operation, ok: true, activationAvailable: false, sha256: "a".repeat(64) };
      },
      runEncryptedSeparate: () => {
        restored = ready;
        return { status: "restored-review-required", activationAvailable: false };
      },
    });
    const act = (action, selectionId) => f.controller.handle(f.event, { action, ...(selectionId && { selectionId }) });
    if (stage === "confirm backup") assert.equal((await act("backup-encrypted")).result?.ok, true);
    else {
      const selected = await act("choose-encrypted-backup");
      assert.equal(selected.selection?.encrypted, true);
      if (stage === "restore") ready = false;
      await act("restore-encrypted-new", selected.selection.id);
      assert.equal(restored, true);
    }
    assert.deepEqual(checks, ["verified"]);
  });
}

for (const loss of ["sender", "owner", "tool"]) {
  test(`encrypted check refuses loss of ${loss} before opening a dialog`, async () => {
    let checked = false, picked = false;
    const f = fixture({
      isTrustedSender: () => !checked || loss !== "sender", isAvailable: () => !checked || loss !== "owner",
      encryptedAvailable: () => checked && loss !== "tool", verifyEncrypted: async () => { checked = true; },
      chooseEncryptedDestination: () => { picked = true; return null; },
    });
    const answer = await f.controller.handle(f.event, { action: "backup-encrypted" });
    assert.deepEqual({ checked, picked, error: answer.error }, { checked: true, picked: false,
      error: { sender: "UNTRUSTED_RECOVERY_SENDER", owner: "RECOVERY_OWNERSHIP_REQUIRED", tool: "BACKUP_UNAVAILABLE" }[loss] });
  });
}

test("restore preview carries a bounded omission from the worker",async()=>{
 const skipped={count:1,items:[{path:"workspaces/project/report.doc",reason:"unreadable"}],bots:{}};
 const f=fixture({encryptedAvailable:()=>true,chooseEncryptedBackup:async()=>({path:"/chosen.age",name:"Encrypted"}),
  chooseRecoveryIdentity:async()=>({readIdentity:async()=>""}),planSeparate:()=>({dataDirectory:"/new/data"}),
  run:async operation=>({ok:true,operation,sha256:"a".repeat(64),snapshotId:"snapshot",activationAvailable:false,skipped})});
 const state=await f.controller.handle(f.event,{action:"choose-encrypted-backup"});
 assert.deepEqual(state.selection.skipped,skipped);
});
