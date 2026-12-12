#!/usr/bin/env node
"use strict";

/* Contract checks for the DataMartGH driver against the first-party docs
   captured 2026-12-07 (Purchase Data, Order Status, Data Packages, Balance,
   Bulk/idempotency notes). No network calls: global.fetch is stubbed and every
   assertion is about the request we emit or the mapping we apply. */
const assert = require("node:assert/strict");

process.env.DATAMART_API_KEY = "test-key";
process.env.DATAMART_API_URL = "https://datamart.test/api/developer";
delete process.env.DATAMART_API_SECRET;
delete process.env.SUPPLIER_ORDER;
delete process.env.SUPPLIER_DRIVERS;
delete process.env.SUPPLIER_DRIVER;

const { datamart, getSupplier, getSuppliers } = require("../lib/supplier");

let calls = [];
let responder = async () => ({ ok: true, status: 200, json: async () => ({}) });
global.fetch = async (url, opts = {}) => {
  calls.push({ url: String(url), opts });
  return responder(url, opts);
};
function reply(status, body) {
  responder = async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
}
function failNetwork(message) {
  responder = async () => { throw new Error(message); };
}
const order = { reference: "VD-261207-1234-abcd", network: "mtn", sizeMb: 5120, phone: "0551234567", attempts: 1 };

