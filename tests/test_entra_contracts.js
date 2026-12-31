const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = process.env.FORM_BROWSER_MODULE_ROOT || path.join(__dirname, '../src/treadway/browser');
const {runPrep, runFinish, EntraStop} = require(path.join(root, 'entra-flow.js'));
const {EntraLogin, totp, createPrincipalVerifier} = require(path.join(root, 'entra.js'));
const {AttemptEvidence} = require(path.join(root, 'evidence.js'));
const {seedStore} = require(path.join(root, 'entra-runner.js'));
const IDP = 'https://login.microsoftonline.com', APP = 'https://workboard.example.invalid';
const ctx = {email: 'member@example.invalid', password: 'synthetic-password', idpOrigins: [IDP],
  appOrigin: APP, returnHost: 'workboard.example.invalid', prepMs: 90000, transitionMs: 30000, postSubmitMs: 10000};
const page = (body, inputs = [], links = []) => ({body, inputs, links, origin: IDP, host: 'login.microsoftonline.com', path: '/login', ready: 'complete'});
const PW = page('Enter password', [{type: 'password', name: 'passwd'}]);
const CODE = page('Enter the code', [{type: 'tel', id: 'idTxtBx_SAOTCC_OTC'}]);
const ARRIVED = {...page('Dashboard'), origin: APP, host: ctx.returnHost, path: '/home'};
const foreign = p => ({...p, origin: 'https://foreign.example.invalid'});

function fake(initial, destinations = []) {
  let screen = initial, time = 10000;
  const calls = [];
  return {
    calls, now: () => time, sleep: async ms => {time += ms;}, advance: ms => {time += ms;},
    set: p => {screen = p;}, inspect: async () => screen,
    waitReady: async () => {}, fill: async (selector) => {calls.push(['fill', selector]);},
    click: async selector => {calls.push(['click', selector]); if (destinations.length) screen = destinations.shift(); return 'clicked';},
    clickText: async pattern => {calls.push(['text', pattern.source]); if (destinations.length) screen = destinations.shift(); return 'clicked';},
    totp: () => '123456', beforeSubmit: async () => true,
    verifyPrincipal: async () => ({state: 'valid', principal: {id: 'synthetic'}}),
  };
}
const stops = code => e => e.code === code;

test('principal verifier keeps safe response metadata for every state and honors its explicit probe budget', async () => {
  const options = {origin: APP, actor: 'member', generation: 'synthetic', probe: '/principal', expected: {'user.id': 'member'}, timeoutMs: 20000};
  for (const [status, complete, bodyTruncated, body, state] of [
    [200, true, false, {user: {id: 'member'}, token: 'private-token'}, 'valid'],
    [200, true, false, {user: {id: 'unexpected-private-principal'}}, 'mismatch'],
    [401, true, false, {}, 'invalid'], [428, true, false, {token: 'private-token'}, 'unknown'],
    [200, false, true, {token: 'private-token'}, 'unknown'],
  ]) {
    const calls = [];
    const session = {cdp: {send: async (method, params, budget) => {
      calls.push({method, params, budget});
      return {result: {value: {status, complete, bodyTruncated, dispatched: true, body}}};
    }}};
    const result = await createPrincipalVerifier(session, options)();
    assert.equal(result.state, state);
    assert.equal(result.observation.status, status); assert.equal(result.observation.complete, complete);
    assert.equal(result.observation.bodyTruncated, bodyTruncated); assert.equal(result.observation.timeoutMs, 20000);
    assert.equal(calls[0].budget.timeoutMs, 21000);
    assert(calls[0].params.expression.includes('"timeoutMs":20000'));
    assert(!JSON.stringify(result).includes('private-token'));
    assert(!JSON.stringify(result).includes('unexpected-private-principal'));
  }
  for (const timeoutMs of [0, -1, 60001, true, '20000', Infinity])
    assert.throws(() => createPrincipalVerifier({}, {...options, timeoutMs}), /bounded_principal_probe/);
});

