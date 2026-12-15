'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { serialize } = require('../lib/websocket-har.js');

const receivedAt = '2026-09-21T14:00:00.000Z';
function event(method, params, extra = {}) {
  return { id: 'event-' + (++event.serial), run: 'owned-run', tabId: 7,
    sessionId: '', method: 'Network.' + method, params: { requestId: 'connection', ...params },
    receivedAt, ...extra };
}
event.serial = 0;
function connection(extra = {}) {
  return [
    event('webSocketCreated', { url: 'wss://app.example.test/socket?label=owned%20value',
      initiator: { type: 'script', stack: { callFrames: [{ functionName: 'openOwnedSocket' }] } } }, extra),
    event('webSocketWillSendHandshakeRequest', { timestamp: 20, wallTime: 1790000000,
      request: { headers: { Upgrade: 'websocket', Cookie: 'session=owned-fixture', Authorization: 'Bearer fixture-value' } } }, extra),
    event('webSocketHandshakeResponseReceived', { timestamp: 20.25,
      response: { status: 101, statusText: 'Switching Protocols', headers: { Upgrade: 'websocket', 'Set-Cookie': 'owned=retained' },
        requestHeadersText: 'GET /socket?label=owned%20value HTTP/1.1\r\n', headersText: 'HTTP/1.1 101 Switching Protocols\r\n' } }, extra),
  ];
}

test('Chrome HAR retains exact text/base64 messages, all opcodes and raw protocol properties', () => {
  const rows = connection();
  const payloads = [
    { opcode: 1, payloadData: 'Émployee 👩🏽‍💻\u0000\n{"password":"fixture-password","key":"fixture-api-key"}' },
    { opcode: 2, payloadData: Buffer.from([0, 255, 7, 128]).toString('base64') },
    ...[0, 8, 9, 10].map(opcode => ({ opcode, payloadData: Buffer.from([opcode, 0, 255]).toString('base64') })),
  ];
  for (const [index, response] of payloads.entries()) {
    rows.push(event(index % 2 ? 'webSocketFrameReceived' : 'webSocketFrameSent',
      { timestamp: 20.5 + index, response: { ...response, mask: index % 2 === 0, futureProtocolField: { preserved: true } } }));
  }
  rows.push(event('webSocketFrameError', { timestamp: 27, errorMessage: 'Owned fixture error' }));
  rows.push(event('webSocketClosed', { timestamp: 28, futureCloseField: 'retained' }));
  const before = structuredClone(rows);
  const har = serialize(rows, { run: 'owned-run', startedAt: receivedAt, stoppedAt: receivedAt, version: '0.2.0' });
  const entry = har.log.entries[0];
  assert.equal(har.log.entries.length, 1);
  assert.equal(entry._resourceType, 'websocket');
  assert.deepEqual(entry._webSocketMessages.map(message => message.data), payloads.map(frame => frame.payloadData));
  assert.deepEqual(entry._webSocketMessages.map(message => message.opcode), [1, 2, 0, 8, 9, 10]);
  assert.deepEqual(entry._webSocketMessages.map(message => message.type), ['send', 'receive', 'send', 'receive', 'send', 'receive']);
  assert.equal(entry._webSocketMessages[0].time, 1790000000.5);
  assert.equal(entry.startedDateTime, new Date(1790000000000).toISOString());
  assert.equal(entry.time, 250);
  assert.equal(entry.request.method, 'GET');
  assert.equal(entry.request.httpVersion, 'HTTP/1.1');
  assert.equal(entry.response.httpVersion, 'HTTP/1.1');
  assert.equal(entry.response.status, 101);
  assert.deepEqual(entry.request.headers.find(item => item.name === 'Authorization'), { name: 'Authorization', value: 'Bearer fixture-value' });
  assert.deepEqual(entry.response.headers.find(item => item.name === 'Set-Cookie'), { name: 'Set-Cookie', value: 'owned=retained' });
  assert.equal(entry._treadway.errors[0].params.errorMessage, 'Owned fixture error');
  assert.equal(entry._treadway.closes[0].params.futureCloseField, 'retained');
  assert.deepEqual(har.log._treadway.events, before);
  assert.deepEqual(rows, before, 'Export must not mutate retained observations.');
  assert.deepEqual(har.log._treadway.unrepresentedEventIds, []);
  assert.deepEqual(JSON.parse(JSON.stringify(har)).log._treadway.events, before);
});

