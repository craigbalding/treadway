'use strict';
// Loads the unpacked extension in Chromium behind a fake SafeYOLO proxy and a
// synthetic React form. Needs Playwright (RECORDER_PLAYWRIGHT or `playwright`)
// and the repository's devDependencies (react, react-dom).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

let playwright = null;
try {
  playwright = require(process.env.RECORDER_PLAYWRIGHT || 'playwright');
} catch (_) {
  playwright = null;
}

const extensionRoot = path.join(__dirname, '..');
const repositoryRoot = path.join(extensionRoot, '..');
const AGENT = 'browser-agent';
const assistanceProfile = `<!doctype html><html><body><form onsubmit="event.preventDefault();window.submissions++">
<label>Email<input name="email" value="human@example.test"></label>
<label>Mobile Phone Number<input name="mobilePhoneNumber"></label>
<label>Previous Surname<input name="previousSurname"></label>
<label>Previous PPSN<input name="previousPpsn"></label>
<label id="county-label">County</label><div><div tabindex="0" role="combobox" id="county"
 aria-labelledby="county-label county" aria-haspopup="listbox" aria-expanded="false" style="width:200px;height:30px">-- Select --</div>
<input aria-hidden="true" tabindex="-1" name="county" value="" style="width:200px;height:30px;opacity:0"></div>
<label>Institution<input id="institution" name="institution" role="combobox" autocomplete="off"></label>
<label>Year Obtained<input name="yearObtained"></label>
<label>Existing password<input type="password" value="NeverSendThisPassword!7"></label><button>Save</button></form>
<script>
window.submissions=0;
const county=document.getElementById('county');
county.addEventListener('mousedown',()=>{
 const list=document.createElement('ul');list.id='county-list';list.setAttribute('role','listbox');
 const option=document.createElement('li');option.setAttribute('role','option');option.textContent='Dublin';
 option.onclick=()=>{county.textContent='Dublin';county.nextElementSibling.value='D';county.setAttribute('aria-expanded','false');county.parentElement.removeAttribute('aria-hidden');list.remove()};
 list.append(option);document.body.append(list);county.parentElement.setAttribute('aria-hidden','true');county.setAttribute('aria-expanded','true');county.setAttribute('aria-controls',list.id);
});
const institution=document.getElementById('institution');
document.addEventListener('keydown', event => {
 if(event.key !== 'Escape') return;
 document.getElementById('county-list')?.remove();county.setAttribute('aria-expanded','false');county.parentElement.removeAttribute('aria-hidden');
 document.getElementById('college-list')?.remove();institution.setAttribute('aria-expanded','false');
});
institution.addEventListener('input',()=>{
 document.getElementById('college-list')?.remove();
 const list=document.createElement('ul');list.id='college-list';list.setAttribute('role','listbox');
 const option=document.createElement('li');option.setAttribute('role','option');option.textContent='Example College';
 option.onclick=()=>{institution.value='Example College';institution.dataset.committed='yes';institution.setAttribute('aria-expanded','false');list.remove()};
 list.append(option);document.body.append(list);institution.setAttribute('aria-controls',list.id);institution.setAttribute('aria-expanded','true');
});
</script></body></html>`;

const formPage = `<!doctype html><html><head><meta charset="utf-8"><title>Claim form</title></head><body>
<div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>
const h = React.createElement;
function Field({ label, name, ...rest }) {
  return h('label', { style: { display: 'block' } }, label, h('input', { name, ...rest }));
}
function App() {
  const [form, setForm] = React.useState({ firstName: '', family: '', email: '', dob: '', pps: '', card: '', country: '', eircode: '', phone: '', reason: '', password: '', opaque: '' });
  const [saved, setSaved] = React.useState(null);
  const bind = (key, extra) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }), ...extra });
  async function submit(event) {
    event.preventDefault();
    const response = await fetch('/api/claims', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
    setSaved(response.status);
  }
  return h('form', { key: location.search.includes('remount=1') ? JSON.stringify(form) : 'stable', onSubmit: submit, 'data-testid': 'claim-form' },
    h(Field, { label: 'First name', name: 'firstName', ...bind('firstName') }),
    h(Field, { label: 'Surname', name: 'f2', autoComplete: 'family-name', ...bind('family') }),
    h(Field, { label: 'Contact', name: 'f3', type: 'email', ...bind('email') }),
    h(Field, { label: 'Date of birth', name: 'f4', type: 'date', ...bind('dob') }),
    h(Field, { label: 'PPS Number', name: 'f5', ...bind('pps') }),
    h(Field, { label: 'Card number', name: 'f6', ...bind('card') }),
    h('label', null, 'Country', h('select', { name: 'country', ...bind('country') },
      h('option', { value: '' }, 'Choose'), h('option', { value: 'IE' }, 'Ireland'), h('option', { value: 'FR' }, 'France'))),
    form.country === 'IE' ? h(Field, { label: 'Eircode', name: 'eircode', ...bind('eircode') }) : null,
    h(Field, { label: 'Reason for claim', name: 'reason', ...bind('reason') }),
    h(Field, { label: 'Password', name: 'password', type: 'password', ...bind('password') }),
    h(Field, { label: 'Code', name: 'opaque', ...bind('opaque') }),
    // Keep the deliberately rejected optional mutation last so this journal/
    // secret-policy fixture observes the earlier gaps before traversal stops.
    // test_sequential_fill_browser separately proves no downstream mutation.
    h(Field, { label: 'Phone', name: 'phone', value: form.phone, onChange: () => setForm({ ...form }) }),
    h('button', { type: 'submit' }, 'Submit claim'),
    saved === null ? null : h('p', { id: 'saved' }, 'Saved ' + saved));
}
ReactDOM.createRoot(document.getElementById('root')).render(h(App));
</script></body></html>`;