test('principal verifier exposes a known browser fetch deadline without response contents', async () => {
  const vm = require('node:vm');
  const session = {cdp: {send: async (method, params) => ({result: {value: await vm.runInNewContext(params.expression, {
    location: {origin: APP}, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('private-fetch-detail'), {name: 'AbortError'})))),
  })}})}};
  const result = await createPrincipalVerifier(session, {origin: APP, actor: 'member', generation: 'synthetic',
    probe: '/principal', expected: {'user.id': 'member'}, timeoutMs: 5})();
  assert.equal(result.state, 'unknown'); assert.equal(result.observation.error, 'request_deadline');
  assert.equal(result.observation.errorType, 'AbortError'); assert.equal(result.observation.status, null);
  assert.equal(JSON.stringify(result).includes('private-fetch-detail'), false);
});

test('configured long principal budget is not silently shortened by the Entra callback wrapper', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-principal-budget-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  t.mock.timers.enable({apis: ['setTimeout']});
  const flow = new EntraLogin({cdp: {send: async () => ({result: {value: ARRIVED}})}}, {appOrigin: APP, evidenceRoot: dir,
    principal: {timeoutMs: 20000}, credentials: async () => {throw new Error('must not resolve');},
    verifyPrincipal: async () => new Promise(resolve => setTimeout(() => resolve({state: 'valid', principal: {id: 'member'}}), 12000)),
    beforeSubmit: async () => false});
  const result = flow.run();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(12000);
  assert.equal((await result).status, 'verified');
});

test('incomplete principal response metadata reaches the retained receipt without arbitrary callback fields', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-principal-evidence-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const flow = new EntraLogin({cdp: {send: async () => ({result: {value: ARRIVED}})}}, {appOrigin: APP, evidenceRoot: dir,
    credentials: async () => {throw new Error('must not resolve');}, beforeSubmit: async () => false,
    verifyPrincipal: async () => ({state: 'unknown', observation: {status: 428, complete: true, bodyTruncated: false,
      body: {token: 'private-token'}, error: 'private-error-token', dispatched: true, timeoutMs: 20000, elapsedMs: 12}})});
  const result = await flow.run();
  assert.equal(result.status, 'principal_not_verified');
  assert.equal(result.diagnostic.principalObservation.status, 428);
  assert.equal(JSON.stringify(result).includes('private-token'), false);
  assert.equal(JSON.stringify(result).includes('private-error-token'), false);
  const retained = JSON.parse(fs.readFileSync(path.join(result.evidence.directory, 'receipt.json')));
  assert.equal(retained.diagnostic.principalObservation.complete, true);
});

test('explicit observation budgets reach the read-only CDP boundary and preserve unknown principal state', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-observation-budget-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const budgets = [];
  const session = {cdp: {send: async (method, params, budget) => {
    budgets.push(budget.timeoutMs); return {result: {value: ARRIVED}};
  }}};
  const options = {appOrigin: APP, evidenceRoot: dir, observationTimeoutMs: 10000,
    credentials: async () => {throw new Error('must not resolve');},
    verifyPrincipal: async () => ({state: 'unknown', observation: {status: 200, complete: true}}),
    beforeSubmit: async () => false};
  const result = await new EntraLogin(session, options).run();
  assert.equal(result.status, 'principal_not_verified');
  assert.deepEqual(budgets, [10000, 10000]);
  assert.equal(result.diagnostic.principalVerification, 'unknown');
  for (const observationTimeoutMs of [0, -1, true, '10000', 60001, Infinity])
    assert.throws(() => new EntraLogin(session, {...options, observationTimeoutMs}), /bounded_observation_timeout/);
});

