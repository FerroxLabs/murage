// G-WINBOX packaged workflow: drives the installed app on the disposable Windows runner (winbox-gate.ps1, --run).
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {createServer} from 'node:http';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {_electron} from '@playwright/test';
import {seedTermsAccepted} from '../control-murage.ts';
import {handleToolCall} from '../mcp-server.ts';
import {createNativeLauncher, fixtureEngineEntry} from './native-launcher.mjs';
import {driveWorkflow, waitUntil} from './winbox-driver.mjs';

async function runPackaged(options) {
  assert.equal(process.platform,'win32','Windows runner only');
  const here=dirname(fileURLToPath(import.meta.url)), repo=resolve(here,'../..');
  const {fixture,executable,node}=options, data=join(fixture,'data'), evidence=join(fixture,'evidence');
  mkdirSync(data,{recursive:true});mkdirSync(evidence,{recursive:true});seedTermsAccepted(data);
  const json=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2));
  const echoLog=join(evidence,'echo-protocol.jsonl'),modeFile=join(fixture,'echo-mode'),shellProof=join(evidence,'shell-proof.json');
  writeFileSync(modeFile,'echo');
  const engine=join(fixture,'fake-engine-entry.mjs');
  writeFileSync(engine,fixtureEngineEntry(pathToFileURL(join(repo,'server/testing/fake-codex-app-server.ts')).href,join(evidence,'mounts.jsonl')));
  const cli=`"${node}" --experimental-strip-types "${engine}"`;
  const shell=join(fixture,'gate-echo.cmd');
  writeFileSync(shell,`@echo off\r\n"${node}" "${join(here,'winbox-shell-mcp.mjs')}" "${echoLog}" "${modeFile}" "${shellProof}"\r\n`);
  json(join(data,'config.json'),{engineDiscovery:'explicit',instances:{
    chat:{driver:'codex',config:{cli,fullAuto:true},environment:{FAKE_CODEX_MODE:'happy',FAKE_CODEX_UNIQUE_THREADS:'1'}},
    shell:{driver:'codex',config:{cli,fullAuto:true},environment:{FAKE_CODEX_MODE:'happy',FAKE_CODEX_UNIQUE_THREADS:'1',FAKE_CUSTOM_TOOL_SERVER:'gatefallback',WINSCEN_ENGINE_KIND:'shell'}}
  },mcpServers:{gatefallback:{command:'gate-echo',args:[],enabled:true,env:{WINSCEN_ECHO:'override-confirmed'}}}});
  const env={};
  // Explicit allowlist: no credentials, real engine discovery, or user's app profile.
  for(const key of ['SystemRoot','WINDIR','COMSPEC','PATHEXT','COMPUTERNAME','USERNAME','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','MURAGE_DATA_DIR','MURAGE_USER_DATA','MURAGE_GATE_RUN_PREFIX','MURAGE_GATE_JOB_NAME','MURAGE_GATE_TASK_HELPER','MURAGE_GATE_NATIVE_BROKER']) if(process.env[key])env[key]=process.env[key];
  Object.assign(env,{PATH:`${fixture};${dirname(node)}`,MURAGE_ANNOUNCEMENTS_URL:'off',MURAGE_PUSH_RELAY_URL:'off'});
  const launcher=createNativeLauncher();let app,page,phaseRows=[];
  const updateConfig=join(dirname(executable),'resources','app-update.yml'), originalFeed=readFileSync(updateConfig);
  let browserRequests=0;
  const web=createServer((req,res)=>{if(req.url!=='/'){res.writeHead(404);res.end();return;}browserRequests++;res.setHeader('content-type','text/html');res.end('<!doctype html><title>G-WINBOX</title><h1>Local browser proof</h1>');});
  await new Promise((ok,no)=>{web.once('error',no);web.listen(0,'127.0.0.1',ok);});
  const url=`http://127.0.0.1:${web.address().port}/`;
  writeFileSync(updateConfig,`provider: generic\nurl: ${url}\nchannel: latest\nupdaterCacheDirName: winbox-fixture-updater\n`);
  const stop=async()=>{if(app){await app.close();app=null;}};
  try {
    app=await _electron.launch({executablePath:executable,args:[],env,timeout:120000});
    assert.equal(await app.evaluate(({app})=>app.isPackaged),true);assert.equal(await app.evaluate(({app})=>app.getVersion()),'1.0.19');
    page=await waitUntil(()=>app.windows().find(p=>p.url().startsWith('http://127.0.0.1:')),'packaged main window');
    const api=async(method,path,body)=>{
      const result=await page.evaluate(async({method,path,body})=>{
        const r=await fetch(path,{method,headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,body:await r.json()};
      },{method,path,body});assert(result.status>=200&&result.status<300,`${method} ${path}: ${JSON.stringify(result)}`);return result.body;
    };
    const call=(name,args)=>handleToolCall(name,args,(path,o={})=>api(o.method??'GET',path,o.body?JSON.parse(o.body):undefined));
    const bot=async(instance)=>{
      const {bot}=await api('POST','/api/bots',{name:`G-WINBOX ${instance}`,modelSelection:{instanceId:instance,model:'gpt-fake-default'}});
      await api('PATCH',`/api/bots/${bot.id}`,{computer:'off',browser:false,composio:false,autoApprove:true});return bot;
    };
    const turn=async(b,text)=>{
      await call('send_bot_message',{bot_id:b.id,text});
      const settled=await call('wait_for_conversation',{target_type:'bot',target_id:b.id,timeout_seconds:120});assert.equal(settled.status,'settled');
      const transcript=await call('get_bot_messages',{bot_id:b.id,limit:30});
      assert.match(JSON.stringify(transcript), b.modelSelection?.instanceId==='shell'?/gate echo override-confirmed/:/fake|gate echo/i);
      if(text.includes('__custom_tool__')) {const proof=JSON.parse(readFileSync(shellProof,'utf8'));assert.equal(proof.status,0);assert.match(proof.stdout,/winbox-shell-proof/);assert.equal(proof.hookInstalled,true);}
      return {action:text,settled,transcript};
    };
    const ps=join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    await driveWorkflow({api,turn,bot,record:async row=>{phaseRows.push(row);json(join(fixture,'phases.json'),phaseRows);},
      browser:async()=>{
        const b=await bot('chat');await api('PATCH',`/api/bots/${b.id}`,{browser:true});const path=`/api/bots/${b.id}/browser`;
        await api('POST',path,{action:'restart'});await api('POST',path,{action:'take'});
        const state=await waitUntil(async()=>{const s=await api('GET',path);if(s.problem)throw new Error(s.problem);return s.connected&&s;},'packaged browser connected');
        const beforeRequests=browserRequests;
        const navigation=await api('POST',path,{action:'navigate',generation:state.generation,url});assert.equal(navigation.url,url);
        await waitUntil(()=>browserRequests>beforeRequests,'browser fetched local page');
        const frame=await waitUntil(async()=>{const s=await api('GET',path);const f=await api('GET',`${path}/frame?generation=${s.generation}`);return f?.data&&f;},'browser frame');
        const bytes=Buffer.from(frame.data.replace(/^data:image\/[^;]+;base64,/,''),'base64');assert(bytes.length>100);assert(frame.width>0&&frame.height>0);
        writeFileSync(join(evidence,'browser-frame.jpg'),bytes);await api('DELETE',`/api/bots/${b.id}`);return {navigation,width:frame.width,height:frame.height};
      },
      sentinel:async()=>{
        const script=join(here,'sentinel-scenario.ps1');
        await launcher.run(ps,['-NoProfile','-File',script,'-Mode','Open','-Fixture',fixture,'-Executable',executable]);
        await stop();
        await launcher.run(ps,['-NoProfile','-File',script,'-Mode','Closed','-Fixture',fixture,'-Executable',executable],300000);
        const proof=JSON.parse(readFileSync(join(evidence,'sentinel-closed.json'),'utf8').replace(/^\uFEFF/,''));assert(proof.recurringRuns>=2);assert.equal(proof.lastTaskResult,0);return proof;
      }
    });
  } finally {try{await stop();}finally{try{await launcher.close();}finally{writeFileSync(updateConfig,originalFeed);await new Promise(ok=>web.close(ok));}}}
}

async function main() {
  const [mode,file]=process.argv.slice(2);const input=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  assert.equal(mode,'--run');
  try {await runPackaged(input);} catch(e) {writeFileSync(join(input.fixture,'driver-error.json'),JSON.stringify({error:e.message,stack:e.stack},null,2));throw e;}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(e=>{console.error(e.stack);process.exitCode=1;});
