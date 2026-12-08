/* ============================================================================
   Orders API (customer-authenticated)
     POST /api/orders  { bundle_id, phone }  → requires customer token (401),
                            checks float, creates order with customer_id,
                            creates Valmont-Pay checkout, returns
                            { reference, checkout_url }
     GET  /api/orders?reference=VD-...       → public order status (no login)
   ============================================================================ */

const { json, readRawBody, wrap } = require("../lib/http");
const { requireCustomer } = require("../lib/auth");
const valmontpay = require("../lib/valmontpay");
const phones = require("../lib/phones");
const orders = require("../lib/orders");
const { ORDER_REF, normalizeReference } = require("../lib/ids");
const { rateLimit, deny, LOOKUP_LIMIT } = require("../lib/rate-limit");
const { getSupplierRouter } = require("../lib/supplier");
const { siteOrigin } = require("../lib/runtime");

async function post(req, res) {
  let customer;
  try {
    customer = requireCustomer(req);
  } catch (e) {
    return json(res, 401, {
      error: "Please sign in or create an account to place an order",
      code: "AUTH_REQUIRED",
    });
  }

  const body = await readRawBody(req).then((b) => {
    try { return JSON.parse(b); } catch { return null; }
  });
  if (!body) return json(res, 400, { error: "Invalid JSON" });

  if (require("../lib/data-sales").paused()) return json(res, 503, {
    error: "All data bundles are currently out of stock. Please check back later.", code: "DATA_OUT_OF_STOCK"
  });
  const { bundle_id, phone, use_credit, store_slug } = body;

  // Phone validation — Ghana format + known prefix.
  const check = phones.validate(phone);
  if (!check.valid) return json(res, 400, { error: check.reason });
  const networkCheck = phones.checkAgainstNetwork(check.normalized, null);

  const bundle = await orders.findBundleById(Number(bundle_id));
  if (!bundle) return json(res, 404, { error: "Bundle not found or unavailable" });
  const network = await orders.findNetworkById(bundle.network_id);
  if (!network) return json(res, 503, { error: "This network is temporarily unavailable" });

  // Do this before creating an order/checkout. A deployed endpoint may never
  // fall through to local mock payment or supplier behavior.
  let siteUrl;
  try {
    valmontpay.assertLiveReady();
    getSupplierRouter().assertAvailable(network.code);
    siteUrl = siteOrigin();
  } catch (e) {
    console.error("[orders] safe checkout preflight failed", e.message);
    return json(res, e.status || 503, {
      error: "Orders are temporarily unavailable while payment or delivery configuration is completed.",
      code: e.code || "CHECKOUT_UNAVAILABLE",
    });
  }

  // FLOAT GUARD #1 — before we accept the order and take money.
  const float = await orders.currentFloat(bundle.network_id);
  if (float < Number(bundle.cost_price)) {
    return json(res, 422, { error: "This bundle is temporarily unavailable — restocking soon" });
  }

  // Referral credit: apply if requested and available
  let creditApplied = 0;
  if (use_credit) {
    const referrals = require("../lib/referrals");
    const balance = await referrals.getBalance(customer.id);
    if (balance > 0) {
      creditApplied = Math.min(balance, Number(bundle.sell_price));
    }
  }

  // Reseller: resolve store slug to reseller_id
  let resellerId = null;
  if (store_slug) {
    const { db } = require("../lib/supabase");
    const stores = await db.select({ from: "resellers", where: { slug: `eq.${store_slug}`, status: "eq.active" } });
    if (stores.length) resellerId = stores[0].id;
  }

  const order = await orders.createOrder(bundle, check.normalized, bundle.network_id, customer.id, {
    creditApplied,
    resellerId,
  });

  // Record the credit spend AFTER order is created (so we have order.id)
  if (creditApplied > 0) {
    const referrals = require("../lib/referrals");
    await referrals.spendCredit(customer.id, creditApplied, order.id);
  }

  let checkout;
  try {
    checkout = await valmontpay.createCheckout({
      reference: order.reference,
      amount: Number(order.amount),
      phone: order.phone,
      email: (customer && customer.email) ? customer.email : (order.phone ? `${order.phone.replace(/\D/g, "")}@valmontdata.com` : "customer@valmontdata.com"),
      description: `${(bundle.size_mb / 1024) || bundle.size_mb}${bundle.size_mb >= 1024 ? "GB" : "MB"} ${network.name} data`,
      returnUrl: `${siteUrl}/status.html?reference=${order.reference}`,
      webhookUrl: `${siteUrl}/api/valmontpay/webhook`,
    });
  } catch (e) {
    await orders.setStatus(order.id, "failed", { supplier_response: { checkout_error: e.message } });
    return json(res, 502, { error: "Payment is temporarily unavailable — try again in a minute" });
  }

  return json(res, 201, {
    reference: order.reference,
    checkout_url: checkout.checkout_url || null,
    dev: !!checkout.dev,
    credit_applied: creditApplied,
    amount_due: Number(order.amount),
    message: checkout.dev
      ? "DEV MODE — no Valmont-Pay configured. Simulate payment: node scripts/sim-webhook.js --ref " + order.reference
      : "Redirecting to Valmont-Pay…",
  });
}

async function get(req, res) {
  /* Generous on purpose: status.js re-polls every 4s while an order is in
     flight and mobile CGNAT puts many customers behind one public IP. Guessing
     is stopped by the keyspace in lib/ids.js, not by this — see lib/rate-limit.js. */
  const rl = rateLimit(req, "order-lookup", LOOKUP_LIMIT());
  if (!rl.ok) return deny(res, rl.retryAfter);
  const url = new URL(req.url, "http://local");
  /* The reference is the ONLY credential on this public endpoint, so it has to
     be unguessable — see lib/ids.js. Legacy VD-YYMMDD-NNNN refs stay valid. */
  const ref = normalizeReference(url.searchParams.get("reference"));
  if (!ORDER_REF.test(ref)) return json(res, 400, { error: "Invalid reference" });

  const order = await orders.findOrderByReference(ref);
  if (!order) return json(res, 404, { error: "Order not found" });

  const bundle = await orders.findBundleById(order.bundle_id);
  const network = await orders.findNetworkById(order.network_id);
  const err = order.supplier_response?.error
    || ((order.status === "refund_pending" || order.status === "refunded")
      ? (order.refund_note || order.supplier_response?.refund_reason || order.supplier_response?.reason)
      : null);

  return json(res, 200, {
    order: {
      reference: order.reference,
      // Masked on purpose: this response is keyed on a bearer reference, so it
      // must not echo a full number back to whoever happens to hold one. The
      // customer's own authenticated history in api/account.js is unmasked.
      phone: phones.mask(order.phone),
      bundle: {
        size_mb: bundle.size_mb,
        validity_days: bundle.validity_days,
        network: network.code,
        network_name: network.name,
      },
      amount: Number(order.amount),
      status: order.status,
      attempts: order.attempts,
      created_at: order.created_at,
      delivered_at: order.delivered_at,
      refund_requested_at: order.refund_requested_at || null,
      refund_completed_at: order.refund_completed_at || null,
      refund_note: order.refund_note || null,
      supplier_error: err || null,
    },
  });
}

module.exports = wrap(async (req, res) => {
  if (req.method === "POST") return post(req, res);
  if (req.method === "GET") return get(req, res);
  return json(res, 405, { error: "Method not allowed" });
});
