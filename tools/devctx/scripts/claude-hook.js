#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { likelyActivity } from '../src/core/command-observation.js';

const noticeOnFailure=text=>{
  try{
    const input=typeof text==='string'?JSON.parse(text):text;
    const event=input?.hook_event_name;
    if(['PostToolUse','PostToolUseFailure'].includes(event)&&/^Bash$/i.test(input.tool_name||'')&&likelyActivity(input.tool_input?.command))
      process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:event,additionalContext:'DevCtx: hook could not finish observing this command. Test or Git result not verified; record explicitly if needed.'}})+'\n');
  }catch{ /* malformed input must never block */ }
};

// A timer in the worker cannot interrupt synchronous Git or SQLite calls.
// Bound the complete worker externally and always return a non-blocking status.
const worker=process.argv.includes('--devctx-worker');
if(!worker) {
  const deadline=Date.now()+4500;
  const timer=setTimeout(()=>process.exit(0),4500);
  timer.unref();
  try {
    let input='';
    for await(const chunk of process.stdin) {
      input+=chunk;
      if(input.length>2000000) process.exit(0);
    }
    const result=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--devctx-worker',...process.argv.slice(2)],{
      input,encoding:'utf8',timeout:Math.max(1,Math.min(4000,deadline-Date.now())),killSignal:'SIGKILL',maxBuffer:1024*1024,
      windowsHide:true,
    });
    if(result.status===0&&result.stdout)process.stdout.write(result.stdout);
    else if(result.status!==0||result.error)noticeOnFailure(input);
    if(process.env.DEVCTX_DEBUG==='1'&&(result.error||result.stderr))
      process.stderr.write('DevCtx non-blocking hook: '+(result.error?.message||result.stderr)+'\n');
  } catch(error) {
    if(process.env.DEVCTX_DEBUG==='1')process.stderr.write('DevCtx non-blocking hook: '+error.message+'\n');
  }
} else {
  let input;
  try {
    let text='';
    for await(const chunk of process.stdin) text+=chunk;
    input=JSON.parse(text);
    if(!input.hook_event_name) {
      const i=process.argv.indexOf('--event');
      if(i>=0) input.hook_event_name=process.argv[i+1];
    }
    process.env.DEVCTX_HOOK='1';
    const {dispatchHook}=await import('../src/core/dispatch.js');
    const context=dispatchHook(input);
    if(context) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:input.hook_event_name,additionalContext:context}})+'\n');
  } catch(error) {
    noticeOnFailure(input);
    if(process.env.DEVCTX_DEBUG==='1')process.stderr.write('DevCtx non-blocking hook: '+error.message+'\n');
  }
}
