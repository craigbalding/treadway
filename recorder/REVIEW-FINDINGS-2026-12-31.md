# Hard Bastard Review: Treadway Recorder HTTP Capture WIP (2026-12-31)

**Branch:** `wip/recorder-http-capture-review`
**Status:** Parked WIP — **do not merge to `main` until P0/P1 issues below are resolved.**

## Summary

Adds passive, unmasked, browser-side HTTP header/body capture (`treadway.http-pair/1`) via Chrome CDP `Network.*` events into a bounded IndexedDB store (`recorder/lib/http-store.js`, 256 MiB / 5,000 pairs, 64 MiB per body), attaches retained pairs to saved journey exports (`recorder/sidepanel.js`), and optionally streams them into a private per-pair directory cache (`recorder/stream.mjs` + `recorder/lib/http-output.mjs`), while excluding extension-origin requests by initiator (`recorder/lib/network.js`, `recorder/lib/http-capture.js`).

Unit tests (`node --test`): 81/81 pass. Browser integration tests (`test_http_capture_browser.js`, `test_journal_stream_browser.js`, `test_recorder_standalone_ai_browser.js`) need Playwright Chromium; `http-store.js` and `http-output.mjs` currently have zero standalone Node unit tests.

---

## P0 — Must Fix Before Merge

1. **Silent wipeout of ALL response headers (including `Set-Cookie` & `X-SafeYolo-Request-Id`) on HTTP/2 & HTTP/3 empty `headersText: ""`**
   - **Where:** `recorder/lib/http-capture.js:6-8`, `recorder/lib/http-capture.js:111`
   - **Issue:** `rawHeaders(text, values)` checks `typeof text === 'string'` without checking `text.length > 0`. When CDP emits `headersText: ""` on HTTP/2, HTTP/3, or cached/SW responses, `rawHeaders` returns `[]` and silently drops `responseExtra.headers` / `response.headers`.
   - **Fix:** Require `typeof text === 'string' && text.length > 0`.

2. **Strict `ExtraInfo` count equality silently strips target-app `Cookie` / `Set-Cookie` / `Authorization` headers**
   - **Where:** `recorder/lib/http-capture.js:94-105`, `recorder/lib/http-capture.js:129-131`
   - **Issue:** Line 99 requires `state.requestExtras.length === expected && state.responseExtras.length === expected`, discarding both `*ExtraInfo` arrays on any mismatch. Triggered routinely by `103 Early Hints` / `100 Continue`, aborted/failed requests after headers were sent, redirects whose final leg fails or hits disk cache (`hasExtraInfo: false`), and `stop()` flipping `this.active = false` before awaiting `this.tasks`.
   - **Fix:** Match `*ExtraInfo` per leg (handling informational 1xx responses and partial/failed legs) rather than all-or-nothing array count equality, and drain in-flight tasks before dropping late `ExtraInfo` events on `stop()`.

3. **Permanent `this.requests` memory leak + total HTTP capture kill-switch at 4,096 requests**
   - **Where:** `recorder/lib/http-capture.js:35-43`, `recorder/lib/http-capture.js:55-56`
   - **Issue:** Line 37 inserts into `this.requests` *before* filtering `data:`/`blob:`/non-HTTP URLs, and never deletes entries for non-HTTP requests, WebSocket upgrades (`*ExtraInfo` without `requestWillBeSent`/`loadingFinished`), or pre-existing in-flight requests on debugger attach. At 4,096 leaked entries, all HTTP capture permanently stops and fires un-throttled `http_pending_limit` gaps on every CDP event.
   - **Fix:** Filter URLs before inserting into `this.requests`, delete keys on non-HTTP/failed/finished/orphan cleanup, bound/evict stale entries by age, and throttle `http_pending_limit` gap notices.

4. **Sidepanel journey save crashes with V8 `RangeError: Invalid string length` / OOM on large captures**
   - **Where:** `recorder/sidepanel.js:341-343`
   - **Issue:** `JSON.stringify(..., null, 2)` on up to 256 MiB of compact IndexedDB pairs expands past V8's ~512 MiB string limit or OOMs the sidepanel, making the entire journey (including UI events) unsavable. `saveUpdatedSnapshot()` also repeats the full multi-hundred-MiB read + stringify + write on every late network event after Stop.
   - **Fix:** Stream/chunk JSON serialization (or compact JSON / separate sidecar HTTP file) instead of single-string pretty-print, and debounce/avoid full rewrites on late events.

5. **Existing browser integration test broken**
   - **Where:** `recorder/background.js:190`, `recorder/background.js:325` vs `recorder/tests/test_recorder_standalone_ai_browser.js:39`
   - **Issue:** `test_recorder_standalone_ai_browser.js:39` still asserts `record.handoff.requestBodies === 'not_captured_by_recorder'` and that fixture passwords are absent from the saved record (now unconditionally captured unmasked inside `record.httpCapture.pairs`).
   - **Fix:** Update test assertions (or separate UI-journal vs unmasked HTTP-pair contract assertions cleanly).

---

## P1 — High Severity

6. **`http-output.mjs` erases `sourceGaps` (`local_cache_expired`) from `index.json` 1 second after recording them**
   - **Where:** `recorder/lib/http-output.mjs:42-43`, `recorder/stream.mjs:112-116`
   - **Issue:** Overwrites `state.sourceGaps` with `page.gaps` (`[]` on the next 1s poll once cursor advances past `evictedThrough`). Append/deduplicate `sourceGaps` instead of overwriting.