test('prep rechecks trusted origin after password readiness; no password entry on redirect', async () => {
  const io = fake(PW); io.waitReady = async () => io.set(foreign(PW));
  await assert.rejects(runPrep(io, ctx), stops('untrusted_idp_origin'));
  assert.equal(io.calls.length, 0);
});
test('MFA readiness redirect is refused before code entry', async () => {
  const io = fake(CODE); io.waitReady = async () => io.set(foreign(CODE));
  await assert.rejects(runFinish(io, ctx), stops('untrusted_idp_origin'));
  assert.equal(io.calls.length, 0);
});
test('MFA fill crossing deadline never submits afterward', async () => {
  const io = fake(CODE); io.fill = async () => {io.calls.push(['fill']); io.advance(2000);};
  await assert.rejects(runFinish(io, {...ctx, postSubmitMs: 1000}), stops('transition_deadline'));
  assert.deepEqual(io.calls, [['fill']]);
});
test('password and MFA submission guards require an explicit positive decision', async () => {
  for (const screen of [PW, CODE]) for (const decision of [false, undefined, {allowed: false}]) {
    const io = fake(screen); io.beforeSubmit = async () => decision;
    await assert.rejects(runFinish(io, ctx), stops('submission_refused'));
    assert.equal(io.calls.some(x => x[0] === 'click'), false);
  }
});
test('principal response cannot establish arrival after redirect or expiry', async () => {
  for (const change of [io => io.set(foreign(ARRIVED)), io => io.advance(2000)]) {
    const io = fake(ARRIVED);
    io.verifyPrincipal = async () => {change(io); return {state: 'valid', principal: {id: 'synthetic'}};};
    await assert.rejects(runFinish(io, {...ctx, postSubmitMs: 1000}), e => ['application_context_changed', 'transition_deadline'].includes(e.code));
  }
});
test('HTTP on the application hostname never establishes already_app', async () => {
  const io = fake({...ARRIVED, origin: APP.replace('https:', 'http:')});
  const result = await runPrep(io, {...ctx, prepMs: 1000});
  assert.equal(result.status, 'prep_stuck');
});
test('slow email-to-password transition uses one submission and a bounded observation', async () => {
  const io = fake(page('Sign in', [{type: 'email', name: 'loginfmt'}]));
  io.waitReady = async options => {
    if (options.predicate) {
      assert.ok(options.timeoutMs >= 24000);
      io.advance(24000); io.set(PW);
    }
  };
  const result = await runPrep(io, ctx);
  assert.equal(result.status, 'ready_to_submit');
  assert.equal(io.calls.filter(x => x[0] === 'click').length, 1);
});

test('external-identity username and password controls use their observed unique submit buttons', async () => {
  const email = page('Sign in', [{type: 'text', name: 'username'}], [
    {id: 'usernamePrimaryButton', type: 'submit', txt: 'Next'},
    {id: 'createAccount', type: 'button', txt: 'Create account'},
  ]);
  const password = page('Enter password', [{type: 'password', name: 'password'}], [
    {id: 'passwordPrimaryButton', type: 'submit', txt: 'Sign in'},
  ]);
  const io = fake(email, [password, ARRIVED]);
  assert.equal((await runPrep(io, ctx)).status, 'ready_to_submit');
  assert.deepEqual(io.calls, [['fill', 'input[name=username]'], ['click', '[id="usernamePrimaryButton"]'],
    ['fill', 'input[type=password]']]);
  assert.equal((await runFinish(io, ctx)).status, 'verified');
  assert.equal(io.calls.filter(x => x[0] === 'click').length, 2);
  assert.deepEqual(io.calls.at(-1), ['click', '[id="passwordPrimaryButton"]']);
});

