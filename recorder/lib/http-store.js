// Bounded, unmasked HTTP pairs. Kept apart from the scrubbed UI-event journal.
(function (root) {
  'use strict';
  const MAX_BYTES = 256 * 1024 * 1024;
  function createStore(indexedDB = root.indexedDB, {maxBytes = MAX_BYTES} = {}) {
    let opened;
    function database() {
      if (!opened) opened = new Promise((resolve, reject) => {
        const request = indexedDB.open('treadway-http-pairs', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('pairs', {keyPath: 'sequence', autoIncrement: true});
          request.result.createObjectStore('state');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return opened;
    }
    return {
      async summary() {
        const db = await database();
        return new Promise((resolve, reject) => {
          const request = db.transaction('state', 'readonly').objectStore('state').get('cache');
          request.onsuccess = () => resolve({...request.result, maxBytes}); request.onerror = () => reject(request.error);
        });
      },
      async append(pair) {
        const bytes = new TextEncoder().encode(JSON.stringify(pair)).byteLength;
        if (bytes > maxBytes) throw new Error('HTTP pair exceeds the local cache budget');
        const db = await database();
        return new Promise((resolve, reject) => {
          const tx = db.transaction(['pairs', 'state'], 'readwrite');
          const pairs = tx.objectStore('pairs'), states = tx.objectStore('state');
          const get = states.get('cache'); let sequence;
          get.onsuccess = () => {
            const state = get.result || {bytes: 0, count: 0, evicted: 0, lastSequence: 0, epoch: crypto.randomUUID()};
            const added = pairs.add({pair, bytes});
            added.onsuccess = () => {
              sequence = added.result; state.bytes += bytes; state.count++; state.lastSequence = sequence;
              const cursor = pairs.openCursor();
              cursor.onsuccess = () => {
                const row = cursor.result;
                if (row && (state.bytes > maxBytes || state.count > 5000)) {
                  state.bytes -= row.value.bytes; state.count--; state.evicted++;
                  state.evictedThrough = row.key; row.delete(); row.continue();
                } else states.put(state, 'cache');
              };
            };
          };
          tx.oncomplete = () => resolve(sequence);
          tx.onabort = tx.onerror = () => reject(tx.error || new Error('HTTP cache write failed'));
        });
      },
      async read({after = 0, limit = 20, run} = {}) {
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 5000)
          throw new Error('Invalid HTTP cache cursor');
        const db = await database();
        return new Promise((resolve, reject) => {
          const tx = db.transaction(['pairs', 'state'], 'readonly'), rows = [];
          let state, bytes = 0;
          const get = tx.objectStore('state').get('cache'); get.onsuccess = () => { state = get.result || {}; };
          const request = tx.objectStore('pairs').openCursor(IDBKeyRange.lowerBound(after, true));
          let cursor = after;
          request.onsuccess = () => {
            const row = request.result;
            if (!row) return;
            if (rows.length >= limit || (rows.length && bytes + row.value.bytes > 4 * 1024 * 1024)) return;
            cursor = row.key;
            if (!run || row.value.pair.run === run) {
              rows.push({sequence: row.key, pair: row.value.pair}); bytes += row.value.bytes;
            }
            row.continue();
          };
          tx.oncomplete = () => resolve({schema: 'treadway.http-page/1', pairs: rows, next: Math.max(cursor, state?.evictedThrough || 0),
            lastSequence: state?.lastSequence || 0, epoch: state?.epoch || null, bytes: state?.bytes || 0, maxBytes,
            evicted: state?.evicted || 0, gaps: after < (state?.evictedThrough || 0) ?
              [{reason: 'local_cache_expired', through: state.evictedThrough}] : []});
          tx.onabort = tx.onerror = () => reject(tx.error || new Error('HTTP cache read failed'));
        });
      },
      async recording(run) {
        const pairs = []; let after = 0, page;
        do { page = await this.read({after, run, limit: 100}); pairs.push(...page.pairs.map(row => row.pair));
          if (page.next <= after) break; after = page.next;
        } while (after < page.lastSequence);
        return {schema: 'treadway.http-capture/1', pairs, evicted: page.evicted, maxBytes};
      },
    };
  }
  root.TreadwayHttpStore = {createStore, MAX_BYTES};
  if (typeof module !== 'undefined' && module.exports) module.exports = root.TreadwayHttpStore;
})(typeof globalThis !== 'undefined' ? globalThis : this);
