// Observes WebSocket CDP events only for the current human recording.
(function (root) {
  'use strict';
  class WebSocketCapture {
    constructor({ chrome = root.chrome, store, httpCapture = null, onGap = () => undefined } = {}) {
      this.httpCapture = httpCapture;
      this.chrome = chrome; this.store = store; this.onGap = onGap;
      this.active = false; this.run = null; this.stepId = null; this.queue = Promise.resolve();
      this.targets = new Map(); this.attaching = new Map(); this.initializing = new Set(); this.connections = new Set();
      this.failures = []; this.excluded = new Set();
      this.controls = new Set();
      chrome.debugger?.onEvent.addListener((source, method, params) => this.event(source, method, params));
      chrome.debugger?.onDetach.addListener((source, reason) => {
        if (!this.active || !this.targets.has(source.tabId)) return;
        this.targets.delete(source.tabId);
        this.excluded.add(source.tabId);
        if (reason !== 'target_closed') {
          const run = this.run;
          if (this.recordWebSockets) this.enqueue(() => this.store.exclude(run, source.tabId));
          else this.chrome.storage?.session.set({httpObserverExcluded: {run, tabs: [...this.excluded]}});
          this.gap('debugger_detached', { tabId: source.tabId, detachReason: reason });
        }
      });
      chrome.tabs.onCreated?.addListener(tab => { if (this.active) this.attach(tab, true); });
      chrome.tabs.onUpdated?.addListener((_id, _change, tab) => { if (this.active) this.attach(tab, true); });
    }
    enqueue(operation, run = this.run) {
      const task = this.queue.then(operation);
      this.queue = task.catch(error => this.storageFailure(error, run));
      return this.queue;
    }
    async storageFailure(error, run = this.run) {
      if (run !== this.run) {
        await Promise.resolve(this.onGap({ run, reason: 'websocket_storage_failed', at: new Date().toISOString(), error: error.message, failedWrites: 1 })).catch(() => undefined);
        return;
      }
      if (this.failures.length) { this.failures[0].failedWrites++; return; }
      const gap = { run, reason: 'websocket_storage_failed', at: new Date().toISOString(), error: error.message, failedWrites: 1 };
      this.failures.push(gap);
      await Promise.resolve(this.onGap(gap)).catch(() => undefined);
    }
    gap(reason, details = {}, run = this.run) {
      const gap = { run, reason, ...details, at: new Date().toISOString() };
      if (!this.recordWebSockets && this.httpCapture) {Promise.resolve(this.httpCapture.onGap(gap)).catch(() => undefined); return;}
      this.enqueue(async () => { await this.store.gap(run, gap); await this.onGap(gap); }, run);
    }
    async configure(source, run = this.run) {
      if (!this.active || this.run !== run) return;
      await this.chrome.debugger.sendCommand(source, 'Network.enable', this.httpCapture ? {
        maxTotalBufferSize: 256 * 1024 * 1024, maxResourceBufferSize: 64 * 1024 * 1024, maxPostDataSize: 64 * 1024 * 1024,
      } : undefined);
      if (!this.active || this.run !== run) return;
      try {
        await this.chrome.debugger.sendCommand(source, 'Target.setAutoAttach', {
          autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
          filter: [{ type: 'iframe', exclude: false }, { type: 'worker', exclude: false },
            { type: 'shared_worker', exclude: false }, { type: 'service_worker', exclude: false }, { exclude: true }],
        });
      } catch (error) { this.gap('child_target_capture_unavailable', { tabId: source.tabId, sessionId: source.sessionId || '', error: error.message }, run); }
    }
    attach(tab, late = false, recovering = false) {
      // pendingUrl describes the navigation Chrome intends to commit, not a
      // currently attachable HTTP target. Its committed update will return.
      if (!this.active || this.excluded.has(tab.id) || !/^https?:/.test(tab.url || '') || this.targets.has(tab.id)) return Promise.resolve();
      if (this.attaching.has(tab.id)) {
        // A committed/loading update can arrive while an earlier attempt is
        // failing. Reconcile this observed update after that attempt finishes;
        // do not lose it, and do not retry without a new browser event.
        return this.attaching.get(tab.id).then(() => this.attach(tab, late, recovering));
      }
      const run = this.run;
      const task = (async () => {
        const source = { tabId: tab.id };
        try {
          if (recovering) {
            try { await this.chrome.debugger.sendCommand(source, 'Network.enable'); }
            catch (_) { await this.chrome.debugger.attach(source, '1.3'); }
          } else await this.chrome.debugger.attach(source, '1.3');
          if (!this.active || this.run !== run) { await this.chrome.debugger.detach(source); return; }
          this.targets.set(tab.id, new Set(['']));
          this.initializing.add(tab.id);
          await this.configure(source, run);
          if (late) this.gap('new_tab_attachment_window', { tabId: tab.id,
            detail: 'The tab began opening before observation attached; earliest messages may be unavailable.' }, run);
        } catch (error) {
          if (this.run !== run) return;
          this.gap('debugger_attach_failed', { tabId: tab.id, url: tab.url || '', pendingUrl: tab.pendingUrl || '',
            tabStatus: tab.status || '', error: error.message });
          if (this.targets.has(tab.id)) {
            this.targets.delete(tab.id);
            await this.chrome.debugger.detach(source).catch(() => undefined);
          }
        } finally { this.initializing.delete(tab.id); }
      })().finally(() => { if (this.attaching.get(tab.id) === task) this.attaching.delete(tab.id); });
      this.attaching.set(tab.id, task);
      return task;
    }
    event(source, method, params = {}) {
      if (!this.active || !this.targets.has(source.tabId)) return;
      if (method === 'Target.attachedToTarget') {
        const run = this.run;
        const child = { tabId: source.tabId, sessionId: params.sessionId };
        this.targets.get(source.tabId).add(params.sessionId);
        if (!this.initializing.has(source.tabId)) this.gap('child_target_attachment_window', {
          tabId: source.tabId, sessionId: params.sessionId,
          detail: 'The child target was already running when observation attached.' });
        // Observe without pausing or running code in the application/worker.
        const task = this.configure(child, run).catch(error => {
          this.gap('child_target_capture_failed', { tabId: source.tabId, sessionId: params.sessionId, error: error.message }, run);
        }).finally(() => this.controls.delete(task));
        this.controls.add(task);
        return;
      }
      this.httpCapture?.event(source, method, params, this.stepId);
      if (!this.recordWebSockets || !method.startsWith('Network.webSocket')) return;
      const row = { run: this.run, tabId: source.tabId, sessionId: source.sessionId || '',
        ...(source.targetId ? { targetId: source.targetId } : {}), method, params,
        receivedAt: new Date().toISOString(), stepId: this.stepId };
      const key = JSON.stringify([row.tabId, row.sessionId, row.targetId || '', params.requestId]);
      if (method === 'Network.webSocketCreated') this.connections.add(key);
      this.enqueue(() => this.store.append(row));
      if (/^Network\.webSocketFrame(Sent|Received)$/.test(method) && !this.connections.has(key)) {
        this.connections.add(key);
        this.gap('connection_metadata_unavailable', { tabId: row.tabId, sessionId: row.sessionId, requestId: params.requestId,
          detail: 'Message retained; connection URL and handshake were not observed.' });
      }
      if (method === 'Network.webSocketClosed') this.connections.delete(key);
    }
    async start(run, startedAt, stepId, { recovering = false, recordWebSockets = true, captureContext = {} } = {}) {
      this.recordWebSockets = recordWebSockets; this.httpCapture?.start(run, captureContext);
      this.run = run; this.stepId = stepId; this.failures = []; this.connections.clear();
      this.excluded.clear();
      try {
        if (recordWebSockets) {
          const saved = await this.store.start(run, startedAt);
          if (recovering) this.excluded = new Set(saved.excludedTabs || []);
        } else if (recovering) {
          const saved = await this.chrome.storage?.session.get('httpObserverExcluded');
          if (saved?.httpObserverExcluded?.run === run) this.excluded = new Set(saved.httpObserverExcluded.tabs || []);
        }
      }
      catch (error) { await this.storageFailure(error); }
      this.active = true;
      if (!this.chrome.debugger) { this.gap('debugger_unavailable'); return; }
      if (recovering) this.gap('observer_restarted', { detail: 'Observation was interrupted by a recorder worker restart.' });
      const tabs = await this.chrome.tabs.query({});
      await Promise.all(tabs.map(tab => this.attach(tab, false, recovering)));
      await this.queue;
    }
    async stop() {
      if (!this.run) return null;
      this.active = false; // No message arriving after Stop enters the recording.
      await Promise.allSettled([...this.attaching.values()]);
      await Promise.allSettled([...this.controls]);
      await this.httpCapture?.stop();
      const tabs = [...this.targets.keys()]; this.targets.clear();
      await Promise.all(tabs.map(tabId => this.chrome.debugger.detach({ tabId }).catch(error => {
        this.gap('debugger_detach_failed', { tabId, error: error.message });
      })));
      await this.queue;
      if (this.recordWebSockets) await this.enqueue(() => this.store.stop(this.run, new Date().toISOString()));
      return this.summary();
    }
    async summary() {
      if (!this.recordWebSockets) return {enabled: false, status: 'not_started', eventCount: 0, messageCount: 0, gapCount: 0};
      let summary;
      try { summary = await this.store.summary(this.run); } catch (_) {}
      return { ...(summary || { run: this.run, enabled: true, status: this.active ? 'recording' : 'stopped', eventCount: 0, messageCount: 0, gaps: [] }),
        enabled: this.recordWebSockets,
        ...(this.failures.length ? { storageFailures: [...this.failures], complete: false } : {}) };
    }
  }
  root.TreadwayWebSocketCapture = { WebSocketCapture };
  if (typeof module !== 'undefined' && module.exports) module.exports = { WebSocketCapture };
})(typeof globalThis !== 'undefined' ? globalThis : this);