test('ambiguous external-identity controls stop before resolving or entering a password', async () => {
  for (const [inputs, links] of [
    [[{type: 'password'}, {type: 'password'}], [{id: 'submit', type: 'submit'}]],
    [[{type: 'password'}], [{id: 'first', type: 'submit'}, {id: 'second', type: 'submit'}]],
  ]) {
    const io = fake(page('Enter password', inputs, links)); let reads = 0;
    io.password = async () => {reads++; return ctx.password;};
    await assert.rejects(runPrep(io, ctx), stops('credential_controls_ambiguous'));
    assert.equal(reads, 0); assert.equal(io.calls.length, 0);
    await assert.rejects(runFinish(io, ctx), stops('credential_controls_ambiguous'));
    assert.equal(reads, 0); assert.equal(io.calls.length, 0);
  }
});
test('same finish handles first-login Other app, manual seed, verification and app arrival', async () => {
  const other = page('Keep your account secure', [], [{txt: 'Set up a different authentication app'}]);
  const manual = page('Scan the QR code', [], [{txt: "Can't scan the QR code?"}]);
  const secret = page('Secret key: SYNTHETICSEEDONLY');
  const complete = page("You're all set", [], [{txt: 'Done'}]);
  const io = fake(other, [manual, secret, CODE, complete, ARRIVED]);
  const stored = [];
  io.readEnrollmentSecret = async () => 'JBSWY3DPEHPK3PXP';
  io.stageTotp = async value => stored.push(['candidate', value]);
  io.confirmTotp = async () => stored.push(['confirmed']);
  const result = await runFinish(io, ctx);
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.enrollment, {candidateStored: true, confirmed: true});
  assert.deepEqual(stored, [['candidate', 'JBSWY3DPEHPK3PXP'], ['confirmed']]);
  assert.equal(JSON.stringify(result).includes('JBSWY3DPEHPK3PXP'), false);
  assert.equal(io.calls.filter(x => x[0] === 'click').length, 1);
});
test('MFA registration requires a private store and never replaces an existing seed implicitly', async () => {
  const registration = page('Keep your account secure');
  const io = fake(registration);
  assert.equal((await runFinish(io, ctx)).status, 'totp_store_required');
  io.stageTotp = async () => {}; io.confirmTotp = async () => {};
  assert.equal((await runFinish(io, {...ctx, hasTotp: true})).status, 'existing_totp_registration_conflict');
  assert.deepEqual(io.calls, []);
});
test('OATH calculation matches the published RFC 6238 SHA1 vector (six digits)', () => {
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000), '287082');
  assert.throws(() => totp('invalid!seed'), /invalid_totp_credential/);
});
test('evidence keeps failed and successful attempts separately with private permissions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-evidence-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const a = new AttemptEvidence({root: dir}), b = new AttemptEvidence({root: dir});
  const first = a.start(); a.record({kind: 'error', code: 'READINESS_TIMEOUT'}); a.finish({status: 'incomplete'});
  const second = b.start(); b.finish({status: 'verified'});
  assert.notEqual(first.directory, second.directory);
  assert.equal(JSON.parse(fs.readFileSync(path.join(first.directory, 'receipt.json'))).status, 'incomplete');
  assert.equal(fs.statSync(path.join(first.directory, 'events.jsonl')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(first.directory).mode & 0o777, 0o700);
});
test('Entra construction is passive; credential-provider failures still retain a private receipt', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-entra-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const calls = [];
  const flow = new EntraLogin({cdp: {send: async () => ({result: {value: PW}})}}, {appOrigin: APP, evidenceRoot: dir,
    credentials: async () => {calls.push('credentials'); throw new Error('private-provider-token');},
    verifyPrincipal: async () => {calls.push('probe'); return {state: 'missing'};}, beforeSubmit: async () => {calls.push('submit');}});
  assert.deepEqual(calls, []);
  const receipt = await flow.run();
  assert.deepEqual(calls, ['credentials']);
  assert.equal(receipt.status, 'operation_incomplete');
  const raw = fs.readFileSync(path.join(receipt.evidence.directory, 'receipt.json'), 'utf8');
  assert.equal(raw.includes('private-provider-token'), false);
  assert.equal(receipt.diagnostic.phase, 'credentials');
});

test('initial evidence preserves target page strings while redacting SafeYOLO sgw_ infra tokens', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-initial-redaction-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const targetVal = 'synthetic-target-page-token';
  const infraVal = 'sgw_infra_gateway_secret_1';
  const snap = {...PW, path: '/' + targetVal, body: 'Enter password ' + targetVal + ' ' + infraVal, links: [{txt: targetVal, id: targetVal}]};
  const flow = new EntraLogin({cdp: {send: async () => ({result: {value: snap}})}}, {appOrigin: APP, evidenceRoot: dir,
    credentials: async () => {throw new Error('provider failed');}, verifyPrincipal: async () => ({state: 'invalid'}), beforeSubmit: async () => false});
  const receipt = await flow.run();
  const eventsRaw = fs.readFileSync(path.join(receipt.evidence.directory, 'events.jsonl'), 'utf8');
  assert.equal(eventsRaw.includes(targetVal), true);
  assert.equal(JSON.stringify(receipt).includes(infraVal), false);
  assert.equal(eventsRaw.includes(infraVal), false);
});

