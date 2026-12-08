/* Website-building deposits: separate from data orders and supplier delivery. */
const { db } = require('./supabase');
const { json, readRawBody } = require('./http');
const valmontpay = require('./valmontpay');
const { siteOrigin, isDeployment } = require('./runtime');
const phones = require('./phones');
const { WEBSITE_REF, WEBSITE_REF_STRONG, normalizeReference } = require('./ids');
const { rateLimit, deny, LOOKUP_LIMIT, WRITE_LIMIT } = require('./rate-limit');

/* 40-40-20 plan: 40% kickoff with the checkout, 40% at first-draft approval,
   20% on delivery. `PACKAGES` holds what is due NOW — the checkout amount. */
const FULL = Object.freeze({ Starter: 3500, Popular: 5000, 'Auto-Sell': 6500 });
const PLAN = Object.freeze({ now: 0.4, mid: 0.4, final: 0.2 });
const PACKAGES = Object.freeze(Object.fromEntries(Object.entries(FULL).map(([k, v]) => [k, Math.round(v * PLAN.now)])));
/* The reference is the only credential on GET /api/website-deposits, which also
   returns a live checkout_url while a request is awaiting payment — so it has
   to be unguessable. Patterns and generators live in lib/ids.js. */
const REF = WEBSITE_REF;
const NETWORKS = ['MTN', 'Telecel', 'AirtelTigo'];
const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
async function find(reference) {
  return (await db.select({ from: 'website_requests', where: { reference: `eq.${reference}` }, limit: 1 }))[0] || null;
}
function publicStatus(row) {
  return { reference: row.reference, package: row.package, amount: Number(row.amount), status: row.status };
}
/* Only a request that is still awaiting payment needs its link back. A paid,
   review or checkout_unknown row must never hand one out — and GET and POST
   have to agree, or the idempotent POST branch becomes a way to pull a link
   the GET deliberately hides. */
