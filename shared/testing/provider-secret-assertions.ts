import {expect} from 'vitest';
export const marker=/«redacted(?: \d+ chars| private key| provider credentials)?»|\[(?:removed|redacted(?:-[a-z]+)?|secret|email|link|number|phone)\]/g;
export function monotone(before:string,after:string,baseFormatting=false) {
  const pieces=(s:string)=>s.split(marker).map(p=>baseFormatting?p.replace(/\s/g,''):p);
  const visible=pieces(before);let part=0,offset=0;
  for(const fragment of pieces(after).filter(Boolean)) {
    while(part<visible.length) {const at=visible[part]!.indexOf(fragment,offset);if(at>=0){offset=at+fragment.length;break;}part++;offset=0;}
    expect(part,'new output reveals material outside the base visible pieces').toBeLessThan(visible.length);
  }
}

// MAIN :3393/:4461 (45a59076dd). Long chat and diagnostic text use per-character work.
const longText={'sink-exhaustion':'86caa5f3110ee72f'};
// MAIN :25572 (968781abec). Whole provider shapes hide more in these exact placements.
// The two permanent composites also hide the outer prefix in the five text and feedback callers.
const counted={
  'lane/3/0':'6ce09e16e393fadc','lane/3/1':'f9682b6e500f2b94','lane/3/2':'352ffb0f17fb743c',
  'lane/3/3':'d70d706b0d138774','lane/3/4':'6e7d398cfb5a731e','lane/3/5':'4c7546ebadaeaacd','lane/3/6':'713426596d81c6e3',
  'lane/4/0':'81fe15a5022af664','lane/4/1':'190ab235dd79e9b3','lane/4/2':'d15b013385b44b0e',
  'lane/4/3':'28955713e6696bea','lane/4/4':'1756bd238fd35d35','lane/4/5':'df113ab1e678c6d6','lane/4/6':'18640c0342556cae',
};
const text={...counted,'generated/12/1/permanent/0':'62a1cedebf1565ad','generated/12/16/permanent/0':'300de2a6591d263f'};
const feedback={
  'lane/3/0':'8fe8270d084db7cc','lane/3/1':'a2bd277c88a4568e','lane/3/2':'4b180766bc9de916',
  'lane/3/3':'dc7fca3462de8bae','lane/3/4':'76f57219cb562ba2','lane/3/5':'debaeb702b55d4c8','lane/3/6':'0a98d89228534d42',
  'lane/4/0':'8fe8270d084db7cc','lane/4/1':'a2bd277c88a4568e','lane/4/2':'4b180766bc9de916',
  'lane/4/3':'dc7fca3462de8bae','lane/4/4':'76f57219cb562ba2','lane/4/5':'debaeb702b55d4c8','lane/4/6':'0a98d89228534d42',
  'generated/12/1/permanent/0':'985a5be9a0cfbe0f','generated/12/16/permanent/0':'985a5be9a0cfbe0f',
};
const turn={
  'lane/3/0':'b9eb52f0a0e65aa1','lane/3/1':'ee5817161faf9333','lane/3/2':'c711e2472bada228',
  'lane/3/3':'397b18c79214b410','lane/3/4':'c1e73e8c38b5d8c8','lane/3/5':'aa3c828491dcceca','lane/3/6':'7f620c3cbda94887',
  'lane/4/0':'b9eb52f0a0e65aa1','lane/4/1':'ee5817161faf9333','lane/4/2':'c711e2472bada228',
  'lane/4/3':'397b18c79214b410','lane/4/4':'c1e73e8c38b5d8c8','lane/4/5':'aa3c828491dcceca','lane/4/6':'7f620c3cbda94887',
};
export const RULED:Record<string,Record<string,string>>={
  chat:{...text,...longText},sink:text,diagnostic:{...text,...longText},preview:feedback,relay:feedback,
  shared:turn,turn,'shared-default':{...counted,'lane/3/4':'b83036c4f5e300e4','lane/4/4':'82f4be13ceadc4a8'},
};

// MAIN :25572. Each new compatibility pass charges exactly one input traversal.
// 968781abec added URL and flag scans. d6651a6c16 added the secret label hint.
const urlOrFlag=new Set([
  'lane/0/4','lane/1/4','lane/2/4','lane/3/4','lane/4/4','lane/5/4','lane/6/4','lane/7/4','lane/8/4',
  'plain/temporary/query','plain/permanent/query','plain/notion-old/query','plain/notion-new/query','plain/perplexity/query',
  'plain/AWS_SESSION_TOKEN/query','plain/AWS_SECURITY_TOKEN/query','plain/SessionToken/query','plain/X-Amz-Security-Token/query',
  'pem-open','pem-closed',
]);
const secretLabel=new Set([
  'lane/2/1','lane/2/4','lane/2/5','lane/2/6','plain/notion-old/env','plain/notion-old/json','plain/notion-old/query',
]);
for(const outer of ['0/12','1/16','2/16','3/16','4/16','5/16','6/16','7/16','8/16','9/16','10/26',
  '11/16','12/16','13/36','14/26','15/39','16/78','17/8','18/8','19/4','20/4','21/4']){
  const [index,long]=outer.split('/');
  const separators=['18','19','20'].includes(index)?[0,1,2,3,4,5,6]:[4,5];
  for(const size of ['1',long]) for(const sep of separators) secretLabel.add(`generated/${index}/${size}/notion-old/${sep}`);
}

export function additionalWork(scanner:string,{id,text}:{id:string,text:string}){
  let extra=0;
  if(scanner==='turn'){
    if(urlOrFlag.has(id)) extra+=text.length;
    if(secretLabel.has(id)) extra+=text.length;
  }
  // 968781abec also adds a provider span and walks the trailing query when present.
  if(Object.hasOwn(turn,id)){
    extra+=scanner==='shared-default'?21:scanner==='turn'?14:12;
    if(id==='lane/3/4'||id==='lane/4/4') extra+=10;
  }
  return extra;
}