// A plain HTTP forward proxy standing in for SafeYOLO: Agent API on the
// reserved host, test-context enforcement (declared context or 428) on the app.
function fakeSafeyolo() {
  const state = { declared: null, calls: [], appRequests: [], flowCounter: 0, flows: new Map() };
  const apiContext = () => state.declared ? Object.fromEntries(state.declared.split(';').map(part => part.split('='))) : null;
  const assets = {
    '/react.js': path.join(repositoryRoot, 'node_modules/react/umd/react.development.js'),
    '/react-dom.js': path.join(repositoryRoot, 'node_modules/react-dom/umd/react-dom.development.js'),
    '/mui.js': path.join(repositoryRoot, 'node_modules/@mui/material/umd/material-ui.development.js'),
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://' + request.headers.host);
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const requestId = 'req-fixture-' + (++state.flowCounter);
      response.setHeader('X-SafeYolo-Request-Id', requestId);
      const json = (status, value) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (url.hostname === '_safeyolo.proxy.internal') {
        state.calls.push({ method: request.method, authorization: request.headers.authorization, body: body ? JSON.parse(body) : null });
        if (request.headers.authorization !== 'Bearer agent-key') return json(401, { error: 'Unauthorized' });
        if (request.method === 'GET') return json(200, { agent: AGENT, context: apiContext() });
        if (request.method === 'DELETE') {
          state.declared = null;
          return json(200, { status: 'cleared' });
        }
        const granted = Math.min(JSON.parse(body).ttl, 900);
        state.declared = JSON.parse(body).context;
        return json(200, { agent: AGENT, context: apiContext(), expires_in: granted });
      }
      if (url.hostname === 'identity.example.test') {
        state.appRequests.push({ host: url.hostname, method: request.method, path: url.pathname, context: state.declared });
        if (!state.declared) {
          response.setHeader('X-Blocked-By', 'test-context');
          return json(428, { error: 'Test context required' });
        }
        if (url.pathname === '/context-check') return json(200, { ready: true });
        response.writeHead(200, { 'Content-Type': 'text/html' });
        return response.end('<label>Verification address<input name="verificationEmail" type="email"></label>' +
          '<button onclick="location.href=\'http://app.example.test/claims/new' + url.search + '\'">Continue</button>');
      }
      if (url.hostname === 'app.example.test') {
        state.appRequests.push({ method: request.method, path: url.pathname, context: state.declared });
        if (!state.declared) {
          response.setHeader('X-Blocked-By', 'test-context');
          return json(428, { error: 'Test context required' });
        }
        if (assets[url.pathname]) {
          response.writeHead(200, { 'Content-Type': 'text/javascript' });
          return response.end(fs.readFileSync(assets[url.pathname]));
        }
        if (url.pathname === '/sign-in') {
          response.writeHead(302, { Location: 'http://identity.example.test/register' + url.search });
          return response.end();
        }
        if (url.pathname === '/api/claims') return json(201, { id: 'claim-1' });
        if (url.pathname === '/api/colleges') {
          state.collegeQueries = (state.collegeQueries || 0) + 1;
          setTimeout(() => { if (!response.destroyed) json(200, [
            { id: 'example-u', label: 'Example University (EU)' }, { id: 'other-u', label: 'Other College' },
          ]); }, 3200);
          return;
        }
        if (url.pathname === '/mui-profile') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          return response.end(fs.readFileSync(path.join(__dirname, 'fixtures/mui-profile.html')));
        }
        if (url.pathname === '/assistance-profile') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          return response.end(assistanceProfile);
        }
        if (url.pathname === '/add-details') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          return response.end('<form id="details" onsubmit="event.preventDefault()">' +
            '<label>Given name<input name="given" autocomplete="given-name"></label>' +
            '<label>Surname<input name="surname" autocomplete="family-name"></label>' +
            '<label>Display Name<input name="displayName"></label>' +
            '<label>Show me as<input name="publicLabel"></label>' +
            '<label>New password<input type="password" name="newPassword" autocomplete="new-password"></label>' +
            '<label>Confirm password<input type="password" name="confirmPassword" autocomplete="new-password"></label>' +
            '<button>Finish</button></form>');
        }
        if (url.pathname === '/api/delayed') { state.releaseResponse = () => json(200, { done: true }); return; }
        if (url.pathname === '/frame') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          return response.end('<label>Frame value<input name="frameValue"></label><button>Frame action</button>');
        }
        response.writeHead(200, { 'Content-Type': 'text/html' });
        return response.end(formPage);
      }
      response.writeHead(502);
      response.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

const missing = !playwright ? 'playwright is not installed' :
  !fs.existsSync(path.join(repositoryRoot, 'node_modules/react/umd')) ? 'run npm ci for react fixtures' : false;
if (missing && process.env.RECORDER_REQUIRE_BROWSER === '1') throw new Error(missing);

