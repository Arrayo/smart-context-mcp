import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgressReporter } from '../src/streaming.js';

test('two overlapping requests never share progress tokens or counters', () => {
  const events=[];
  const request = token => createProgressReporter('search', { _meta:{progressToken:token}, sendNotification: e=>events.push(e.params) });
  const a=request('a'), b=request('b');
  a.report({phase:'search'}); b.report({phase:'search'}); b.complete(); a.complete();
  assert.deepEqual(events.map(e=>[e.progressToken,e.progress]), [['a',1],['b',1],['b',2],['a',2]]);
});
