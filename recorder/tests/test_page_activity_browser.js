'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createHash } = require('node:crypto');
let playwright;
try { playwright = require(process.env.RECORDER_PLAYWRIGHT || 'playwright'); } catch (_) {}
if (!playwright && process.env.RECORDER_REQUIRE_BROWSER) throw new Error('Playwright required');
const extension = path.resolve(__dirname, '..');
async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 40)); } while (Date.now() < end);
  throw new Error('Page activity fixture timed out: ' + label);
}

test('passive page hint follows loading, pending requests, later work, DOM changes and streaming', { skip: !playwright, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-page-activity-'));
  const held = new Map(), sockets = new Set(), calls = [];
  const server = http.createServer((request, response) => {
    calls.push(request.url);
    if (request.url.startsWith('/held-')) {
      held.set(request.url, response);
      if (request.url === '/held-stream') { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('data: pending\n\n'); }
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>Synthetic activity</title><link rel="icon" href="data:,">' +
      '<p id="status">Loading</p><img src="/held-image"><button id="later">Later work</button>' +
      '<script>addEventListener("load",()=>fetch("/held-initial").then(r=>r.text()).then(()=>document.querySelector("#status").textContent="Loaded"));' +
      'document.querySelector("#later").onclick=()=>fetch("/held-later").then(r=>r.text());</script>');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let context;
  t.after(async () => { await context?.close(); for (const socket of sockets) socket.destroy(); server.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  context = await playwright.chromium.launchPersistentContext(path.join(directory, 'profile'), {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ captureStorage: 'downloads', settings: { safeyoloMode: 'off' },
    personaText: JSON.stringify({ personas: [{ id: 'riley', role: 'participant', facts: { given_name: 'Riley' } }] }) }));
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  const app = await context.newPage();
  await app.goto(origin + '/page', { waitUntil: 'domcontentloaded' });
  await app.bringToFront();
  const phase = async () => panel.locator('#page-activity').getAttribute('data-state');
  await until(async () => await phase() === 'busy', 'held load observed');
  assert.notEqual(await phase(), 'quiet');
  await until(() => held.has('/held-image'), 'image requested');
  held.get('/held-image').end();
  await until(() => held.has('/held-initial'), 'background load request');
  await until(async () => (await panel.locator('#page-activity').textContent()).includes('in flight'), 'rendered page still busy');
  held.get('/held-initial').end('done');
  await until(async () => await phase() === 'quiet', 'initial work complete');
  await app.locator('#later').click();
  await until(async () => await phase() === 'busy', 'later request revokes quiet');
  held.get('/held-later').end('done');
  await until(async () => await phase() === 'quiet', 'later request complete');
  await app.evaluate(() => { window.mutations = setInterval(() => { document.querySelector('#status').textContent = String(Date.now()); }, 30); });
  await until(async () => (await panel.locator('#page-activity').textContent()).includes('DOM changing'), 'DOM never settles');
  await app.evaluate(() => clearInterval(window.mutations));
  await until(async () => await phase() === 'quiet', 'DOM settles');
  await app.evaluate(() => { fetch('/held-stream').then(r => r.text()).catch(() => undefined); });
  await until(async () => await phase() === 'busy', 'open HTTP stream remains pending');
  held.get('/held-stream').end();
  await until(async () => await phase() === 'quiet', 'HTTP stream ended');
  await app.evaluate(origin => { window.fixtureSocket = new WebSocket(origin.replace('http:', 'ws:') + '/socket'); }, origin);
  await until(() => app.evaluate(() => fixtureSocket.readyState === WebSocket.OPEN), 'WebSocket upgrade');
  await until(async () => await phase() === 'quiet', 'open WebSocket does not masquerade as an HTTP body');
  const before = calls.length;
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(calls.length, before, 'activity reads make no application requests');
  await panel.bringToFront();
  await until(async () => (await panel.locator('#page-activity').textContent()).includes('Select the application tab'), 'own panel is not an application');
  assert.equal(await phase(), 'unknown');
});
