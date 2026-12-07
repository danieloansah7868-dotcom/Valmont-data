/* ============================================================================
   Unified Admin API router — consolidates all /api/admin/* endpoints into a
   single serverless function (fits comfortably within Vercel Hobby's 12-function limit).

   Handles:
     POST /api/admin/login
     GET  /api/admin/float
     POST /api/admin/float/topup
     POST /api/admin/float/seed
     GET  /api/admin/orders
     POST /api/admin/orders/retry
     GET  /api/admin/pl
     GET  /api/admin/webhooks
     GET  /api/admin/sms-leads
     GET  /api/admin/remadata-prices
     GET  /api/admin/wallet-balance
     GET  /api/admin/bundles
     POST /api/admin/bundles/update-prices
     GET  /api/admin/website-requests
     POST /api/admin/website-requests/confirm-payment   (operator reconciliation)
     POST /api/admin/website-requests/build-status      (workflow only)
   ============================================================================ */

const { json, readRawBody, wrap } = require("../lib/http");
const { db } = require("../lib/supabase");
const { requireAdmin, sign } = require("../lib/auth");
const orders = require("../lib/orders");
const phones = require("../lib/phones");
const websiteDeposits = require("../lib/website-deposits");
const { getSupplier, getSupplierRouter, getSupplierHealth } = require("../lib/supplier");

const cedis = (n) => "GH₵" + Number(n || 0).toFixed(2);
const pesewas = (n) => Math.round(Number(n) * 100);