test('initial CDP error text preserves target diagnostic context and redacts SafeYOLO sgw_ tokens', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-initial-error-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let credentialReads = 0;
  const infraVal = 'sgw_infra_cdp_secret_2';
  const flow = new EntraLogin({cdp: {send: async () => {throw new Error('cdp-detail ' + infraVal);}}}, {appOrigin: APP, evidenceRoot: dir,
    credentials: async () => {credentialReads++; return {};}, verifyPrincipal: async () => ({state: 'invalid'}), beforeSubmit: async () => false});
  const result = await flow.run();
  assert.equal(credentialReads, 0); assert.equal(result.status, 'operation_incomplete');
  assert.equal(JSON.stringify(result).includes('cdp-detail'), true);
  assert.equal(JSON.stringify(result).includes(infraVal), false);
  assert.equal(fs.readFileSync(path.join(result.evidence.directory, 'events.jsonl'), 'utf8').includes(infraVal), false);
});

test('a valid application with IdP-like prose reuses without credential resolution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-app-context-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const snap = {...ARRIVED, body: "No locked tasks. You're all set."};
  const flow = new EntraLogin({cdp: {send: async () => ({result: {value: snap}})}}, {appOrigin: APP, evidenceRoot: dir,
    credentials: async () => {throw new Error('must not resolve');}, verifyPrincipal: async () => ({state: 'valid', principal: {id: 'member'}}), beforeSubmit: async () => false});
  const receipt = await flow.run();
  assert.equal(receipt.status, 'verified'); assert.equal(receipt.reused, true);
});

test('initial principal observation interrupted by a trusted IdP redirect waits for the loaded screen', async t => {
  for (const outcome of ['deadline', 'unknown', 'context_changed']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-initial-redirect-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    let redirected = false, observations = 0, accounts = 0, probes = 0;
    const session = {cdp: {send: async () => ({result: {value: redirected
      ? {...PW, ready: ++observations === 1 ? 'loading' : 'complete'} : ARRIVED}})}};
    const result = await new EntraLogin(session, {appOrigin: APP, idpOrigins: [IDP], evidenceRoot: dir,
      account: async () => {accounts++; throw new EntraStop('fixture_account_checkpoint');},
      credentials: async () => {throw new Error('must not resolve password');}, beforeSubmit: async () => false,
      verifyPrincipal: async () => {
        probes++; redirected = true;
        if (outcome === 'deadline') throw new EntraStop('principal_observation_deadline');
        return {state: outcome};
      }}).run();
    assert.equal(result.status, 'fixture_account_checkpoint', JSON.stringify(result));
    assert.equal(accounts, 1); assert.equal(probes, 1);
    assert.equal(result.diagnostic.actions.length, 0);
  }
});

test('a delayed trusted startup redirect may follow an unknown complete app probe without retrying it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-delayed-startup-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let probed = false, reads = 0, probes = 0, observations = 0;
  const session = {cdp: {send: async () => ({result: {value:
    probed && ++observations >= 3 ? PW : ARRIVED}})}};
  const result = await new EntraLogin(session, {appOrigin: APP, signinUrl: APP + '/sign-in',
    idpOrigins: [IDP], evidenceRoot: dir, transitionMs: 1000,
    account: async () => {reads++; throw new EntraStop('fixture_account_checkpoint');},
    credentials: async () => {throw new Error('must not resolve password');},
    beforeSubmit: async () => false,
    verifyPrincipal: async () => {probes++; probed = true;
      return {state: 'unknown', observation: {status: 200, complete: true}};},
  }).run();
  assert.equal(result.status, 'fixture_account_checkpoint', JSON.stringify(result));
  assert.equal(probes, 1); assert.equal(reads, 1);
  assert.equal(result.diagnostic.actions.length, 0);
});

