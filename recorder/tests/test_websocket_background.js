'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHarness} = require('./helpers/background-harness.js');
function fixture(extra = {}) {
  const runs = new Map(), stopped = [];
  const store = {
    async start(run, startedAt) {
      const value = {run, startedAt, enabled: true, status: 'recording', events: [], gaps: [], eventCount: 0, messageCount: 0, connectionCount: 0};
      runs.set(run, value); return value;
    },
    async stop(run) { stopped.push(run); runs.get(run).status = 'stopped'; },
    async summary(run) { return runs.has(run) ? structuredClone(runs.get(run)) : null; },
    async gap(run, gap) { runs.get(run).gaps.push(gap); },
    async exclude() {},
  };
  const noopEvent = () => ({addListener() {}});
  const debuggerAPI = {onEvent: noopEvent(), onDetach: noopEvent(),
    attach: async () => {}, detach: async () => {}, sendCommand: async () => ({})};
  return {runs, stopped, ...createHarness({settings: {safeyoloMode: 'off', captureWebSockets: true},
    websocketStore: store, debugger: debuggerAPI, ...extra})};
}
async function finish(f) {
  const result = await f.command({kind: 'stop'});
  assert.equal(result.error, undefined, result.error);
  await f.command({kind: 'saved', run: result.finished.contextFields.run, revision: result.finished.revision});
  return result.finished;
}

test('an enabled recording cannot contaminate the next disabled recording on Stop or status', async () => {
  const f = fixture();
  const first = await f.start();
  assert.equal(first.error, undefined, first.error);
  const saved = await finish(f);
  assert.equal(saved.webSocketCapture.run, first.contextFields.run);
  f.local.settings.captureWebSockets = false;
  const second = await f.start('Second ordinary journey');
  assert.equal(second.error, undefined, second.error);
  const stopped = await f.command({kind: 'stop'});
  assert.equal(stopped.error, undefined, stopped.error);
  assert.equal(stopped.finished.webSocketCapture.enabled, false);
  assert.equal(stopped.finished.webSocketCapture.run, undefined);
  const status = await f.command({kind: 'status'});
  assert.equal(status.finished.webSocketCapture.enabled, false);
  assert.deepEqual(f.stopped, [first.contextFields.run]);
});

test('failed context declaration never borrows a previous WebSocket run when stopped', async () => {
  let reject = false;
  const f = fixture({fetchHook: async (_url, request) => {
    if (reject && request.method === 'POST') { reject = false; throw new Error('Owned fixture declaration failed'); }
  }});
  const first = await f.start(); await finish(f);
  f.local.settings.safeyoloMode = 'auto'; reject = true;
  const failed = await f.start('Failed declaration journey');
  assert.match(failed.error, /SafeYolo Agent API/);
  assert.equal(f.session.journey.contextStatus, 'declaration_unconfirmed');
  const stopped = await f.command({kind: 'stop'});
  assert.equal(stopped.error, undefined, stopped.error);
  assert.notEqual(stopped.finished.contextFields.run, first.contextFields.run);
  assert.equal(stopped.finished.webSocketCapture.status, 'not_started');
  assert.equal(stopped.finished.webSocketCapture.run, undefined);
  assert.deepEqual(f.stopped, [first.contextFields.run]);
});
