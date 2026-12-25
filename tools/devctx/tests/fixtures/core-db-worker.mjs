import { openStore } from '../../src/core/database.js';

// Keep independent processes alive across fresh database rounds. This makes
// simultaneous first-open contention reproducible without relying on MCP timing.
process.on('message', ({repo,worker,hook=false})=>{
  const started=performance.now();
  if(hook)process.env.DEVCTX_HOOK='1';
  try {
    openStore(repo,'project',db=>db.prepare('INSERT INTO meta VALUES (?,?)').run('worker-'+worker,'written'));
    process.send({ok:true,elapsedMs:performance.now()-started});
  } catch(error) {
    process.send({ok:false,error:error.message,errcode:error.errcode,elapsedMs:performance.now()-started});
  } finally {delete process.env.DEVCTX_HOOK;}
});
process.send({ready:true});
