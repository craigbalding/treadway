// Full, unmodified CDP WebSocket observations live outside the small session journal.
(function (root) {
  'use strict';
  function mergeSummary(record, observed) {
    const saved = record?.webSocketCapture || {};
    const gaps = new Map();
    for (const gap of [...(saved.gaps || []), ...(observed?.gaps || []),
      ...(saved.storageFailures || []), ...(observed?.storageFailures || []),
      ...(record?.events || []).filter(event => event.type === 'websocket_capture_gap')]) {
      const key = JSON.stringify([gap.reason, gap.at, gap.tabId, gap.sessionId, gap.requestId]);
      const previous = gaps.get(key);
      gaps.set(key, { ...previous, ...gap,
        ...(previous?.failedWrites || gap.failedWrites ? { failedWrites: Math.max(previous?.failedWrites || 0, gap.failedWrites || 0) } : {}) });
    }
    const result = { ...saved, ...(observed || {}), gaps: [...gaps.values()], gapCount: gaps.size };
    result.complete = result.status === 'stopped' && !gaps.size;
    return result;
  }
  function createStore(indexedDB = root.indexedDB) {
    let opened;
    function database() {
      if (!opened) opened = new Promise((resolve, reject) => {
        if (!indexedDB) return reject(new Error('WebSocket storage is unavailable'));
        const request = indexedDB.open('treadway-websockets', 1);
        request.onupgradeneeded = () => {
          const events = request.result.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
          events.createIndex('run', 'run');
          request.result.createObjectStore('runs', { keyPath: 'run' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return opened;
    }
    async function write(run, change, event) {
      const db = await database();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['runs', 'events'], 'readwrite');
        let result;
        const request = tx.objectStore('runs').get(run);
        request.onsuccess = () => {
          try {
            result = change(request.result);
            tx.objectStore('runs').put(result);
            if (event) tx.objectStore('events').add(event);
          } catch (error) { tx.abort(); reject(error); }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('WebSocket storage write failed'));
      });
    }
    return {
      start(run, startedAt) {
        return write(run, existing => existing || { schema: 'treadway.websocket-capture/1', run,
          enabled: true, startedAt, status: 'recording', eventCount: 0, messageCount: 0,
          connectionCount: 0, gaps: [], observation: 'Browser CDP decoded messages, not TLS bytes or wire fragmentation' });
      },
      append(event) {
        return write(event.run, current => {
          if (!current) throw new Error('WebSocket recording has no storage record');
          return { ...current, eventCount: current.eventCount + 1,
            messageCount: current.messageCount + (/^Network\.webSocketFrame(Sent|Received)$/.test(event.method) ? 1 : 0),
            connectionCount: current.connectionCount + (event.method === 'Network.webSocketCreated' ? 1 : 0) };
        }, event);
      },
      gap(run, gap) { return write(run, current => ({ ...current, gaps: [...(current?.gaps || []), gap] })); },
      exclude(run, tabId) { return write(run, current => ({ ...current,
        excludedTabs: [...new Set([...(current?.excludedTabs || []), tabId])] })); },
      stop(run, stoppedAt) { return write(run, current => ({ ...current, stoppedAt, status: 'stopped' })); },
      async summary(run) {
        const db = await database();
        return new Promise((resolve, reject) => {
          const tx = db.transaction('runs', 'readonly'), request = tx.objectStore('runs').get(run);
          request.onsuccess = () => {
            const value = request.result;
            resolve(value ? { ...value, gapCount: value.gaps.length,
              complete: value.status === 'stopped' && !value.gaps.length } : null);
          };
          request.onerror = () => reject(request.error);
        });
      },
      async read(run) {
        const db = await database();
        return new Promise((resolve, reject) => {
          const tx = db.transaction(['runs', 'events'], 'readonly');
          let capture, events;
          const summary = tx.objectStore('runs').get(run), rows = tx.objectStore('events').index('run').getAll(run);
          summary.onsuccess = () => { capture = summary.result; };
          rows.onsuccess = () => { events = rows.result; };
          tx.oncomplete = () => resolve(capture ? { ...capture, complete: capture.status === 'stopped' && !capture.gaps.length, events } : null);
          tx.onabort = tx.onerror = () => reject(tx.error || new Error('WebSocket storage read failed'));
        });
      },
    };
  }
  root.TreadwayWebSocketStore = { createStore, mergeSummary };
  if (typeof module !== 'undefined' && module.exports) module.exports = { createStore, mergeSummary };
})(typeof globalThis !== 'undefined' ? globalThis : this);
