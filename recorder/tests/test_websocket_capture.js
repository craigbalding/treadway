'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketCapture } = require('../lib/websocket-capture.js');

const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function emitter() {
  const listeners = [];
  return { addListener(fn) { listeners.push(fn); }, emit(...args) { for (const fn of listeners) fn(...args); } };
}
class MemoryStore {
  constructor() { this.runs = new Map(); this.events = []; this.calls = []; this.serial = 0; }
  async start(run, startedAt) {
    this.calls.push(['start', run]);
    if (!this.runs.has(run)) this.runs.set(run, { run, enabled: true, startedAt, status: 'recording',
      eventCount: 0, messageCount: 0, connectionCount: 0, gaps: [], excludedTabs: [] });
    return structuredClone(this.runs.get(run));
  }
  async append(row) {
    if (this.appendHook) await this.appendHook(row);
    const meta = this.runs.get(row.run);
    this.events.push(structuredClone({ ...row, id: ++this.serial }));
    this.calls.push(['append', row.run]);
    meta.eventCount++;
    meta.messageCount += /^Network\.webSocketFrame(Sent|Received)$/.test(row.method) ? 1 : 0;
    meta.connectionCount += row.method === 'Network.webSocketCreated' ? 1 : 0;
  }
  async gap(run, gap) { this.calls.push(['gap', run]); this.runs.get(run).gaps.push(structuredClone(gap)); }
  async exclude(run, tabId) {
    this.calls.push(['exclude', run, tabId]);
    this.runs.get(run).excludedTabs = [...new Set([...this.runs.get(run).excludedTabs, tabId])];
  }
  async stop(run, stoppedAt) { this.calls.push(['stop', run]); Object.assign(this.runs.get(run), { status: 'stopped', stoppedAt }); }
  async summary(run) {
    const meta = this.runs.get(run);
    return meta ? structuredClone({ ...meta, gapCount: meta.gaps.length,
      complete: meta.status === 'stopped' && !meta.gaps.length }) : null;
  }
}
function fixture({ tabs = [{ id: 7, url: 'https://app.example.test/' }], store = new MemoryStore(), attach, command } = {}) {
  const calls = [], notices = [];
  const chrome = {
    tabs: { query: async () => structuredClone(tabs), onCreated: emitter(), onUpdated: emitter() },
    debugger: {
      onEvent: emitter(), onDetach: emitter(),
      async attach(source, version) { calls.push(['attach', structuredClone(source), version]); if (attach) await attach(source); },
      async detach(source) { calls.push(['detach', structuredClone(source)]); },
      async sendCommand(source, method, params) {
        calls.push(['command', structuredClone(source), method, params]);
        if (command) return command(source, method, params);
        return {};
      },
    },
  };
  const capture = new WebSocketCapture({ chrome, store, onGap: gap => notices.push(structuredClone(gap)) });
  const emit = (method, params, source = { tabId: 7 }) => chrome.debugger.onEvent.emit(source, method, params);
  async function idle() {
    await Promise.allSettled([...capture.attaching.values(), ...capture.controls]);
    await capture.queue;
    await turn();
  }
  return { chrome, capture, store, calls, notices, emit, idle };
}
const startedAt = '2026-09-21T14:00:00Z';
const frame = (requestId, payloadData, opcode = 1) => ({ requestId, timestamp: 5,
  response: { opcode, payloadData, mask: true, future: { keep: ['every', 'field'] } } });

test('only active recordings attach HTTP tabs and retain full unmodified protocol events', async () => {
  const f = fixture({ tabs: [{ id: 7, url: 'https://app.example.test/' }, { id: 8, url: 'http://identity.example.test/' },
    { id: 9, url: 'chrome://settings/' }, { id: 10, url: 'about:blank' }] });
  f.emit('Network.webSocketFrameSent', frame('before', 'not recorded'));
  await f.capture.start('owned-run', startedAt, 'step-one');
  assert.deepEqual(f.calls.filter(call => call[0] === 'attach').map(call => call[1].tabId), [7, 8]);
  const created = { requestId: 'one', url: 'wss://app.example.test/socket?key=fixture-value',
    futureInitiator: { nested: ['unmodified'] } };
  const sent = frame('one', 'Émployee 👩🏽‍💻\u0000 {"password":"fixture-password","key":"fixture-key"}');
  const received = frame('two', Buffer.from([0, 255, 7]).toString('base64'), 2);
  f.emit('Network.webSocketCreated', created);
  f.emit('Network.webSocketFrameSent', sent);
  f.emit('Network.webSocketCreated', { requestId: 'two', url: 'ws://identity.example.test/socket' }, { tabId: 8 });
  f.emit('Network.webSocketFrameReceived', received, { tabId: 8 });
  f.emit('Network.webSocketFutureEvent', { requestId: 'one', entire: { structure: ['kept'] } });
  f.emit('Network.responseReceived', { requestId: 'http', body: 'not WebSocket data' });
  f.emit('Network.webSocketFrameSent', frame('unattached', 'not from our observed tab'), { tabId: 9 });
  await f.idle();
  assert.equal(f.store.events.length, 5);
  assert.deepEqual(f.store.events[0].params, created);
  assert.deepEqual(f.store.events[1].params, sent);
  assert.deepEqual(f.store.events[3].params, received);
  assert.equal(f.store.events[1].stepId, 'step-one');
  assert.ok(f.store.events.every(row => row.run === 'owned-run'));
  const summary = await f.capture.stop();
  assert.equal(summary.complete, true);
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.connectionCount, 2);
  f.emit('Network.webSocketFrameReceived', frame('one', 'after Stop'));
  await f.idle();
  assert.equal(f.store.events.length, 5);
  assert.deepEqual(f.calls.filter(call => call[0] === 'detach').map(call => call[1].tabId), [7, 8]);
});

