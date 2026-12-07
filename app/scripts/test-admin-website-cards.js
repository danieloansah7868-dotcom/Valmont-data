'use strict';
/* Admin → Website Requests card renderer.

   The card is presentation, but two things about it are safety-critical and
   worth a test:
     1. a request is only ever shown as PAID when the row carries a signed
        gateway reference AND an exactly matching received amount — never from
        a friendly-looking status string alone;
     2. everything typed by a customer (business, colours, features, notes) is
        escaped, and a colour we cannot recognise is shown as an unrecognised
        swatch rather than an invented hex.

   Runs assets/js/admin.js in a stubbed DOM exactly like test-home-carousel.js
   does for the storefront carousel — no browser, no dependencies. */
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const path = require('path');
const ROOT = path.join(__dirname, '..');
const sourcePath = path.join(ROOT, 'assets/js/admin.js');
const original = fs.readFileSync(sourcePath, 'utf8');

/* Expose the render internals without changing the shipped file. */
const HOOK = 'globalThis.__cards = { requestCard, paymentState, parseColours, parseItems, whenText, intlPhone, prettyPhone, money, BUILD_STEPS };';
const source = original.replace(/\}\)\(\);\s*$/, HOOK + '\n})();\n');
assert.notEqual(source, original, 'could not attach the test hook to admin.js — check the IIFE footer');

const context = {
  document: {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, remove() {}, select() {} }),
    body: { appendChild() {} },
  },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: {},
  window: { confirm: () => true },
  fetch: async () => { throw new Error('the card renderer must not call the network'); },
  setTimeout, clearTimeout, console,
};
context.window.document = context.document;
vm.runInNewContext(source, context);
const { requestCard, paymentState, parseColours, parseItems, whenText, intlPhone, money } = context.__cards;
assert.ok(requestCard, 'admin.js did not expose requestCard');

const base = {
  reference: 'WD-40fcec26d5815c098b3a4bfe30ae24d8',
  package: 'Auto-Sell', amount: 3250,
  customer_name: 'Zackariah Mensah', phone: '0241234567',
  business: 'ZACK DATAPLUG', domain: 'zackdataplug.com',
  colours: 'Navy, White, Blue', networks: ['MTN', 'Telecel'],
  features: 'Customer account, Reseller account, Order tracking',
  notes: 'Launching before Christmas.',
  status: 'awaiting_payment', checkout_url: 'https://valmontpay.app/checkout/x',
  provider_reference: null, received_amount: null,
  created_at: '2026-12-07T19:16:00.000Z', paid_at: null,
};
const paid = { ...base, status: 'paid', provider_reference: 'VP-261207-8F3A12', received_amount: 3250, paid_at: '2026-12-07T19:22:00.000Z', build_status: 'started', build_status_at: '2026-12-07T20:02:00.000Z', build_status_by: 'administrator' };
const mismatch = { ...base, status: 'payment_review', provider_reference: 'VP-261205-44C0D9', received_amount: 1000 };

/* ---- payment truth ---- */
assert.equal(paymentState(paid).paid, true);
assert.equal(paymentState(paid).tone, 'paid');
assert.equal(paymentState(base).paid, false, 'awaiting payment must never read as paid');
assert.equal(paymentState(base).tone, 'unpaid');
assert.equal(paymentState(mismatch).paid, false);
assert.equal(paymentState(mismatch).tone, 'review');
// A "paid" status without the signed gateway reference is not paid.
assert.equal(paymentState({ ...base, status: 'paid' }).paid, false);
// …and neither is a gateway reference with the wrong amount.
assert.equal(paymentState({ ...base, status: 'paid', provider_reference: 'VP-X', received_amount: 3000 }).paid, false);

