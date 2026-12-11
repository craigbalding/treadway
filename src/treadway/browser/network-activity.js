'use strict';
// Transport-independent state used by the CDP idle gate and recorder hint.
function createNetworkActivity({ quietMs = 500, now = () => Date.now() } = {}) {
  if (!Number.isSafeInteger(quietMs) || quietMs <= 0) throw new Error('Positive idle deadlines required');
  const requests = new Set();
  const attachedAt = now();
  let changedAt = attachedAt;
  return {
    request(id) { requests.add(id); changedAt = now(); },
    complete(id) { requests.delete(id); changedAt = now(); },
    touch() { changedAt = now(); },
    snapshot() {
      const quietForMs = Math.max(0, now() - changedAt);
      return { idle: requests.size === 0 && quietForMs >= quietMs, pending: requests.size,
        quietForMs, quietMs, attachedAt, coverage: 'requests_since_attachment' };
    },
  };
}
module.exports = { createNetworkActivity };