function resumableCheckout(row) {
  return row && row.status === 'awaiting_payment' ? row.checkout_url || null : null;
}
async function api(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    const lookup = rateLimit(req, 'website-lookup', LOOKUP_LIMIT());
    if (!lookup.ok) return deny(res, lookup.retryAfter);
    const reference = normalizeReference(new URL(req.url, 'http://local').searchParams.get('reference'));
    if (!REF.test(reference)) return json(res, 400, { error: 'Invalid reference' });
    const row = await find(reference);
    if (!row) return json(res, 404, { error: 'Request not found' });
    return json(res, 200, { request: publicStatus(row), checkout_url: resumableCheckout(row) });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  /* Strict on purpose. This is an unauthenticated WRITE: on a reference it has
     not seen before it inserts a website_requests row and calls the live
     gateway. Without a cap anyone can flood the Admin queue with junk leads
     and burn Valmont-Pay's checkout API. A real customer submits one form
     once, so the ceiling costs legitimate traffic nothing. */
  const write = rateLimit(req, 'website-request', WRITE_LIMIT());
  if (!write.ok) return deny(res, write.retryAfter);
  const body = await readRawBody(req).then((raw) => { try { return JSON.parse(raw); } catch { return null; } });
  if (!body) return json(res, 400, { error: 'Invalid request reference' });
  // References get read aloud and retyped: accept either case, store lowercase.
  const reference = normalizeReference(body.reference);
  if (!REF.test(reference)) return json(res, 400, { error: 'Invalid request reference' });
  // The reference is an idempotency key. Never create another checkout for it.
  const existing = await find(reference);
  if (existing) return json(res, 200, { request: publicStatus(existing), checkout_url: resumableCheckout(existing) });
  /* MINTING a new request needs a reference that is actually unguessable. The
     bare WD-YYMMDD-NNNN form still resolves above, for the rows PR #30 issued
     in it — but accepting it here would let anyone POST a weak reference and
     create a row whose checkout_url is then enumerable at 9,000 candidates a
     day, reopening through the front door what the hex suffix closed.
     Back-compatibility is for looking up, never for minting. */
  if (!WEBSITE_REF_STRONG.test(reference)) {
    return json(res, 400, { error: 'Please reload the page and submit again — your reference is out of date.' });
  }
  if (!Object.hasOwn(PACKAGES, body.package)) return json(res, 400, { error: 'Select a valid package' });
  /* The browser will not submit without this ticked, but the browser is not the
     only client. api/autoreload.js enforces its own consent server-side for the
     same reason: agreement to the 40-40-20 plan has to be on record with the
     request, not inferred from which form was used. */
  if (body.consent !== true) {
    return json(res, 400, { error: 'Please confirm the 40-40-20 deposit and balance terms before continuing. If the box is already ticked, reload this page once — your browser is using a saved copy of the form that does not send your confirmation.' });
  }
  const name = text(body.name, 100), business = text(body.business, 100), colours = text(body.colours, 120);
  const phone = phones.validate(body.phone);
  const networks = Array.isArray(body.networks) ? [...new Set(body.networks)] : [];
  if (!name || !business || !colours || !phone.valid || !networks.length || networks.some((n) => !NETWORKS.includes(n))) {
    return json(res, 400, { error: 'Please check your name, Ghana phone number, brand colours and network selection.' });
  }
  try { valmontpay.assertLiveReady(); } catch { return json(res, 503, { error: 'Deposit checkout is not configured yet. Please contact us before paying.' }); }
  if (!valmontpay.configured()) return json(res, 503, { error: 'Deposit checkout is not configured yet. Please contact us before paying.' });
  const origin = isDeployment() ? siteOrigin() : (req.headers['x-forwarded-host'] ? `https://${req.headers['x-forwarded-host']}` : siteOrigin());
  const row = { reference, package: body.package, amount: PACKAGES[body.package], customer_name: name, phone: phone.normalized, business, colours, networks,
    domain: text(body.domain, 160), features: text(body.features, 1200), notes: text(body.notes, 800), status: 'initializing' };
  try { await db.insert('website_requests', row); }
  catch (e) {
    // A concurrent request with the same key may have won the insert.
    const duplicate = await find(reference);
    if (duplicate) return json(res, 200, { request: publicStatus(duplicate), checkout_url: resumableCheckout(duplicate) });
    throw e;
  }
  try {
    const checkout = await valmontpay.createCheckout({ reference: row.reference, amount: row.amount, phone: row.phone,
      description: `Website ${row.package} — 40% kickoff (40-40-20)`, returnUrl: `${origin}/website-payment.html?reference=${row.reference}` });
    if (!checkout.checkout_url || checkout.dev) throw new Error('No live checkout URL');
    const updated = await db.update('website_requests', { checkout_url: checkout.checkout_url, status: 'awaiting_payment' }, { reference: `eq.${row.reference}`, status: 'eq.initializing' });
    const current = updated[0] || await find(row.reference);
    return json(res, 201, { request: publicStatus(current), checkout_url: resumableCheckout(current) });
  } catch (err) {
    // Gateway may have created a checkout before the connection failed. Never
    // initialize again with this reference; an operator must reconcile it.
    await db.update('website_requests', { status: 'checkout_unknown' }, { reference: `eq.${row.reference}`, status: 'eq.initializing' });
    console.error('[website-deposits] checkout requires reconciliation:', err.message);
    return json(res, 503, { error: 'Checkout could not be confirmed. Do not pay again; contact us with your reference.', reference: row.reference });
  }
}
async function handleWebhook(reference, providerReference, amount) {
  const row = await find(reference);
  if (!row) return { unknown: true };
  const amountNumber = Number(amount);
  const correct = amount !== null && amount !== undefined && amount !== '' && Number.isFinite(amountNumber) && Math.round(amountNumber * 100) === Math.round(Number(row.amount) * 100) && Math.abs(amountNumber * 100 - Math.round(amountNumber * 100)) < 0.000001;
  const updates = { provider_reference: providerReference, received_amount: Number.isFinite(amountNumber) ? amountNumber : null,
    status: correct ? 'paid' : 'payment_review', paid_at: correct ? new Date().toISOString() : null };
  const claimed = await db.update('website_requests', updates, { id: `eq.${row.id}`, provider_reference: 'is.null' });
  return claimed.length ? { outcome: updates.status } : { duplicate: true };
}
module.exports = { api, find, handleWebhook, PACKAGES, FULL, PLAN, REF };
