'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let playwright;
try { playwright = require(process.env.RECORDER_PLAYWRIGHT || 'playwright'); } catch (_) {}
if (!playwright && process.env.RECORDER_REQUIRE_BROWSER === '1') throw new Error('Playwright is required for attachment ownership checks');
const extension = path.join(__dirname, '..');
async function until(check, description, timeout = 10000) {
  const end = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 30)); } while (Date.now() < end);
  throw new Error('Attachment fixture timed out: ' + description);
}

test('full content reinjection preserves one attachment, filler ownership and human-change journal', { skip: !playwright, timeout: 45000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-attachment-'));
  let context;
  t.after(async () => { await context?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  context = await playwright.chromium.launchPersistentContext(path.join(directory, 'profile'), {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ captureStorage: 'downloads',
    settings: { safeyoloMode: 'off', safeyoloKey: '', jevKey: '', llmKey: '', recordSecrets: false },
    personaText: JSON.stringify({ personas: [{ id: 'riley', role: 'participant', facts: { given_name: 'Riley' } }] }),
  }));
  const app = await context.newPage();
  await app.route('http://app.example.test/**', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><label>Given name<input name="given_name"></label>' }));
  await app.goto('http://app.example.test/attachment');
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find(tab => tab.url === 'http://app.example.test/attachment').id);
  const inspect = () => worker.evaluate(tabId => chrome.tabs.sendMessage(tabId, { kind: 'inspect-assistance' }), tabId);
  const original = await until(async () => { try { return await inspect(); } catch (_) { return false; } }, 'initial manifest attachment');
  await worker.evaluate(tabId => chrome.scripting.executeScript({ target: { tabId },
    func: () => { globalThis.fixtureOriginalPageFill = globalThis.TreadwayPageFill; } }), tabId);

  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + extensionId + '/sidepanel.html');
  await panel.locator('#persona option').first().waitFor({ state: 'attached' });
  await panel.locator('#journey-name').fill('Content attachment ownership');
  await app.bringToFront(); await panel.locator('#start').click();
  await until(() => worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey?.contextStatus === 'active'), 'recording started');

  // Reproduce both receiver repair and a later manifest injection: every file
  // is evaluated again, rather than only reloading the listener entry point.
  for (let pass = 0; pass < 2; pass++) {
    await worker.evaluate(tabId => chrome.scripting.executeScript({ target: { tabId },
      files: ['lib/fields.js', 'lib/form-runtime.js', 'lib/choice-binding.js', 'lib/page-fill.js', 'content.js'] }), tabId);
    assert.equal((await inspect()).documentInstanceId, original.documentInstanceId);
    const identity = await worker.evaluate(tabId => chrome.scripting.executeScript({ target: { tabId },
      func: () => ({ samePageFill: globalThis.fixtureOriginalPageFill === globalThis.TreadwayPageFill,
        alive: globalThis.__treadwayRecorderAttachment.alive() }) }), tabId);
    assert.deepEqual(identity[0].result, { samePageFill: true, alive: true });
  }

  await app.bringToFront(); await panel.locator('#fill').click();
  await until(async () => await panel.locator('#fill').isEnabled() && await panel.locator('#cancel-fill').isHidden(), 'one Fill all completed');
  assert.equal(await app.getByLabel('Given name').inputValue(), 'Riley');
  const beforeHuman = await worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey.events);
  assert.equal(beforeHuman.filter(event => event.type === 'fill').length, 1);
  assert.equal(beforeHuman.filter(event => event.type === 'field' && event.source === 'human').length, 0,
    'own-action guards survive reinjection');

  await app.getByLabel('Given name').fill('Operator correction');
  await app.getByLabel('Given name').blur();
  await until(() => worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey.events.some(event =>
    event.type === 'field' && event.source === 'human' && event.phase === 'change')), 'operator change journaled');
  // Stop drains every content receiver before returning the final event list.
  const stopped = await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'stop' }));
  assert.equal(stopped.error, undefined);
  const fills = stopped.finished.events.filter(event => event.type === 'fill');
  const changes = stopped.finished.events.filter(event => event.type === 'field' && event.source === 'human' && event.phase === 'change');
  assert.equal(fills.length, 1, 'one button invocation produces one final fill event');
  assert.equal(fills[0].filled.length, 1); assert.equal(fills[0].filled[0].retained, true);
  assert.equal(changes.length, 1, 'one operator change produces one change event');
  assert.equal(changes[0].value, 'Operator correction');
  assert.equal(fills[0].documentInstanceId, original.documentInstanceId);
  assert.equal(changes[0].documentInstanceId, original.documentInstanceId);
  assert.equal(fills[0].documentId, changes[0].documentId);
});

test('slow status replies update recording state while newer polls are pending', { skip: !playwright, timeout: 45000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-slow-status-'));
  let context;
  t.after(async () => { await context?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  context = await playwright.chromium.launchPersistentContext(path.join(directory, 'profile'), {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ captureStorage: 'downloads',
    settings: { safeyoloMode: 'off', recordSecrets: false },
    personaText: JSON.stringify({ personas: [{ id: 'riley', role: 'participant', facts: { given_name: 'Riley' } }] }),
  }));
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  await until(() => panel.locator('#start').isEnabled(), 'idle action ready');
  await panel.locator('#journey-name').fill('Synthetic slow status');
  await panel.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async message => {
      const reply = await send(message);
      if (message.kind === 'status') await new Promise(resolve => setTimeout(resolve, 6000));
      return reply;
    };
  });
  await panel.locator('#start').click();
  await until(async () => (await panel.locator('#status').textContent()).includes('Recording "Synthetic slow status"'), 'slow reads must update despite the next poll', 14000);
  await until(() => panel.locator('#stop').isEnabled(), 'Start reply reconciled', 10000);
  assert.equal(await panel.locator('#start').isVisible(), false);
  assert.equal(await worker.evaluate(async () => Boolean((await chrome.storage.session.get('journey')).journey)), true);
});

