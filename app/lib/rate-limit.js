/* ============================================================================
   Sliding-window rate limiter for the unauthenticated endpoints whose only
   credential is a reference.

   Read this before tuning the numbers, because the two limits do different
   jobs:

   • LOOKUP (GET /api/orders, GET /api/website-deposits) is deliberately
     generous. Enumeration is already dead — lib/ids.js puts 589,824,000
     candidates in a single day, so even 240 requests a minute (345,600 a day)
     gets an attacker nowhere. This limit exists to stop one client from
     hammering the database, not to protect the keyspace.

     It has to stay generous because of legitimate traffic: status.js re-polls
     every 4 seconds while an order is pending/paid/delivering — 15 requests a
     minute per watching customer — and Ghana's mobile carriers use CGNAT, so
     many customers can share one public IP. A tight per-IP limit here would
     lock out real people watching their own deliveries.

   • WRITE (POST /api/website-deposits) is the strict one, and the reason this
     module exists. That endpoint is unauthenticated and, on a reference it has
     not seen before, inserts a row into website_requests and calls
     valmontpay.createCheckout(). Without a limit anyone can flood the Admin
     queue with junk leads and make this server burn the gateway's API. A real
     customer fills in a long form and submits once.

   Honest scope: Vercel runs these as serverless functions, so the window is
   per instance rather than global. An attacker who spreads requests across
   instances gets more than `limit` per minute in total. This is a cost-raiser
   and a single-client stopper, not a distributed limiter.

   Enforcement is on in a Vercel deployment and off locally, so the dev server
   and the test suites are never throttled. RATE_LIMIT_ENFORCE=1 turns it on
   anywhere (scripts/test-public-hardening.js does exactly that); =0 turns it
   off in a deployment.
   ============================================================================ */

const { isDeployment } = require("./runtime");
const { getHeader, json } = require("./http");

const WINDOW_MS = 60_000;
const MAX_KEYS = 5000;
const buckets = new Map();

function enabled() {
  const forced = process.env.RATE_LIMIT_ENFORCE;
  if (forced === "1") return true;
  if (forced === "0") return false;
  return isDeployment();
}

function limitFrom(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const LOOKUP_LIMIT = () => limitFrom("RATE_LIMIT_LOOKUP", 240);
const WRITE_LIMIT = () => limitFrom("RATE_LIMIT_WRITE", 8);

/** Client identity. Vercel sets x-forwarded-for; fall back to the socket. */
function clientKey(req) {
  const xff = getHeader(req, "x-forwarded-for");
  const first = String(xff || "").split(",")[0].trim();
  return first || (req && req.socket && req.socket.remoteAddress) || "unknown";
}

/* Drop finished windows so a long-lived process cannot grow without bound.
   Only sweep once the map is actually large — this is O(n). */
function prune(now) {
  if (buckets.size < MAX_KEYS) return;
  for (const [key, bucket] of buckets) {
    if (now - bucket.start >= WINDOW_MS) buckets.delete(key);
  }
}

/**
 * Count one request against `scope` for this client.
 * @returns {{ok: boolean, retryAfter: number, remaining: number}}
 */
function rateLimit(req, scope, limit) {
  if (!enabled()) return { ok: true, retryAfter: 0, remaining: limit };
  const now = Date.now();
  prune(now);
  const key = `${scope}:${clientKey(req)}`;
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= WINDOW_MS) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket.start + WINDOW_MS - now) / 1000));
    return { ok: false, retryAfter, remaining: 0 };
  }
  return { ok: true, retryAfter: 0, remaining: Math.max(0, limit - bucket.count) };
}

/** 429 with a Retry-After the client can actually honour. */
function deny(res, retryAfter) {
  res.setHeader("Retry-After", String(retryAfter));
  return json(res, 429, {
    error: "Too many requests. Please wait a moment and try again.",
    code: "RATE_LIMITED",
  });
}

/** Test hook. */
function reset() {
  buckets.clear();
}

module.exports = {
  rateLimit, clientKey, deny, reset, enabled,
  LOOKUP_LIMIT, WRITE_LIMIT, WINDOW_MS,
};
