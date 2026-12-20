import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildIndex } from '../src/index.js';
import { createProgressReporter } from '../src/streaming.js';

test('indexing reports progress and completion with the request token', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-streaming-index-'));
  try {
    for(let i=0;i<100;i++) fs.writeFileSync(path.join(root,`file${i}.js`),`export function test${i}() { return ${i}; }\n`);
    const events=[];
    const reporter=createProgressReporter('build_index',{_meta:{progressToken:42},sendNotification:e=>events.push(e.params)});
    const index=buildIndex(root,reporter);
    reporter.complete();
    assert.equal(Object.keys(index.files).length,100);
    assert.ok(events.length>=2);
    assert.match(events[0].message,/scanning/);
    assert.match(events.at(-1).message,/complete/);
    assert.ok(events.every(e=>e.progressToken===42 && Number.isFinite(e.progress)));
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