for (const mode of ['stable', 'remount']) {
test('records ' + mode + ' React controls, exact flows, frames and secret policy', { skip: missing, timeout: 120000 }, async (t) => {
  const fixturePersonas = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'examples/personas.json'), 'utf8'));
  if (mode === 'remount') {
    // The reattachment check needs a usable education record up front; the
    // retired local-agent transport no longer adds these facts as a side effect.
    Object.assign(fixturePersonas.personas[0].facts, { institution: 'Example College', year_obtained: '2010' });
    fixturePersonas.personas[0].histories.education[0].institution = 'Example College';
  }
  const fixturePersonaText = JSON.stringify(fixturePersonas);
  const proxy = await fakeSafeyolo();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-recorder-'));
  const downloadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-recorder-downloads-'));
  if (mode === 'remount') {
    fs.mkdirSync(path.join(profile, 'Default'));
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: downloadRoot, prompt_for_download: false, directory_upgrade: true },
    }));
  }
  let context;
  t.after(async () => {
    if (context) await context.close();
    proxy.server.closeAllConnections();
    proxy.server.close();
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(downloadRoot, { recursive: true, force: true });
  });
  context = await playwright.chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    proxy: { server: 'http://127.0.0.1:' + proxy.port, bypass: '<-loopback>' },
    args: ['--disable-extensions-except=' + extensionRoot, '--load-extension=' + extensionRoot,
      '--remote-debugging-port=0', '--enable-unsafe-extension-debugging'],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate((recordSecrets) => chrome.storage.local.set({ settings: { safeyoloKey: 'agent-key', jevKey: '', ttlMinutes: 20, recordSecrets } }), mode === 'remount');
  if (mode === 'remount') {
    // Exercise Chrome's real profile destination, rather than Playwright's
    // download interception (which substitutes a GUID in its artifact folder).
    const control = await context.browser().newBrowserCDPSession();
    await control.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await control.detach();
  }

  const panel = await context.newPage();
  const panelErrors = [];
  panel.on('pageerror', (error) => panelErrors.push(error.message));
  await panel.goto('chrome-extension://' + extensionId + '/sidepanel.html');
  // Exercise the real panel writer with an origin-private directory handle.
  // This avoids an OS folder chooser while keeping File System Access + IDB real.
  if (mode === 'stable') await panel.evaluate(async (text) => {
    const folder = await navigator.storage.getDirectory();
    const writable = await (await folder.getFileHandle('personas.json', { create: true })).createWritable();
    await writable.write(text); await writable.close();
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('treadway-recorder', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('handles');
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('handles', 'readwrite');
      transaction.objectStore('handles').put(folder, 'folder');
      transaction.oncomplete = resolve; transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }, fixturePersonaText);
  else await panel.evaluate(async (text) => {
    await chrome.storage.local.set({ captureStorage: 'downloads', personaText: text });
  }, fixturePersonaText);
  await panel.reload();
  await panel.locator('#persona option').first().waitFor({ state: 'attached' });
  if (mode === 'remount') {
    await panel.evaluate(() => {
      window.pickerCalls = 0;
      window.showDirectoryPicker = () => { window.pickerCalls += 1; throw new Error('Native picker must not be used'); };
    });
    assert.equal(await panel.locator('#folder-settings').isHidden(), true);
    await panel.locator('#settings-section summary').click();
    const pasted = JSON.parse(fixturePersonaText);
    pasted.personas[0].label = 'Pasted fixture persona';
    await panel.locator('#personas-json').fill(JSON.stringify(pasted));
    await panel.locator('#save-settings').click();
    await panel.locator('#messages').getByText('Settings saved', { exact: false }).first().waitFor();
    assert.match(await panel.locator('#persona option').first().textContent(), /Pasted fixture persona/);
    assert.equal(await panel.evaluate(async () => JSON.parse((await chrome.storage.local.get('personaText')).personaText).personas[0].label), 'Pasted fixture persona');
  }
  const ask = (message) => panel.evaluate((value) => chrome.runtime.sendMessage(value), message);
  await waitFor(async () => (await ask({ kind: 'status' })).preparation?.status === 'active', 'preparation context ready before recording');
  assert.equal(Object.fromEntries(proxy.state.declared.split(';').map(part => part.split('='))).test, 'preparing');

  const persona = (await panel.evaluate((text) => TreadwayPersonas.parsePersonas(text), fixturePersonaText))[0];
  const otherPersona = fixturePersonas.personas.find(candidate => candidate.id !== persona.id);
  assert.ok(otherPersona, 'fixture supplies a distinct identity for the fill-binding check');
  persona.secrets.one_time_code = 'FIXTURE_CODE';
  const callsBeforeStart = proxy.state.calls.length;
  const started = await ask({ kind: 'start', persona, journeyName: 'Submit expense claim' });
  assert.equal(started.error, undefined, started.error);
  assert.match(started.context, /^run=submit-expense-claim-\d{8}T\d{6}Z-[a-f0-9]{8};agent=browser-agent;role=submitter;test=submit-expense-claim;persona=casey-submitter$/);
  assert.equal(proxy.state.declared, started.context);
  assert.deepEqual(proxy.state.calls.slice(callsBeforeStart).map((call) => call.method), ['GET', 'POST']);
  assert.equal(proxy.state.calls.at(-1).body.ttl, 1200);

  assert.equal(await panel.locator('#context-clock').count(), 0, 'automatic renewal needs no countdown');
  await worker.evaluate(async () => {
    await chrome.alarms.create('treadway-context-renew', { when: Date.now() + 100 });
  });
  await waitFor(async () => (await ask({ kind: 'status' })).journey.events.some(event =>
    event.type === 'context_renewed' && event.source === 'automatic'), 'recording lease renews without operator action');
  const renewed = (await ask({ kind: 'status' })).journey;
  assert.equal(renewed.context, started.context);
  assert.equal(renewed.startedAt, started.startedAt);
  assert.equal(renewed.events.at(-1).source, 'automatic');
  assert.equal(proxy.state.appRequests.length, 0, 'renewal never dispatches an application request');

  const app = await context.newPage();
  await app.goto('http://app.example.test/sign-in' + (mode === 'remount' ? '?remount=1' : ''));
  await app.getByLabel('Verification address').waitFor();
  await waitFor(async () => (await ask({ kind: 'status' })).journey.events.some(e =>
    e.type === 'page' && e.url.includes('identity.example.test/register')), 'discovered sign-in page recorded');
  await app.getByLabel('Verification address').fill('casey@example.test');
  await waitFor(() => panel.locator('#fill').isEnabled(), 'recording fill is available');
  assert.match(await panel.locator('#fill').textContent(), new RegExp(persona.label));
  assert.match(await panel.locator('#fill-persona').textContent(), /Stop and save/);
  assert.match(await panel.locator('#status').textContent(), /Started /);
  // An import, restored panel, or scripted refresh can leave a picker value
  // inconsistent with the immutable recording binding. Never fill the old
  // identity merely because the recording still references it.
  await panel.evaluate(id => {
    const picker = document.getElementById('persona'); picker.disabled = false; picker.value = id;
    window.fixtureFillDispatches = 0;
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, ...args) => {
      if (message.kind === 'fill') window.fixtureFillDispatches++;
      return original(message, ...args);
    };
  }, otherPersona.id);
  await panel.locator('#fill').click();
  await panel.locator('#messages li').filter({ hasText: 'No fields were filled.' }).first().waitFor();
  assert.equal(await panel.evaluate(() => window.fixtureFillDispatches), 0,
    'mismatched selection must stop before any credential-fill dispatch');
  assert.equal(await app.getByLabel('Verification address').inputValue(), 'casey@example.test');
  assert.equal((await ask({ kind: 'status' })).journey.persona.id, persona.id,
    'rejecting a mismatch must preserve the recording identity');
  await panel.evaluate(id => { document.getElementById('persona').value = id; }, persona.id);
  // No host list was configured. A newly discovered origin can renew context,
  // while the blocked request itself is observed once and never auto-replayed.
  proxy.state.declared = null;
  assert.equal(await app.evaluate(async () => (await fetch('/context-check')).status), 428);
  await waitFor(() => proxy.state.declared === started.context, 'context renewed on discovered sign-in origin');
  assert.equal(proxy.state.appRequests.filter(r => r.host === 'identity.example.test' && r.path === '/context-check').length, 1);
  await app.getByRole('button', { name: 'Continue', exact: true }).click();
  await app.getByLabel('First name').waitFor();
  await app.bringToFront();

  const values = await panel.evaluate((value) => TreadwayPersonas.personaValues(value), persona);
  const report = await ask({ kind: 'fill', values });
  assert.equal(report.error, undefined, report.error);
  const filled = Object.fromEntries(report.filled.map((entry) => [entry.selectors.name, entry]));
  assert.equal(await app.getByLabel('First name').inputValue(), 'Casey');
  assert.equal(await app.getByLabel('Surname').inputValue(), 'Example');
  assert.equal(await app.getByLabel('Contact').inputValue(), 'casey.submitter@example.test');
  assert.equal(await app.getByLabel('Date of birth').inputValue(), '1988-04-12');
  assert.equal(await app.getByLabel('PPS Number').inputValue(), values.ppsn.value);
  assert.equal(await app.getByLabel('Card number').inputValue(), values.card_number.value);
  assert.equal(await app.getByLabel('Country').inputValue(), 'IE');
  assert.equal(await app.getByLabel('Eircode').inputValue(), 'D01 X2Y3', 'a field revealed by an earlier fill is filled in a later round');
  assert.equal(filled['input[name="f5"]'].source, 'generated');
  assert.equal(filled['input[name="firstName"]'].source, 'persona');
  assert.equal(filled['input[name="f2"]'].by, 'autocomplete');
  const manual = Object.fromEntries(report.manual.map((entry) => [entry.selectors.name, entry.reason]));
  assert.deepEqual(manual, {
    'input[name="phone"]': 'did not stick',
    'input[name="reason"]': 'unclassified',
    'input[name="password"]': 'secret',
    'input[name="opaque"]': 'unclassified',
  });
  assert.equal(report.filled.length, 8, 'one success per actual live field, including remounts');
  assert.equal(await app.getByLabel('Phone').getAttribute('data-treadway-manual'), 'did not stick');

  // Stub only the provider response. The actual background classifier and
  // page helper must carry its secret decision into later human input events.
  await worker.evaluate(async () => {
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url !== 'https://api.typesafe.ai/v1/systemone') return nativeFetch(url, options);
      const request = JSON.parse(options.body);
      globalThis.fixtureJevRequests ||= [];
      globalThis.fixtureJevRequests.push(request);
      return Promise.resolve(new Response(JSON.stringify({ answers: Object.fromEntries(
        Object.entries(request.state.fields).flatMap(([key, field]) => [[key, {
          type: 'choice', choice: field.label === 'Code' ? 'one_time_code' : field.name === 'publicLabel' ? 'display_name' : 'other',
          confidence: field.name === 'publicLabel' ? 0.52 : 0.99,
        }], [key + '__fits', { type: 'noul', noul: field.label === 'Code' || field.name === 'publicLabel' ? 0.99 : 0.01 }]])
      ) }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    };
    const stored = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...stored.settings, jevKey: 'fixture-provider-key' } });
  });
  const classified = await ask({ kind: 'fill', values });
  assert.ok(classified.manual.some((entry) => entry.type === 'one_time_code' && entry.reason === 'secret'));

  await ask({ kind: 'marker', marker: 'authenticated' });
  await app.getByLabel('Reason for claim').fill('Synthetic travel claim');
  await app.getByLabel('Reason for claim').blur();
  await app.getByLabel('Password').fill('typed-secret');
  await app.getByLabel('Password').blur();
  await app.getByLabel('Code', { exact: true }).fill('typed-one-time-code');
  await app.getByLabel('Code', { exact: true }).blur();
  assert.equal(await app.getByLabel('Reason for claim').getAttribute('data-treadway-manual'), null);
  await ask({ kind: 'marker', marker: 'step', name: 'submit claim' });
  await app.evaluate(() => {
    history.pushState({}, '', '/claims/review');
    history.replaceState({}, '', '/claims/review?ready=1');
    for (let index = 0; index < 2; index += 1) {
      const frame = document.createElement('iframe'); frame.src = '/frame'; frame.id = 'child-' + index;
      document.body.append(frame);
    }
  });
  await app.frameLocator('#child-0').getByLabel('Frame value').fill('First frame');
  await app.frameLocator('#child-0').getByRole('button', { name: 'Frame action' }).click();
  await app.frameLocator('#child-1').getByLabel('Frame value').fill('Second frame');
  await app.frameLocator('#child-1').getByRole('button', { name: 'Frame action' }).click();
  await app.bringToFront();

  // The declared context lapses; SafeYOLO answers 428 and the recorder renews.
  proxy.state.declared = null;
  await app.getByRole('button', { name: 'Submit claim' }).click();
  await app.getByText('Saved 428').waitFor();
  await waitFor(() => proxy.state.declared === started.context, 'context renewed after 428');
  await app.getByRole('button', { name: 'Submit claim' }).click();
  await app.getByText('Saved 201').waitFor();
  await app.evaluate(() => {
    const file = document.createElement('input'); file.type = 'file'; file.name = 'receipt';
    document.body.append(file);
  });
  const uploadPath = path.join(profile, 'synthetic.txt');
  fs.writeFileSync(uploadPath, 'invented receipt');
  // A real fixture path uses Chromium's file chooser protocol and emits trusted
  // events, unlike Playwright's buffer-based synthetic input/change dispatch.
  await app.locator('input[type=file]').setInputFiles(uploadPath);

  // Actual Fill all button: missing registration credentials are created and
  // persisted once, Display Name defaults to full name, and Jev picks a close
  // ordinary label above the operator's 0.51 confidence floor.
  const details = await context.newPage();
  await details.goto('http://app.example.test/add-details');
  await details.getByLabel('New password', { exact: true }).waitFor();
  await details.bringToFront();
  await panel.locator('#fill').click();
  await waitFor(async () => (await details.getByLabel('Confirm password', { exact: true }).inputValue()).length > 0, 'password pair automatically filled');
  await panel.locator('#messages').getByText('Generated and saved a test password for this persona.', { exact: false }).first().waitFor();
  const generatedPassword = await details.getByLabel('New password', { exact: true }).inputValue();
  assert.equal(await details.getByLabel('Confirm password', { exact: true }).inputValue(), generatedPassword);
  assert.equal(await details.getByLabel('Display Name', { exact: true }).inputValue(), 'Casey Example');
  assert.equal(await details.getByLabel('Show me as', { exact: true }).inputValue(), 'Casey Example');
  assert.equal(await details.getByLabel('Given name', { exact: true }).inputValue(), 'Casey');
  assert.equal(proxy.state.appRequests.filter(r => r.method === 'POST' && r.path === '/add-details').length, 0);
  assert.equal(await worker.evaluate(password => JSON.stringify(globalThis.fixtureJevRequests).includes(password), generatedPassword), false,
    'Jev sees descriptors and choices, never the generated password');
  assert.equal(await worker.evaluate(async password => JSON.stringify((await chrome.storage.local.get('personaCredentials')).personaCredentials).includes(password), generatedPassword), true);
  if (mode === 'remount') assert.equal(await panel.evaluate(async () => JSON.parse((await chrome.storage.local.get('personaText')).personaText).personas[0].credentials.new_password), generatedPassword);
  await details.locator('form').evaluate(form => form.reset());
  await panel.locator('#fill').click();
  await waitFor(async () => (await details.getByLabel('Confirm password', { exact: true }).inputValue()) === generatedPassword, 'saved credential reused after reset');
  await waitFor(async () => (await ask({ kind: 'status' })).journey.events.filter(e => e.type === 'fill' && e.filled.some(f => f.type === 'new_password')).length >= 2, 'second credential fill journaled');
  await details.getByLabel('New password', { exact: true }).fill('HumanChosenPassword!8');
  await details.getByLabel('Confirm password', { exact: true }).fill('');
  await panel.locator('#fill').click();
  await waitFor(async () => (await details.getByLabel('Confirm password', { exact: true }).getAttribute('data-treadway-manual')) === 'saved password differs from existing input', 'human password choice is preserved');
  assert.equal(await details.getByLabel('New password', { exact: true }).inputValue(), 'HumanChosenPassword!8');
  assert.equal(await details.getByLabel('Confirm password', { exact: true }).inputValue(), '');

  if (mode === 'remount') {
    assert.equal(await panel.getByRole('button', { name: 'Phone a friend', exact: true }).count(), 0);
    const profilePage = await context.newPage();
    await profilePage.goto('http://app.example.test/assistance-profile?new-document=1');
    await profilePage.bringToFront();
    const retired = await ask({ kind: 'assistance-request', persona });
    assert.match(retired.error, /retired/);
    assert.equal(await profilePage.getByLabel('Email').inputValue(), 'human@example.test');
    assert.equal(await profilePage.locator('#institution').inputValue(), '');
  }

  await app.evaluate(() => { window.delayed = fetch('/api/delayed'); });
  await waitFor(() => Boolean(proxy.state.releaseResponse), 'pending request reaches fixture');
  await panel.locator('#stop').click();
  await panel.locator('#messages').getByText(/Saved \d+ events/).first().waitFor();
  const readFile = async () => {
    let value;
    await waitFor(async () => {
      if (mode === 'remount') {
        try { value = JSON.parse(fs.readFileSync(path.join(downloadRoot, 'Treadway', 'journeys', started.contextFields.run + '.json'), 'utf8')); }
        catch (_) { value = false; }
      } else value = await panel.evaluate(async (run) => {
        try {
          const folder = await navigator.storage.getDirectory();
          const journeys = await folder.getDirectoryHandle('journeys');
          return JSON.parse(await (await (await journeys.getFileHandle(run + '.json')).getFile()).text());
        } catch (_) { return false; } // Reacquire if an atomic save replaced the snapshot.
      }, started.contextFields.run);
      return value;
    }, 'readable saved snapshot');
    return value;
  };
  const pendingSnapshot = await readFile();
  assert.equal(pendingSnapshot.format, 'treadway-journey-events/2');
  assert.equal(pendingSnapshot.networkCapture.complete, false);
  assert.ok(pendingSnapshot.networkCapture.pending.some((request) => request.url.endsWith('/api/delayed')));
  proxy.state.releaseResponse();
  await waitFor(async () => (await readFile()).networkCapture.complete, 'late outcome saved');
  const finished = await readFile();
  assert.equal(JSON.stringify(finished).includes(generatedPassword), mode === 'remount', 'automatic password fill obeys the run secret policy');
  assert.equal(JSON.stringify(finished).includes('HumanChosenPassword!8'), mode === 'remount', 'manual password edits obey the same policy');
  assert.ok(finished.events.some(e => e.type === 'credential_prepared'));
  assert.ok(finished.events.some(e => e.type === 'fill' && e.filled.some(f => f.type === 'display_name' && f.by === 'jev' && f.confidence === 0.52)));
  assert.ok(finished.revision > pendingSnapshot.revision, 'the saved file includes late outcomes: ' +
    JSON.stringify({ pendingRevision: pendingSnapshot.revision, finalRevision: finished.revision,
      complete: finished.networkCapture.complete, late: finished.events.filter((event) => event.url?.endsWith('/api/delayed')).map((event) => event.type) }));
  assert.equal(Object.fromEntries(proxy.state.declared.split(';').map(part => part.split('='))).test, 'preparing', 'stop restores browsing attribution');
  assert.equal(proxy.state.calls.at(-1).method, 'POST');
  const types = finished.events.map((event) => event.type);
  for (const type of ['context_declared', 'page', 'fill', 'marker', 'field', 'click', 'submit', 'context_renewed', 'context_restored']) {
    assert.ok(types.includes(type), 'event log has ' + type + ': ' + types.join(','));
  }
  const human = finished.events.filter((event) => event.type === 'field');
  const reason = human.find((event) => event.selectors.name === 'input[name="reason"]');
  assert.deepEqual([reason.source, reason.value], ['human', 'Synthetic travel claim']);
  const password = human.find((event) => event.selectors.name === 'input[name="password"]');
  assert.equal(password.redacted, mode === 'stable' ? true : undefined);
  assert.equal(password.value, mode === 'stable' ? undefined : 'typed-secret');
  assert.equal(password.secretReference, 'CASEY_SUBMITTER_PASSWORD');
  assert.equal(JSON.stringify(finished).includes('typed-secret'), mode === 'remount', 'the selected test-secret policy applies consistently');
  const otp = human.find((event) => event.fieldType === 'one_time_code');
  assert.ok(otp, 'Jev-only classification survives later remounts and human entry');
  assert.equal(otp.secretReference, 'FIXTURE_CODE');
  assert.equal(otp.value, mode === 'stable' ? undefined : 'typed-one-time-code');
  const frameFields = human.filter((event) => event.field && event.field.name === 'frameValue');
  assert.equal(new Set(frameFields.map((event) => event.frameId)).size, 2);
  assert.equal(new Set(frameFields.map((event) => event.documentId)).size, 2);
  assert.ok(finished.events.some((event) => event.type === 'navigation' && event.how === 'history_state_updated' && event.url.includes('/claims/review')));
  const click = finished.events.find((event) => event.type === 'click' && event.selectors.role?.name === 'Submit claim');
  assert.deepEqual(click.selectors.role, { role: 'button', name: 'Submit claim' });
  assert.equal(finished.events.find((event) => event.type === 'context_renewed' && event.source === 'proxy_block').after.status, 428);
  assert.equal(await panel.locator('#context-clock').count(), 0, 'no countdown UI is shipped');
  const responses = finished.events.filter((event) => event.type === 'network_response');
  assert.ok(responses.some(e => e.url.includes('identity.example.test/register') && e.status === 200 && e.safeyoloRequestId));
  assert.ok(finished.events.some(e => e.type === 'network_redirect' && e.redirectUrl.includes('identity.example.test/register')));
  assert.ok(human.some(e => e.value === 'casey@example.test' && e.field?.name === 'verificationEmail'));
  assert.ok(responses.length > 0);
  assert.ok(responses.every((event) => event.safeyoloRequestId && event.chromeRequestId));
  assert.ok(responses.every((event) => Number.isInteger(event.tabId) && Number.isInteger(event.frameId)));
  assert.ok(finished.events.find((event) => event.type === 'field').documentId);
  const upload = human.find((event) => event.fixtureBinding === 'operator_selected_file');
  assert.equal(upload.files[0].name, 'synthetic.txt');
  assert.equal(upload.value, undefined);
  assert.deepEqual(panelErrors, []);
  await waitFor(async () => !(await ask({ kind: 'status' })).finished, 'latest save acknowledged');
  assert.equal((await ask({ kind: 'status' })).finished, null);
  const outsideRecording = await context.newPage();
  const outsideResponse = await outsideRecording.goto('http://identity.example.test/context-check');
  assert.equal(outsideResponse.status(), 200, 'normal browsing after Stop passes the context gate');
  assert.equal((await readFile()).revision, finished.revision, 'later browsing is not appended to the saved recording');
  await outsideRecording.close();
  if (mode === 'remount') {
    assert.equal(await panel.evaluate(() => window.pickerCalls), 0);
    const files = fs.readdirSync(path.join(downloadRoot, 'Treadway', 'journeys'));
    const jsonName = started.contextFields.run + '.json';
    const harName = started.contextFields.run + '.websockets.har';
    assert.deepEqual(files.filter(name => name.endsWith('.json')), [jsonName],
      'late outcomes replace exactly one journey JSON rather than creating duplicate snapshots');
    assert.deepEqual(files.sort(), [jsonName, ...(files.includes(harName) ? [harName] : [])].sort(),
      'only the journey JSON and its optional WebSocket HAR companion are saved');
    if (files.includes(harName)) {
      const saved = await readFile();
      const har = JSON.parse(fs.readFileSync(path.join(downloadRoot, 'Treadway', 'journeys', harName), 'utf8'));
      assert.equal(har.log._treadway.run, started.contextFields.run);
      assert.deepEqual(har.log._treadway.events, saved.webSocketCapture.events,
        'the companion HAR belongs to the exact saved recording');
    }
    // After saving, extension reload must preserve the app's current document.
    const retained = context.pages().find(page => page.url().includes('/assistance-profile?new-document=1'));
    await retained.getByLabel('Email').fill('retained-human@example.test');
    const originalAttachment = await worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
      const frame = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })).find(frame => frame.frameId === 0);
      const content = await chrome.tabs.sendMessage(tab.id, { kind: 'inspect-assistance' });
      return { documentId: frame.documentId, documentInstanceId: content.documentInstanceId, version: chrome.runtime.getManifest().version };
    }, retained.url());
    const [debugPort, debugPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
    const control = new WebSocket('ws://127.0.0.1:' + debugPort + debugPath);
    await new Promise((resolve, reject) => { control.addEventListener('open', resolve, { once: true }); control.addEventListener('error', reject, { once: true }); });
    try {
      const loaded = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Unpacked extension reload timed out')), 10000);
        control.addEventListener('message', ({ data }) => {
          const response = JSON.parse(String(data));
          if (response.id === 1) { clearTimeout(timer); response.error ? reject(new Error(response.error.message)) : resolve(response.result); }
        });
      });
      control.send(JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: extensionRoot } }));
      assert.equal((await loaded).id, extensionId);
    } finally { control.close(); }
    const resumedPanel = await context.newPage();
    await resumedPanel.goto('chrome-extension://' + extensionId + '/sidepanel.html');
    await resumedPanel.locator('#persona option').first().waitFor({ state: 'attached' });
    await resumedPanel.locator('#journey-name').fill('Resume existing profile');
    await retained.bringToFront();
    await resumedPanel.locator('#start').click();
    await waitFor(async () => (await resumedPanel.locator('#fill').isEnabled()), 'new capture ready after extension reload');
    await resumedPanel.locator('#fill').click();
    await waitFor(async () => (await retained.locator('#institution').getAttribute('data-committed')) === 'yes', 'existing document reattached and autocomplete selected');
    let reattachedFill;
    await waitFor(async () => {
      const status = await resumedPanel.evaluate(() => chrome.runtime.sendMessage({ kind: 'status' }));
      reattachedFill = status.journey.events.find(event => event.type === 'fill' && event.filled.some(entry => entry.type === 'year_obtained' && entry.retained));
      return reattachedFill;
    }, 'reattached document completes the following year field');
    assert.equal(await resumedPanel.evaluate(() => chrome.runtime.getManifest().version), originalAttachment.version,
      'same-version reload still requires a fresh valid attachment');
    assert.equal(reattachedFill.documentId, originalAttachment.documentId, 'extension reload preserves the application document');
    assert.notEqual(reattachedFill.documentInstanceId, originalAttachment.documentInstanceId, 'invalidated extension context is reattached');
    assert.equal(await retained.locator('#institution').inputValue(), 'Example College');
    assert.equal(await retained.getByLabel('Year Obtained').inputValue(), '2010');
    assert.equal(await retained.getByLabel('Email').inputValue(), 'retained-human@example.test');
    assert.equal(retained.url().endsWith('?new-document=1'), true, 'application document was not reloaded');
    await resumedPanel.locator('#stop').click();
    await resumedPanel.locator('#messages').getByText(/Saved \d+ events/).first().waitFor();
  }

  if (mode === 'stable') {
    const fixture = await context.newPage();
    await fixture.setContent('<form><label>Current password<input name="currentPassword" type="password" autocomplete="current-password"></label>' +
      '<label>New password<input name="newPassword" type="password" autocomplete="new-password"></label>' +
      '<label>Confirm password<input name="confirmPassword" type="password" autocomplete="new-password"></label></form>');
    await fixture.addScriptTag({ path: path.join(extensionRoot, 'lib/fields.js') });
    await fixture.addScriptTag({ path: path.join(extensionRoot, 'lib/page-fill.js') });
    const rotation = await fixture.evaluate(async () => {
      const report = await TreadwayPageFill.fillAll(document, { values: {
        password: { value: 'OldSyntheticPassword!1', credential: true, source: 'credential' },
        new_password: { value: 'NewSyntheticPassword!2', credential: true, source: 'credential' },
      } });
      return { filled: report.filled.length, values: [...document.querySelectorAll('input')].map(input => input.value) };
    });
    assert.equal(rotation.filled, 3);
    assert.deepEqual(rotation.values, ['OldSyntheticPassword!1', 'NewSyntheticPassword!2', 'NewSyntheticPassword!2']);
    await fixture.setContent(`<form>
      <label>First name<input name="given" autocomplete="given-name" data-test-id='first"name'></label>
      <label>Email<input name="email" type="email"></label>
      <label>Country<select name="country"><option value="">Choose</option><option value="a">Ireland</option><option value="b">Ireland</option></select></label>
      <label>Countries<select name="countries" multiple autocomplete="country-name"><option value="IE">Ireland</option></select></label>
      <label>Agree<input type="checkbox"></label><label>Choice<input type="radio"></label>
      </form>`);
    await fixture.addScriptTag({ path: path.join(extensionRoot, 'lib/fields.js') });
    await fixture.addScriptTag({ path: path.join(extensionRoot, 'lib/page-fill.js') });
    const checked = await fixture.evaluate(async () => {
      const helper = TreadwayPageFill;
      const given = document.querySelector('[name=given]');
      const selectors = helper.selectorsFor(given);
      document.querySelector('[name=email]').addEventListener('input', () => { given.value = ''; });
      const report = await helper.fillAll(document, { values: {
        given_name: { value: 'Casey', source: 'persona' }, email: { value: 'casey@example.test', source: 'persona' },
        country: { value: 'Ireland', source: 'persona' },
      } });
      return { report, correctTestId: document.querySelector(selectors.testId) === given,
        roles: ['checkbox', 'radio'].map((type) => helper.selectorsFor(document.querySelector('[type=' + type + ']')).role.role) };
    });
    assert.equal(checked.correctTestId, true);
    assert.deepEqual(checked.roles, ['checkbox', 'radio']);
    assert.equal(checked.report.filled.length, 1, 'later reset invalidates earlier fill success');
    assert.ok(checked.report.manual.some((entry) => entry.reason === 'ambiguous option'));
    assert.ok(checked.report.manual.some((entry) => entry.reason === 'multiple selection requires human'));
    assert.ok(checked.report.manual.some((entry) => entry.field.name === 'given' && entry.reason === 'did not stick'));
  }
});
}