test('unknown pre-existing connection payloads remain unmodified without an invented HAR URL', () => {
  const rows = [event('webSocketFrameReceived', { timestamp: 30,
    response: { opcode: 1, payloadData: 'Useful pre-existing connection payload' } }),
  event('webSocketClosed', { timestamp: 31 })];
  const gaps = [{ reason: 'Connection URL unavailable at attachment', requestId: 'connection' }];
  const har = serialize(rows, { gaps });
  assert.deepEqual(har.log.entries, []);
  assert.deepEqual(har.log._treadway.events, rows);
  assert.deepEqual(har.log._treadway.unrepresentedEventIds, rows.map(row => row.id));
  assert.deepEqual(har.log._treadway.gaps, gaps);
  gaps[0].reason = 'Caller edited its own object';
  assert.equal(har.log._treadway.gaps[0].reason, 'Connection URL unavailable at attachment');
});

test('known socket with no observed handshake preserves unknown values instead of asserting HTTP101', () => {
  const rows = [event('webSocketCreated', { url: 'ws://app.example.test/pending' }),
    event('webSocketFrameSent', { timestamp: 4, response: { opcode: 1, payloadData: 'Sent while handshake metadata unavailable' } })];
  const har = serialize(rows);
  const entry = har.log.entries[0];
  assert.equal(entry.response.status, 0);
  assert.equal(entry.request.method, '');
  assert.equal(entry.response.statusText, '');
  assert.equal(entry.time, -1);
  assert.equal(entry._webSocketMessages[0].time, Date.parse(receivedAt) / 1000);
  assert.deepEqual(entry._treadway.timingSources, [{ eventId: rows[1].id, source: 'received_at' }]);
  assert.deepEqual(entry._treadway.notObserved, ['handshake_request', 'handshake_response', 'handshake_wall_clock']);
  assert.deepEqual(har.log._treadway.events, rows);
});

test('connection identities are scoped by tab and child session even when Chrome request IDs collide', () => {
  const rows = [];
  for (const [tabId, sessionId, label] of [[7, '', 'page'], [8, '', 'other-tab'], [7, 'worker-session', 'worker']]) {
    rows.push(...connection({ tabId, sessionId }));
    rows.push(event('webSocketFrameReceived', { timestamp: 21, response: { opcode: 1, payloadData: label } }, { tabId, sessionId }));
  }
  const har = serialize(rows);
  assert.equal(har.log.entries.length, 3);
  assert.deepEqual(har.log.entries.map(entry => entry._webSocketMessages.map(message => message.data)), [['page'], ['other-tab'], ['worker']]);
  assert.deepEqual(har.log.entries.map(entry => entry._treadway.connection), [
    { run: 'owned-run', tabId: 7, sessionId: '', requestId: 'connection' },
    { run: 'owned-run', tabId: 8, sessionId: '', requestId: 'connection' },
    { run: 'owned-run', tabId: 7, sessionId: 'worker-session', requestId: 'connection' },
  ]);
  assert.deepEqual(har.log._treadway.events, rows);
});

test('standalone worker targets with no tab cannot collide on a shared request ID', () => {
  const rows = [];
  for (const targetId of ['owned-worker-a', 'owned-worker-b']) {
    rows.push(...connection({ tabId: null, targetId }));
    rows.push(event('webSocketFrameReceived', { timestamp: 21, response: { opcode: 1, payloadData: targetId } },
      { tabId: null, targetId }));
  }
  rows.forEach((row, index) => { row.id = index + 1; });
  const har = serialize(rows);
  assert.equal(har.log.entries.length, 2);
  assert.deepEqual(har.log.entries.map(entry => entry._treadway.connection.targetId), ['owned-worker-a', 'owned-worker-b']);
  assert.deepEqual(har.log.entries.map(entry => entry._webSocketMessages[0].data), ['owned-worker-a', 'owned-worker-b']);
  assert.deepEqual(har.log._treadway.events, rows);
});

test('large messages and future/invalid protocol metadata remain available with no byte caps or pruning', () => {
  const text = 'fixture-value👩🏽‍💻'.repeat(800000);
  assert.ok(Buffer.byteLength(text) > 10 * 1024 * 1024);
  const rows = connection();
  rows.push(event('webSocketFrameReceived', { timestamp: 21, response: { opcode: 1, payloadData: text } }));
  rows.push(event('webSocketFutureEvent', { timestamp: 22, future: { nested: ['every', 'property'] } }));
  rows.push(event('webSocketFrameReceived', { timestamp: 23, response: { opcode: 2 } }));
  rows.push({ id: 'unassociated', method: 'Network.webSocketFutureEvent', params: { arbitrary: 'retained' }, receivedAt });
  const har = serialize(rows);
  assert.equal(har.log.entries[0]._webSocketMessages[0].data, text);
  assert.deepEqual(har.log._treadway.events, rows);
  assert.deepEqual(har.log._treadway.unrepresentedEventIds, ['unassociated', rows[rows.length - 2].id]);
  assert.ok(har.log._treadway.events.some(row => row.params.future?.nested[1] === 'property'));
});
