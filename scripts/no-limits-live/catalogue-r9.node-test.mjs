// Harness owner: gnl-harness-r9. Registry/capability contract owner: MAIN.
// A single isolated catalogue fixture; never invokes main or the gate runner.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launchLive} from './run.mjs';
import {releaseEngines,selectFixtureModel} from './release-engines.mjs';
import {shippedEngineSpecs} from './engine-inventory.mjs';
import {removeTempDirSync} from '../../server/testing/cleanup.ts';
import {isFluxModel} from '../../server/flux-surface.ts';
import {EMPTY_CATALOG_RETRY_MS,ProviderRegistry} from '../../server/harness/registry.ts';
import {makeFakeDriver} from '../../server/testing/fake-driver.ts';
import {mergeLocalInject} from '../../server/drivers/local-inject.ts';
import {configureLocalServerStore,writeLocalServers} from '../../server/local-servers.ts';

test('Check again discovers a saved local model during a background catalogue refresh',{timeout:30000},async()=>{
 const root=mkdtempSync(join(tmpdir(),'gnl-catalogue-refresh-'));
 const driver=makeFakeDriver({kind:'qwenAgent'}).driver;
 let now=0;
 const registry=new ProviderRegistry([driver],()=>now);
 const backgroundStarted=Promise.withResolvers(),release=Promise.withResolvers();
 const apiBase='http://127.0.0.1:1/v1',id='srv_fixture0001',model='fixture-model';
 const empty={default:'',options:[]};
 try{
  configureLocalServerStore(root);
  writeLocalServers([{id,name:'Fixture',kind:'openai',apiBase,createdAt:1,updatedAt:1}]);
  await registry.load({qwen:{driver:driver.driverKind}});
  const instance=registry.get('qwen');
  instance.models=empty;
  instance.refreshModels=async ({manual})=>{
   if(!manual){backgroundStarted.resolve();await release.promise;}
   instance.models=await mergeLocalInject(empty,{},async url=>url===`${apiBase}/models`
    ? Response.json({data:[{id:model}]}) : new Response(null,{status:404}));
  };
  now=EMPTY_CATALOG_RETRY_MS;
  const background=registry.refreshModelCatalogs();
  await backgroundStarted.promise;
  const checkAgain=registry.describe({catalogs:'fresh'});
  release.resolve();
  await background;
  const [checked]=await checkAgain;
  assert.ok(checked.models.options.some(option=>option.id===`${id}::${model}`),'Check again must include the saved server model');
 }finally{release.resolve();await registry.disposeAll();configureLocalServerStore(null);removeTempDirSync(root);}
});

test('P3 every shipped engine selects an advertised native route on an isolated catalogue', {timeout:180000},async t=>{
 const out=mkdtempSync(join(tmpdir(),'gnl-catalogue-')),configs=releaseEngines();let fixture,succeeded=false;
 try{
  const specs=shippedEngineSpecs().map(spec=>({...spec,...configs[spec.id],path:configs[spec.id].cli,
   requestedModel:['qwen','hermes'].includes(spec.id)?'srv_fixture0001::fake-model':configs[spec.id].model}));
  const bootStarted=performance.now();
  fixture=await launchLive(out,specs);
  const listingStarted=performance.now();
  t.diagnostic(`Fixture boot: ${Math.round(listingStarted-bootStarted)} ms`);
  // The app gives a local model server 1.2 s to answer. While 28 engines start, one Check again can miss it; the next one must list it.
  const local=specs.filter(s=>s.requestedModel?.startsWith('srv_fixture0001::'));assert.equal(local.length,2);
  let instances,asked=0;
  do{
   if(asked)await new Promise(resolve=>setTimeout(resolve,500));
   ({instances}=await fixture.client.api('GET','/api/instances?fresh=1'));asked++;
   t.diagnostic(`Explicit catalogue refresh ${asked}: ${Math.round(performance.now()-listingStarted)} ms`);
  }while(performance.now()-listingStarted<60000&&!local.every(s=>instances.find(i=>i.instanceId===s.id)?.models?.options?.some(o=>(o.id??o)===s.requestedModel)));
  assert.equal(specs.length,28);
  const failures=[];
  for(const spec of specs){try{
   const instance=instances.find(i=>i.instanceId===spec.id);
   assert.equal(instance?.snapshot?.state,'available',`${spec.id}: ${instance?.snapshot?.reason}`);
   const model=selectFixtureModel(spec,instance);
   assert.equal(isFluxModel(model),false,spec.id);
   assert.ok(instance.models.options.some(o=>(typeof o==='string'?o:o.id)===model),spec.id);
   assert.equal(typeof instance.capabilities.agentsMcp,'boolean',spec.id);
  }catch(error){failures.push(`${spec.id}: ${error.message}`);}}
  assert.deepEqual(failures,[]);
  for(const id of ['openclaw','pi','box-agent'])assert.equal(instances.find(i=>i.instanceId===id).capabilities.agentsMcp,false,id);
  const spec=specs.find(s=>s.id==='codex'),instance=instances.find(i=>i.instanceId==='codex');
  const bot=await fixture.client.bot('Persisted settings fixture',{...spec,model:selectFixtureModel(spec,instance)},fixture.work,'unlimited');
  const current=(await fixture.client.api('GET',`/api/bots/${bot.id}`)).bot;
  const task=current.tasks.find(t=>t.threadId===bot.threadId);
  assert.equal(task.autoApprove,true);assert.equal(task.fullAccess,true);assert.equal(task.noLimits,true);
  const saved=JSON.parse(readFileSync(join(fixture.data,'bots.json'),'utf8')).find(b=>b.id===bot.id);
  assert.equal(saved.permissionExplicit,true);
  assert.equal(saved.tasks.find(t=>t.threadId===bot.threadId).noLimits,true);
  succeeded=true;
 }finally{await fixture?.client.disconnect();await fixture?.close();if(succeeded)removeTempDirSync(out);else console.error(`Catalogue failure log: ${join(out,'server.log')}`);}
});
