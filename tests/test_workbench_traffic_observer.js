'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter, once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {WebSocketServer} = require('ws');
const {TrafficObserver} = require('../src/treadway/browser/traffic-observer.js');
const {launch} = require('../src/treadway/browser/launcher.js');
const {createCdpProxy, connect} = require('../src/treadway/browser/cdp.js');

function fixture(options = {}) {
  const cdp = new EventEmitter(), records = [];
  cdp.send = async method => method === 'Network.getResponseBody' ? {body: '{ "label":"Saved", "email":"member@example.test" }', base64Encoded: false} : {};
  const observer = new TrafficObserver(cdp, {origin: 'http://example.test', context: {user: 'member', tab: 'owned-tab'}, record: event => records.push(event), ...options});
  const request = (url = 'http://example.test/items', requestId = 'one') => cdp.emit('Network.requestWillBeSent', {
    requestId, timestamp: 10, wallTime: 1797100000, frameId: 'owned-frame', documentURL: 'http://example.test/',
    request: {method: 'POST', url, headers: {'Content-Type': 'application/json'}, hasPostData: true, postData: '{ "label":"Draft","label":"Review" }'}});
  const response = requestId => cdp.emit('Network.responseReceived', {requestId, response: {status: 201, statusText: 'Created', mimeType: 'application/json', headers: {'Content-Type': 'application/json'}}});
  const finish = requestId => cdp.emit('Network.loadingFinished', {requestId, timestamp: 10.02});
  return {cdp, records, observer, request, response, finish};
}

test('full scoped HTTP bodies and actual sent/received socket frames preserve bytes and context', async () => {
  const f = fixture(); await f.observer.start();
  f.request(); f.response('one'); f.finish('one');
  f.request('http://unselected.test/private', 'outside'); f.response('outside'); f.finish('outside');
  f.cdp.emit('Network.webSocketCreated', {requestId: 'socket', url: 'ws://example.test/notices'});
  f.cdp.emit('Network.webSocketFrameSent', {requestId: 'socket', timestamp: 10.1, response: {opcode: 1, mask: true, payloadData: '{"label":"Draft"}'}});
  f.cdp.emit('Network.webSocketFrameReceived', {requestId: 'socket', timestamp: 10.2, response: {opcode: 1, mask: false, payloadData: '{"error":"Synthetic background error"}'}});
  f.cdp.emit('Network.webSocketFrameReceived', {requestId: 'socket', timestamp: 10.3, response: {opcode: 2, mask: false, payloadData: Buffer.from([0, 255, 7]).toString('base64')}});
  await Promise.all([...f.observer.tasks]);
  const result = await f.observer.close();
  const exchanges = f.records.filter(event => event.kind === 'http');
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].capture.request_body.body_text, '{ "label":"Draft","label":"Review" }');
  assert.equal(exchanges[0].capture.response_body.body_text, '{ "label":"Saved", "email":"member@example.test" }');
  assert.equal(exchanges[0].context.user, 'member'); assert.equal(exchanges[0].duration_ms > 0, true);
  const messages = f.records.filter(event => event.kind === 'ws');
  assert.deepEqual(messages.map(event => event.direction), ['sent', 'received', 'received']);
  assert.equal(messages[1].message.text, '{"error":"Synthetic background error"}');
  assert.deepEqual(Buffer.from(messages[2].message.payload_base64, 'base64'), Buffer.from([0, 255, 7]));
  assert.equal(messages[0].message.connection_id, messages[1].message.connection_id);
  assert.equal(result.complete, true); assert.equal(f.cdp.eventNames().length, 0);
});

test('body failures, unfinished requests and explicit truncation stay inspectable incomplete captures', async () => {
  const f = fixture({maxBodyBytes: 4}); await f.observer.start();
  f.request(); f.response('one'); f.finish('one');
  await Promise.all([...f.observer.tasks]);
  const captured = f.records.find(event => event.kind === 'http');
  assert.equal(captured.capture.response_body.response_body_truncated, true);
  assert.equal(captured.capture.response_body.body_length, 4);
  assert.equal(captured.capture.request_body.request_body_truncated, true);
  f.request('http://example.test/pending', 'pending');
  const result = await f.observer.close();
  assert.equal(result.complete, false);
  assert.equal(f.records.some(event => event.gaps?.includes('Observation stopped before request loading completed')), true);
  const failed = fixture(); failed.cdp.send = async method => {if (method === 'Network.getResponseBody') throw new Error('CDP body unavailable');return {};};
  await failed.observer.start(); failed.request(); failed.response('one'); failed.finish('one');
  await Promise.all([...failed.observer.tasks]);
  assert.equal((await failed.observer.close()).complete, false);
  assert.equal(failed.records.find(event => event.kind === 'http').capture.response_body.capture_state, 'uncaptured');
});