test('real MUI profile respects required prerequisites, waits for async options, and preserves operator choices',
  { skip: missing, timeout: 180000 }, async t => {
  const proxy = await fakeSafeyolo();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-real-mui-'));
  fs.mkdirSync(path.join(profile, 'Default'));
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ download: {
    default_directory: path.join(profile, 'downloads'), prompt_for_download: false, directory_upgrade: true,
  } }));
  let context;
  t.after(async () => {
    if (context) await context.close();
    proxy.server.closeAllConnections(); proxy.server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  context = await playwright.chromium.launchPersistentContext(profile, {
    headless: true, channel: 'chromium', chromiumSandbox: true,
    ...(process.env.RECORDER_CHROMIUM_BIN ? { executablePath: process.env.RECORDER_CHROMIUM_BIN } : {}),
    proxy: { server: 'http://127.0.0.1:' + proxy.port, bypass: '<-loopback>' },
    args: ['--disable-extensions-except=' + extensionRoot, '--load-extension=' + extensionRoot],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const personaText = JSON.stringify({ personas: [{ id: 'casey-profile', role: 'applicant', facts: {
    given_name: 'Casey', family_name: 'Example', email: 'casey@example.test', mobile_phone: '5550101',
    country: 'Ireland', county: 'Old County', classification: 'Second Class Honours, Grade 1',
    qualification_level: 'Honours bachelor degree', institution: 'Example University',
    retired: 'No', disability: 'No', has_registration_number: 'No', agreement: 'Yes',
  } }] });
  await worker.evaluate(async text => {
    await chrome.storage.local.set({ captureStorage: 'downloads', personaText: text,
      settings: { safeyoloKey: 'agent-key', jevKey: 'fixture-key', ttlMinutes: 20, recordSecrets: false } });
    const nativeFetch = globalThis.fetch;
    globalThis.fixtureJevRequests = [];
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://api.typesafe.ai/v1/systemone') return nativeFetch(url, options);
      const request = JSON.parse(options.body); globalThis.fixtureJevRequests.push(request);
      const answers = {};
      for (const [key, field] of Object.entries(request.state.fields || {})) {
        const mapped = field.label === 'No registration number' ? 'has_registration_number' : 'mobile_phone';
        answers[key] = { type: 'choice', choice: mapped, confidence: 0.99 };
        answers[key + '__fits'] = { type: 'noul', noul: field.label === 'No registration number' ? 0.99 : 0.01 };
      }
      for (const [key, widget] of Object.entries(request.state.widgets || {})) {
        const wanted = { classification: '2.1', county: 'Dublin', qualification_level: 'Level 8 Honours Bachelor Degree',
          institution: 'Example University (EU)', has_registration_number: 'Checked' }[widget.factType];
        const chosen = Object.entries(widget.options).find(([, label]) => label === wanted || label.startsWith(wanted + ':'))?.[0];
        answers[key] = { type: 'choice', choice: chosen || 'o999', confidence: 0.96 };
        answers[key + '__fits'] = { type: 'noul', noul: globalThis.fixtureLowFit ? 0.1 : 0.95 };
        answers[key + '__action'] = { type: 'choice', choice: widget.readiness.loading ? 'wait' : 'select', confidence: 0.99 };
      }
      const response = new Response(JSON.stringify({ answers }), { status: 200 });
      if (request.state.widgets && globalThis.fixtureDeferDecisions && (!globalThis.fixtureDeferType ||
        Object.values(request.state.widgets).some(widget => widget.factType === globalThis.fixtureDeferType))) {
        globalThis.fixtureDeferDecisions = false;
        globalThis.fixtureDeferredRequest = request;
        return new Promise(resolve => { globalThis.fixtureReleaseDecision = () => resolve(response); });
      }
      return response;
    };
  }, personaText);
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + id + '/sidepanel.html');
  await panel.locator('#persona option').first().waitFor({ state: 'attached' });
  // Persist an agent edit after the panel loaded, without a Reload personas
  // click. The actual Fill all path must consume the current configuration.
  await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('personaText');
    const data = JSON.parse(stored.personaText); data.personas[0].facts.county = 'County Dublin';
    await chrome.storage.local.set({ personaText: JSON.stringify(data) });
  });
  await panel.locator('#journey-name').fill('Synthetic profile');
  await panel.locator('#start').click();
  await waitFor(() => panel.locator('#fill').isEnabled(), 'MUI fixture capture ready');
  const ask = message => panel.evaluate(message => chrome.runtime.sendMessage(message), message);
  const app = await context.newPage();
  app.on('pageerror', error => t.diagnostic('MUI fixture page error: ' + error.message));
  await app.goto('http://app.example.test/mui-profile');
  await app.getByLabel('Institution', { exact: true }).waitFor();
  await app.bringToFront();
  await panel.locator('#fill').click();
  let prerequisiteFill;
  await waitFor(async () => { prerequisiteFill = (await ask({ kind: 'status' })).journey.events.find(event => event.type === 'fill'); return prerequisiteFill; }, 'required upload gap', 45000);
  assert.equal(prerequisiteFill.filled.length, 0, 'required operator-owned upload blocks downstream interactions');
  assert(prerequisiteFill.manual.some(entry => entry.reason === 'file requires operator' && entry.required));
  // The operator supplies the required file before Fill all can advance. The
  // extension itself never creates or selects an upload on the operator's behalf.
  await app.locator('input[type=file]').setInputFiles({ name: 'synthetic-portrait.svg', mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="orange"/></svg>') });
  await panel.locator('#fill').click();
  let fill;
  await waitFor(async () => { fill = [...(await ask({ kind: 'status' })).journey.events].reverse().find(event => event.type === 'fill'); return fill && fill.eventId !== prerequisiteFill.eventId; }, 'real MUI fill result', 45000);
  const state = await app.evaluate(() => window.fixtureState);
  if (state.classification !== '2.1') t.diagnostic(JSON.stringify(await app.evaluate(() => ({
    scroll: window.scrollY, active: document.activeElement?.tagName,
    lists: [...document.querySelectorAll('[role=listbox]')].map(node => ({ id: node.id, text: node.textContent })),
    fields: ['country','county','classification','institution'].map(id => {
      const node = document.getElementById(id); const r = node.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { id, rect: { x:r.x, y:r.y, width:r.width, height:r.height }, expanded:node.getAttribute('aria-expanded'),
        hit: { tag:hit?.tagName, id:hit?.id, class:hit?.className } };
    }),
  }))));
  assert.equal(state.classification, '2.1', JSON.stringify(fill.manual));
  assert.equal(state.county, 'Dublin');
  assert.equal(state.country, 'Ireland');
  assert.equal(state.qualification_level, 'level8');
  assert.equal(state.institution?.id, 'example-u', JSON.stringify(fill.manual));
  assert.equal(state.retired, 'No');
  assert.equal(state.disability, 'Yes', 'pre-existing radio choice is preserved');
  assert.equal(state.noRegistration, true, 'negated checkbox wording matches the supplied No fact');
  assert.equal(await app.getByLabel('Contact email').inputValue(), 'human@example.test');
  assert.equal(await app.getByLabel('I agree to the terms').isChecked(), false);
  assert.equal(await app.evaluate(() => window.submissions), 0);
  assert.equal(proxy.state.collegeQueries, 2, 'one discovery and one application query, no retyping during a pending lookup');
  assert.equal(fill.batches.filter(batch => batch.phase === 'decide').length, 5, 'widget reasoning occurs only when its control is reached');
  assert(fill.batches.filter(batch => batch.phase === 'decide').every(batch => batch.count === 1));
  assert.equal(fill.manual.some(entry => entry.reason === 'operator decision'), true);
  assert.equal(fill.manual.some(entry => entry.type === 'home_phone' && entry.reason === 'no persona value'), true);
  assert.equal(await app.getByLabel('Registration number', { exact: true }).isDisabled(), true);
  assert.equal(fill.manual.some(entry => entry.field.name === 'registration'), false, 'the disabled dependent control is never processed from a stale plan');
  const requests = await worker.evaluate(() => globalThis.fixtureJevRequests);
  assert.equal(JSON.stringify(requests).includes('NeverSendThisSynthetic!7'), false);
  assert.equal(JSON.stringify(requests).includes('casey@example.test'), false);
  assert.equal(JSON.stringify(requests).includes('5550101'), false);
  assert.equal(requests.find(request => request.state.widgets)?.state.widgets[Object.keys(requests.find(request => request.state.widgets).state.widgets)
    .find(key => requests.find(request => request.state.widgets).state.widgets[key].factType === 'county')].intendedValue, 'County Dublin');
  await app.getByRole('button', { name: 'Rerender', exact: true }).click();
  assert.equal((await app.evaluate(() => window.fixtureState)).institution.id, 'example-u');
  await app.getByLabel('No registration number', { exact: true }).uncheck();
  const firstFill = fill.eventId;
  await app.bringToFront(); await panel.locator('#fill').click();
  await waitFor(async () => { fill = (await ask({ kind: 'status' })).journey.events.filter(event => event.type === 'fill').at(-1); return fill.eventId !== firstFill; },
    'human checkbox edit preserved', 30000);
  assert.equal((await app.evaluate(() => window.fixtureState)).noRegistration, false);
  assert.equal(proxy.state.collegeQueries, 2, 'filled autocomplete is not queried again');

  // The model returns an option from its observed set, then the app changes
  // that set. Reopening must reject the stale choice before pointer dispatch.
  await app.goto('http://app.example.test/mui-profile?changed=1');
  await app.getByLabel('Institution', { exact: true }).waitFor();
  await app.locator('input[type=file]').setInputFiles({ name: 'synthetic-portrait.svg', mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="orange"/></svg>') });
  await app.bringToFront();
  await worker.evaluate(() => { globalThis.fixtureDeferDecisions = true; globalThis.fixtureDeferType = 'classification'; });
  const previous = fill.eventId;
  await panel.locator('#fill').click();
  try {
    await waitFor(() => worker.evaluate(() => typeof globalThis.fixtureReleaseDecision === 'function'), 'semantic request pending', 30000);
  } catch (error) {
    t.diagnostic(JSON.stringify({
      provider: await worker.evaluate(() => ({ armed: fixtureDeferDecisions, type: fixtureDeferType,
        widgets: fixtureJevRequests.filter(request => request.state.widgets).slice(-8).map(request => Object.values(request.state.widgets).map(widget => ({ type: widget.factType, mode: widget.mode, options: widget.options }))) })),
      latestFill: (await ask({ kind: 'status' })).journey.events.filter(event => event.type === 'fill').at(-1),
      app: await app.evaluate(() => ({ state: fixtureState, uploadCount: document.querySelector('input[type=file]').files.length })),
      panel: await panel.locator('#messages').textContent(),
    }));
    throw error;
  }
  const deferredWidgets = await worker.evaluate(() => Object.values(fixtureDeferredRequest.state.widgets));
  assert(deferredWidgets.some(widget => widget.factType === 'classification' && Object.values(widget.options).includes('2.1')),
    'the deferred request must observe the original classification option before it changes');
  assert.equal(await app.locator('input[type=file]').evaluate(input => input.files.length), 1);
  await app.evaluate(() => window.changeGradeOptions());
  await worker.evaluate(() => { globalThis.fixtureReleaseDecision(); delete globalThis.fixtureReleaseDecision; });
  await waitFor(async () => { fill = (await ask({ kind: 'status' })).journey.events.filter(event => event.type === 'fill').at(-1); return fill.eventId !== previous; }, 'changed-options result', 45000);
  assert.equal((await app.evaluate(() => window.fixtureState)).classification, '');
  assert.ok(fill.manual.some(entry => entry.type === 'classification' && entry.reason === 'options changed'), JSON.stringify(fill.manual));
  assert.equal(await app.evaluate(() => window.submissions), 0);

  await app.evaluate(() => window.resetGradeOptions());
  await worker.evaluate(() => { globalThis.fixtureLowFit = true; });
  const beforeLowFit = fill.eventId;
  await panel.locator('#fill').click();
  await waitFor(async () => { fill = (await ask({ kind: 'status' })).journey.events.filter(event => event.type === 'fill').at(-1); return fill.eventId !== beforeLowFit; }, 'low-fit result', 30000);
  assert.equal((await app.evaluate(() => window.fixtureState)).classification, '');
  assert.ok(fill.manual.some(entry => entry.type === 'classification' && entry.reason === 'option match not confirmed'));

  await worker.evaluate(() => { globalThis.fixtureLowFit = false; globalThis.fixtureDeferDecisions = true; });
  const beforeNavigation = fill.eventId;
  await panel.locator('#fill').click();
  await waitFor(() => worker.evaluate(() => typeof globalThis.fixtureReleaseDecision === 'function'), 'decision pending before SPA navigation');
  await app.evaluate(() => history.pushState({}, '', '/mui-profile?different-stage=1'));
  await worker.evaluate(() => { globalThis.fixtureReleaseDecision(); delete globalThis.fixtureReleaseDecision; });
  await waitFor(async () => { fill = (await ask({ kind: 'status' })).journey.events.filter(event => event.type === 'fill').at(-1); return fill.eventId !== beforeNavigation; }, 'changed form context rejected', 30000);
  assert.equal((await app.evaluate(() => window.fixtureState)).classification, '');
  assert.ok(fill.manual.some(entry => entry.reason === 'form context changed'));

  // Readiness is a real dependency: the pending query must survive a wait
  // decision. Only the later, newly observed options need another decision.
  const readiness = await context.newPage();
  await readiness.setContent('<label>Institution<input id="lookup" name="institution" role="combobox" aria-expanded="false"></label>');
  for (const file of ['fields.js', 'form-runtime.js', 'choice-binding.js', 'page-fill.js']) {
    await readiness.addScriptTag({ path: path.join(extensionRoot, 'lib', file) });
  }
  const waited = await readiness.evaluate(async () => {
    TreadwayChoiceBinding.DEFAULT_WINDOW_MS = 150;
    const input = document.getElementById('lookup'); let queries = 0; let decisions = 0;
    function close() { document.getElementById('lookup-options')?.remove(); input.setAttribute('aria-expanded', 'false'); }
    document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
    input.addEventListener('input', () => {
      close();
      if (!input.value) { input.setAttribute('aria-busy', 'false'); return; }
      const query = ++queries; input.setAttribute('aria-busy', 'true');
      setTimeout(() => {
        if (!input.value) return;
        const list = document.createElement('ul'); list.id = 'lookup-options'; list.setAttribute('role', 'listbox');
        const option = document.createElement('li'); option.setAttribute('role', 'option'); option.textContent = 'Example University (EU)';
        option.onclick = () => { input.value = option.textContent; close(); };
        list.append(option); document.body.append(list); input.setAttribute('aria-controls', list.id);
        input.setAttribute('aria-expanded', 'true'); input.setAttribute('aria-busy', 'false');
      }, query === 1 ? 300 : 0);
    });
    const report = await TreadwayPageFill.fillAll(document, { values: { institution: { value: 'Example University', source: 'persona' } },
      decide: async jobs => {
        decisions++;
        if (jobs[0].loading) {
          if (queries !== 1) throw Error('query replayed while pending');
          await new Promise(resolve => setTimeout(resolve, 250));
          return { [jobs[0].key]: { action: 'wait', confidence: 0.99 } };
        }
        return { [jobs[0].key]: { action: 'select', index: 0, confidence: 0.96, fit: 0.95 } };
      } });
    return { report, queries, decisions, value: input.value };
  });
  assert.equal(waited.report.filled.length, 1, JSON.stringify(waited.report));
  assert.equal(waited.value, 'Example University (EU)');
  assert.equal(waited.queries, 2);
  assert.equal(waited.decisions, 2);
  await readiness.close();

  await app.bringToFront();
  await worker.evaluate(() => { globalThis.fixtureLowFit = false; globalThis.fixtureDeferDecisions = true; });
  await panel.locator('#fill').click();
  await waitFor(() => worker.evaluate(() => typeof globalThis.fixtureReleaseDecision === 'function'), 'decision pending before Stop');
  await panel.locator('#stop').click();
  await panel.locator('#messages').getByText(/Saved \d+ events/).first().waitFor();
  await worker.evaluate(() => { globalThis.fixtureReleaseDecision(); delete globalThis.fixtureReleaseDecision; });
  assert.equal((await app.evaluate(() => window.fixtureState)).classification, '', 'late model response cannot act after Stop');
  assert.equal(await app.evaluate(() => window.submissions), 0);
});

async function waitFor(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
