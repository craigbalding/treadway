'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const {HttpCapture} = require('../lib/http-capture.js');
function fixture() {
  const pairs = [], calls = [], gaps = [];
  const chrome = {debugger: {async sendCommand(source, method, params) {
    calls.push({source, method, params});
    if (method === 'Network.getResponseBody') return {body: 'SYNTHETIC_API_KEY\u0000😀{"password":"unmasked"}', base64Encoded: false};
    if (method === 'Network.getRequestPostData') return {postData: 'password=unmasked&apiKey=SYNTHETIC_API_KEY'};
    throw new Error('Unexpected browser command');
  }}};
  const capture = new HttpCapture({chrome, store: {async append(pair) {pairs.push(structuredClone(pair));}}, onGap: gap => gaps.push(gap)});
  capture.start('owned-run');
  const emit = (method, params, step = 'step-one') => capture.event({tabId: 7}, 'Network.' + method, params, step);
  return {capture, emit, pairs, calls, gaps};
}
test('all observed origins and credential bytes survive, bound to request-start step without application calls', async () => {
  const f = fixture();
  f.emit('requestWillBeSent', {requestId: 'one', wallTime: 123, timestamp: 5,
    request: {url: 'https://support.example.test/api?secret=keep', method: 'POST', hasPostData: true,
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}}});
  f.emit('requestWillBeSentExtraInfo', {requestId: 'one', headers: {Cookie: 'Session=unmasked', Authorization: 'Bearer SYNTHETIC_API_KEY'}});
  f.emit('responseReceivedExtraInfo', {requestId: 'one', statusCode: 200,
    headersText: 'HTTP/1.1 200 OK\r\nSet-Cookie: Token=unmasked\r\nSet-Cookie: Other=unmasked\r\n'});
  f.emit('responseReceived', {requestId: 'one', hasExtraInfo: true, response: {status: 200, mimeType: 'application/json'}});
  f.emit('loadingFinished', {requestId: 'one', timestamp: 6}, 'step-two');
  await f.capture.stop();
  assert.equal(f.pairs.length, 1);
  const pair = f.pairs[0];
  assert.equal(pair.context.step_id, 'step-one');
  assert(pair.capture.flow.full_url.includes('support.example.test'));
  assert.deepEqual(pair.capture.flow.request_headers_json, [['Cookie', 'Session=unmasked'], ['Authorization', 'Bearer SYNTHETIC_API_KEY']]);
  assert.deepEqual(pair.capture.flow.response_headers_json, [['Set-Cookie', 'Token=unmasked'], ['Set-Cookie', 'Other=unmasked']]);
  assert.equal(pair.capture.response_body.body_text, 'SYNTHETIC_API_KEY\u0000😀{"password":"unmasked"}');
  assert.equal(pair.capture.request_body.body_text, 'password=unmasked&apiKey=SYNTHETIC_API_KEY');
  assert(f.calls.every(call => ['Network.getResponseBody', 'Network.getRequestPostData'].includes(call.method)));
  assert.deepEqual(f.gaps, []);
});
test('redirects retain separate exact header legs and disclose unavailable redirect bodies', async () => {
  const f = fixture();
  f.emit('requestWillBeSent', {requestId: 'one', request: {url: 'https://app.example.test/start', method: 'GET', headers: {}}});
  f.emit('requestWillBeSentExtraInfo', {requestId: 'one', headers: {Cookie: 'First=one'}});
  f.emit('responseReceivedExtraInfo', {requestId: 'one', headers: {'Set-Cookie': 'First=two'}});
  f.emit('requestWillBeSent', {requestId: 'one', redirectHasExtraInfo: true,
    redirectResponse: {status: 302}, request: {url: 'https://identity.example.test/final', method: 'GET', headers: {}}});
  f.emit('requestWillBeSentExtraInfo', {requestId: 'one', headers: {Cookie: 'Second=one'}});
  f.emit('responseReceived', {requestId: 'one', hasExtraInfo: true, response: {status: 200}});
  f.emit('responseReceivedExtraInfo', {requestId: 'one', headers: {'Set-Cookie': 'Second=two'}});
  f.emit('loadingFinished', {requestId: 'one'});
  await f.capture.stop();
  assert.equal(f.pairs.length, 2);
  assert.deepEqual(f.pairs.map(row => row.capture.flow.request_headers_json), [[['Cookie', 'First=one']], [['Cookie', 'Second=one']]]);
  assert.deepEqual(f.pairs.map(row => row.capture.flow.response_headers_json), [[['Set-Cookie', 'First=two']], [['Set-Cookie', 'Second=two']]]);
  assert.equal(f.pairs[0].capture.response_body.capture_state, 'uncaptured');
  assert.equal(f.pairs[1].capture.response_body.capture_state, 'captured');
});
test('incomplete and failed requests retain explicit gaps; Stop never replays requests', async () => {
  const f = fixture();
  f.emit('requestWillBeSent', {requestId: 'pending', request: {url: 'https://app.example.test/pending', method: 'GET'}});
  await f.capture.stop();
  assert.equal(f.pairs[0].capture.response_body.capture_state, 'uncaptured');
  assert(f.pairs[0].gaps.some(gap => gap.includes('stopped')));
  f.emit('requestWillBeSent', {requestId: 'after', request: {url: 'https://app.example.test/after', method: 'GET'}});
  assert.equal(f.pairs.length, 1);
  assert.deepEqual(f.calls, []);
});
test('recorder API calls are excluded by initiator; application calls to the same host remain unmasked', async () => {
  const f = fixture(), origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';
  f.capture.chrome.runtime = {id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'};
  f.emit('requestWillBeSent', {requestId: 'extension', documentURL: 'https://app.example.test/',
    initiator: {stack: {callFrames: [{url: origin + 'content.js'}]}},
    request: {url: 'https://api.example.test/echo', method: 'POST', hasPostData: true}});
  f.emit('responseReceived', {requestId: 'extension', response: {status: 200}});
  f.emit('loadingFinished', {requestId: 'extension'});
  f.emit('requestWillBeSent', {requestId: 'application', documentURL: 'https://app.example.test/',
    initiator: {stack: {callFrames: [{url: 'https://app.example.test/app.js'}, {url: origin + 'page-fill.js'}]}},
    request: {url: 'https://api.example.test/echo', method: 'POST', hasPostData: true}});
  f.emit('responseReceived', {requestId: 'application', response: {status: 200}});
  f.emit('loadingFinished', {requestId: 'application'});
  await f.capture.stop();
  assert.equal(f.pairs.length, 1);
  assert(f.pairs[0].capture.request_body.body_text.includes('SYNTHETIC_API_KEY'));
  assert(f.calls.every(call => call.params.requestId === 'application'));
});
