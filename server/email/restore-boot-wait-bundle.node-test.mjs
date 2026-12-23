import assert from "node:assert/strict";
import {mkdtempSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {Worker} from "node:worker_threads";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import { safeWipeSync } from "../testing/safe-wipe.mjs";
test("D5 actual Cloud bundle worker publishes the row",async()=>{
 const source=readFileSync("dist-server/index.js","utf8"),sf=ts.createSourceFile("index.js",source,ts.ScriptTarget.Latest,true),bodies=new Map(),constants=new Map();
 const walk=n=>{if(ts.isFunctionDeclaration(n)&&n.name)bodies.set(n.name.text,n.getText(sf));if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(n.left))constants.set(n.left.text,n.right.getText(sf));if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.initializer)constants.set(n.name.text,n.initializer.getText(sf));ts.forEachChild(n,walk);};walk(sf);
 assert.equal(typeof bodies.get("publishBootWaitRow"),"string");assert.equal(typeof bodies.get("workerPublish"),"string");
 // The worker text opens SQLite through the bundle's own opener text (sqlite-open.ts), so take both constants from the bundle too.
 for(const name of ["OPEN_BUSY_MS","WORKER_OPEN_SQLITE"])assert.equal(typeof constants.get(name),"string",`${name} is in the bundle`);
 const opener=vm.runInNewContext(`const OPEN_BUSY_MS=${constants.get("OPEN_BUSY_MS")};(${constants.get("WORKER_OPEN_SQLITE")})`,{});
 const publish=vm.runInNewContext(`(${bodies.get("publishBootWaitRow")})`,{}),workerSource=bodies.get("workerPublish"),workerName=/new ([A-Za-z_$][\w$]*)\(/.exec(workerSource)[1],worker=vm.runInNewContext(`(${workerSource})`,{[workerName]:Worker,WORKER_OPEN_SQLITE:opener,publishBootWaitRow:publish});
 const root=mkdtempSync(join(tmpdir(),"j4d3-bundle-")),file=join(root,"messages.db");
 try{const db=new DatabaseSync(file);db.exec("CREATE TABLE restore_job_marks(kind TEXT PRIMARY KEY,job_id TEXT NOT NULL);INSERT INTO restore_job_marks VALUES('prepared','bundle')");db.close();const h=worker({dbPath:file,jobId:"bundle",cause:"backup",elapsedMs:1000,outcome:"freed",at:1800000000000,bootId:"boot-A",upMs:1000});assert.equal(await h.result,"saved");await h.exited;const check=new DatabaseSync(file);try{assert.equal(check.prepare("SELECT job_id FROM restore_boot_wait").get().job_id,"bundle");}finally{check.close();}}finally{safeWipeSync(root);}
});