/* ---- card: header, money, date, reference, contact ---- */
let card = requestCard(paid);
assert(card.includes('ZACK DATAPLUG') && card.includes('Auto-Sell'), 'header must show business — package');
assert(card.includes('wr-badge paid') && card.includes('PAID — CONFIRMED'));
assert(card.includes('Only signed, amount-matched payments are marked paid.'), 'helper text must be on the card');
assert(card.includes(money(3250)) && money(3250) === 'GH₵ 3,250.00', 'amount must be thousands-separated cedis: ' + money(3250));
assert(card.includes('07 Dec 2026, 7:16pm'), 'date must render as 07 Dec 2026, 7:16pm (Accra time): ' + whenText(paid.created_at));
assert(card.includes('<code>WD-40fcec26d5815c098b3a4bfe30ae24d8</code>'), 'reference must be monospace');
assert(card.includes('data-wr-copy="WD-40fcec26d5815c098b3a4bfe30ae24d8"'), 'reference must be copyable');
assert(card.includes('href="tel:+233241234567"'), 'phone must be clickable to call');
assert(card.includes('https://wa.me/233241234567'), 'phone must be clickable to WhatsApp');
assert.equal(intlPhone('0241234567'), '233241234567');
assert.equal(intlPhone('233241234567'), '233241234567');
assert(card.includes('Zackariah Mensah'), 'contact name must show');

/* ---- details boxes ---- */
assert(card.includes('wr-swatch') && (card.match(/wr-dot/g) || []).length >= 3, 'colours must render as dots');
assert(card.includes('#16294d') && card.includes('#ffffff'), 'known colour names map to their hex');
assert(card.includes('zackdataplug.com'), 'domain must show');
assert(card.includes('wr-pill mtn') && card.includes('wr-pill telecel'), 'networks must render as pills');
assert(card.includes('<ul class="wr-checks">') && card.includes('<li>Order tracking</li>'), 'features must render as a checklist');
assert(card.includes('Launching before Christmas.'), 'notes must show');
assert.deepEqual(parseItems('Customer account, Reseller account, Order tracking').length, 3);
assert.deepEqual(parseItems('Customer accounts. Order tracking. Airtime page.'), ['Customer accounts', 'Order tracking', 'Airtime page']);
assert.deepEqual(parseColours('Rose gold and black').map((c) => c.hex), ['#b76e79', '#14161a'], 'compound colour names win over their parts');
assert.deepEqual(parseColours('#0B1F3A'), [{ label: '#0B1F3A', hex: '#0b1f3a' }], 'a typed hex code is used as-is');
assert.equal(parseColours('unobtainium')[0].hex, null, 'an unknown colour must not be given an invented hex');

/* ---- empty / missing values ---- */
const bare = { ...base, domain: '', colours: '', features: '', notes: '', networks: [] };
card = requestCard(bare);
assert(card.includes('No notes provided'), 'empty notes must say "No notes provided"');
assert(card.includes('No domain provided'), 'missing domain must be explicit');
assert(card.includes('No colours given') && card.includes('No features listed') && card.includes('No networks selected'));
assert(requestCard({ ...bare, colours: 'weird' }).includes('wr-dot unknown'), 'unrecognised colour renders as a hatched dot');

/* ---- payment badge states ---- */
card = requestCard(base);
assert(card.includes('wr-badge unpaid') && card.includes('PAYMENT NOT CONFIRMED — DO NOT START WORK'));
assert(card.includes('is-unpaid'), 'the card itself carries the warning state');
card = requestCard(mismatch);
assert(card.includes('wr-badge review') && card.includes('AMOUNT MISMATCH'));
assert(card.includes('GH₵ 1,000.00') && card.includes('expected GH₵ 3,250.00'), 'a mismatch must show both amounts');

/* ---- actions ---- */
card = requestCard(paid);
assert(card.includes('✓ Payment confirmed') && card.includes('data-wr-confirm') === false, 'a confirmed payment offers no re-confirm button');
assert(card.includes('Message Customer'), 'message button is always available');
assert(card.includes('data-wr-next="completed"') && card.includes('Mark as Completed'), 'a started build offers completion');
card = requestCard({ ...paid, build_status: 'completed' });
assert(card.includes('✓ Build completed') && !card.includes('data-wr-next="'), 'a completed build has no next step');
card = requestCard(base);
assert(card.includes('data-wr-confirm="WD-40fcec26d5815c098b3a4bfe30ae24d8"'), 'an unconfirmed request offers Confirm Payment');
assert(/data-wr-build="[^"]*" data-wr-next="started" disabled/.test(card), 'work cannot be started before payment is confirmed');
assert(card.includes('work cannot be marked as started'), 'and the card says why');