test('startup grace never resolves credentials while the app stays put or reaches an untrusted origin', async t => {
  for (const origin of [APP, 'https://foreign.example.invalid']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-startup-grace-refusal-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    let probed = false, reads = 0, probes = 0;
    const session = {cdp: {send: async () => ({result: {value: {...ARRIVED, origin: probed ? origin : APP}}})}};
    const result = await new EntraLogin(session, {appOrigin: APP, signinUrl: APP + '/sign-in',
      evidenceRoot: dir, transitionMs: 20,
      account: async () => {reads++; return {username: ctx.email};},
      credentials: async () => {reads++; return {username: ctx.email, password: ctx.password};},
      beforeSubmit: async () => true,
      verifyPrincipal: async () => {probes++; probed = true;
        return {state: 'unknown', observation: {status: 200, complete: true}};},
    }).run();
    assert.equal(result.status, 'principal_not_verified');
    assert.equal(probes, 1); assert.equal(reads, 0);
    assert.equal(result.diagnostic.actions.length, 0);
  }
});

test('an unknown initial principal never resolves credentials on an unchanged or untrusted origin', async t => {
  for (const origin of [APP, 'https://foreign.example.invalid']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-initial-unknown-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    let redirected = false, reads = 0;
    const session = {cdp: {send: async () => ({result: {value: {...ARRIVED, origin: redirected ? origin : APP}}})}};
    const result = await new EntraLogin(session, {appOrigin: APP, evidenceRoot: dir,
      account: async () => {reads++; return {username: ctx.email};},
      credentials: async () => {reads++; return {username: ctx.email, password: ctx.password};},
      beforeSubmit: async () => true,
      verifyPrincipal: async () => {redirected = true; return {state: 'unknown'};}}).run();
    assert.equal(result.status, 'principal_not_verified'); assert.equal(reads, 0);
    assert.equal(result.diagnostic.actions.length, 0);
  }
});

test('optional mask cleanup failure terminates once with a retained receipt and no credential action', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-mask-cleanup-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const snap = {...PW, documentId: 'synthetic-document'};
  let credentials = 0, masks = 0;
  const session = {cdp: {send: async (method, params) => {
    if (method === 'Page.captureScreenshot') throw new Error('synthetic-capture-failure');
    if (params.expression.includes('const s=window[')) throw new Error('synthetic-restore-failure');
    if (params.expression.includes('const state={nodes:')) {masks++; return {result: {value: true}};}
    if (params.expression.includes('requestAnimationFrame')) return {result: {value: true}};
    return {result: {value: snap}};
  }}};
  const result = await new EntraLogin(session, {appOrigin: APP, evidenceRoot: dir, screenshotMask: 'credentials',
    credentials: async () => {credentials++; return {username: 'member@example.invalid', password: 'synthetic'};},
    verifyPrincipal: async () => ({state: 'invalid'}), beforeSubmit: async () => true}).run();
  assert.equal(result.status, 'screenshot_mask_cleanup_incomplete');
  assert.equal(result.diagnostic.maskCleanup, 'incomplete');
  assert.equal(credentials, 0); assert.equal(masks, 1);
  assert.equal(fs.existsSync(path.join(result.evidence.directory, 'receipt.json')), true);
});

test('missing/malformed click acknowledgement stays unknown, retains a final image and never falls back', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-entra-receipt-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const response of [{result: {}}, {result: {value: {}}}]) {
    let clicks = 0, imagesAfterClick = 0;
    const session = {cdp: {send: async (method, options) => {
      if (method === 'Page.captureScreenshot') {
        if (clicks) imagesAfterClick++;
        return {data: Buffer.from('synthetic-image-boundary').toString('base64')};
      }
      const e = options.expression;
      if (e.includes('const b=')) {
        if (e.includes('let es=')) {clicks++; return response;}
        return {result: {value: {ok: true}}};
      }
      if (!e.includes('const inspect=')) return {result: {value: {ready: true}}};
      return {result: {value: {...PW, documentId: 'synthetic-document'}}};
    }}};
    const receipt = await new EntraLogin(session, {appOrigin: APP, evidenceRoot: dir,
      credentials: async () => ({username: ctx.email, password: ctx.password}),
      verifyPrincipal: async () => ({state: 'missing'}), beforeSubmit: async () => true}).run();
    assert.equal(receipt.status, 'browser_receipt_incomplete', JSON.stringify(receipt));
    assert.equal(clicks, 1);
    assert.ok(imagesAfterClick > 0);
    assert.equal(receipt.diagnostic.actions.at(-1).dispatch, 'unknown');
  }
});

