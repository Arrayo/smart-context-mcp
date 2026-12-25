import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolveSafePath } from './fs.js';

const stripAnsi = text => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '');

// Recognize explicit test counts; a successful process with no provable
// executed tests is not a verified test run. Never infer counts from exit code.
export const parseTestCounts = (output) => {
  const text = stripAnsi(output);
  const number = re => { const matches = [...text.matchAll(re)]; return matches.length ? Number(matches.at(-1)[1]) : null; };
  const total = number(/^\s*# tests (\d+)\s*$/gm);
  if (total !== null) {
    const passed = number(/^\s*# pass (\d+)\s*$/gm), failed = number(/^\s*# fail (\d+)\s*$/gm);
    return { format: 'tap', total, passed, failed, executed: total===0?0:passed !== null && failed !== null ? passed + failed : null };
  }
  // Node's spec reporter (the default on newer Node versions) uses ℹ instead of TAP's #.
  const specTotal = number(/^\s*ℹ\s+tests (\d+)\s*$/gm);
  if (specTotal !== null) {
    const passed = number(/^\s*ℹ\s+pass (\d+)\s*$/gm), failed = number(/^\s*ℹ\s+fail (\d+)\s*$/gm);
    return { format: 'node-spec', total: specTotal, passed, failed, executed: specTotal===0?0:passed !== null && failed !== null ? passed + failed : null };
  }
  // Jest/Vitest summaries have totals or a single passed count.
  const js = [...text.matchAll(/^\s*Tests(?:\s*:\s*|[ \t]+)([^\r\n]+)$/gim)].at(-1)?.[1];
  if (js) {
    const get = name => Number(js.match(new RegExp('(\\d+)\\s+' + name,'i'))?.[1] ?? 0);
    const passed = get('passed'), failed = get('failed'), skipped = get('skipped') + get('todo');
    const parenthesized=js.match(/\((\d+)\)\s*$/);
    const total = get('total') || (parenthesized?Number(parenthesized[1]):passed + failed + skipped);
    if (total || /0 (?:total|passed|failed)/i.test(js)) return {format:'jest/vitest',total,passed,failed,executed:passed+failed};
  }
  const py = text.split('\n').reverse().find(line => /(?:\d+ (?:passed|failed|skipped|deselected|errors?)|no tests ran).+in [\d.]+s/i.test(line));
  if (py) {
    const get = name => Number(py.match(new RegExp('(\\d+)\\s+' + name,'i'))?.[1] ?? 0);
    const passed = get('passed'), failed = get('failed') + get('errors?'), skipped = get('skipped') + get('deselected');
    return {format:'pytest',total:passed+failed+skipped,passed,failed,executed:passed+failed};
  }
  const java = [...text.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/g)].at(-1);
  if (java) { const [,t,f,e,s] = java.map(Number); return {format:'surefire',total:t,passed:t-f-e-s,failed:f+e,executed:t-s}; }
  const gradle=[...text.matchAll(/(\d+) tests? completed(?:,\s*(\d+) failed)?(?:,\s*(\d+) skipped)?/gi)].at(-1);
  if(gradle){const total=Number(gradle[1]),failed=Number(gradle[2]??0),skipped=Number(gradle[3]??0);return {format:'gradle',total,passed:total-failed-skipped,failed,executed:total-skipped};}
  const dotnet = [...text.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/gi)].at(-1);
  if (dotnet) { const [,f,p,,t] = dotnet.map(Number); return {format:'dotnet',total:t,passed:p,failed:f,executed:p+f}; }
  const go = [...text.matchAll(/^--- (PASS|FAIL|SKIP):\s+\S+/gm)];
  if (go.length) {
    const passed=go.filter(m=>m[1]==='PASS').length, failed=go.filter(m=>m[1]==='FAIL').length;
    return {format:'go',total:go.length,passed,failed,executed:passed+failed};
  }
  if (/no tests (?:found|ran)|\[no test files\]/i.test(text)) return {format:'empty',total:0,passed:0,failed:0,executed:0};
  return {format:'unknown',total:null,passed:null,failed:null,executed:null};
};