/* ---- escaping ---- */
card = requestCard({ ...base, business: '<img src=x onerror=alert(1)>', customer_name: '"><script>', notes: '</p><script>steal()</script>', colours: '<b>red</b>', features: '<i>fast</i>', domain: '"><svg onload=1>' });
assert(!card.includes('<script>') && !card.includes('<img src=x') && !card.includes('<svg onload'), 'customer text must never inject markup');
assert(card.includes('&lt;img src=x onerror=alert(1)&gt;'));

/* ---- an unpaid row already at "started" must not offer an enabled Complete ----
   Requirement #2: when payment is not confirmed, BOTH build buttons are dead. */
card = requestCard({ ...base, status: 'checkout_unknown', provider_reference: null, received_amount: null, build_status: 'started' });
assert(/data-wr-next="completed"[^>]*disabled|disabled[^>]*data-wr-next="completed"/.test(card) || !/data-wr-next="completed"(?![^>]*disabled)/.test(card),
  'Mark as Completed must be disabled while payment is unconfirmed');
assert(card.includes('work cannot be marked as completed'), 'and the hint names the blocked step');

/* ---- the shipped demo rows must render exactly the states the brief demands ----
   This is the regression the user hit: ZACK DATAPLUG (GH₵3,250) was seeded as
   paid and showed green, but the real Valmont-Pay screenshot had it as
   checkout_unknown — gateway not confirmed, received not confirmed. These
   assertions feed the ACTUAL demo rows through paymentState so the mock can
   never silently mark a real-looking request as paid again. */
const { DEMO_WEBSITE_REQUESTS } = require('../lib/demo-data');
const byBusiness = (name) => DEMO_WEBSITE_REQUESTS.find((r) => r.business === name);
assert(Array.isArray(DEMO_WEBSITE_REQUESTS) && DEMO_WEBSITE_REQUESTS.length === 4, 'demo seeds four website requests');

const zack = byBusiness('ZACK DATAPLUG');
assert(zack, 'ZACK DATAPLUG demo row exists');
assert.equal(zack.status, 'checkout_unknown', 'ZACK is checkout_unknown, matching the real screenshot');
assert.equal(zack.provider_reference, null, 'ZACK has no signed gateway reference');
assert.equal(zack.received_amount, null, 'ZACK has no confirmed received amount');
assert.equal(paymentState(zack).paid, false, 'ZACK must NOT read as paid');
assert.equal(paymentState(zack).tone, 'unpaid', 'ZACK shows the red DO-NOT-START badge');
card = requestCard(zack);
assert(card.includes('PAYMENT NOT CONFIRMED — DO NOT START WORK') && card.includes('wr-badge unpaid'),
  'ZACK card renders red "PAYMENT NOT CONFIRMED — DO NOT START WORK"');
assert(!card.includes('PAID — CONFIRMED'), 'ZACK card must never show the green badge');
assert(/data-wr-next="started"(?![^>]*disabled)/.test(card) === false, 'ZACK: Mark as Started is disabled');

const akosua = byBusiness('AKOSUA BEAUTY HUB');
assert.equal(paymentState(akosua).tone, 'unpaid', 'AKOSUA stays awaiting payment (red)');
assert.equal(akosua.status, 'awaiting_payment');

const mensah = byBusiness('MENSAH DATA EXPRESS');
assert.equal(paymentState(mensah).tone, 'review', 'MENSAH stays amount mismatch (orange)');
assert.equal(paymentState(mensah).paid, false);

const paidRows = DEMO_WEBSITE_REQUESTS.filter((r) => paymentState(r).paid);
assert.equal(paidRows.length, 1, 'exactly one demo row is paid');
assert.notEqual(paidRows[0].business, 'ZACK DATAPLUG', 'the paid example is NOT ZACK');
assert(/SAMPLE|DEMO/i.test(paidRows[0].business), 'the paid row is clearly labelled a sample: ' + paidRows[0].business);
assert.equal(paidRows[0].status, 'paid');
assert.ok(paidRows[0].provider_reference, 'the sample paid row carries a gateway reference');
assert.equal(pesewasLocal(paidRows[0].received_amount), pesewasLocal(paidRows[0].amount), 'sample received matches amount to the pesewa');
function pesewasLocal(n) { return Math.round(Number(n) * 100); }

console.log('Admin website-request card checks passed');
