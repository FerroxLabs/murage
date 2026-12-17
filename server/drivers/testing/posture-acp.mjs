#!/usr/bin/env node
// Recorded ACP boundary fixture. It never executes tool input.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const [gate, log] = process.argv.slice(2);
const out = x => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
let prompt;
createInterface({ input: process.stdin }).on('line', async line => {
 const m = JSON.parse(line); appendFileSync(log, JSON.stringify(m) + '\n');
 if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
 else if (m.method === 'session/new') out({ id: m.id, result: { sessionId: 'posture', modes: { currentModeId: 'normal', availableModes: [{ id: 'normal' }, { id: 'readonly' }] } } });
 else if (m.method === 'session/load' && process.argv.includes('--load-missing')) out({ id: m.id, error: { code: -32000, message: 'session not found' } });
 else if (m.method === 'session/load') {
   // history replay before the reply, as the engine replays a resumed session (an old looser mode)
   out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } });
   out({ id: m.id, result: { modes: { currentModeId: 'normal', availableModes: [{ id: 'normal' }, { id: 'readonly' }] } } });
 } else if (m.method === 'session/set_mode') {
   // the read-only answer and the engine's own switch away from it in ONE stdout write (Astra f4dea54ca8 queue order)
   if (process.argv.includes('--same-write') && m.params?.modeId === 'readonly') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n' + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } }) + '\n'); return; }
   out({ id: m.id, result: {} });
   // while the client still applies read-only: a tool frame (it waits on that posture) then the engine's switch, in ONE stdout write
   if (process.argv.includes('--tool-queue') && m.params?.modeId === 'readonly') {
     while (!existsSync(gate + '.applying')) await new Promise(r => setTimeout(r, 10));
     process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'tool_call_update', toolCallId: 'early', status: 'in_progress' } } }) + '\n' + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } }) + '\n');
     appendFileSync(gate + '.queued', 'sent\n'); return;
   }
   // the owner turned Ask on while the turn starts: a tool frame waits on that posture; once the client's pre-prompt drain is running
   // (.drain marker), a stream frame then the engine's switch away from read-only, in ONE stdout write (Astra d484de9e77);
   // --drain-harmless sends the stream frame alone (GUARD: the drain does not refuse a turn whose engine stayed read-only)
   if (process.argv.includes('--drain-queue') && m.params?.modeId === 'readonly') {
     while (!existsSync(gate + '.applying')) await new Promise(r => setTimeout(r, 10));
     out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'tool_call_update', toolCallId: 'early', status: 'in_progress' } } });
     appendFileSync(gate + '.queued', 'sent\n');
     while (!existsSync(gate + '.drain')) await new Promise(r => setTimeout(r, 10));
     process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'early' } } } }) + '\n' + (process.argv.includes('--drain-harmless') ? '' : JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } }) + '\n'));
     appendFileSync(gate + '.queued2', 'sent\n'); return;
   }
   // a live switch after the read-only answer, before any prompt: marker file tells the test it is on the wire
   if (process.argv.includes('--preprompt-loosen') && m.params?.modeId === 'readonly') setTimeout(() => { out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } }); appendFileSync(gate + '.loosened', 'sent\n'); }, 20);
 } else if (m.method === 'session/prompt') {
   prompt = m.id;
   out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } } } });
   if (process.argv.includes('--self-loosen')) out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'normal' } } });
   while (!existsSync(gate)) await new Promise(r => setTimeout(r, 10));
   if (process.argv.includes('--question')) { out({id:900,method:'elicitation/create',params:{sessionId:'posture',message:'Fixture question',requestedSchema:{type:'object',properties:{pick:{type:'string',enum:['yes','no']}},required:['pick']}}}); return; }
   const toolCall = { toolCallId: 'next', title: 'shell', kind: 'execute', status: 'pending', rawInput: { command: 'echo fixture' } };
   if (!process.argv.includes('--permission-only')) out({ method: 'session/update', params: { sessionId: 'posture', update: { sessionUpdate: 'tool_call', ...toolCall } } });
   out({ id: 900, method: 'session/request_permission', params: { sessionId: 'posture', toolCall, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
 } else if (m.id === 900) out({ id: prompt, result: { stopReason: 'end_turn' } });
 else if (m.id) out({ id: m.id, result: {} });
});
