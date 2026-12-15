'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeSummary } = require('../lib/websocket-store.js');

const stopped = { run: 'owned-run', enabled: true, status: 'stopped', eventCount: 20,
  messageCount: 12, connectionCount: 1, gaps: [], complete: true };

test('saved storage failures remain incomplete after controller recreation with a DB-only complete summary', () => {
  const failure = { run: 'owned-run', reason: 'websocket_storage_failed', at: '2026-09-21T14:00:00Z',
    error: 'Owned fixture storage failed', failedWrites: 31 };
  const record = { webSocketCapture: { ...stopped, storageFailures: [failure], complete: false }, events: [] };
  const before = structuredClone(record);
  const merged = mergeSummary(record, { ...stopped });
  assert.equal(merged.complete, false);
  assert.equal(merged.gapCount, 1);
  assert.deepEqual(merged.storageFailures, [failure]);
  assert.equal(merged.gaps[0].failedWrites, 31);
  assert.deepEqual(record, before);
});

test('journal-only failure evidence survives a successful database Stop and fresh controller', () => {
  const gap = { type: 'websocket_capture_gap', run: 'owned-run', reason: 'websocket_storage_failed',
    at: '2026-09-21T14:00:00Z', error: 'Owned fixture storage unavailable', failedWrites: 1 };
  const merged = mergeSummary({ webSocketCapture: { ...stopped }, events: [gap] }, { ...stopped });
  assert.equal(merged.complete, false);
  assert.equal(merged.gapCount, 1);
  assert.deepEqual(merged.gaps, [gap]);
});

test('merging the first journal notice cannot reduce a later retained failed-write count', () => {
  const failure = { run: 'owned-run', reason: 'websocket_storage_failed', at: '2026-09-21T14:00:00Z',
    error: 'Owned fixture storage failed', failedWrites: 31 };
  const record = { webSocketCapture: { ...stopped, storageFailures: [failure], complete: false },
    events: [{ type: 'websocket_capture_gap', ...failure, failedWrites: 1 }] };
  const merged = mergeSummary(record, { ...stopped });
  assert.equal(merged.complete, false);
  assert.equal(merged.gapCount, 1);
  assert.equal(merged.gaps[0].failedWrites, 31);
});

test('merge keeps distinct gaps while deduplicating repeated observations of the same gap', () => {
  const first = { reason: 'connection_metadata_unavailable', at: '2026-09-21T14:00:00Z', tabId: 7, requestId: 'one' };
  const second = { ...first, requestId: 'two' };
  const merged = mergeSummary({ webSocketCapture: { ...stopped, gaps: [first] },
    events: [{ type: 'websocket_capture_gap', ...first }] }, { ...stopped, gaps: [first, second] });
  assert.equal(merged.complete, false);
  assert.equal(merged.gapCount, 2);
  assert.deepEqual(new Set(merged.gaps.map(gap => gap.requestId)), new Set(['one', 'two']));
});

test('observation scoped to the recording window does not permanently manufacture a pre-start gap', () => {
  const record = { webSocketCapture: { ...stopped,
    observation: 'Browser CDP observations during the active recording window' }, events: [] };
  const merged = mergeSummary(record, { ...stopped });
  assert.equal(merged.complete, true);
  assert.equal(merged.gapCount, 0);
});
