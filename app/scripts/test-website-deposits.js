'use strict';
const assert = require('assert');
process.env.SUPABASE_MOCK = '1';
process.env.AUTH_SECRET = 'test-auth-secret';
process.env.VALMONTPAY_API_KEY = 'test-key';
process.env.VALMONTPAY_WEBHOOK_SECRET = 'test-secret';
process.env.VALMONTPAY_MODE = 'live';
const crypto = require('crypto');
const vp = require('../lib/valmontpay');
let calls = 0;
vp.createCheckout = async ({ reference, amount }) => { calls++; const expected = reference.endsWith('d'.repeat(32)) ? 1400 : reference.endsWith('e'.repeat(32)) ? 2600 : /WD-\d{6}-\d{4}(?:-[0-9a-f]{4})?$/.test(reference) ? 1400 : 2000; assert.equal(amount, expected); return { checkout_url: 'https://example.com/pay/' + reference }; };
const deposits = require('../lib/website-deposits');
const webhook = require('../api/valmontpay/webhook');
const adminRouter = require('../api/admin');
const { sign } = require('../lib/auth');
const adminToken = sign({ role: 'admin', actor: 'tester' });
function response() { return { statusCode: 200, setHeader() {}, end(data) { this.body = JSON.parse(data); } }; }
async function api(method, body, url) { const res = response(); await deposits.api({method, rawBody: JSON.stringify(body), url: url || '/api/website-deposits', headers: {}}, res); return res; }
async function adminApi(url, body) { const res = response(); await adminRouter({ method: body ? 'POST' : 'GET', url, rawBody: body ? JSON.stringify(body) : '', headers: { authorization: 'Bearer ' + adminToken } }, res); return res; }
async function hook(reference, amount, signatureGood = true) {
  const raw = JSON.stringify({event:'charge.success', data: {reference, amount, gateway_reference:'GATEWAY-' + reference}});
  const sig = crypto.createHmac('sha512', process.env.VALMONTPAY_WEBHOOK_SECRET).update(raw).digest('hex');
  const res = response(); await webhook({ method:'POST', rawBody:raw, url:'/api/valmontpay/webhook', headers:{'x-valmontpay-signature': signatureGood ? sig : 'bad'} }, res); return res;
}
(async () => {
  const ref = 'WD-' + 'a'.repeat(32);
  const body = { reference:ref, package:'Popular', name:'Kofi', phone:'0241234567', business:'Example', colours:'navy', networks:['MTN'], amount:1, consent:true };
  let r = await api('POST', body); assert.equal(r.statusCode, 201); assert.equal(r.body.request.amount, 2000); assert.equal(calls, 1);
  r = await api('POST', body); assert.equal(r.statusCode, 200); assert.equal(calls, 1);
  r = await hook(ref, 2000, false); assert.equal(r.statusCode, 401); assert.equal((await deposits.find(ref)).status, 'awaiting_payment');
  r = await hook(ref, 2000); assert.equal(r.body.outcome, 'paid'); assert.equal((await deposits.find(ref)).status, 'paid');
  r = await hook(ref, 2000); assert.equal(r.body.duplicate, true);
  const ref2 = 'WD-' + 'b'.repeat(32); await api('POST', {...body, reference:ref2});
  r = await hook(ref2, 1); assert.equal(r.body.outcome, 'payment_review'); assert.equal((await deposits.find(ref2)).status, 'payment_review');
  r = await api('GET', null, '/api/website-deposits?reference=' + ref2); assert.equal(r.body.request.status, 'payment_review'); assert.equal(r.body.request.phone, undefined);
  r = await api('POST', {...body, reference:'WD-' + 'c'.repeat(32), package:'Invalid'}); assert.equal(r.statusCode, 400);
  r = await api('POST', {...body, reference:'WD-' + 'd'.repeat(32), package:'Starter', amount:1}); assert.equal(r.body.request.amount, 1400);
  r = await api('POST', {...body, reference:'WD-' + 'e'.repeat(32), package:'Auto-Sell', amount:1}); assert.equal(r.body.request.amount, 2600);
  // New suffixed references are accepted end to end (40% of Starter = 1400).
  r = await api('POST', {...body, reference:'WD-261208-4821-a3f9', package:'Starter', amount:1}); assert.equal(r.statusCode, 201); assert.equal(r.body.request.amount, 1400);
  r = await api('GET', null, '/api/website-deposits?reference=WD-261208-4821-a3f9'); assert.equal(r.statusCode, 200); assert.equal(r.body.request.amount, 1400);

  /* ---- back-compatibility is for LOOKUP, never for MINTING ----
     PR #30 issued bare WD-YYMMDD-NNNN references for one day and those rows
     must keep resolving. But the create path has to refuse that shape, or
     anyone can POST a weak reference and mint a row whose checkout_url is then
     enumerable at 9,000 candidates a day — reopening through the front door
     exactly what the hex suffix closed. */
  const callsBeforeWeak = calls;
  r = await api('POST', { ...body, reference: 'WD-261208-4999', package: 'Starter' });
  assert.equal(r.statusCode, 400, 'a bare 4-digit reference cannot mint a new request');
  assert.match(r.body.error, /out of date/, 'and the customer is told to reload rather than left staring at a dead form');
  assert.equal(await deposits.find('WD-261208-4999'), null, 'the weak reference is never written to the table');
  assert.equal(calls, callsBeforeWeak, 'and never reaches the gateway');
  r = await api('GET', null, '/api/website-deposits?reference=WD-261208-4999');
  assert.equal(r.statusCode, 404, 'a bare reference is still a valid LOOKUP shape (404 = no such row, not 400 = rejected)');
  r = await api('POST', { ...body, reference: 'WD-261208-4999-ZZZZ', package: 'Starter' });
  assert.equal(r.statusCode, 400, 'a non-hex suffix is not a strong reference either');

  /* ---- consent has to be on record with the request, not only ticked in a browser ----
     api/autoreload.js already refuses an opt-in without body.consent === true; the
     deposit endpoint is the same kind of agreement (40-40-20) and was trusting the
     form alone. The browser is not the only client that can reach this route. */
  const callsBefore = calls;
  const noConsent = { ...body, reference: 'WD-' + 'f'.repeat(32) }; delete noConsent.consent;
  r = await api('POST', noConsent);
  assert.equal(r.statusCode, 400, 'a request with no consent field is refused');
  assert.match(r.body.error, /40-40-20/, 'and the refusal names the plan the customer must agree to');
  assert.match(r.body.error, /reload this page/, 'and it tells a stale cached client how to fix itself — its box was already ticked');
  assert.equal(await deposits.find('WD-' + 'f'.repeat(32)), null, 'a refused request is never written to the table');
  r = await api('POST', { ...body, reference: 'WD-' + 'f'.repeat(32), consent: false });
  assert.equal(r.statusCode, 400, 'consent:false is refused too — only true is consent');
  r = await api('POST', { ...body, reference: 'WD-' + 'f'.repeat(32), consent: 'yes' });
  assert.equal(r.statusCode, 400, 'a truthy string is not consent either');
  assert.equal(calls, callsBefore, 'no refused request ever reached the gateway');

  /* ---- a payment link is only handed back while payment is still outstanding ----
     Regression: the POST idempotency branch returned checkout_url for ANY existing
     row, so it leaked the live link for a paid or checkout_unknown request that the
     GET deliberately hid. Both routes now share one rule. */
  r = await api('POST', body);
  assert.equal(r.statusCode, 200, 're-posting a known reference stays idempotent');
  assert.equal(r.body.checkout_url, null, 'this reference is paid — POST must not return a checkout_url');
  r = await api('GET', null, '/api/website-deposits?reference=' + ref);
  assert.equal(r.body.checkout_url, null, 'GET agrees: a paid request has nothing to resume');
  r = await api('POST', { ...body, reference: 'WD-261208-4821-a3f9', package: 'Starter' });
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.checkout_url, 'a request still awaiting payment DOES get its link back so the customer can resume');
  assert.equal(r.body.checkout_url, 'https://example.com/pay/WD-261208-4821-a3f9');

  /* ---- Admin → Website Requests: card feed + operator reconciliation ----
     The admin endpoints may only ever repeat the webhook's rule (exact amount
     match + a recorded gateway reference + an idempotent claim), and the build
     workflow may never touch a payment field. */
  const confirmUrl = '/api/admin/website-requests/confirm-payment';
  const buildUrl = '/api/admin/website-requests/build-status';
  const ref3 = 'WD-' + 'f'.repeat(32);
  r = await api('POST', {...body, reference:ref3, package:'Popular'}); assert.equal(r.statusCode, 201);
  r = await adminApi('/api/admin/website-requests'); assert.equal(r.statusCode, 200); assert.ok(r.body.requests.length >= 5);
  assert.ok(r.body.requests.some((row) => row.reference === ref3 && row.status === 'awaiting_payment'));
  // no token → rejected before anything is read
  const anon = response(); await adminRouter({ method:'POST', url:buildUrl, rawBody: JSON.stringify({reference:ref3, build_status:'started'}), headers:{} }, anon); assert.equal(anon.statusCode, 401);
  // no attestation → refused, row untouched
  r = await adminApi(confirmUrl, { reference:ref3, gateway_reference:'VP-TEST-9', received_amount:2000 }); assert.equal(r.statusCode, 400);
  assert.equal((await deposits.find(ref3)).status, 'awaiting_payment');
  // amount mismatch → refused, still not paid
  r = await adminApi(confirmUrl, { reference:ref3, gateway_reference:'VP-TEST-9', received_amount:1000, verified_in_valmontpay:true }); assert.equal(r.statusCode, 409);
  assert.equal((await deposits.find(ref3)).provider_reference, null); assert.equal((await deposits.find(ref3)).status, 'awaiting_payment');
  // exact amount + gateway reference → paid, with the reference stored for audit
  r = await adminApi(confirmUrl, { reference:ref3, gateway_reference:'VP-TEST-9', received_amount:2000, verified_in_valmontpay:true }); assert.equal(r.statusCode, 200);
  let row = await deposits.find(ref3); assert.equal(row.status, 'paid'); assert.equal(row.provider_reference, 'VP-TEST-9'); assert.equal(Number(row.received_amount), 2000); assert.ok(row.paid_at);
  // idempotent — a second confirmation cannot rewrite the first
  r = await adminApi(confirmUrl, { reference:ref3, gateway_reference:'VP-TEST-10', received_amount:2000, verified_in_valmontpay:true }); assert.equal(r.statusCode, 409);
  assert.equal((await deposits.find(ref3)).provider_reference, 'VP-TEST-9');
  // build workflow: an unconfirmed payment cannot be started…
  r = await adminApi(buildUrl, { reference:ref2, build_status:'started' }); assert.equal(r.statusCode, 409);
  assert.equal((await deposits.find(ref2)).build_status || 'not_started', 'not_started');
  // …a confirmed one advances, and only its workflow fields move
  r = await adminApi(buildUrl, { reference:ref3, build_status:'started' }); assert.equal(r.statusCode, 200); assert.equal(r.body.build_status, 'started');
  row = await deposits.find(ref3); assert.equal(row.build_status, 'started'); assert.ok(row.build_status_at); assert.equal(row.build_status_by, 'tester');
  r = await adminApi(buildUrl, { reference:ref3, build_status:'completed' }); assert.equal(r.statusCode, 200);
  row = await deposits.find(ref3); assert.equal(row.build_status, 'completed'); assert.equal(row.status, 'paid'); assert.equal(Number(row.received_amount), 2000);
  // unknown states are rejected, and a bogus reference never reaches the db
  r = await adminApi(buildUrl, { reference:ref3, build_status:'shipped' }); assert.equal(r.statusCode, 400);
  r = await adminApi(buildUrl, { reference:'WD-nope', build_status:'started' }); assert.equal(r.statusCode, 400);
  console.log('Website deposit checks passed (incl. admin card feed + reconciliation guards)');
})().catch((e) => { console.error(e); process.exit(1); });
