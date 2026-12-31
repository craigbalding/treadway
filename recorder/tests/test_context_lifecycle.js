'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/background-harness');
const alarm = 'treadway-context-renew';

test('standalone recording starts, journals and stops without SafeYolo requests or renewal alarms', async () => {
  const h = createHarness({ settings: { safeyoloMode: 'off' } });
  const started = await h.start();
  assert.equal(started.safeyolo.enabled, false);
  assert.equal(started.context, null);
  assert.equal(started.contextStatus, 'active');
  assert.equal(h.calls.length, 0);
  assert.equal(h.scheduled.size, 0);
  const stopped = await h.command({ kind: 'stop' });
  assert.ok(stopped.finished.stoppedAt);
  assert.equal(h.calls.length, 0);
  assert.equal(stopped.finished.handoff.requestBodies, 'local_browser_capture_check_httpCapture_for_bytes_and_gaps');
});

test('granted context lease schedules automatic extension until stop clears the alarm', async () => {
  const h = createHarness();
  await h.start();
  assert.ok(h.scheduled.get(alarm).when > Date.now());
  assert.ok(h.scheduled.get(alarm).when < Date.now() + 1200000);
  const before = h.calls.filter(call => call.method === 'POST').length;
  await h.alarm(alarm);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, before + 1);
  assert.ok(h.session.journey.events.some(event => event.type === 'context_renewed' && event.source === 'automatic'));
  assert.ok(h.scheduled.has(alarm));
  await h.command({ kind: 'stop' });
  assert.equal(h.scheduled.has(alarm), false);
  const after = h.calls.length;
  await h.alarm(alarm);
  assert.equal(h.calls.length, after);
});

test('automatic renewal refuses a foreign declaration and does not keep retrying', async () => {
  const h = createHarness();
  await h.start();
  h.external.context = 'run=foreign;agent=fixture-agent;role=tester';
  const before = h.calls.filter(call => call.method === 'POST').length;
  await h.alarm(alarm);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, before);
  assert.equal(h.session.journey.contextRenewalStatus, 'failed');
  assert.equal(h.scheduled.has(alarm), false);
  assert.ok(h.notices.some(notice => notice.level === 'error'));
});

test('service worker startup re-arms an active recording and leaves stopped state idle', async () => {
  const first = createHarness();
  await first.start();
  const second = createHarness({ session: first.session });
  await second.idle();
  assert.ok(second.scheduled.has(alarm));
  const stopped = createHarness({ session: { finished: first.session.journey } });
  await stopped.idle();
  assert.equal(stopped.scheduled.size, 0);
  assert.equal(stopped.calls.length, 0);
});

test('installed native helper crash refuses Start rather than silently recording standalone', async () => {
  const h = createHarness({ settings: { safeyoloKey: '' }, nativeMessage: async () => { throw new Error('Native host has exited.'); } });
  const answer = await h.start();
  assert.match(answer.error, /helper connection failed/);
  assert.equal(h.session.journey, undefined);
});

test('missing native host is optional, and no-token helper preserves manual key integration', async () => {
  const absent = createHarness({ settings: { safeyoloKey: '' }, nativeMessage: async () => { throw new Error('Specified native messaging host not found.'); } });
  assert.equal((await absent.start()).safeyolo.enabled, false);
  const manual = createHarness({ nativeMessage: async () => ({ available: false }) });
  assert.equal((await manual.start()).safeyolo.mode, 'key');
  assert.ok(manual.calls.some(call => call.method === 'POST'));
});

test('worker recovery does not retry an unconfirmed renewal', async () => {
  const first = createHarness();
  await first.start();
  first.session.journey.contextRenewalStatus = 'unconfirmed';
  const second = createHarness({ session: first.session });
  await second.idle();
  assert.equal(second.scheduled.size, 0);
  assert.equal(second.calls.length, 0);
});

test('configured API keys are scrubbed from event storage and ordinary status/Stop exports', async () => {
  const keys = ['fixture-key', 'fixture-jev-key', 'fixture-llm-key'];
  const h = createHarness({ settings: { jevKey: keys[1], llmKey: keys[2] } });
  await h.start();
  await h.command({ kind: 'page-event', event: { type: 'fill', filled: [], manual: [],
    classifyError: keys.join(' '), nested: { [keys[2]]: keys[1] } } });
  const status = await h.command({ kind: 'status' });
  const stopped = await h.command({ kind: 'stop' });
  for (const value of [h.session, status, stopped.finished]) for (const key of keys) assert.equal(JSON.stringify(value).includes(key), false);
  assert.ok(JSON.stringify(stopped.finished).includes('API credential redacted'));
});

test('missing inference configuration is readiness information and does not block standalone recording', async () => {
  const h = createHarness({ settings: { safeyoloMode: 'off' } });
  const readiness = await h.command({ kind: 'inference-settings-check' });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.error, undefined);
  assert.ok(readiness.reason);
  assert.equal((await h.start()).contextStatus, 'active');
});

test('a stalled native response or manual response body has a bounded failure without a declaration', async () => {
  for (const mode of ['native', 'manual-body']) {
    const nominal = [];
    const h = createHarness({ setTimeout: (callback, ms) => { nominal.push(ms); return setTimeout(callback, Math.min(ms, 5)); },
      ...(mode === 'native' ? { nativeMessage: () => new Promise(() => {}) } : { textHook: () => new Promise(() => {}) }) });
    const result = await h.start();
    assert.ok(result.error);
    assert.equal(h.session.journey, undefined);
    assert.equal(h.calls.some(call => call.method === 'POST'), false);
    assert.ok(nominal.includes(20000));
  }
});