export const summarizeTestRun = (exitCode, counts) => {
  if ((exitCode!=null&&exitCode!==0) || counts.failed > 0) return {status:'failed',passed:false,verificationStatus:'failed'};
  const {total,executed,passed,failed}=counts;
  if(executed===0&&!(passed>0)&&!(failed>0)) return {status:'no_tests',passed:false,verificationStatus:'incomplete'};
  // Partial or contradictory output cannot prove a successful test run.
  const consistent=Number.isSafeInteger(executed)&&executed>0&&Number.isSafeInteger(total)&&total>=executed&&
    Number.isSafeInteger(passed)&&passed>=0&&Number.isSafeInteger(failed)&&failed>=0&&executed===passed+failed;
  if (exitCode!==0||!consistent) return {status:'completed_unverified',passed:false,verificationStatus:'incomplete'};
  return {status:'passed',passed:true,verificationStatus:'passed'};
};

// Fingerprint HEAD + tracked changes + non-ignored untracked content. The
// ignored dependency tree, environment, services and external inputs are not
// covered. Bound CPU/IO, and return unavailable rather than a partial proof.
export const snapshotWorkingTree = (root) => {
  try {
    const git = args => execFileSync('git', args, {cwd:root,timeout:2500,maxBuffer:8*1024*1024,stdio:['ignore','pipe','ignore']});
    const head=git(['rev-parse','--verify','HEAD']).toString().trim();
    const gitRoot=fs.realpathSync(git(['rev-parse','--show-toplevel']).toString().trim());
    if (gitRoot !== fs.realpathSync(root)) return {status:'unavailable',reason:'Fingerprint requires the Git root'};
    const diff=git(['diff','--no-ext-diff','--no-textconv','--binary','HEAD','--']);
    const untracked=git(['ls-files','--others','--exclude-standard','-z']).toString().split('\0').filter(file=>file&&!file.startsWith('.devctx/')).sort();
    if (untracked.length>500) return {status:'unavailable',reason:'Too many untracked files'};
    const hash=createHash('sha256').update(head).update(diff);
    let bytes=diff.length;
    for (const file of untracked) {
      const absolute=resolveSafePath(file,root),stat=fs.lstatSync(absolute);
      if (!stat.isFile() || stat.size > 4*1024*1024 || (bytes+=stat.size)>16*1024*1024) return {status:'unavailable',reason:'Untracked content exceeds fingerprint coverage'};
      hash.update(JSON.stringify(file)).update(fs.readFileSync(absolute));
    }
    return {status:'captured',hash:hash.digest('hex'),head,scope:'git-working-tree',limitations:'Ignored files, environment and external services are not covered.'};
  } catch { return {status:'unavailable',reason:'Git snapshot unavailable or exceeds limits.'}; }
};

export const createTestVerification = ({before,after,counts,status,cwd,files}) => ({
  id:randomUUID(), status: status === 'passed' && before.hash && before.hash===after.hash ? 'verified_snapshot' :
    status === 'passed' ? 'passed_unpinned' : status, snapshot:after, counts,cwd,files:files??[],
  recordedAt:new Date().toISOString(),
});

export const verificationFreshness = (verification, root, snapshot) => {
  if (verification?.status !== 'verified_snapshot') return verification?.status ?? 'not_run';
  const current=snapshot ?? snapshotWorkingTree(root);
  return current.hash && current.hash===verification.snapshot?.hash ? 'verified_snapshot' : current.hash ? 'stale' : 'unavailable';
};

export const latestVerification = async (root) => {
  const { getStateDbPath, withStateDb }=await import('../storage/sqlite.js');
  if (!fs.existsSync(getStateDbPath())) return {status:'not_run'};
  try {
    const candidates = await withStateDb(db => db.prepare(`SELECT latest_json FROM project_test_evidence ORDER BY json_extract(latest_json, '$.recordedAt') DESC LIMIT 25`).all()
      .map(row=>JSON.parse(row.latest_json)).filter(row=>row.verification),{readOnly:true});
    const latest=candidates[0];
    return latest ? {id:latest.verification.id, status:verificationFreshness(latest.verification,root),
      recordedAt:latest.recordedAt,command:latest.command,counts:latest.verification.counts,cwd:latest.verification.cwd,files:latest.verification.files,
      limitations:'Last observed test run only; not a claim of full test, build or review coverage.'} : {status:'not_run'};
  } catch { return {status:'unavailable'}; }
};