(async () => {
  // 1. Purchase request matches the documented contract exactly.
  reply(200, { status: "success", message: "Data bundle purchased successfully", data: { purchaseId: "p1", orderReference: "VD-261207-1234-abcd", orderStatus: "completed", price: 23 } });
  let result = await datamart.submit(order);
  let call = calls.at(-1);
  assert.equal(call.url, "https://datamart.test/api/developer/purchase");
  assert.equal(call.opts.method, "POST");
  assert.equal(call.opts.headers["X-API-Key"], "test-key");
  assert.equal(call.opts.headers["Content-Type"], "application/json");
  assert.equal(call.opts.headers["X-Idempotency-Key"], order.reference, "idempotency key must be our order reference");
  assert.equal(call.opts.headers["X-API-Secret"], undefined);
  assert.deepEqual(JSON.parse(call.opts.body), {
    phoneNumber: "0551234567",
    network: "YELLO",
    capacity: "5",
    gateway: "wallet",
    ref: order.reference,
  });
  assert.equal(result.ok, true);
  assert.equal(result.pending, false, "inline completed is a delivery, not a pending order");
  assert.equal(result.supplier_ref, "VD-261207-1234-abcd");
  console.log("PASS  purchase request + inline-completed response");

  // 2. orderStatus pending keeps the order unresolved (router parks it).
  reply(200, { status: "success", data: { orderReference: order.reference, orderStatus: "pending" } });
  result = await datamart.submit(order);
  assert.equal(result.ok, true);
  assert.equal(result.pending, true);
  console.log("PASS  orderStatus pending => pending:true, no failover");

  // 3. Insufficient wallet balance: explicit rejection, nothing charged, safe to fail over.
  reply(400, { status: "error", message: "Insufficient wallet balance", currentBalance: 10.0, requiredAmount: 23.0 });
  result = await datamart.submit(order);
  assert.equal(result.ok, false);
  assert.equal(result.safeToFailover, true);
  assert.ok(!result.ambiguous);
  assert.match(result.error, /Insufficient wallet balance/);
  console.log("PASS  insufficient balance is an explicit rejection (failover safe)");

  // 4. 409 REQUEST_IN_PROGRESS: same idempotency key already in flight.
  reply(409, { status: "error", code: "REQUEST_IN_PROGRESS", message: "already processing" });
  result = await datamart.submit(order);
  assert.equal(result.ok, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.safeToFailover, false);
  console.log("PASS  409 in-flight idempotency key never fails over");

  // 5. Duplicate reference: a purchase under this ref may already exist.
  reply(400, { status: "error", message: "DUPLICATE_REFERENCE: your ref is already used" });
  result = await datamart.submit(order);
  assert.equal(result.ok, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.safeToFailover, false);
  console.log("PASS  duplicate reference treated as unresolved, not rejectable");

  // 6. 5xx semantics: their table documents a parsed error body as "nothing
  //    charged — safe to retry", so it is an explicit rejection like a 4xx.
  //    An UNPARSEABLE 5xx (proxy/html body) or a network reset proves nothing
  //    and stays unresolved (duplicate-delivery guard).
  reply(500, { status: "error", message: "nothing charged — safe to retry" });
  result = await datamart.submit(order);
  assert.equal(result.ok, false);
  assert.equal(result.safeToFailover, true);
  assert.ok(!result.ambiguous);
  responder = async () => ({ ok: false, status: 502, json: async () => { throw new Error("bad json"); } });
  result = await datamart.submit(order);
  assert.equal(result.ambiguous, true);
  assert.equal(result.safeToFailover, false);
  failNetwork("socket hang up");
  result = await datamart.submit(order);
  assert.equal(result.ok, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.safeToFailover, false);
  console.log("PASS  parsed 5xx error = rejection; unparseable 5xx / timeout unresolved");

  // 7. Second secret header only when configured (account runs without one).
  process.env.DATAMART_API_SECRET = "s3cret";
  reply(200, { status: "success", data: { orderReference: order.reference, orderStatus: "completed" } });
  await datamart.submit(order);
  assert.equal(calls.at(-1).opts.headers["X-API-Secret"], "s3cret");
  delete process.env.DATAMART_API_SECRET;
  await datamart.submit(order);
  assert.equal(calls.at(-1).opts.headers["X-API-Secret"], undefined);
  console.log("PASS  X-API-Secret sent only when DATAMART_API_SECRET is set");

  // 8. MB -> GB capacity string and the three network codes.
  reply(200, { status: "success", data: { orderReference: "r", orderStatus: "completed" } });
  await datamart.submit({ ...order, sizeMb: 512, network: "airteltigo" });
  let body = JSON.parse(calls.at(-1).opts.body);
  assert.equal(body.capacity, "0.5");
  assert.equal(body.network, "AT_PREMIUM");
  await datamart.submit({ ...order, sizeMb: 2048, network: "telecel" });
  body = JSON.parse(calls.at(-1).opts.body);
  assert.equal(body.capacity, "2");
  assert.equal(body.network, "TELECEL");
  console.log("PASS  capacity GB string + YELLO/TELECEL/AT_PREMIUM mapping");

  // 9. Order status lookup by our reference + full documented vocabulary.
  reply(200, { status: "success", data: { reference: order.reference, orderStatus: "completed" } });
  let st = await datamart.fetchOrderStatus(order.reference);
  assert.equal(calls.at(-1).url, `https://datamart.test/api/developer/order-status/${order.reference}`);
  assert.equal(st.status, "completed");
  assert.equal(st.delivered, true);
  assert.equal(st.inFlight, false);
  for (const inFlight of ["pending", "waiting", "processing"]) {
    reply(200, { status: "success", data: { orderStatus: inFlight } });
    st = await datamart.fetchOrderStatus(order.reference);
    assert.equal(st.inFlight, true, `${inFlight} is in flight`);
    assert.equal(st.delivered, false);
    assert.equal(st.terminalFailure, false);
  }
  for (const terminal of ["failed", "refunded", "cancelled"]) {
    reply(200, { status: "success", data: { orderStatus: terminal } });
    st = await datamart.fetchOrderStatus(order.reference);
    assert.equal(st.terminalFailure, true, `${terminal} is terminal`);
    assert.equal(st.inFlight, false);
  }
  console.log("PASS  order-status lookup + pending/waiting/processing/completed/failed/refunded/cancelled");

  // 10. Catalogue: grouped, tier-priced, flattened into the router's bundle shape.
  reply(200, {
    status: "success",
    pricingTier: "reseller",
    data: {
      YELLO: [{ capacity: 1, mb: 1024, network: "YELLO", price: 6.0 }, { capacity: 5, mb: 5120, network: "YELLO", price: 23.0 }],
      TELECEL: [{ capacity: 2, mb: 2048, network: "TELECEL", price: 9.0 }],
      AT_PREMIUM: [],
    },
  });
  const bundles = await datamart.fetchBundles();
  assert.equal(calls.at(-1).url, "https://datamart.test/api/developer/data-packages");
  assert.deepEqual(bundles.map((b) => [b.network, b.volumeInMB, b.price]), [
    ["mtn", 1024, 6],
    ["mtn", 5120, 23],
    ["telecel", 2048, 9],
  ]);
  console.log("PASS  /data-packages flattens with network-code mapping");

  // 11. Wallet balance shape.
  reply(200, { status: "success", data: { balance: 192.5, currency: "GHS", user: { id: "u1" } } });
  const wallet = await datamart.fetchWalletBalance();
  assert.equal(calls.at(-1).url, "https://datamart.test/api/developer/balance");
  assert.equal(wallet.balance, 192.5);
  assert.equal(wallet.currency, "GHS");
  console.log("PASS  /balance maps to the router wallet shape");

  // 12. Registration: reachable through SUPPLIER_DRIVER and SUPPLIER_ORDER.
  process.env.SUPPLIER_DRIVER = "datamart";
  assert.equal(getSupplier().name, "datamart");
  delete process.env.SUPPLIER_DRIVER;
  process.env.SUPPLIER_ORDER = "datamart,remadata";
  assert.deepEqual(getSuppliers("mtn").map((s) => s.name), ["datamart", "remadata"]);
  assert.equal(datamart.isConfigured(), true);
  delete process.env.DATAMART_API_KEY;
  assert.equal(datamart.isConfigured(), false, "no key => not configured => router skips");
  console.log("PASS  driver registration + isConfigured gating");
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