test('one visible recording action survives refresh and stays locked until a transition resolves', { skip: !playwright, timeout: 45000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-controls-'));
  let context;
  t.after(async () => { await context?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  context = await playwright.chromium.launchPersistentContext(path.join(directory, 'profile'), {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ captureStorage: 'downloads',
    settings: { safeyoloMode: 'off', recordSecrets: false },
    personaText: JSON.stringify({ personas: [{ id: 'riley', role: 'participant', facts: { given_name: 'Riley' } }] }),
  }));
  const app = await context.newPage();
  await app.route('http://app.example.test/**', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><label>Given name<input name="given_name"></label><button>Continue</button>' }));
  await app.goto('http://app.example.test/controls');
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + extensionId + '/sidepanel.html');
  await until(() => panel.locator('#start').isEnabled(), 'idle action ready');
  assert.equal(await panel.locator('#start').textContent(), 'Start recording');
  assert.equal(await panel.locator('#stop').isVisible(), false);
  await panel.locator('#journey-name').fill('Synthetic refresh continuity');
  // Hold a command reply after the background has applied it. Periodic status
  // reads still complete, but must not re-enable a pending operator command.
  const hold = kind => panel.evaluate(kind => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    globalThis.fixtureReleaseRecordingCommand = null;
    chrome.runtime.sendMessage = async message => {
      const result = await send(message);
      if (message.kind === kind) await new Promise(resolve => { globalThis.fixtureReleaseRecordingCommand = resolve; });
      return result;
    };
  }, kind);
  await hold('start');
  await app.bringToFront(); await panel.locator('#start').click();
  const run = await until(() => worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey?.contextFields.run), 'started run');
  await until(() => panel.evaluate(() => Boolean(fixtureReleaseRecordingCommand)), 'pending Start reply');
  await new Promise(resolve => setTimeout(resolve, 5200));
  assert.equal(await panel.locator('#stop').isVisible(), true);
  assert.equal(await panel.locator('#stop').isEnabled(), false);
  assert.equal(await panel.locator('#start').isVisible(), false);
  await panel.evaluate(() => fixtureReleaseRecordingCommand());
  await until(() => panel.locator('#stop').isEnabled(), 'recording action ready');
  await app.reload();
  await app.getByLabel('Given name').fill('After refresh');
  await app.getByLabel('Given name').blur();
  await until(() => worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey.events.some(event =>
    event.type === 'field' && event.value === 'After refresh')), 'human input after refresh');
  await panel.reload();
  await until(() => panel.locator('#stop').isEnabled(), 'panel reattaches to recording');
  assert.equal(await panel.locator('#start').isVisible(), false);
  assert.match(await panel.locator('#status').textContent(), /Recording "Synthetic refresh continuity"/);
  assert.equal(await worker.evaluate(async () => (await chrome.storage.session.get('journey')).journey.contextFields.run), run);
  await hold('stop');
  // Force a save failure: the stopped capture must stay available, never appear
  // as a new recording or silently disappear after the operator's Stop.
  await panel.evaluate(() => { chrome.downloads.download = async () => { throw new Error('Synthetic download unavailable'); }; });
  await panel.locator('#stop').click();
  await until(() => panel.evaluate(() => Boolean(fixtureReleaseRecordingCommand)), 'pending Stop reply');
  await new Promise(resolve => setTimeout(resolve, 5200));
  assert.equal(await panel.locator('#stop').isVisible(), true);
  assert.equal(await panel.locator('#stop').isEnabled(), false);
  assert.equal(await panel.locator('#start').isVisible(), false);
  await panel.evaluate(() => fixtureReleaseRecordingCommand());
  await until(() => panel.locator('#stop').isHidden(), 'stopped capture reconciled');
  assert.equal(await panel.locator('#start').isEnabled(), false);
  assert.match(await panel.locator('#start').textContent(), /save pending/);
  assert.equal(await panel.locator('#save-again').isVisible(), true);
  assert.equal(await worker.evaluate(async () => (await chrome.storage.session.get('finished')).finished.contextFields.run), run);
  assert.equal(await worker.evaluate(async () => Boolean((await chrome.storage.session.get('journey')).journey)), false);
  await panel.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    globalThis.fixtureStatusUnavailable = true;
    chrome.runtime.sendMessage = message => message.kind === 'status' && fixtureStatusUnavailable ?
      Promise.reject(new Error('Synthetic background unavailable')) : send(message);
  });
  await until(async () => (await panel.locator('#status').textContent()).includes('Recording state unavailable'), 'unknown recording state');
  assert.equal(await panel.locator('#start').isEnabled(), false);
  assert.equal(await panel.locator('#stop').isVisible(), false);
  await panel.evaluate(() => { fixtureStatusUnavailable = false; });
  await until(async () => (await panel.locator('#status').textContent()).includes('Journey stopped'), 'state read recovered');
  assert.equal(await worker.evaluate(async () => (await chrome.storage.session.get('finished')).finished.contextFields.run), run);
});