async function handler(req, res) {
  const url = new URL(req.url, "http://local");
  const pathname = url.pathname;

  // 1. POST /api/admin/login
  if (pathname.endsWith("/login") || pathname === "/api/admin/login") {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    const password = body?.password || "";
    if (!process.env.ADMIN_PASSWORD || password !== process.env.ADMIN_PASSWORD) {
      return json(res, 401, { error: "Wrong password" });
    }
    return json(res, 200, {
      // A deployment can set ADMIN_ACTOR to a non-secret operator label. It is
      // carried in the signed token and recorded on privileged audit actions.
      token: sign({ role: "admin", actor: String(process.env.ADMIN_ACTOR || "administrator").slice(0, 80) }),
    });
  }

  // All other admin endpoints require admin token
  const admin = requireAdmin(req);

  if (pathname.endsWith("/website-requests")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const requests = await db.select({ from: "website_requests", order: "id.desc", limit: 100 });
    return json(res, 200, { requests });
  }

  /* ---- POST /api/admin/website-requests/confirm-payment ----
     Operator reconciliation for a website deposit the signed webhook could not
     settle (missed callback, checkout_unknown, or an amount mismatch left in
     payment_review). It does NOT weaken the payment rule, it repeats it:
       • the operator must attest they verified the charge in Valmont-Pay,
       • a real gateway reference must be recorded (unique, auditable),
       • the received amount must match the request to the pesewa,
       • the write is a conditional claim (provider_reference is.null), so a
         webhook arriving at the same moment can never be overwritten.
     Money fields are the only ones touched — build progress lives elsewhere. */
  if (pathname.includes("/website-requests/confirm-payment")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    if (!body) return json(res, 400, { error: "Invalid JSON" });
    if (body.verified_in_valmontpay !== true) {
      return json(res, 400, { error: "Verify the charge in Valmont-Pay first — this records a payment you have already seen on the gateway." });
    }
    const reference = String(body.reference || "");
    if (!websiteDeposits.REF.test(reference)) return json(res, 400, { error: "Invalid request reference" });
    const row = await websiteDeposits.find(reference);
    if (!row) return json(res, 404, { error: "Request not found" });
    if (row.provider_reference) {
      return json(res, 409, { error: `Already confirmed against gateway reference ${row.provider_reference} — nothing to record.` });
    }
    const gatewayReference = String(body.gateway_reference || "").trim().slice(0, 120);
    if (gatewayReference.length < 4) {
      return json(res, 400, { error: "Enter the Valmont-Pay gateway reference for this charge" });
    }
    const received = Number(body.received_amount);
    if (!Number.isFinite(received) || received <= 0) {
      return json(res, 400, { error: "Enter the amount Valmont-Pay shows as received" });
    }
    if (pesewas(received) !== pesewas(row.amount) || Math.abs(received * 100 - pesewas(received)) > 0.000001) {
      return json(res, 409, {
        error: `Amount mismatch: Valmont-Pay shows ${cedis(received)} but this request is ${cedis(row.amount)}. Left unconfirmed — do not start work.`,
      });
    }
    let claimed;
    try {
      claimed = await db.update("website_requests", {
        provider_reference: gatewayReference,
        received_amount: Number(received.toFixed(2)),
        status: "paid",
        paid_at: new Date().toISOString(),
      }, { id: `eq.${row.id}`, provider_reference: "is.null" });
    } catch (err) {
      const duplicate = /duplicate key|provider_reference/i.test(String(err.message || ""));
      if (duplicate) {
        return json(res, 409, { error: "That gateway reference is already recorded against another payment. Check it in Valmont-Pay." });
      }
      throw err;
    }
    if (!claimed || !claimed.length) {
      return json(res, 409, { error: "A signed webhook confirmed this payment first — refresh the list." });
    }
    console.info(`[admin] website deposit ${reference} confirmed by ${admin.actor || "administrator"} against ${gatewayReference}`);
    return json(res, 200, { ok: true, reference, request: claimed[0] });
  }

  /* ---- POST /api/admin/website-requests/build-status ----
     Build workflow only (not_started → started → completed). It writes nothing
     but build_status/build_status_at/build_status_by, and it refuses to advance
     a request whose payment is not confirmed — the same rule the admin card
     shows as "DO NOT START WORK". */
  if (pathname.includes("/website-requests/build-status")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    const reference = String(body?.reference || "");
    if (!websiteDeposits.REF.test(reference)) return json(res, 400, { error: "Invalid request reference" });
    const next = String(body?.build_status || "");
    if (!["not_started", "started", "completed"].includes(next)) {
      return json(res, 400, { error: "Build status must be not_started, started or completed" });
    }
    const row = await websiteDeposits.find(reference);
    if (!row) return json(res, 404, { error: "Request not found" });
    const paymentConfirmed = row.status === "paid"
      && Boolean(row.provider_reference)
      && row.received_amount != null
      && pesewas(row.received_amount) === pesewas(row.amount);
    if (next !== "not_started" && !paymentConfirmed) {
      return json(res, 409, {
        error: "Payment is not confirmed for this request — do not start work. Verify it in Valmont-Pay, then confirm it here.",
      });
    }
    let updated;
    try {
      updated = await db.update("website_requests", {
        build_status: next,
        build_status_at: new Date().toISOString(),
        build_status_by: String(admin.actor || "administrator").slice(0, 80),
      }, { id: `eq.${row.id}` });
    } catch (err) {
      if (/build_status/i.test(String(err.message || ""))) {
        return json(res, 409, {
          error: "Build tracking is not enabled on the database yet — run migration 2026-12-07_website_request_build_status.sql in Supabase, then try again.",
        });
      }
      throw err;
    }
    if (!updated || !updated.length) return json(res, 404, { error: "Request not found" });
    return json(res, 200, { ok: true, reference, build_status: next, request: updated[0] });
  }

  // 2. /api/admin/float
  if (pathname.includes("/float/topup")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    const amount = Number(body?.amount);
    const network = String(body?.network || "");
    const note = String(body?.note || "").slice(0, 200);
    if (!amount || amount <= 0) return json(res, 400, { error: "Amount must be positive" });
    const nets = await db.select({ from: "networks", where: { code: `eq.${network}` } });
    if (!nets[0]) return json(res, 400, { error: "Unknown network" });
    const balance = await orders.addFloatEntry(nets[0].id, "topup", amount, null, note || "Manual top-up");
    return json(res, 200, { network, balance: Number(balance) });
  }

  if (pathname.includes("/float/seed")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const networks = await db.select({ from: "networks", where: { is_active: "eq.true" }, order: "id.asc" });
    const seedAmount = Math.max(1, Number(process.env.INITIAL_FLOAT || "500"));
    const results = [];
    for (const n of networks) {
      const balance = await orders.currentFloat(n.id);
      if (balance >= 0.01) {
        results.push({ code: n.code, name: n.name, seeded: false, balance });
        continue;
      }
      const bal = await orders.addFloatEntry(n.id, "topup", seedAmount, null, "Seed — initial float");
      results.push({ code: n.code, name: n.name, seeded: true, balance: Number(bal) });
    }
    const seeded = results.filter((r) => r.seeded).length;
    return json(res, 200, {
      seeded,
      seed_amount: seedAmount,
      message: seeded
        ? `Seeded initial float (GH₵${seedAmount}) for ${seeded} network${seeded === 1 ? "" : "s"}`
        : "All networks already have float — nothing to seed",
      results,
    });
  }

  if (pathname.endsWith("/float") || pathname === "/api/admin/float") {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const networks = await db.select({ from: "networks", where: { is_active: "eq.true" }, order: "id.asc" });
    const threshold = Number(process.env.LOW_FLOAT_THRESHOLD || "50");
    const balances = [];
    for (const n of networks) {
      const balance = await orders.currentFloat(n.id);
      balances.push({ code: n.code, name: n.name, balance, low: balance < threshold, threshold });
    }
    const ledger = await db.select({ from: "float_ledger", order: "id.desc", limit: 20 });
    const ledgerWithNet = ledger.map((l) => ({
      ...l,
      network: networks.find((n) => n.id === l.network_id)?.code,
    }));
    return json(res, 200, { balances, ledger: ledgerWithNet });
  }

  // 3. /api/admin/orders
  // This only records a completion after an operator has made the actual
  // gateway refund. It intentionally does not call a pretend refund API.
  if (pathname.includes("/orders/refund-complete")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    if (!body) return json(res, 400, { error: "Invalid JSON" });
    if (body.gateway_refund_completed !== true) {
      return json(res, 400, { error: "Confirm the real gateway refund is complete before recording it" });
    }
    const reference = String(body.reference || "");
    const order = await orders.findOrderByReference(reference);
    if (!order) return json(res, 404, { error: "Order not found" });
    if (!order.provider_reference) {
      return json(res, 409, { error: "This order has no payment provider reference to reconcile" });
    }
    const result = await orders.completeRefund(
      order.id,
      String(admin.actor || "administrator"),
      String(body.note || "").trim()
    );
    if (!result.ok) return json(res, result.status || 400, { error: result.error || result.reason });
    return json(res, 200, { ok: true, reference, status: result.order.status, order: result.order });
  }

  if (pathname.includes("/orders/retry")) {
    if (req.method !== "POST") return json(res, 405, { error: "POST only" });
    const body = await readRawBody(req).then((b) => {
      try { return JSON.parse(b); } catch { return null; }
    });
    const reference = String(body?.reference || "");
    const order = await orders.findOrderByReference(reference);
    if (!order) return json(res, 404, { error: "Order not found" });
    const result = await orders.retryOrder(order);
    return json(res, 200, { reference, ...result });
  }

  if (pathname.endsWith("/orders") || pathname === "/api/admin/orders") {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const status = url.searchParams.get("status");
    const network = url.searchParams.get("network");
    const limit = Math.min(Number(url.searchParams.get("limit") || "50"), 200);
    const where = {};
    if (status && status !== "all") where.status = `eq.${status}`;
    let rows = await db.select({ from: "orders", where, order: "id.desc", limit });
    if (network && network !== "all") {
      const nets = await db.select({ from: "networks", where: { code: `eq.${network}` } });
      const netId = nets[0]?.id;
      rows = rows.filter((r) => r.network_id === netId);
    }
    const nets = await db.select({ from: "networks" });
    const bundles = await db.select({ from: "bundles" });
    const out = rows.map((o) => {
      const net = nets.find((n) => n.id === o.network_id);
      const b = bundles.find((x) => x.id === o.bundle_id);
      return {
        reference: o.reference,
        phone: o.phone,
        network: net?.code,
        bundle: b ? `${b.size_mb / 1024}GB` : null,
        amount: Number(o.amount),
        cost: Number(o.cost_price),
        margin: Number(o.amount) - Number(o.cost_price),
        status: o.status,
        attempts: o.attempts,
        provider_reference: o.provider_reference,
        supplier_ref: o.supplier_ref,
        supplier: o.supplier_response?.supplier || o.supplier_response?.raw?.supplier || null,
        supplier_error: o.supplier_response?.error || null,
        supplier_response: o.supplier_response,
        created_at: o.created_at,
        delivered_at: o.delivered_at,
        refund_requested_at: o.refund_requested_at || null,
        refund_completed_at: o.refund_completed_at || null,
        refund_completed_by: o.refund_completed_by || null,
        refund_note: o.refund_note || null,
        retryable: ["failed", "delivering"].includes(o.status) && Number(o.attempts || 0) < orders.MAX_ATTEMPTS,
        refund_completable: o.status === "refund_pending" && Boolean(o.provider_reference),
      };
    });
    return json(res, 200, { orders: out });
  }

  // 4. /api/admin/pl
  if (pathname.endsWith("/pl") || pathname === "/api/admin/pl") {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const days = Math.min(Math.max(Number(url.searchParams.get("days") || "30"), 1), 365);
    const rows = await db.rpc("daily_pnl", { p_days: days });
    return json(res, 200, { days, rows });
  }

  // 5. /api/admin/webhooks
  if (pathname.endsWith("/webhooks") || pathname === "/api/admin/webhooks") {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const limit = Math.min(Number(url.searchParams.get("limit") || "20"), 100);
    const rows = await db.select({ from: "webhook_log", order: "id.desc", limit });
    return json(res, 200, { webhooks: rows });
  }

  // 5b. /api/admin/sms-leads — SMS marketing leads collected by the
  // storefront popup. Each lead carries its detected network so the admin
  // UI can segment; `phones` (flat list) is the 1-click copy source.
  if (pathname.includes("/sms-leads")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const limit = Math.min(Number(url.searchParams.get("limit") || "500"), 5000);
    const rows = await db.select({ from: "sms_leads", order: "id.desc", limit });
    const leads = rows.map((l) => ({
      id: l.id,
      phone: l.phone,
      network: phones.detectNetwork(l.phone),
      source: l.source,
      created_at: l.created_at,
    }));
    return json(res, 200, {
      ok: true,
      count: leads.length,
      leads,
      phones: leads.map((l) => l.phone),
    });
  }

  // 6. /api/admin/remadata-prices
  if (pathname.includes("/remadata-prices")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const supplier = getSupplier();
    let supplierBundles = [];
    try {
      supplierBundles = await supplier.fetchBundles();
    } catch (err) {
      return json(res, 502, { error: `Failed to fetch prices from RemaData: ${err.message}` });
    }
    const networks = await db.select({ from: "networks", where: { is_active: "eq.true" }, order: "id.asc" });
    const bundles = await db.select({ from: "bundles", where: { is_active: "eq.true" }, order: "network_id.asc,sort_order.asc" });
    const comparison = bundles.map((b) => {
      const net = networks.find((n) => n.id === b.network_id);
      const netCode = net ? net.code.toLowerCase() : "";
      const matchedSupplier = supplierBundles.find(
        (sb) => sb.network.toLowerCase() === netCode && Number(sb.volumeInMB) === Number(b.size_mb)
      );
      const currentCost = Number(b.cost_price);
      const currentSell = Number(b.sell_price);
      const newCost = matchedSupplier ? Number(matchedSupplier.price) : currentCost;
      const suggestedSell = Math.round((newCost * 1.15) * 10) / 10;
      const currentMargin = Number((currentSell - currentCost).toFixed(2));
      const newMargin = Number((currentSell - newCost).toFixed(2));
      const isLoss = currentSell <= newCost;
      return {
        id: b.id,
        network: netCode,
        network_name: net ? net.name : netCode.toUpperCase(),
        size_mb: b.size_mb,
        validity_days: b.validity_days,
        current_cost: currentCost,
        new_cost: newCost,
        current_sell: currentSell,
        current_margin: currentMargin,
        suggested_sell: suggestedSell,
        new_margin: newMargin,
        is_loss: isLoss,
        matched: !!matchedSupplier,
      };
    });
    return json(res, 200, { ok: true, supplier: supplier.name, supplier_bundles: supplierBundles, bundles: comparison });
  }

  // 7. /api/admin/wallet-balance — every configured supplier, in routing order
  if (pathname.includes("/wallet-balance")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const balances = await getSupplierRouter().fetchWalletBalances();
    const primary = balances[0] || {};
    return json(res, balances.some((b) => b.ok) ? 200 : 502, {
      ok: balances.some((b) => b.ok),
      supplier: primary.supplier || null,
      balance: Number(primary.balance) || 0,
      currency: primary.currency || "GHS",
      mock: !!primary.mock,
      suppliers: balances,
    });
  }

  // 7a. /api/admin/suppliers — priority, circuit-breaker and configuration state
  if (pathname.includes("/suppliers")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    return json(res, 200, { ok: true, suppliers: getSupplierHealth() });
  }

  // 7b. /api/admin/overview — summary stats for WhatsApp, referrals, resellers
  if (pathname.includes("/overview")) {
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    const data = await handleOverview(req);
    return json(res, 200, data);
  }

  // 8. /api/admin/bundles
  if (pathname.includes("/bundles")) {
    if (req.method === "GET") {
      const networks = await db.select({ from: "networks", where: { is_active: "eq.true" }, order: "id.asc" });
      const bundles = await db.select({ from: "bundles", where: { is_active: "eq.true" }, order: "network_id.asc,sort_order.asc" });
      const out = bundles.map((b) => ({
        ...b,
        network_code: networks.find((n) => n.id === b.network_id)?.code,
        network_name: networks.find((n) => n.id === b.network_id)?.name,
        cost_price: Number(b.cost_price),
        sell_price: Number(b.sell_price),
      }));
      return json(res, 200, { ok: true, bundles: out });
    }
    if (req.method === "POST" || req.method === "PUT") {
      const body = await readRawBody(req).then((b) => {
        try { return JSON.parse(b); } catch { return null; }
      });
      if (!body) return json(res, 400, { error: "Invalid JSON payload" });
      const updates = Array.isArray(body.updates) ? body.updates : (Array.isArray(body.bundles) ? body.bundles : []);
      if (!updates.length) return json(res, 400, { error: "No bundle updates provided" });
      let updatedCount = 0;
      for (const item of updates) {
        const id = Number(item.id);
        if (!id) continue;
        const fields = {};
        if (item.cost_price !== undefined && !isNaN(Number(item.cost_price)) && Number(item.cost_price) >= 0) {
          fields.cost_price = Number(Number(item.cost_price).toFixed(2));
        }
        if (item.sell_price !== undefined && !isNaN(Number(item.sell_price)) && Number(item.sell_price) >= 0) {
          fields.sell_price = Number(Number(item.sell_price).toFixed(2));
        }
        if (Object.keys(fields).length > 0) {
          await db.update("bundles", fields, { id: `eq.${id}` });
          updatedCount += 1;
        }
      }
      return json(res, 200, { ok: true, message: `Updated ${updatedCount} bundle${updatedCount === 1 ? "" : "s"} successfully`, updated: updatedCount });
    }
  }

  return json(res, 404, { error: "Admin endpoint not found" });
}

