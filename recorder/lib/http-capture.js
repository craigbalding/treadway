// Passive browser-visible HTTP, with no redaction, replay, or origin restriction.
(function (root) {
  'use strict';
  const MAX_BODY = 64 * 1024 * 1024;
  const headers = values => Object.entries(values || {}).flatMap(([name, value]) => String(value).split('\n').map(part => [name, part]));
  const rawHeaders = (text, values) => typeof text === 'string' ? text.split(/\r?\n/).slice(1).filter(Boolean).map(line => {
    const at = line.indexOf(':'); return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1).replace(/^ /, '')];
  }) : headers(values);
  class HttpCapture {
    constructor({chrome = root.chrome, store, onGap = () => undefined, maxBodyBytes = MAX_BODY} = {}) {
      Object.assign(this, {chrome, store, onGap, maxBodyBytes}); this.requests = new Map(); this.tasks = new Set();
      this.queue = Promise.resolve(); this.serial = 0; this.instance = crypto.randomUUID(); this.ignored = new Set();
    }
    start(run, context = {}) { this.run = run; this.context = {...context}; this.active = true; this.requests.clear(); this.ignored.clear(); }
    key(source, id) { return JSON.stringify([source.tabId, source.sessionId || '', id]); }
    track(task) {
      this.tasks.add(task); task.catch(error => Promise.resolve(this.onGap({reason: 'http_capture_failed', error: error.message})).catch(() => undefined))
        .finally(() => this.tasks.delete(task));
    }
    event(source, method, params, stepId) {
      if (!this.active || !['Network.requestWillBeSent', 'Network.requestWillBeSentExtraInfo',
        'Network.responseReceived', 'Network.responseReceivedExtraInfo', 'Network.loadingFinished', 'Network.loadingFailed'].includes(method) || !params.requestId) return;
      const key = this.key(source, params.requestId);
      const origin = this.chrome.runtime?.id ? 'chrome-extension://' + this.chrome.runtime.id + '/' : '';
      if (method === 'Network.requestWillBeSent' && origin &&
          [params.documentURL, params.initiator?.url, params.initiator?.stack?.callFrames?.[0]?.url]
            .some(url => typeof url === 'string' && url.startsWith(origin))) {
        this.requests.delete(key); this.ignored.add(key); return;
      }
      if (this.ignored.has(key)) {
        if (['Network.loadingFinished', 'Network.loadingFailed'].includes(method)) this.ignored.delete(key);
        return;
      }
      let state = this.requests.get(key);
      if (!state) {
        if (this.requests.size >= 4096) { this.onGap({reason: 'http_pending_limit'}); return; }
        state = {legs: [], requestExtras: [], responseExtras: []}; this.requests.set(key, state);
      }
      if (method === 'Network.requestWillBeSentExtraInfo') { state.requestExtras.push(params); state.headersReady?.(); return; }
      if (method === 'Network.responseReceivedExtraInfo') { state.responseExtras.push(params); state.headersReady?.(); return; }
      if (method === 'Network.requestWillBeSent') {
        if (!/^https?:/.test(params.request.url)) return;
        if (state.finishing) {state = {legs: [], requestExtras: [], responseExtras: []}; this.requests.set(key, state);}
        if (params.redirectResponse && state.legs.length) {
          const prior = state.legs.at(-1); prior.response = params.redirectResponse;
          prior.hasExtraInfo = params.redirectHasExtraInfo; prior.redirect = true;
        } else if (state.legs.length) {
          state.legs.at(-1).redirect = true;
        }
        state.legs.push({source: {...source}, requestId: params.requestId, request: params.request,
          frameId: params.frameId, documentURL: params.documentURL, initiator: params.initiator,
          observed_at: params.wallTime ? new Date(params.wallTime * 1000).toISOString() : new Date().toISOString(),
          start: params.timestamp, run: this.run, recordingContext: {...this.context}, stepId, serial: ++this.serial});
        return;
      }
      const leg = state.legs.at(-1);
      if (!leg) return;
      if (method === 'Network.responseReceived') { leg.response = params.response; leg.hasExtraInfo = params.hasExtraInfo; return; }
      if (method !== 'Network.loadingFinished' && method !== 'Network.loadingFailed') return;
      if (state.finishing) return;
      state.finishing = true;
      const task = this.finish(state, params, method === 'Network.loadingFailed').finally(() => {
        if (this.requests.get(key) === state) this.requests.delete(key);
      });
      this.track(task);
    }
    async body(leg, response, unavailable) {
      if (unavailable) return {capture_state: 'uncaptured', gap: unavailable};
      const request = leg.request;
      if (!response && typeof request.postData !== 'string' && !request.hasPostData) return {capture_state: 'absent', body_length: 0};
      if (response && (request.method === 'HEAD' || [204, 304].includes(leg.response?.status))) return {capture_state: 'absent', body_length: 0};
      try {
        let timer;
        const value = !response && typeof request.postData === 'string' ? {postData: request.postData} :
          await Promise.race([this.chrome.debugger.sendCommand(leg.source, response ? 'Network.getResponseBody' : 'Network.getRequestPostData', {requestId: leg.requestId}),
            new Promise((_, reject) => {timer = setTimeout(() => reject(new Error('body_read_timeout')), 10000);})]).finally(() => clearTimeout(timer));
        const text = response ? value.body : value.postData;
        if (typeof text !== 'string') throw new Error('body_not_returned');
        const encoded = response && value.base64Encoded;
        const length = encoded ? Math.floor(text.length * 3 / 4) - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0) : new TextEncoder().encode(text).length;
        if (length > this.maxBodyBytes) return {capture_state: 'uncaptured', gap: 'Body exceeds the local capture budget', observed_body_length: length, body_limit_bytes: this.maxBodyBytes};
        return {capture_state: 'captured', body_length: length, [encoded ? 'body_base64' : 'body_text']: text};
      } catch (_) { return {capture_state: 'uncaptured', gap: 'Chrome did not make this body available'}; }
    }
    async finish(state, ended = {}, failed = false, interrupted = false) {
      // Fetch while the target remains attached. Header extras are assigned in
      // protocol order, including redirect legs; never match by URL/timestamp.
      const bodies = await Promise.all(state.legs.map(async leg => {
        const unavailable = leg.redirect ? 'Chrome does not expose redirect response bodies' :
          failed ? 'Request loading failed: ' + (ended.errorText || 'unknown error') : interrupted ? 'Recording stopped before this response completed' : null;
        return Promise.all([this.body(leg, false, leg.redirect && leg.request.hasPostData && typeof leg.request.postData !== 'string' ? 'Redirect request body was unavailable' : null),
          this.body(leg, true, unavailable)]);
      }));
      const expected = state.legs.filter(leg => leg.hasExtraInfo).length;
      if (state.requestExtras.length < expected || state.responseExtras.length < expected) await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        state.headersReady = () => { if (state.requestExtras.length >= expected && state.responseExtras.length >= expected) {clearTimeout(timer); resolve();} };
      });
      const operation = async () => {
        let responseIndex = 0;
        const completeExtras = state.requestExtras.length === expected && state.responseExtras.length === expected;
        for (let index = 0; index < state.legs.length; index++) {
          const leg = state.legs[index], response = leg.response || {};
          const requestExtra = completeExtras && leg.hasExtraInfo ? state.requestExtras[responseIndex] : null;
          const responseExtra = completeExtras && leg.hasExtraInfo ? state.responseExtras[responseIndex++] : null;
          const [request_body, response_body] = bodies[index];
          const gaps = [request_body.gap, response_body.gap].filter(Boolean);
          if (leg.hasExtraInfo && !completeExtras) gaps.push('Chrome extra header sequence was incomplete; only base headers are shown');
          const id = 'browser:' + this.instance + ':' + leg.serial;
          await this.store.append({schema: 'treadway.http-pair/1', id, run: leg.run, observed_at: leg.observed_at,
            context: {...leg.recordingContext, run: leg.run, step_id: leg.stepId, tab_id: leg.source.tabId, frame_id: leg.frameId,
              session_id: leg.source.sessionId || '', document_url: leg.documentURL, initiator: leg.initiator},
            capture: {flow: {request_id: id, request_id_source: 'browser_cdp', method: leg.request.method,
              full_url: leg.request.url, status_code: response.status ?? null, reason: response.statusText || '',
              request_headers_json: headers(requestExtra?.headers || leg.request.headers),
              response_headers_json: rawHeaders(responseExtra?.headersText || response.headersText, responseExtra?.headers || response.headers),
              ...(responseExtra?.headersText || response.headersText ? {response_headers_text: responseExtra?.headersText || response.headersText} : {}),
              ...(responseExtra?.statusCode != null ? {network_status_code: responseExtra.statusCode} : {}),
              request_headers_source: 'browser_cdp_fields', response_headers_source: responseExtra?.headersText || response.headersText ? 'browser_cdp_headers_text' : 'browser_cdp_fields',
              response_content_type: response.mimeType || null, from_cache: !!(response.fromDiskCache || response.fromServiceWorker),
              request_content_type: headers(requestExtra?.headers || leg.request.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] || null,
              ...(Number.isFinite(ended.timestamp) && Number.isFinite(leg.start) ? {duration_ms: Math.max(0, (ended.timestamp - leg.start) * 1000)} : {})},
              request_body, response_body}, gaps,
            observation: 'Unmasked browser-visible HTTP headers and decoded bodies; not TLS bytes or wire encodings'});
        }
      };
      this.queue = this.queue.catch(() => undefined).then(operation); await this.queue;
    }
    async stop() {
      this.active = false;
      await Promise.allSettled([...this.tasks]);
      for (const state of this.requests.values()) if (state.legs.length && !state.finishing) {
        await this.finish(state, {}, false, true).catch(error => this.onGap({reason: 'http_capture_failed', error: error.message}));
      }
      this.requests.clear(); this.ignored.clear(); await this.queue.catch(() => undefined);
    }
  }
  root.TreadwayHttpCapture = {HttpCapture};
  if (typeof module !== 'undefined' && module.exports) module.exports = root.TreadwayHttpCapture;
})(typeof globalThis !== 'undefined' ? globalThis : this);
