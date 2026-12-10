#!/usr/bin/env node
/* ============================================================================
   Public-endpoint hardening: phone masking + rate limiting.

   Covers the two modules added to protect endpoints whose only credential is
   a bearer reference:

     lib/phones.js      mask()   — the public tracking response must not echo a
                                   full number back to whoever holds a reference
     lib/rate-limit.js           — LOOKUP is generous (status.js polls every 4s
                                   and mobile CGNAT shares one IP across many
                                   customers); WRITE is strict, because
                                   POST /api/website-deposits is an
                                   unauthenticated insert that also calls the
                                   live gateway.
   ============================================================================ */

'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const phones = require('../lib/phones');
const rl = require('../lib/rate-limit');

/* ---------------- phone masking ---------------- */

assert.equal(phones.mask('0241234567'), '024****567', 'a Ghana number keeps its prefix and last three');
assert.equal(phones.mask('0241234567').length, 10, 'masking preserves the length, so the shape still reads as a number');
assert.ok(!phones.mask('0241234567').includes('1234'), 'the masked form never contains the hidden middle digits');
assert.equal(phones.mask('0551234567'), '055****567');
assert.equal(phones.mask('020 765 4321'), '020****321', 'spaces are normalised before masking');
assert.equal(phones.mask('233241234567'), '233******567', 'an international form masks by the same rule');
assert.equal(phones.mask('123456'), '******', 'anything too short to mask meaningfully is masked in full');
assert.equal(phones.mask(''), '', 'empty stays empty');
assert.equal(phones.mask(null), '', 'null never throws');
assert.equal(phones.mask(undefined), '', 'undefined never throws');
// The mask must not be reversible by trimming: more than half is hidden.
const masked = phones.mask('0241234567');
assert.equal(masked.replace(/[^*]/g, '').length, 4, 'four of ten digits are hidden');

/* ---------------- limiter: off locally, on in a deployment ---------------- */

const savedEnv = { ...process.env };
const restoreEnv = () => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
};

delete process.env.VERCEL; delete process.env.VERCEL_ENV; delete process.env.VERCEL_URL;
delete process.env.RATE_LIMIT_ENFORCE;
assert.equal(rl.enabled(), false, 'the limiter is off locally so the dev server and suites are never throttled');

const req = (ip) => ({ headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: '127.0.0.1' } });

rl.reset();
for (let i = 0; i < 500; i++) {
  assert.equal(rl.rateLimit(req('1.2.3.4'), 'probe', 3).ok, true, 'while disabled every request passes, however many');
}

/* ---------------- limiter: on ---------------- */

process.env.RATE_LIMIT_ENFORCE = '1';
assert.equal(rl.enabled(), true, 'RATE_LIMIT_ENFORCE=1 turns it on anywhere');

rl.reset();
const limit = 5;
for (let i = 1; i <= limit; i++) {
  const r = rl.rateLimit(req('41.1.1.1'), 'lookup', limit);
  assert.equal(r.ok, true, `request ${i} of ${limit} is allowed`);
  assert.equal(r.remaining, limit - i, 'remaining counts down');
}
const denied = rl.rateLimit(req('41.1.1.1'), 'lookup', limit);
assert.equal(denied.ok, false, 'the request after the limit is denied');
assert.equal(denied.remaining, 0);
assert.ok(denied.retryAfter >= 1, 'a denial carries a Retry-After the client can honour');
assert.equal(rl.rateLimit(req('41.1.1.1'), 'lookup', limit).ok, false, 'and stays denied inside the window');

/* a different client is not punished for someone else's traffic — this is the
   CGNAT case, so it matters that the key is per IP */
assert.equal(rl.rateLimit(req('41.2.2.2'), 'lookup', limit).ok, true, 'another IP keeps its own budget');

/* a different scope on the same IP is independent: polling the status page must
   not eat the budget for submitting a website request */
assert.equal(rl.rateLimit(req('41.1.1.1'), 'write', limit).ok, true, 'another scope keeps its own budget');

/* the window slides: after WINDOW_MS the same client is allowed again */
const realNow = Date.now;
try {
  let fake = realNow();
  Date.now = () => fake;
  rl.reset();
  for (let i = 0; i < limit; i++) rl.rateLimit(req('41.9.9.9'), 'lookup', limit);
  assert.equal(rl.rateLimit(req('41.9.9.9'), 'lookup', limit).ok, false, 'denied at the end of the window');
  fake += rl.WINDOW_MS + 1;
  assert.equal(rl.rateLimit(req('41.9.9.9'), 'lookup', limit).ok, true, 'allowed again once the window has passed');
} finally {
  Date.now = realNow;
}

/* ---------------- client identity ---------------- */