test('preparation supports browsing before, between and after independent recordings', async () => {
  const h = createHarness();
  const preparation = await h.command({ kind: 'prepare-browsing' });
  assert.equal(preparation.status, 'active');
  assert.equal(preparation.contextFields.test, 'preparing');
  assert.equal(preparation.contextFields.role, undefined);
  assert.equal(h.session.journey, undefined);
  assert.ok(h.scheduled.has('treadway-preparation-renew'));
  const first = await h.start();
  assert.notEqual(h.external.context, preparation.context);
  assert.equal(h.scheduled.has('treadway-preparation-renew'), false);
  const stopped = await h.command({ kind: 'stop' });
  assert.equal(h.external.context, preparation.context);
  assert.ok(stopped.finished.events.some(e => e.type === 'context_restored'));
  const revision = stopped.finished.revision;
  await h.emit('webRequest', 'onBeforeRequest', { requestId: 'after-stop', tabId: 7, frameId: 0, url: 'https://app.example.test/home', method: 'GET', timeStamp: 10 });
  assert.equal(h.session.finished.revision, revision, 'preparation traffic never extends a stopped capture');
  assert.equal(Object.keys(h.session.requests).length, 0);
  await h.command({ kind: 'saved', run: first.contextFields.run, revision });
  const second = await h.start('Second example');
  assert.equal(second.error, undefined);
  assert.notEqual(second.contextFields.run, first.contextFields.run);
});

test('preparation renewal respects a different owner and stops retrying', async () => {
  const h = createHarness();
  await h.command({ kind: 'prepare-browsing' });
  const before = h.calls.filter(c => c.method === 'POST').length;
  await h.alarm('treadway-preparation-renew');
  assert.equal(h.calls.filter(c => c.method === 'POST').length, before + 1);
  h.external.context = 'run=another-owner;agent=fixture-agent';
  await h.alarm('treadway-preparation-renew');
  assert.equal(h.external.context, 'run=another-owner;agent=fixture-agent');
  assert.equal(h.calls.filter(c => c.method === 'POST').length, before + 1);
  assert.equal(h.session.preparation.status, 'failed');
  assert.equal(h.scheduled.has('treadway-preparation-renew'), false);
  assert.match((await h.start()).error, /Another declared context/);
});

test('opening a panel cannot replace an active recording or another owner', async () => {
  const h = createHarness();
  h.external.context = 'run=foreign;agent=fixture-agent';
  assert.match((await h.command({ kind: 'prepare-browsing' })).error, /left intact/);
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 0);
  const active = createHarness();
  const started = await active.start();
  const before = active.calls.length;
  await active.command({ kind: 'prepare-browsing' });
  assert.equal(active.calls.length, before);
  assert.equal(active.external.context, started.context);
});

test('preparation ownership survives reload, while lease failures do not auto-retry', async () => {
  let fail = false;
  const first = createHarness({ fetchHook: async (_url, request) => { if (fail && request.method === 'POST') throw new Error('lost reply'); } });
  const prepared = await first.command({ kind: 'prepare-browsing' });
  const reloaded = createHarness({ local: first.local });
  reloaded.external.context = prepared.context;
  await reloaded.idle();
  assert.equal(reloaded.calls.length, 0, 'reload alone does not declare a new browsing session');
  assert.equal((await reloaded.command({ kind: 'prepare-browsing' })).context, prepared.context);
  fail = true;
  await first.alarm('treadway-preparation-renew');
  assert.equal(first.session.preparation.status, 'unconfirmed');
  assert.equal(first.scheduled.has('treadway-preparation-renew'), false);
  const recovered = createHarness({ local: first.local, session: first.session });
  await recovered.idle();
  assert.equal(recovered.scheduled.size, 0);
  assert.equal(recovered.calls.length, 0);
  assert.match((await recovered.command({ kind: 'prepare-browsing' })).error, /explicit renewal/);
  recovered.external.context = prepared.context;
  assert.equal((await recovered.command({ kind: 'prepare-browsing', retry: true })).status, 'active');
});

test('end browsing cancels renewal and leaves foreign declarations intact', async () => {
  for (const foreign of [false, true]) {
    const h = createHarness();
    await h.command({ kind: 'prepare-browsing' });
    if (foreign) h.external.context = 'run=foreign;agent=fixture-agent';
    assert.equal((await h.command({ kind: 'end-preparation' })).ended, true);
    assert.equal(h.external.context, foreign ? 'run=foreign;agent=fixture-agent' : null);
    assert.equal(h.scheduled.has('treadway-preparation-renew'), false);
    const before = h.calls.length;
    await h.alarm('treadway-preparation-renew');
    assert.equal(h.calls.length, before);
  }
});

test('standalone preparation makes no declaration and no renewal alarm', async () => {
  const h = createHarness({ settings: { safeyoloMode: 'off' } });
  assert.equal(await h.command({ kind: 'prepare-browsing' }), null);
  assert.equal(h.calls.length, 0);
  assert.equal(h.scheduled.size, 0);
});

test('an uncertain End keeps recovery visible and does not re-arm renewal', async () => {
  let fail = true;
  const h = createHarness({ fetchHook: async (_url, request) => { if (fail && request.method === 'DELETE') throw new Error('lost clear reply'); } });
  await h.command({ kind: 'prepare-browsing' });
  assert.ok((await h.command({ kind: 'end-preparation' })).error);
  assert.equal(h.session.preparation.status, 'unconfirmed');
  assert.equal(h.session.preparation.safeyolo.enabled, true);
  assert.equal(h.scheduled.has('treadway-preparation-renew'), false);
  const recovered = createHarness({ local: h.local, session: h.session });
  await recovered.idle();
  assert.equal(recovered.scheduled.size, 0);
  fail = false;
  assert.equal((await h.command({ kind: 'end-preparation' })).ended, true);
  assert.equal(h.external.context, null);
});
