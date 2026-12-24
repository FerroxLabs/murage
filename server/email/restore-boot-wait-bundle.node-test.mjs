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
 const source=readFileSync("dist-server/index.js","utf8"),sf=ts.createSourceFile("index.js",source,ts.ScriptTarget.Latest,true),bodies=new Map();
 // Module-level values as the bundle assigns them (esbuild's lazy module init: `NAME = <expr>;`).
 const assigned=new Map(),idents=node=>{const out=[];const visit=n=>{if(ts.isIdentifier(n)&&!(ts.isPropertyAccessExpression(n.parent)&&n.parent.name===n))out.push(n.text);ts.forEachChild(n,visit);};visit(node);return out;};
 const walk=n=>{if(ts.isFunctionDeclaration(n)&&n.name)bodies.set(n.name.text,n);if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(n.left)&&ts.isExpressionStatement(n.parent)&&!assigned.has(n.left.text))assigned.set(n.left.text,n.right);ts.forEachChild(n,walk);};walk(sf);
 assert.ok(bodies.has("publishBootWaitRow"));assert.ok(bodies.has("workerPublish"));
 const publish=vm.runInNewContext(`(${bodies.get("publishBootWaitRow").getText(sf)})`,{}),workerNode=bodies.get("workerPublish"),workerSource=workerNode.getText(sf);
 let spawn;const findNew=n=>{if(!spawn&&ts.isNewExpression(n))spawn=n;ts.forEachChild(n,findNew);};findNew(workerNode);
 const workerName=spawn.expression.getText(sf),context={[workerName]:Worker,publishBootWaitRow:publish};
 // The eval source the worker runs is concatenated from module strings (WORKER_OPEN_SQLITE since q1025-dbgate): give it the bundle's own values.
 const bind=name=>{if(name in context)return;const init=assigned.get(name);assert.ok(init,`the bundle assigns ${name}, which the worker source uses`);for(const dep of idents(init))bind(dep);context[name]=vm.runInNewContext(`(${init.getText(sf)})`,context);};
 for(const name of idents(spawn.arguments[0]))bind(name);
 const worker=vm.runInNewContext(`(${workerSource})`,context);
 const root=mkdtempSync(join(tmpdir(),"j4d3-bundle-")),file=join(root,"messages.db");
 try{const db=new DatabaseSync(file);db.exec("CREATE TABLE restore_job_marks(kind TEXT PRIMARY KEY,job_id TEXT NOT NULL);INSERT INTO restore_job_marks VALUES('prepared','bundle')");db.close();const h=worker({dbPath:file,jobId:"bundle",cause:"backup",elapsedMs:1000,outcome:"freed",at:1800000000000,bootId:"boot-A",upMs:1000});assert.equal(await h.result,"saved");await h.exited;const check=new DatabaseSync(file);try{assert.equal(check.prepare("SELECT job_id FROM restore_boot_wait").get().job_id,"bundle");}finally{check.close();}}finally{safeWipeSync(root);}
});