test('messages on unknown pre-existing connections remain useful and disclose the metadata gap once', async () => {
  const f = fixture();
  await f.capture.start('owned-run', startedAt, 'read');
  const first = frame('already-open', 'Useful background message');
  const second = frame('already-open', 'AAH/AA==', 2);
  f.emit('Network.webSocketFrameReceived', first);
  f.emit('Network.webSocketFrameReceived', second);
  await f.idle();
  assert.deepEqual(f.store.events.map(row => row.params), [first, second]);
  assert.ok(f.store.events.every(row => !('url' in row.params)));
  assert.deepEqual(f.notices.map(gap => gap.reason), ['connection_metadata_unavailable']);
  const summary = await f.capture.stop();
  assert.equal(summary.complete, false);
  assert.equal(summary.messageCount, 2);
});

test('Stop drains queued durable appends before completion and rejects every later event', async () => {
  const f = fixture(), pending = deferred();
  await f.capture.start('owned-run', startedAt, 'read');
  f.store.appendHook = () => pending.promise;
  f.emit('Network.webSocketCreated', { requestId: 'one', url: 'wss://app.example.test/socket' });
  f.emit('Network.webSocketFrameReceived', frame('one', 'observed before Stop'));
  await turn();
  let stopped = false;
  const operation = f.capture.stop().then(value => { stopped = true; return value; });
  f.emit('Network.webSocketFrameReceived', frame('one', 'arrived after Stop'));
  await turn();
  assert.equal(stopped, false);
  assert.equal(f.store.calls.some(call => call[0] === 'stop'), false);
  pending.resolve();
  const summary = await operation;
  assert.equal(summary.complete, true);
  assert.deepEqual(f.store.events.map(row => row.method), ['Network.webSocketCreated', 'Network.webSocketFrameReceived']);
  assert.equal(f.store.events[1].params.response.payloadData, 'observed before Stop');
  assert.equal(f.store.calls.at(-1)[0], 'stop');
});

test('Cancel suppresses automatic reattachment and recovery honors its persisted exclusion', async () => {
  const f = fixture();
  await f.capture.start('owned-run', startedAt, 'read');
  f.chrome.debugger.onDetach.emit({ tabId: 7 }, 'canceled_by_user');
  await f.idle();
  f.chrome.tabs.onUpdated.emit(7, { status: 'complete' }, { id: 7, url: 'https://app.example.test/next' });
  await f.idle();
  assert.equal(f.calls.filter(call => call[0] === 'attach').length, 1);
  assert.deepEqual(f.store.runs.get('owned-run').excludedTabs, [7]);
  assert.deepEqual(f.notices.map(gap => gap.reason), ['debugger_detached']);
  const recovered = fixture({ store: f.store });
  await recovered.capture.start('owned-run', startedAt, 'read', { recovering: true });
  recovered.chrome.tabs.onUpdated.emit(7, { status: 'complete' }, { id: 7, url: 'https://app.example.test/next' });
  await recovered.idle();
  assert.equal(recovered.calls.filter(call => call[0] === 'attach').length, 0);
  assert.equal(recovered.calls.filter(call => call[0] === 'command').length, 0);
  await recovered.capture.stop();
  await f.capture.stop();
});

test('normal target closure is not reported as lost observation', async () => {
  const f = fixture();
  await f.capture.start('owned-run', startedAt, 'read');
  f.chrome.debugger.onDetach.emit({ tabId: 7 }, 'target_closed');
  await f.idle();
  assert.deepEqual(f.notices, []);
  assert.equal((await f.capture.stop()).complete, true);
});

