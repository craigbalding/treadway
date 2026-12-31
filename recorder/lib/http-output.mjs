// Private bounded local handoff. Bodies are immutable files, read only on inspection.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export const MAX_BYTES = 256 * 1024 * 1024;
export function openHttpOutput(directory, source, {maxBytes = MAX_BYTES} = {}) {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const indexFile = path.join(directory, 'index.json');
  let state = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) :
    {format: 'treadway.http-cache/1', entries: [], bytes: 0, evicted: 0, cursor: 0, source};
  if (state.format !== 'treadway.http-cache/1' || JSON.stringify(state.source) !== JSON.stringify(source))
    throw new Error('HTTP output belongs to another browser source');
  function atomic(file, bytes) {
    const temporary = file + '.' + process.pid + '.tmp';
    const fd = fs.openSync(temporary, 'w', 0o600);
    try {fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    fs.renameSync(temporary, file);
  }
  return {
    get cursor() {return state.cursor;},
    append(page) {
      if (page.schema !== 'treadway.http-page/1' || !Array.isArray(page.pairs)) throw new Error('Invalid HTTP capture page');
      if (state.epoch && state.epoch !== page.epoch) throw new Error('Browser HTTP cache was reset; use a new output directory');
      const entries = [...state.entries], expired = [];
      let bytes = state.bytes;
      for (const {pair} of page.pairs) {
        if (pair.schema !== 'treadway.http-pair/1' || typeof pair.id !== 'string') throw new Error('Invalid browser HTTP pair');
        const content = Buffer.from(JSON.stringify(pair)), key = crypto.createHash('sha256').update(pair.id).digest('hex');
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        const previous = entries.find(item => item.key === key);
        if (previous) {if (previous.digest !== digest) throw new Error('Conflicting browser HTTP pair identity'); continue;}
        if (content.length > maxBytes) throw new Error('Browser HTTP pair exceeds output cache budget');
        atomic(path.join(directory, key + '.json'), content);
        const flow = pair.capture.flow;
        entries.push({key, digest, bytes: content.length, id: pair.id, run: pair.run, observed_at: pair.observed_at,
          method: flow.method, url: flow.full_url, status: flow.status_code,
          step: pair.context?.step_id || '', journey: pair.context?.journey || '', gaps: pair.gaps || [],
          request_state: pair.capture.request_body?.capture_state, response_state: pair.capture.response_body?.capture_state});
        bytes += content.length;
        while (bytes > maxBytes || entries.length > 5000) {const old = entries.shift(); bytes -= old.bytes; expired.push(old.key);}
      }
      state = {...state, entries, bytes, evicted: state.evicted + expired.length, cursor: page.next, epoch: page.epoch,
        sourceEvicted: page.evicted, sourceGaps: page.gaps, maxBytes, updatedAt: new Date().toISOString()};
      atomic(indexFile, JSON.stringify(state));
      for (const key of expired) fs.rmSync(path.join(directory, key + '.json'), {force: true});
    },
  };
}
