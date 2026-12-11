'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createNetworkActivity } = require('../src/treadway/browser/network-activity.js');
const { waitForNetworkIdle } = require('../src/treadway/browser/cdp.js');

test('network quiet requires both completed requests and a quiet interval', () => {
  let time = 0;
  const activity = createNetworkActivity({ now: () => time });
  time = 500; assert.equal(activity.snapshot().idle, true);
  activity.request('a'); time = 3000;
  assert.equal(activity.snapshot().idle, false);
  activity.request('a'); assert.equal(activity.snapshot().pending, 1, 'redirect legs share one request');
  activity.complete('a'); time += 499; assert.equal(activity.snapshot().idle, false);
  time++; assert.equal(activity.snapshot().idle, true);
  activity.request('later'); assert.equal(activity.snapshot().idle, false, 'later work revokes quiet immediately');
  activity.complete('later'); time += 500;
  assert.equal(activity.snapshot().idle, true);
  activity.touch(); assert.equal(activity.snapshot().idle, false, 'route changes restart observation');
});

test('CDP idle gate reuses shared state, retains deadline limits and removes listeners', async () => {
  const cdp = new EventEmitter();
  const pending = waitForNetworkIdle(cdp, 500, 20);
  cdp.emit('Network.requestWillBeSent', { requestId: 'one' });
  cdp.emit('Network.requestWillBeSent', { requestId: 'two' });
  cdp.emit('Network.loadingFinished', { requestId: 'one' });
  setTimeout(() => cdp.emit('Network.loadingFailed', { requestId: 'two' }), 20);
  const result = await pending;
  assert.deepEqual(result, { idle: true, pending: 0, coverage: 'requests_since_attachment' });
  assert.deepEqual(cdp.eventNames(), []);
  const deadline = waitForNetworkIdle(cdp, 20, 10);
  cdp.emit('Network.requestWillBeSent', { requestId: 'still-loading' });
  assert.deepEqual(await deadline, { idle: false, pending: 1, coverage: 'requests_since_attachment' });
  assert.deepEqual(cdp.eventNames(), []);
});
