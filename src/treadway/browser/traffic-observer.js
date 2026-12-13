'use strict';

// Opt-in full traffic observation on one explicitly owned page/session and
// origin. TargetMonitor remains metadata-only. Evidence never drives actions.
const crypto = require('node:crypto');
const {DEFAULT_RESPONSE_BODY_BYTES} = require('./limits.js');

function pairs(headers) {
  return Object.entries(headers || {}).flatMap(([name, value]) => String(value).split('\n').map(part => [name, part]));
}
function rawHeaders(text, fallback) {
  if (typeof text !== 'string') return pairs(fallback);
  return text.split(/\r?\n/).slice(1).filter(Boolean).map(line => {
    const index = line.indexOf(':');
    return index < 0 ? [line, ''] : [line.slice(0, index), line.slice(index + 1).replace(/^ /, '')];
  });
}
function bodyRecord(text, encoded, maxBytes, side = 'response') {
  const bytes = Buffer.from(text, encoded ? 'base64' : 'utf8');
  const truncated = bytes.length > maxBytes, retained = bytes.subarray(0, maxBytes);
  return {capture_state: 'captured', body_base64: retained.toString('base64'),
    ...(!encoded && !truncated ? {body_text: text} : {}), body_length: retained.length,
    [side + '_body_truncated']: truncated, ...(truncated ? {body_limit_bytes: maxBytes} : {})};
}

