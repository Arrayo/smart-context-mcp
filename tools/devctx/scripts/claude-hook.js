#!/usr/bin/env node
// Best effort; never returns a blocking status or requests permission changes.
const timer=setTimeout(()=>process.exit(0),4500);
timer.unref();
try {
  let text='';
  for await(const chunk of process.stdin) {
    text+=chunk;
    if(text.length>2000000) process.exit(0);
  }
  const input=JSON.parse(text);
  // 2.7 hooks pass --event; honor the client's event, not an arbitrary command.
  if(!input.hook_event_name) {
    const i=process.argv.indexOf('--event');
    if(i>=0) input.hook_event_name=process.argv[i+1];
  }
  process.env.DEVCTX_HOOK='1';
  const {repository}=await import('../src/core/repository.js');
  const {handleHook}=await import('../src/core/hooks.js');
  const context=handleHook(repository(input.cwd||undefined),input);
  if(context) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:input.hook_event_name,additionalContext:context}})+'\n');
} catch(error) {
  if(process.env.DEVCTX_DEBUG==='1') process.stderr.write('DevCtx non-blocking hook: '+error.message+'\n');
}