test('TOTP staging persists privately, confirms once and refuses another identity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treadway-entra-store-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = seedStore(dir), value = {username: ctx.email, secret: 'JBSWY3DPEHPK3PXP'};
  const ref = await store.stage(value);
  assert.equal(fs.statSync(ref).mode & 0o777, 0o600);
  assert.deepEqual(seedStore(dir).candidate(), value);
  assert.throws(() => store.seedFor(ctx.email), /totp_enrollment_pending/);
  assert.throws(() => store.seedFor('another@example.invalid'), /totp_store_identity_differs/);
  await store.confirm(ref);
  assert.deepEqual(seedStore(dir).read(), value);
  assert.equal(seedStore(dir).seedFor(ctx.email), value.secret);
  assert.equal(fs.existsSync(ref), false);
  assert.throws(() => store.seedFor(ctx.email, 'OTHERSEEDVALUE'), /totp_credential_conflict/);
});

test('upstream SSO authorizes an expired app session without password or TOTP resolution',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'treadway-sso-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let authorized=false, accounts=0, credentials=0;
  const session={cdp:{send:async method=>{
    if(method==='Page.navigate'){authorized=true;return {};}
    return {result:{value:ARRIVED}};
  }}};
  const result=await new EntraLogin(session,{appOrigin:APP,evidenceRoot:dir,
    account:async()=>{accounts++;return {username:'member@example.invalid'};},
    credentials:async()=>{credentials++;throw new Error('password provider unavailable');},
    verifyPrincipal:async()=>authorized?{state:'valid',principal:{id:'member'}}:{state:'invalid'},
    beforeSubmit:async()=>{throw new Error('must not submit credentials');}}).run();
  assert.equal(result.status,'verified',JSON.stringify(result));
  assert.equal(accounts,1);assert.equal(credentials,0);
});

test('foreign challenge and password screens never resolve lazy credential sources',async()=>{
  for(const kind of ['totp','password']) {
    const io=fake(foreign(kind==='totp'?CODE:PW));let reads=0;
    io.challenge=async()=>{reads++;};io.password=async()=>{reads++;return 'private';};
    if(kind==='totp')await assert.rejects(runPrep(io,ctx),stops('untrusted_idp_origin'));
    else await assert.rejects(runFinish(io,ctx),stops('untrusted_idp_origin'));
    assert.equal(reads,0);
  }
});

test('lazy credential resolution restores the failing flow phase',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'treadway-lazy-phase-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const purposes=[];
  const session={cdp:{send:async(method,options)=>{
    if(method==='Page.captureScreenshot')return {data:Buffer.from('synthetic-image').toString('base64')};
    const expression=options.expression||'';
    if(expression.includes('const b='))return expression.includes('let es=')?{result:{}}:{result:{value:{ok:true}}};
    if(!expression.includes('const inspect='))return {result:{value:{ready:true}}};
    return {result:{value:{...PW,documentId:'synthetic-document'}}};
  }}};
  const receipt=await new EntraLogin(session,{appOrigin:APP,evidenceRoot:dir,
    account:async()=>({username:ctx.email}),
    credentials:async purpose=>{purposes.push(purpose);return {username:ctx.email,password:ctx.password};},
    verifyPrincipal:async()=>({state:'invalid'}),beforeSubmit:async()=>true}).run();
  assert.deepEqual(purposes,['password']);
  assert.equal(receipt.status,'browser_receipt_incomplete');
  assert.equal(receipt.diagnostic.phase,'finish');
});

test('a redirect while resolving lazy secrets is rechecked before field entry',async()=>{
  for(const kind of ['password','totp']) {
    const io=fake(kind==='password'?PW:CODE);
    io.password=async()=>{io.set(foreign(PW));return 'synthetic';};
    io.challenge=async()=>{io.set(foreign(CODE));};
    await assert.rejects(runPrep(io,ctx),stops('untrusted_idp_origin'));
    assert.deepEqual(io.calls,[]);
  }
});