test('storage failure storms produce one loud notice and retain the actual failed-write count', async () => {
  const f = fixture();
  await f.capture.start('owned-run', startedAt, 'read');
  f.store.appendHook = async () => { throw new Error('Owned fixture storage failed'); };
  f.emit('Network.webSocketCreated', { requestId: 'one', url: 'wss://app.example.test/socket' });
  for (let index = 0; index < 30; index++) f.emit('Network.webSocketFrameReceived', frame('one', 'message-' + index));
  await f.idle();
  const summary = await f.capture.stop();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].reason, 'websocket_storage_failed');
  assert.equal(summary.storageFailures[0].failedWrites, 31);
  assert.equal(summary.complete, false);
});

test('child Network observation starts without waiting behind a pending payload write', async () => {
  const f = fixture(), pending = deferred();
  await f.capture.start('owned-run', startedAt, 'read');
  f.store.appendHook = () => pending.promise;
  f.emit('Network.webSocketCreated', { requestId: 'one', url: 'wss://app.example.test/socket' });
  await turn();
  f.emit('Target.attachedToTarget', { sessionId: 'worker-session', targetInfo: { targetId: 'owned-worker', type: 'worker' } });
  await turn();
  assert.ok(f.calls.some(call => call[0] === 'command' && call[1].sessionId === 'worker-session' && call[2] === 'Network.enable'));
  assert.equal(f.store.events.length, 0, 'The fixture payload write should still be pending.');
  pending.resolve();
  await f.idle();
  await f.capture.stop();
});

test('new HTTP tabs disclose their attachment window and failed attachment keeps recording other tabs', async () => {
  const f = fixture({ attach: async source => { if (source.tabId === 8) throw new Error('Owned fixture attach failure'); } });
  await f.capture.start('owned-run', startedAt, 'read');
  f.chrome.tabs.onCreated.emit({ id: 8, url: 'https://other.example.test/' });
  f.chrome.tabs.onCreated.emit({ id: 9, url: 'https://new.example.test/' });
  await f.idle();
  f.emit('Network.webSocketCreated', { requestId: 'one', url: 'wss://app.example.test/socket' });
  await f.idle();
  assert.equal(f.capture.active, true);
  assert.equal(f.store.events.length, 1);
  assert.deepEqual(new Set(f.notices.map(gap => gap.reason)), new Set(['debugger_attach_failed', 'new_tab_attachment_window']));
  assert.equal((await f.capture.stop()).complete, false);
});

test('a pending HTTP navigation is attached after commit rather than excluding its about:blank target', async () => {
  const f = fixture();
  await f.capture.start('owned-run', startedAt, 'read');
  f.chrome.tabs.onCreated.emit({ id: 8, url: 'about:blank', pendingUrl: 'https://other.example.test/', status: 'loading' });
  await f.idle();
  assert.equal(f.calls.filter(call => call[0] === 'attach' && call[1].tabId === 8).length, 0);
  f.chrome.tabs.onUpdated.emit(8, { url: 'https://other.example.test/' },
    { id: 8, url: 'https://other.example.test/', status: 'loading' });
  await f.idle();
  assert.equal(f.calls.filter(call => call[0] === 'attach' && call[1].tabId === 8).length, 1);
  assert.equal(f.capture.targets.has(8), true);
  assert.equal(f.capture.excluded.has(8), false);
  assert.deepEqual(f.notices.map(gap => gap.reason), ['new_tab_attachment_window']);
  await f.capture.stop();
});

test('navigation updates received during a failed attachment reconcile once without overriding Cancel exclusions', async () => {
  const started = deferred(), release = deferred();
  let attempts = 0;
  const f = fixture({ attach: async source => {
    if (source.tabId !== 8 || ++attempts !== 1) return;
    started.resolve();
    await release.promise;
    throw new Error('Owned fixture target not ready during navigation');
  } });
  await f.capture.start('owned-run', startedAt, 'read');
  f.chrome.tabs.onCreated.emit({ id: 8, url: 'https://other.example.test/', status: 'loading' });
  await started.promise;
  f.chrome.tabs.onUpdated.emit(8, { status: 'complete' }, { id: 8, url: 'https://other.example.test/', status: 'complete' });
  release.resolve();
  await f.idle();
  assert.equal(attempts, 2);
  assert.equal(f.capture.targets.has(8), true);
  assert.equal(f.capture.excluded.has(8), false);
  assert.equal(f.notices.filter(gap => gap.reason === 'debugger_attach_failed').length, 1);
  await turn();
  assert.equal(attempts, 2, 'No timer or automatic loop retries an unchanged target.');
  f.chrome.debugger.onDetach.emit({ tabId: 8 }, 'canceled_by_user');
  await f.idle();
  f.chrome.tabs.onUpdated.emit(8, { status: 'complete' }, { id: 8, url: 'https://other.example.test/next', status: 'complete' });
  await f.idle();
  assert.equal(attempts, 2, 'An actual operator cancellation remains authoritative.');
  assert.ok(f.store.runs.get('owned-run').excludedTabs.includes(8));
  await f.capture.stop();
});
