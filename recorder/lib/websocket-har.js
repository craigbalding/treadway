// WebSocket-only Chrome HAR derived from the recorder's unmodified CDP journal.
(function (root) {
  'use strict';

  const methods = {
    created: 'Network.webSocketCreated',
    request: 'Network.webSocketWillSendHandshakeRequest',
    response: 'Network.webSocketHandshakeResponseReceived',
    sent: 'Network.webSocketFrameSent',
    received: 'Network.webSocketFrameReceived',
    error: 'Network.webSocketFrameError',
    closed: 'Network.webSocketClosed',
  };
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const epoch = value => {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(time) ? time / 1000 : null;
  };
  const headers = values => Object.entries(values || {}).map(([name, value]) => ({ name, value: String(value) }));
  const header = (values, name) => Object.entries(values || {}).find(([key]) => key.toLowerCase() === name)?.[1];

  function serialize(events, { run, startedAt, stoppedAt, version = '', gaps = [] } = {}) {
    if (!Array.isArray(events)) throw new TypeError('WebSocket events must be an array');
    // Raw CDP payloads never pass through the journal's credential scrubber.
    // Keep every property, including future protocol additions, independently
    // of what Chrome's HAR format can represent.
    const raw = structuredClone(events);
    const connections = new Map(), unrepresented = [];
    for (const row of raw) {
      const requestId = row.params?.requestId;
      if (requestId === undefined || requestId === null) {
        unrepresented.push(row.id);
        continue;
      }
      const key = JSON.stringify([row.run ?? run ?? null, row.tabId ?? null, row.sessionId ?? '', row.targetId ?? null, requestId]);
      if (!connections.has(key)) connections.set(key, []);
      connections.get(key).push(row);
    }
    const entries = [];
    for (const rows of connections.values()) {
      const created = rows.find(row => row.method === methods.created && typeof row.params.url === 'string');
      const request = rows.find(row => row.method === methods.request);
      const response = [...rows].reverse().find(row => row.method === methods.response);
      const anchor = rows.find(row => row.method === methods.request &&
        finite(row.params.timestamp) && finite(row.params.wallTime));
      const clock = row => anchor && finite(row.params?.timestamp) ? {
        time: anchor.params.wallTime + row.params.timestamp - anchor.params.timestamp,
        source: 'handshake_wall_time',
      } : { time: epoch(row.receivedAt), source: 'received_at' };
      const start = anchor ? anchor.params.wallTime : epoch(created?.receivedAt) ?? epoch(rows[0]?.receivedAt) ?? epoch(startedAt);
      // Unknown connection URLs and unavailable clocks remain raw evidence;
      // inventing a URL or date would make an imported HAR misleading.
      if (!created || !Number.isFinite(start)) {
        unrepresented.push(...rows.map(row => row.id));
        continue;
      }
      const requestFields = request?.params.request || {};
      const responseFields = response?.params.response || {};
      const requestHeaders = requestFields.headers || responseFields.requestHeaders || {};
      const requestLine = (responseFields.requestHeadersText || '').split(/\r?\n/, 1)[0].match(/^(\S+) \S+ (HTTP\/\S+)$/);
      const responseLine = (responseFields.headersText || '').split(/\r?\n/, 1)[0].match(/^(HTTP\/\S+) /);
      let queryString = [];
      try { queryString = [...new URL(created.params.url).searchParams].map(([name, value]) => ({ name, value })); }
      catch (_) { /* The original URL remains intact even if it cannot be parsed. */ }
      const startTick = request?.params.timestamp;
      const responseTick = response?.params.timestamp;
      const handshakeMs = finite(startTick) && finite(responseTick) ? Math.max(0, (responseTick - startTick) * 1000) : -1;
      const timingSources = [];
      const messages = [];
      for (const row of rows) {
        if (row.method !== methods.sent && row.method !== methods.received) continue;
        const frame = row.params.response || {};
        if (typeof frame.payloadData !== 'string' || !finite(frame.opcode)) {
          unrepresented.push(row.id);
          continue;
        }
        const observed = clock(row);
        if (!finite(observed.time)) {
          unrepresented.push(row.id);
          continue;
        }
        messages.push({ type: row.method === methods.sent ? 'send' : 'receive',
          time: observed.time, opcode: frame.opcode, data: frame.payloadData });
        timingSources.push({ eventId: row.id, source: observed.source });
      }
      entries.push({
        startedDateTime: new Date(start * 1000).toISOString(), time: handshakeMs,
        request: {
          method: requestFields.method || header(requestHeaders, ':method') || requestLine?.[1] || '',
          url: created.params.url, httpVersion: requestFields.httpVersion || requestLine?.[2] || '',
          cookies: [], headers: headers(requestHeaders), queryString, headersSize: -1, bodySize: -1,
        },
        response: {
          status: finite(responseFields.status) ? responseFields.status : 0,
          statusText: typeof responseFields.statusText === 'string' ? responseFields.statusText : '',
          httpVersion: responseFields.protocol || responseLine?.[1] || '',
          cookies: [], headers: headers(responseFields.headers),
          content: { size: -1, mimeType: String(header(responseFields.headers, 'content-type') || '') },
          redirectURL: String(header(responseFields.headers, 'location') || ''), headersSize: -1, bodySize: -1,
        },
        cache: {}, timings: { blocked: -1, dns: -1, connect: -1, send: -1, wait: handshakeMs, receive: -1, ssl: -1 },
        _resourceType: 'websocket', _webSocketMessages: messages,
        _treadway: {
          connection: { run: created.run ?? run ?? null, tabId: created.tabId ?? null,
            sessionId: created.sessionId ?? '', ...(created.targetId !== undefined ? { targetId: created.targetId } : {}),
            requestId: created.params.requestId },
          eventIds: rows.map(row => row.id), timingSources,
          errors: rows.filter(row => row.method === methods.error).map(row => ({ eventId: row.id, params: row.params })),
          closes: rows.filter(row => row.method === methods.closed).map(row => ({ eventId: row.id, params: row.params })),
          notObserved: [!request && 'handshake_request', !response && 'handshake_response',
            !anchor && 'handshake_wall_clock'].filter(Boolean),
        },
      });
    }
    return { log: { version: '1.2', creator: { name: 'Treadway Flow Recorder', version }, entries,
      _treadway: { format: 'treadway-websockets/1', run: run ?? null,
        observedWindow: { startedAt: startedAt ?? null, stoppedAt: stoppedAt ?? null },
        coverage: 'Browser CDP WebSocket observations during recording; decoded messages, not TLS wire frames or fragmentation.',
        events: raw, gaps: structuredClone(gaps), unrepresentedEventIds: [...new Set(unrepresented)] } } };
  }

  root.TreadwayWebSocketHAR = { serialize };
  if (typeof module !== 'undefined' && module.exports) module.exports = { serialize };
})(typeof globalThis !== 'undefined' ? globalThis : this);