7. **`http-output.mjs` rewrites & `fsyncSync()`s entire `index.json` every 1s when idle**
   - **Where:** `recorder/lib/http-output.mjs:42-44`, `recorder/stream.mjs:112-116`
   - **Issue:** Up to ~57 GB of idle disk churn per 8h session. Skip write when `page.pairs.length === 0`, no new gaps, and cursor unchanged.

8. **`http-output.mjs` lacks directory lock, `O_NOFOLLOW`/`fchmodSync(0o600)`, cursor validation, and leaks orphan `.json` credential files**
   - **Where:** `recorder/lib/http-output.mjs:6-17`, `recorder/lib/http-output.mjs:30-45`
   - **Issue:** Concurrent `stream.mjs` instances race on `index.json`; `atomic()` lacks `O_NOFOLLOW` and `fchmodSync(0o600)`; malformed pairs or mid-write crashes orphan unmasked `.json` files outside the 256 MiB eviction budget; `page.next` cursor is unvalidated.

9. **OAuth redirect from `https://` to non-HTTP scheme (`myapp://callback?code=...`) drops the 302 response**
   - **Where:** `recorder/lib/http-capture.js:41-48`
   - **Issue:** Early return on `!/^https?:/.test(params.request.url)` runs *before* attaching `params.redirectResponse` to the prior leg, dropping the 302 `Location` and `Set-Cookie`.

10. **Tab close / debugger detach leaks pending HTTP requests until Stop and misreports their gap**
    - **Where:** `recorder/lib/websocket-capture.js:12-23`, `recorder/lib/http-capture.js:129-135`
    - **Issue:** `onDetach` never notifies `httpCapture` to flush/drop requests for the detached `tabId`.

11. **`httpCapture.stop()` drains sequentially (multi-second hang) and an `onGap` rejection aborts `chrome.debugger.detach()`**
    - **Where:** `recorder/lib/http-capture.js:16-18`, `recorder/lib/http-capture.js:129-135`, `recorder/lib/websocket-capture.js:155-159`
    - **Issue:** Sequential `await` loop over pending requests; unguarded `.catch(err => this.onGap(...))` can throw out of `stop()` and skip `chrome.debugger.detach()`; `track()` adds raw `task` rather than the `.catch(onGap)` promise.

12. **`websocket-capture.js` omits `http_capture_gap` when WebSockets are enabled (default), and late gaps drop/misattribute after Stop**
    - **Where:** `recorder/lib/websocket-capture.js:41-45`, `recorder/lib/websocket-capture.js:157-160`, `recorder/background.js:31-34`
    - **Issue:** `gap()` skips `httpCapture.onGap` when `captureWebSockets` is true; `background.js:32` writes to `state.journey` instead of `journalFor(state, gap.run)` (and `httpCapture` omits `run`).

13. **MV3 service-worker recovery can clobber `stepId` back to a stale step on `marker`**
    - **Where:** `recorder/background.js:43-49`, `recorder/background.js:906-921`
    - **Issue:** `handlers.marker` does not `await websocketRecovery`, allowing delayed recovery to reset `websocketCapture.stepId` to an earlier step.

14. **`httpStore.recording(run)` drops `local_cache_expired` gaps and reports global cross-run `evicted` count**
    - **Where:** `recorder/lib/http-store.js:79-86`
    - **Issue:** Ignores `page.gaps` and returns all-time global `evicted` count across runs.

15. **Single large pair (64–128 MiB) over CDP `Runtime.evaluate` can exceed 10s timeout / WS cap and permanently brick `stream.mjs`**
    - **Where:** `recorder/lib/http-store.js:66`, `recorder/stream.mjs:113`, `recorder/lib/owned-worker.mjs:32`
    - **Issue:** 4 MiB page cap only stops *subsequent* rows; JSON control-char escaping can also expand a 64 MiB body past `maxBytes` in `http-store.js:27` and drop the whole pair instead of marking the body uncaptured.

16. **`httpStore.database()` permanently caches open errors and ignores `db.onclose`/`db.onversionchange`**
    - **Where:** `recorder/lib/http-store.js:6-17`
    - **Issue:** Missing `if (!indexedDB)` guard; `opened` never cleared on `onerror`/`onclose`/`onversionchange`.

---

## P2 — Minor Leaks & Polish

17. **Sidepanel leaks an open `IDBDatabase` handle per save and shows global cross-run `#http-status` metrics** (`recorder/sidepanel.js:341`, `427-431`, `recorder/background.js:886`).
18. **Redirect legs get the final leg's `ended.timestamp` for `duration_ms`** (`recorder/lib/http-capture.js:118`).
19. **Minor hygiene:** Uncaught `chrome.storage?.session.set` promise on detach (`recorder/lib/websocket-capture.js:20`), stale `Usage:` string omitting `[HTTP_OUTPUT_DIR]` (`recorder/stream.mjs:137`), `/tmp/treadway-http-*` temp-dir leak on pass (`recorder/tests/test_http_capture_browser.js:32`), and missing standalone Node unit tests for `http-store.js` and `http-output.mjs`.