assert.equal(rl.clientKey({ headers: { 'x-forwarded-for': '41.1.1.1, 10.0.0.1' } }), '41.1.1.1', 'the first hop of x-forwarded-for is the client');
assert.equal(rl.clientKey({ headers: { 'x-forwarded-for': '  41.1.1.1  ' } }), '41.1.1.1', 'whitespace is trimmed');
assert.equal(rl.clientKey({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1', 'falls back to the socket');
assert.equal(rl.clientKey({ headers: {} }), 'unknown', 'and to a stable string rather than throwing');

/* ---------------- limits are configured the way the design needs ---------------- */

delete process.env.RATE_LIMIT_LOOKUP; delete process.env.RATE_LIMIT_WRITE;
const lookup = rl.LOOKUP_LIMIT(), write = rl.WRITE_LIMIT();
assert.ok(write < lookup, `the write path (${write}/min) must be stricter than the lookup path (${lookup}/min)`);
// status.js re-polls every 4s while an order is in flight = 15 requests/minute
// per watching customer, and CGNAT can put dozens behind one IP.
assert.ok(lookup >= 15 * 8, `the lookup limit (${lookup}) must tolerate at least 8 concurrent pollers on one CGNAT IP`);
assert.ok(write >= 3, `the write limit (${write}) must still allow a real customer to retry a failed submit`);
process.env.RATE_LIMIT_LOOKUP = '17'; process.env.RATE_LIMIT_WRITE = '2';
assert.equal(rl.LOOKUP_LIMIT(), 17, 'the lookup limit is tunable by env');
assert.equal(rl.WRITE_LIMIT(), 2, 'and so is the write limit');
process.env.RATE_LIMIT_LOOKUP = 'not-a-number';
assert.equal(rl.LOOKUP_LIMIT(), 240, 'a garbage override falls back to the default instead of disabling the limit');

/* RATE_LIMIT_ENFORCE=0 must win even in a deployment, so an incident can be
   mitigated without a redeploy */
process.env.VERCEL = '1'; process.env.RATE_LIMIT_ENFORCE = '0';
assert.equal(rl.enabled(), false, 'RATE_LIMIT_ENFORCE=0 disables it even on Vercel');
process.env.RATE_LIMIT_ENFORCE = '1';
assert.equal(rl.enabled(), true);
delete process.env.RATE_LIMIT_ENFORCE;
assert.equal(rl.enabled(), true, 'a Vercel deployment enforces by default');

/* ---------------- 429 shape ---------------- */

const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = JSON.parse(b); } };
rl.deny(res, 42);
assert.equal(res.statusCode, 429, 'a denial is a 429');
assert.equal(res.headers['retry-after'], '42', 'with the Retry-After header set');
assert.equal(res.body.code, 'RATE_LIMITED', 'and a machine-readable code');
assert.match(res.body.error, /wait/i, 'and a message a customer can act on');

/* ---------------- the endpoints must actually call it ----------------
   A limiter nobody invokes protects nothing. Assert the wiring is present, so
   removing a call fails the build rather than silently reopening the endpoint. */
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const ordersSrc = read('api/orders.js');
const depositsSrc = read('lib/website-deposits.js');
assert.match(ordersSrc, /rateLimit\(req, "order-lookup", LOOKUP_LIMIT\(\)\)/, 'GET /api/orders is rate limited');
assert.match(ordersSrc, /if \(!rl\.ok\) return deny\(res, rl\.retryAfter\)/, 'and it honours the denial');
assert.match(depositsSrc, /rateLimit\(req, 'website-lookup', LOOKUP_LIMIT\(\)\)/, 'GET /api/website-deposits is rate limited');
assert.match(depositsSrc, /rateLimit\(req, 'website-request', WRITE_LIMIT\(\)\)/, 'POST /api/website-deposits uses the STRICT write limit');
assert.match(depositsSrc, /body\.consent !== true/, 'POST /api/website-deposits enforces consent server-side');
assert.equal((depositsSrc.match(/resumableCheckout\(/g) || []).length, 5,
  'every checkout_url the endpoint returns goes through the one gate (definition + 4 call sites)');
assert.ok(!/checkout_url: (row|existing|duplicate|current)\.checkout_url/.test(depositsSrc),
  'no return path hands back checkout_url ungated');
assert.match(ordersSrc, /phones\.mask\(order\.phone\)/, 'the public order response masks the phone number');
assert.match(read('assets/js/website-request.js'), /payload\.consent = Boolean\(data\.get\('consent'\)\)/,
  'the browser sends consent, so the server-side check does not lock out the real form');

restoreEnv();
rl.reset();

console.log('Public-endpoint hardening checks passed');
console.log(`  mask('0241234567') : ${phones.mask('0241234567')}`);
console.log(`  limits per minute  : lookup ${lookup} · write ${write}`);