/* ============================================================================
   §11  GET /api/admin/overview — summary stats for WhatsApp, referrals, resellers
   ============================================================================ */
async function handleOverview(req) {
  requireAdmin(req);

  // WhatsApp sessions (active in last 24h)
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const waSessions = await db.select({ from: "whatsapp_sessions", where: { updated_at: `gte.${cutoff}` } });
  const waOrders = await db.select({ from: "orders", where: { channel: "eq.whatsapp" } });

  // WhatsApp logs (last 50)
  const waLogs = await db.select({ from: "whatsapp_log", order: "id.desc", limit: 20 });

  // Referrals
  const allReferrals = await db.select({ from: "referrals" });
  const rewarded = allReferrals.filter((r) => r.status === "rewarded").length;
  const pending = allReferrals.filter((r) => r.status === "pending").length;

  // Resellers
  const allResellers = await db.select({ from: "resellers" });
  const activeStores = allResellers.filter((r) => r.status === "active").length;
  const totalStoreRevenue = allResellers.reduce((sum, r) => sum + Number(r.total_revenue || 0), 0);
  const totalStoreEarnings = allResellers.reduce((sum, r) => sum + Number(r.total_earnings || 0), 0);

  // Orders by channel
  const allOrders = await db.select({ from: "orders", order: "id.desc", limit: 1000 });
  const byChannel = {};
  for (const o of allOrders) {
    const ch = o.channel || "web";
    byChannel[ch] = (byChannel[ch] || 0) + 1;
  }

  return {
    whatsapp: {
      active_sessions: waSessions.length,
      total_orders: waOrders.length,
      recent_messages: waLogs.map((l) => ({
        direction: l.direction,
        phone: l.phone,
        type: l.message_type,
        body: (l.message_body || "").slice(0, 100),
        created_at: l.created_at,
      })),
    },
    referrals: {
      total: allReferrals.length,
      rewarded,
      pending,
    },
    resellers: {
      total: allResellers.length,
      active: activeStores,
      total_revenue: totalStoreRevenue,
      total_earnings: totalStoreEarnings,
      stores: allResellers.map((r) => ({
        slug: r.slug,
        store_name: r.store_name,
        markup_percent: Number(r.markup_percent),
        total_orders: r.total_orders,
        total_earnings: Number(r.total_earnings),
        status: r.status,
      })),
    },
    orders_by_channel: byChannel,
  };
}

module.exports = wrap(handler);
