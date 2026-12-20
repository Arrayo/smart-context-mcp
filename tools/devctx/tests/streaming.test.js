import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgressReporter } from '../src/streaming.js';

test('request-scoped progress is numeric, monotonic, throttled and completes', async () => {
  const events = [];
  const reporter = createProgressReporter('index', {
    _meta: { progressToken: 'client-token' }, sendNotification: notification => events.push(notification),
  });
  for (let i=0;i<10;i++) reporter.report({ phase: 'indexing' });
  reporter.complete({});
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(x => x.params.progress), [1,2]);
  assert.ok(events.every(e => e.method === 'notifications/progress' && e.params.progressToken === 'client-token'));
  assert.match(events[1].params.message, /complete/);
});

test('missing subscription sends nothing and notification rejection is harmless', async () => {
  const noToken = createProgressReporter('no_token', { sendNotification: () => assert.fail('unsolicited progress') });
  noToken.report({phase:'test'}); noToken.complete(); noToken.error('test');
  const failing = createProgressReporter('error', { _meta:{progressToken:0}, sendNotification: async () => { throw new Error('closed'); } });
  assert.doesNotThrow(() => failing.error(new Error('failed')));
  await new Promise(resolve => setImmediate(resolve));
});