class TrafficObserver {
  constructor(session, {origin, context = {}, record, maxBodyBytes = DEFAULT_RESPONSE_BODY_BYTES,
    maxPending = 4096, captureId = crypto.randomUUID()} = {}) {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || typeof record !== 'function')
      throw new Error('explicit_traffic_origin_and_private_sink_required');
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0 || !Number.isSafeInteger(maxPending) || maxPending <= 0)
      throw new Error('explicit_traffic_capture_budget_required');
    this.cdp = session.cdp || session; this.origin = origin; this.context = {...context};
    if ((session.capabilities?.remote || this.cdp.capabilities?.remote) &&
        session.capabilities?.fullTrafficObservation !== true && this.cdp.capabilities?.fullTrafficObservation !== true)
      throw new Error('remote_full_traffic_observation_unsupported');
    this.record = record; this.maxBodyBytes = maxBodyBytes; this.maxPending = maxPending; this.captureId = captureId;
    this.requests = new Map(); this.sockets = new Map(); this.tasks = new Set(); this.listeners = [];
    this.active = false; this.complete = true; this.errors = []; this.events = 0; this.serial = 0;
    this.limits = ['Observation starts after attachment; earlier traffic is unavailable',
      'Only this attached page/session is observed; other tabs, child targets and workers need their own observer',
      'CDP exposes decoded HTTP bodies and browser header fields, not wire encodings or exact HTTP header whitespace',
      'Multipart request file content may be omitted by CDP',
      'Messages on connections created before attachment may be absent',
      'User/tab labels describe declared browsing context, not independently verified principals or action causality'];
  }
  scoped(value, websocket = false) {
    try {
      const url = new URL(value);
      if (websocket) url.protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol;
      return url.origin === this.origin;
    } catch { return false; }
  }
  emit(event) {
    event = {id: this.captureId + ':' + (++this.serial), observed_at: new Date().toISOString(), context: {...this.context}, ...event};
    try { this.record(event); this.events++; }
    catch { this.complete = false; this.errors.push('traffic_sink_write_failed'); }
    return event;
  }
  gap(note, extra = {}) {
    this.complete = false;
    this.emit({kind: 'gap', url: this.origin, gaps: [note], ...extra});
  }
  listen(type, handler) {
    const listener = event => {
      if (!this.active) return;
      try { handler(event); } catch { this.gap('Traffic event processing failed', {event_type: type}); }
    };
    this.cdp.on(type, listener); this.listeners.push(() => this.cdp.off(type, listener));
  }
  track(task) {
    this.tasks.add(task);
    task.catch(() => this.gap('A body capture task could not finish')).finally(() => this.tasks.delete(task));
  }
  request(event) {
    const previous = this.requests.get(event.requestId);
    if (previous) {
      if (event.redirectResponse) previous.response = event.redirectResponse;
      this.track(this.finish(previous, {state: 'uncaptured', gap: 'Redirect response body unavailable from CDP'}));
      this.requests.delete(event.requestId);
    }
    if (!this.scoped(event.request.url)) return;
    if (this.requests.size >= this.maxPending) {
      this.gap('Pending request capture limit reached', {limit: this.maxPending}); return;
    }
    const request = {id: event.requestId, request: event.request, start: event.timestamp,
      wallTime: event.wallTime, frameId: event.frameId, documentURL: event.documentURL,
      initiatorType: event.initiator?.type};
    this.requests.set(event.requestId, request);
  }
  async finish(entry, {state, gap, ended} = {}) {
    const request = entry.request, response = entry.response || {};
    const gaps = gap ? [gap] : [];
    let requestBody = {capture_state: request.hasPostData ? 'uncaptured' : 'absent', body_length: 0};
    let responseBody = {capture_state: state || 'uncaptured'};
    if (typeof request.postData === 'string') requestBody = bodyRecord(request.postData, false, this.maxBodyBytes, 'request');
    else if (request.hasPostData) {
      try {
        const observed = await this.cdp.send('Network.getRequestPostData', {requestId: entry.id}, {timeoutMs: 10000});
        if (typeof observed.postData !== 'string') throw new Error('request_body_unavailable');
        requestBody = bodyRecord(observed.postData, false, this.maxBodyBytes, 'request');
      } catch { gaps.push('Request body unavailable from CDP'); }
    }
    if (!state && response.status != null) {
      try {
        const observed = await this.cdp.send('Network.getResponseBody', {requestId: entry.id}, {timeoutMs: 30000});
        if (typeof observed.body !== 'string') throw new Error('response_body_unavailable');
        responseBody = bodyRecord(observed.body, !!observed.base64Encoded, this.maxBodyBytes);
      } catch {
        responseBody = {capture_state: request.method === 'HEAD' || [204, 304].includes(response.status) ? 'absent' : 'uncaptured'};
        if (responseBody.capture_state !== 'absent') gaps.push('Response body unavailable from CDP');
      }
    }
    const requestHeaders = entry.requestExtra?.headers || request.headers;
    const responseHeaders = rawHeaders(entry.responseExtra?.headersText || response.headersText,
      entry.responseExtra?.headers || response.headers);
    const contentType = response.mimeType || responseHeaders.find(([key]) => key.toLowerCase() === 'content-type')?.[1];
    if (gaps.length || requestBody.request_body_truncated || responseBody.response_body_truncated) this.complete = false;
    const context = {...this.context, frame_id: entry.frameId, document_url: entry.documentURL,
      initiator_type: entry.initiatorType};
    this.emit({kind: 'http', url: request.url, context,
      ...(entry.wallTime ? {observed_at: new Date(entry.wallTime * 1000).toISOString()} : {}),
      ...(Number.isFinite(ended) && Number.isFinite(entry.start) ? {duration_ms: Math.max(0, (ended - entry.start) * 1000)} : {}),
      browser_timestamp: entry.start, gaps,
      capture: {flow: {request_id: this.captureId + ':' + entry.id, method: request.method, full_url: request.url,
        status_code: response.status ?? null, reason: response.statusText || '',
        request_headers_json: pairs(requestHeaders), response_headers_json: response.status == null ? null : responseHeaders,
        response_content_type: contentType || null, request_content_type: pairs(requestHeaders).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || null,
        request_headers_source: 'browser_cdp_fields', response_headers_source: entry.responseExtra?.headersText ? 'browser_cdp_headers_text' : 'browser_cdp_fields'},
        request_body: requestBody, response_body: responseBody}, capture_limits: this.limits});
  }
  socketFrame(event, direction) {
    const socket = this.sockets.get(event.requestId);
    if (!socket) return;
    const frame = event.response || {}, opcode = frame.opcode;
    if (typeof frame.payloadData !== 'string') { this.gap('WebSocket frame content unavailable', {url: socket.url}); return; }
    const encoded = opcode !== 1, bytes = Buffer.from(frame.payloadData, encoded ? 'base64' : 'utf8');
    const truncated = bytes.length > this.maxBodyBytes, retained = bytes.subarray(0, this.maxBodyBytes);
    if (truncated) this.complete = false;
    this.emit({kind: 'ws', url: socket.url, direction, browser_timestamp: event.timestamp,
      gaps: truncated ? ['WebSocket payload truncated at ' + this.maxBodyBytes + ' bytes'] : [],
      message: {connection_id: socket.id, url: socket.url, direction, opcode, mask: frame.mask,
        byte_length: retained.length, payload_base64: retained.toString('base64'),
        ...(!encoded && !truncated ? {text: frame.payloadData} : {}), truncated}, capture_limits: this.limits});
  }
  async start() {
    if (this.active) throw new Error('traffic_observer_already_started');
    this.active = true;
    this.listen('Network.requestWillBeSent', event => this.request(event));
    this.listen('Network.requestWillBeSentExtraInfo', event => { const entry = this.requests.get(event.requestId); if (entry) entry.requestExtra = event; });
    this.listen('Network.responseReceived', event => { const entry = this.requests.get(event.requestId); if (entry) entry.response = event.response; });
    this.listen('Network.responseReceivedExtraInfo', event => { const entry = this.requests.get(event.requestId); if (entry) entry.responseExtra = event; });
    this.listen('Network.loadingFinished', event => {
      const entry = this.requests.get(event.requestId); if (!entry || entry.finishing) return;
      entry.finishing = true;
      this.track(this.finish(entry, {ended: event.timestamp}).finally(() => {
        if (this.requests.get(event.requestId) === entry) this.requests.delete(event.requestId);
      }));
    });
    this.listen('Network.loadingFailed', event => {
      const entry = this.requests.get(event.requestId); if (!entry || entry.finishing) return;
      entry.finishing = true;
      this.track(this.finish(entry, {state: 'uncaptured', gap: 'HTTP loading failed: ' + (event.errorText || 'unknown'), ended: event.timestamp}).finally(() => {
        if (this.requests.get(event.requestId) === entry) this.requests.delete(event.requestId);
      }));
    });
    this.listen('Network.webSocketCreated', event => {
      if (!this.scoped(event.url, true)) return;
      if (this.sockets.size >= this.maxPending) { this.gap('WebSocket connection capture limit reached', {limit: this.maxPending}); return; }
      this.sockets.set(event.requestId, {id: this.captureId + ':ws:' + event.requestId, url: event.url});
    });
    this.listen('Network.webSocketFrameSent', event => this.socketFrame(event, 'sent'));
    this.listen('Network.webSocketFrameReceived', event => this.socketFrame(event, 'received'));
    this.listen('Network.webSocketFrameError', event => { const socket = this.sockets.get(event.requestId); if (socket) this.gap('WebSocket frame error: ' + event.errorMessage, {url: socket.url, connection_id: socket.id}); });
    this.listen('Network.webSocketClosed', event => this.sockets.delete(event.requestId));
    try {
      await this.cdp.send('Network.enable', {maxTotalBufferSize: Math.min(this.maxBodyBytes * 4, 256 * 1024 * 1024),
        maxResourceBufferSize: this.maxBodyBytes, maxPostDataSize: this.maxBodyBytes});
      this.emit({kind: 'gap', url: this.origin, gaps: ['Observation began here; traffic before attachment is unavailable'], capture_limits: this.limits});
      return this;
    } catch (error) { await this.close(); throw error; }
  }
  async close() {
    this.active = false;
    for (const remove of this.listeners) remove(); this.listeners = [];
    await Promise.allSettled([...this.tasks]);
    for (const entry of this.requests.values()) await this.finish(entry, {state: 'uncaptured', gap: 'Observation stopped before request loading completed'});
    this.requests.clear(); this.sockets.clear();
    return {complete: this.complete, events: this.events, errors: [...this.errors], limits: this.limits};
  }
}
module.exports = {TrafficObserver, bodyRecord};

