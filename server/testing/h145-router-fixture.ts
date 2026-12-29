// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 booted-server fixture shared by planpick3-h145-api.test.ts and planpick3-h145-invariants.test.ts. Owner: the desktop plan-pick
// lane (cl-planpick4); the 402 premium_locked answer it imitates: the Flux router.
// Flux lists only Auto and Fast (the free list; for a paid key, a stale one). A free plan's chat call for anything else answers the
// router's own 402 premium_locked (forge_hook); a paid plan's answers.
// Each recorded call names the reflect pass it was made in (pass: the asked bot id), or none: another bot's background learning call
// lands on the same router at any time and is not that pass's call. A reflect request with background:true sends one such call while
// its pass runs.
export const ROUTER_FIXTURE = `
  const h145Fs = await import('node:fs'), h145Path = await import('node:path');
  const h145Data = process.env.MURAGE_DATA_DIR, h145File = h145Path.join(h145Data, 'config.json'), h145Cfg = JSON.parse(h145Fs.readFileSync(h145File, 'utf8'));
  h145Cfg.instances = {...h145Cfg.instances, openaiCompat:{driver:'openai-compat'}};
  const h145Key = ['sk','flux','h145','fixture'].join('-');
  h145Cfg.flux = {...h145Cfg.flux, apiKey:h145Key};
  h145Cfg.modelProviders = {bank: JSON.stringify([{id:'h145-flux', preset:'flux', label:'Flux', enabled:true, key:h145Key, revision:'r1'}])};
  h145Fs.writeFileSync(h145File, JSON.stringify(h145Cfg));
  const h145Model = id => ({id, name:id, architecture:{input_modalities:['text'], output_modalities:['text']}, supported_parameters:['tools']});
  const h145Frame = value => 'data: ' + JSON.stringify(value) + String.fromCharCode(10, 10);
  const h145Fetch = globalThis.fetch, h145Pass = new (await import('node:async_hooks')).AsyncLocalStorage();
  globalThis.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/^https:[/][/]([a-z]+[.])?fluxrouter[.]ai[/]/.test(raw)) return h145Fetch(input, init);
    if (raw.includes('/models')) return new Response(JSON.stringify({data:[h145Model('flux-auto'), h145Model('flux-fast')]}), {status:200, headers:{'content-type':'application/json'}});
    if (raw.includes('/chat/completions')) {
      const {model, stream} = JSON.parse(String(init?.body ?? '{}'));
      h145Fs.appendFileSync(h145Path.join(h145Data, 'h145-router-calls.jsonl'), JSON.stringify({model, stream, pass:h145Pass.getStore()}) + String.fromCharCode(10));
      const planFile = h145Path.join(h145Data, 'h145-plan.txt');
      // Once a model has ended (h145-ended.txt names it) the router answers 410 model_retired, in the header only, and names what to use.
      const endedFile = h145Path.join(h145Data, 'h145-ended.txt');
      if (h145Fs.existsSync(endedFile) && h145Fs.readFileSync(endedFile, 'utf8') === model) return new Response(JSON.stringify({error:{message:model + ' has been retired. Use flux-pinned-kimi-k3-1 instead.'}}), {status:410, headers:{'content-type':'application/json', 'X-Flux-Error':'model_retired'}});
      // h145-tool-first.txt: a turn starts with one tool call, so what follows comes after a step has run.
      if (h145Fs.existsSync(h145Path.join(h145Data, 'h145-tool-first.txt')) && !JSON.parse(String(init?.body ?? '{}')).messages.some(m => m.role === 'tool')) return new Response(h145Frame({choices:[{delta:{tool_calls:[{index:0, id:'h145-call-1', type:'function', function:{name:'agents_list_bots', arguments:'{}'}}]}, finish_reason:'tool_calls'}]}) + 'data: [DONE]' + String.fromCharCode(10, 10), {status:200, headers:{'content-type':'text/event-stream'}});
      // h145-key-answer.txt: what the router answers for the key itself (an expired or blocked one), as {status, headers, body}.
      const keyFile = h145Path.join(h145Data, 'h145-key-answer.txt'), keyAnswer = h145Fs.existsSync(keyFile) && h145Fs.readFileSync(keyFile, 'utf8');
      if (keyAnswer) { const {status, headers, body} = JSON.parse(keyAnswer); return new Response(JSON.stringify(body), {status, headers:{'content-type':'application/json', ...headers}}); }
      const paid = h145Fs.existsSync(planFile) && h145Fs.readFileSync(planFile, 'utf8') === 'paid';
      if (!paid && !['flux-auto', 'flux-fast'].includes(model)) return new Response(JSON.stringify({detail:{error:'premium_locked', requested_model:model, reason:'Premium models require an active paid plan with a cleared payment.', skip_with:'/home/billing'}}), {status:402, headers:{'content-type':'application/json'}});
      if (stream === false) return Response.json({choices:[{message:{content:JSON.stringify({proposals:[], stance:[], episode:null})}, finish_reason:'stop'}], usage:{prompt_tokens:11, completion_tokens:7}});
      return new Response(h145Frame({choices:[{delta:{content:'fixture reply ' + model}, finish_reason:'stop'}]}) + 'data: [DONE]' + String.fromCharCode(10, 10), {status:200, headers:{'content-type':'text/event-stream'}});
    }
    return new Response('{}', {status:404, headers:{'content-type':'application/json'}});
  };

  const {pathToFileURL} = await import('node:url');
  const h145Import = file => import(pathToFileURL(h145Path.join(process.cwd(), 'server', file)).href);
  const {MemoryWorkerController} = await h145Import('memory/worker-controller.ts');
  const h145Start = MemoryWorkerController.prototype.start;
  let h145Continuity;
  MemoryWorkerController.prototype.start = function () {
    h145Continuity ??= this.options.onContinuity;
    this.options.onContinuity = undefined;
    return h145Start.call(this);
  };
  process.on('message', async request => {
    if (request?.kind !== 'h145-reflect') return;
    try {
      const {database} = await h145Import('database.ts');
      const {captureStoredMessage} = await h145Import('memory/testing/captured-message.ts');
      const {setMemoryMode} = await h145Import('memory/repository.ts');
      const {mutateReflect, readReflectState} = await h145Import('memory/pip-reflect.ts');
      const {botId, threadId, seed, background} = request;
      const db = database();
      if (seed) {
        setMemoryMode('active');
        const now = Date.now();
        mutateReflect(botId, s => { delete s.threads[threadId]; });
        for (let i = 1; i <= 3; i++) {
          const at = now - (20 - i) * 60000;
          captureStoredMessage(db, threadId, {id:'h145-owner-' + threadId + '-' + i, at, role:'user', kind:'text', text:'Plan ' + i, origin:'desktop'});
          captureStoredMessage(db, threadId, {id:'h145-bot-' + threadId + '-' + i, at:at + 1000, role:'bot', kind:'text', text:'Noted.', turnTerminal:true, from:{botId}});
        }
        db.exec("UPDATE memory_jobs SET status='complete',cursor=100");
      }
      const pass = h145Pass.run(botId, () => h145Continuity(new AbortController().signal));
      const learning = background ? globalThis.fetch('https://fluxrouter.ai/v1/chat/completions', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({model:'flux-standard', stream:false, messages:[{role:'user', content:'h145 background learning'}]})}) : undefined;
      const [outcome] = await Promise.all([pass, learning]);
      const {lastFingerprint, refusals, support} = readReflectState(db, botId);
      process.send({outcome, lastFingerprint, refusal:refusals[0], support:support[lastFingerprint]});
    } catch (error) { process.send({error:String(error?.stack ?? error)}); }
  });
`;