test('redirects retain original response gap while observing the next same-origin request', async () => {
  const f = fixture(); await f.observer.start(); f.request();
  f.cdp.emit('Network.requestWillBeSent', {requestId: 'one', timestamp: 10.05, request: {method: 'GET', url: 'http://example.test/saved', headers: {}},
    redirectResponse: {status: 302, headers: {Location: '/saved'}}});
  f.response('one'); f.finish('one'); await Promise.all([...f.observer.tasks]); await f.observer.close();
  const exchanges = f.records.filter(event => event.kind === 'http');
  assert.equal(exchanges.length, 2);
  assert.equal(exchanges[0].capture.flow.status_code, 302);
  assert.equal(exchanges[0].capture.response_body.capture_state, 'uncaptured');
  assert.equal(exchanges[1].capture.flow.full_url, 'http://example.test/saved');
});

test('owned sandboxed Chromium retains HTTP bodies and real WebSocket frames', {skip: !process.env.CHROME_BIN, timeout: 30000}, async t => {
  const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'treadway-workbench-'));
  const server = http.createServer((request, response) => {
    if (request.url === '/items') {response.writeHead(200, {'Content-Type': 'application/json', 'X-Fixture': 'owned'});response.end('{ "label":"Draft", "email":"member@example.test" }');return;}
    response.writeHead(200, {'Content-Type': 'text/html'});
    response.end('<!doctype html><title>Owned fixture</title><p>Traffic capture fixture</p>');
  });
  const sockets = new WebSocketServer({server});
  sockets.on('connection', socket => socket.on('message', value => {
    socket.send('{"type":"notice","error":"Synthetic background error","value":' + JSON.stringify(value.toString()) + '}');
    socket.send(Buffer.from([0, 255, 7]));
  }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser, session, observer, complete = false;
  t.after(async () => {
    try {if (observer) await observer.close();} finally {
      session?.close(); if (browser) await browser.stop();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise(resolve => sockets.close(resolve));server.closeAllConnections();await new Promise(resolve => server.close(resolve));
      if (complete) fs.rmSync(root, {recursive: true, force: true}); else t.diagnostic('Retained owned fixture failure evidence: ' + root);
    }
  });
  browser = await launch({root: path.join(root, 'browsers')});
  session = await connect(createCdpProxy(browser.connection), browser.connection.targetId);
  const records = [];
  observer = new TrafficObserver(session, {origin, context: {user: 'member', tab: browser.connection.targetId}, record: event => records.push(event)});
  await observer.start(); await session.navigate(origin);
  const evaluated = await session.cdp.send('Runtime.evaluate', {expression: `(async()=>{
    await fetch('/items');
    window.fixtureSocket = new WebSocket(${JSON.stringify(origin.replace('http:', 'ws:') + '/notices')});
    await new Promise((resolve,reject)=>{fixtureSocket.onopen=()=>{fixtureSocket.send('Draft');resolve()};fixtureSocket.onerror=reject});
    return true;
  })()`, returnByValue: true, awaitPromise: true});
  assert.equal(evaluated.exceptionDetails, undefined);
  const end = Date.now() + 5000;
  while (Date.now() < end && !(records.some(event => event.capture?.flow.full_url.endsWith('/items')) && records.filter(event => event.kind === 'ws').length >= 3))
    await new Promise(resolve => setTimeout(resolve, 20));
  const exchange = records.find(event => event.capture?.flow.full_url.endsWith('/items'));
  assert.equal(exchange.capture.response_body.body_text, '{ "label":"Draft", "email":"member@example.test" }');
  assert.equal(records.some(event => event.kind === 'ws' && event.direction === 'sent' && event.message.text === 'Draft'), true);
  assert.equal(records.some(event => event.kind === 'ws' && event.direction === 'received' && event.message.text.includes('Synthetic background error')), true);
  assert.equal(records.some(event => event.kind === 'ws' && event.message.opcode === 2 && event.message.payload_base64 === 'AP8H'), true);
  const receipt = await observer.close(); observer = null;
  assert.equal(receipt.complete, true, JSON.stringify(receipt)); complete = true;
});