// A caller owns this foreground process and its browser lifecycle. Connection
// credentials are read from a private file and never printed or put in argv.
if (require.main === module) {
  const fs = require('node:fs');
  const {connectSession} = require('./connection.js');
  (async () => {
    const args = process.argv.slice(2), options = {};
    for (let index = 0; index < args.length; index += 2) options[args[index].replace(/^--/, '')] = args[index + 1];
    if (!options.config || !options.output) throw new Error('private_capture_config_and_output_required');
    const config = JSON.parse(fs.readFileSync(options.config, 'utf8'));
    const connection = config.connection;
    const session = await connectSession(connection);
    const descriptor = fs.openSync(options.output, 'a', 0o600); fs.fchmodSync(descriptor, 0o600);
    let failed = false;
    const observer = new TrafficObserver(session, {origin: config.origin, context: config.context,
      captureId: config.captureId, ...(config.maxBodyBytes ? {maxBodyBytes: config.maxBodyBytes} : {}),
      record: event => { try { fs.writeSync(descriptor, JSON.stringify(event) + '\n'); } catch (error) { failed = true; throw error; } }});
    let closing = false, heartbeat;
    const stop = async () => {
      if (closing) return; closing = true; clearInterval(heartbeat);
      const result = await observer.close(); session.close(); fs.closeSync(descriptor);
      process.exitCode = failed || !result.complete ? 2 : 0;
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    await observer.start();
    heartbeat = setInterval(async () => {
      try { await session.cdp.send('Page.getFrameTree', {}, {timeoutMs: 5000}); }
      catch { observer.gap('Browser observation connection ended; subsequent traffic is unavailable'); await stop(); }
    }, 10000);
    // Readiness contains no browser connection values or captured application data.
    process.stdout.write(JSON.stringify({status: 'observing', capture: observer.captureId}) + '\n');
    session.cdp.on?.('close', stop);
  })().catch(error => { process.stderr.write('traffic_observation_incomplete: ' + error.name + '\n'); process.exitCode = 1; });
}
