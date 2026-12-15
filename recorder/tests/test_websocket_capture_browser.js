'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {WebSocketServer} = require('ws');
let playwright;
try { playwright = require(process.env.RECORDER_PLAYWRIGHT || 'playwright'); } catch (_) {}
if (!playwright && process.env.RECORDER_REQUIRE_BROWSER) throw new Error('Playwright required');
async function until(check, label, timeout = 20000) {
  const end = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 40)); } while (Date.now() < end);
  throw new Error('WebSocket fixture timed out: ' + label);
}

test('real recorder retains full large text/binary messages, tabs and workers, exports JSON/HAR and detaches on Stop',
  {skip: !playwright, timeout: 120000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-recorder-ws-'));
  const profile = path.join(directory, 'profile'), downloads = path.join(directory, 'downloads');
  fs.mkdirSync(path.join(profile, 'Default'), {recursive: true});
  fs.mkdirSync(downloads, {recursive: true});
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({download: {
    default_directory: downloads, prompt_for_download: false, directory_upgrade: true}}));
  const server = http.createServer((request, response) => {
    if (request.url === '/worker.js') {
      response.writeHead(200, {'Content-Type': 'text/javascript'});
      response.end(`const socket=new WebSocket('ws://'+location.host+'/worker-socket');
        socket.onopen=()=>postMessage('ready');onmessage=event=>socket.send(event.data);`); return;
    }
    response.writeHead(200, {'Content-Type': 'text/html'});
    response.end('<!doctype html><title>Owned socket fixture</title><link rel="icon" href="data:,"><p>Owned fixture</p>' +
      (request.url === '/eager' ? '<script>window.eager=new WebSocket("ws://"+location.host+"/eager-socket");eager.onopen=()=>eager.send("eager-first-message");</script>' : ''));
  });
  const sockets = new WebSocketServer({server});
  sockets.on('connection', socket => socket.on('message', (data, binary) => socket.send(data, {binary})));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let context, complete = false;
  t.after(async () => {
    await context?.close();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (complete) fs.rmSync(directory, {recursive: true, force: true});
    else t.diagnostic('Retained owned fixture failure evidence: ' + directory);
  });
  context = await playwright.chromium.launchPersistentContext(profile, {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? {executablePath: process.env.RECORDER_CHROMIUM_BIN} : {}),
    ...(process.env.HTTP_PROXY ? {proxy: {server: process.env.HTTP_PROXY, bypass: '127.0.0.1,localhost'}} : {}),
    args: ['--disable-extensions-except=' + path.resolve(__dirname, '..'), '--load-extension=' + path.resolve(__dirname, '..')],
  });
  const browserControl = await context.browser().newBrowserCDPSession();
  await browserControl.send('Browser.setDownloadBehavior', {behavior: 'default'}); await browserControl.detach();
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const persona = {id: 'owned-member', role: 'member', label: 'Owned member', facts: {given_name: 'Riley'}};
  const apiKey = 'SYNTHETIC_CONFIGURED_API_KEY';
  await context.addCookies([{name: 'OwnedSession', value: apiKey, url: origin}]);
  await worker.evaluate(({persona, apiKey}) => chrome.storage.local.set({captureStorage: 'downloads',
    settings: {safeyoloMode: 'off', captureWebSockets: true, recordSecrets: false, llmKey: apiKey},
    personaText: JSON.stringify({personas: [persona]})}), {persona, apiKey});
  const app = await context.newPage(); await app.goto(origin);
  const panel = await context.newPage(); await panel.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  const errors = []; panel.on('pageerror', error => errors.push(error.message));
  const ask = message => panel.evaluate(message => chrome.runtime.sendMessage(message), message);
  const started = await ask({kind: 'start', persona, journeyName: 'Owned socket journey'});
  assert.equal(started.error, undefined, started.error);
  const run = started.contextFields.run;
  t.diagnostic('Recorder started; debugger attached to owned HTTP tab.');
  const summary = () => panel.evaluate(run => TreadwayWebSocketStore.createStore().summary(run), run);
  const textPrefix = apiKey + '\u0000😀';
  const textSize = 11 * 1024 * 1024;
  const binary = Buffer.from([0, 255, 7, ...Buffer.from(apiKey)]);
  await app.evaluate(async ({origin, textPrefix, textSize, binary}) => {
    window.fixtureMessages = [];
    window.fixtureSocket = new WebSocket(origin.replace('http:', 'ws:') + '/socket');
    fixtureSocket.binaryType = 'arraybuffer';
    fixtureSocket.onmessage = event => fixtureMessages.push(typeof event.data === 'string' ? event.data.length : event.data.byteLength);
    await new Promise((resolve, reject) => {fixtureSocket.onopen = resolve; fixtureSocket.onerror = reject;});
    fixtureSocket.send(textPrefix + 'x'.repeat(textSize));
    fixtureSocket.send(Uint8Array.from(binary));
  }, {origin, textPrefix, textSize, binary: [...binary]});
  await until(() => app.evaluate(() => fixtureMessages.length === 2), 'large and binary echoes');
  await until(async () => (await summary()).messageCount >= 4, 'four full raw message records');
  t.diagnostic('Large text and binary messages persisted in both directions.');
  const second = await context.newPage(); await second.goto(origin + '/second');
  const secondTab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, origin + '/second');
  try {
    await until(() => worker.evaluate(tabId => websocketCapture.targets.has(tabId) &&
      !websocketCapture.attaching.has(tabId) && !websocketCapture.initializing.has(tabId), secondTab),
    'second tab observer configured');
  } catch (error) {
    t.diagnostic(JSON.stringify(await worker.evaluate(async tabId => ({
      tab: await chrome.tabs.get(tabId),
      targets: [...websocketCapture.targets.keys()], attaching: [...websocketCapture.attaching.keys()],
      excluded: [...websocketCapture.excluded], summary: await websocketCapture.summary(),
      debuggerTargets: (await chrome.debugger.getTargets()).filter(target => target.tabId === tabId),
    }), secondTab)));
    throw error;
  }
  await second.evaluate(async origin => {
    window.secondSocket = new WebSocket(origin.replace('http:', 'ws:') + '/second-socket');
    await new Promise(resolve => secondSocket.onopen = resolve); secondSocket.send('second-tab-value');
  }, origin);
  await until(() => panel.evaluate(async ({run, tabId}) => {
    const events = (await TreadwayWebSocketStore.createStore().read(run)).events;
    return ['Sent', 'Received'].every(direction => events.some(row => row.tabId === tabId &&
      row.method === 'Network.webSocketFrame' + direction && row.params?.response?.payloadData === 'second-tab-value'));
  }, {run, tabId: secondTab}), 'second tab sent and received payloads retained');
  await app.evaluate(() => new Promise(resolve => {window.fixtureWorker = new Worker('/worker.js');fixtureWorker.onmessage = () => resolve();}));
  await new Promise(resolve => setTimeout(resolve, 250));
  await app.evaluate(() => fixtureWorker.postMessage('worker-value'));
  await until(() => panel.evaluate(async run => (await TreadwayWebSocketStore.createStore().read(run)).events.some(row => row.sessionId && row.params?.response?.payloadData === 'worker-value'), run), 'child worker traffic');
  t.diagnostic('Second tab and child worker observed.');
  const eager = await context.newPage(); await eager.goto(origin + '/eager');
  await until(async () => (await summary()).gaps.some(gap => gap.reason === 'new_tab_attachment_window'), 'new-tab coverage window recorded');
  await second.evaluate(() => new Promise(resolve => {secondSocket.onclose = resolve; secondSocket.close(1000, 'owned-close');}));
  await until(() => panel.evaluate(async run => (await TreadwayWebSocketStore.createStore().read(run)).events.some(row => row.method === 'Network.webSocketClosed'), run), 'actual socket close retained');
  t.diagnostic('Stopping and saving both exports.');
  await panel.locator('#stop').click();
  const jsonPath = path.join(downloads, 'Treadway', 'journeys', run + '.json');
  const harPath = path.join(downloads, 'Treadway', 'journeys', run + '.websockets.har');
  try { await until(() => fs.existsSync(jsonPath) && fs.existsSync(harPath), 'both native downloads', 40000); }
  catch (error) {
    t.diagnostic(JSON.stringify({panelErrors: errors, messages: (await panel.locator('#messages').innerText()).slice(0, 1500),
      downloads: await worker.evaluate(async () => (await chrome.downloads.search({})).map(({state,filename,error}) => ({state,filename,error})))}));
    throw error;
  }
  await until(async () => !(await ask({kind: 'status'})).finished, 'both files confirmed before Saved', 40000);
  const recorded = JSON.parse(fs.readFileSync(jsonPath, 'utf8')), har = JSON.parse(fs.readFileSync(harPath, 'utf8'));
  const captured = recorded.webSocketCapture;
  assert.equal(captured.status, 'stopped');
  assert.deepEqual(har.log._treadway.events, captured.events);
  const frames = captured.events.filter(row => /webSocketFrame(Sent|Received)$/.test(row.method));
  const expectedText = textPrefix + 'x'.repeat(textSize);
  for (const direction of ['Sent', 'Received']) {
    assert.ok(frames.some(row => row.method.endsWith(direction) && row.params.response.payloadData === expectedText));
    assert.ok(frames.some(row => row.method.endsWith(direction) && row.params.response.opcode === 2 &&
      row.params.response.payloadData === binary.toString('base64')));
    assert.ok(frames.some(row => row.tabId === secondTab && row.method === 'Network.webSocketFrame' + direction &&
      row.params.response.payloadData === 'second-tab-value'), 'Export retains the exact second-tab ' + direction + ' message.');
  }
  assert.ok(captured.events.some(row => row.method === 'Network.webSocketHandshakeResponseReceived' && row.params.response.status === 101));
  assert.ok(captured.events.some(row => row.method === 'Network.webSocketWillSendHandshakeRequest' && Object.entries(row.params.request.headers).some(([name,value]) => name.toLowerCase() === 'cookie' && value.includes('OwnedSession=' + apiKey))));
  assert.ok(captured.events.some(row => row.method === 'Network.webSocketClosed'));
  t.diagnostic('Eager new-tab message observations: ' + frames.filter(row => row.params.response.payloadData === 'eager-first-message').map(row => row.method).join(', '));
  assert.ok(new Set(frames.map(row => row.tabId)).size >= 2);
  assert.ok(har.log.entries.some(entry => entry._webSocketMessages.some(message => message.data === expectedText)));
  assert.equal(recorded.recordSecrets, false, 'Typed secret setting does not suppress network payloads.');
  assert.ok(Buffer.byteLength(JSON.stringify(captured.events)) > 20 * 1024 * 1024);
  assert.ok((await worker.evaluate(() => chrome.storage.session.getBytesInUse())) < 1024 * 1024, 'Raw frames do not rewrite the session journal.');
  const count = captured.eventCount;
  await app.evaluate(() => fixtureSocket.send('after-stop-not-recorded'));
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal((await summary()).eventCount, count);
  const ownedTabs = await worker.evaluate(async () => (await chrome.debugger.getTargets()).filter(target => target.type === 'page' && target.url.startsWith('http://127.0.0.1:')));
  assert.ok(ownedTabs.some(target => target.tabId === secondTab), 'The second tab remains available for detachment verification.');
  const detached = await worker.evaluate(async targets => Promise.all(targets.map(async ({tabId}) => {
    try { await chrome.debugger.sendCommand({tabId}, 'Network.enable'); return {tabId, accepted: true}; }
    catch (error) { return {tabId, accepted: false, error: error.message}; }
  })), ownedTabs);
  assert.ok(detached.every(value => !value.accepted && /not\s*attached/i.test(value.error)),
    'Stop must reject a supported command specifically because the observer is detached: ' + JSON.stringify(detached));
  const devtools = await context.newPage();
  await devtools.goto('devtools://devtools/bundled/inspector.html', {waitUntil: 'domcontentloaded'});
  const imported = await devtools.evaluate(async raw => {
    const HAR = await import('./models/har/har.js');
    const root = new HAR.HARFormat.HARRoot(raw);
    return HAR.Importer.Importer.requestsFromHARLog(root.log).map(request => ({url: request.url(),
      status: request.statusCode, headers: request.requestHeaders(), frames: request.frames().map(frame => ({
        opCode: frame.opCode, type: frame.type, length: frame.text.length,
        prefix: frame.text.slice(0, 100), ...(frame.text.length < 1000 ? {text: frame.text} : {})}))}));
  }, har);
  const nativeFrames = imported.flatMap(request => request.frames);
  assert.equal(imported.length, har.log.entries.length);
  assert.ok(nativeFrames.some(frame => frame.opCode === 1 && frame.length === expectedText.length && frame.prefix.startsWith(textPrefix)));
  assert.ok(nativeFrames.some(frame => frame.opCode === 2 && frame.text === binary.toString('base64')));
  assert.ok(imported.some(request => request.status === 101 && request.headers.some(header =>
    header.name.toLowerCase() === 'cookie' && header.value.includes('OwnedSession=' + apiKey))));
  t.diagnostic('Full generated HAR imported by installed Chrome DevTools; large text, binary and Cookie survived.');
  assert.deepEqual(errors, []);
  complete = true;
});
