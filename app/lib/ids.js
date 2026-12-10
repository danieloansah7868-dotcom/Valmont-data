/* ============================================================================
   Reference formats + generators — the single source of truth.

   Both public lookup endpoints are unauthenticated and keyed on the reference
   alone (GET /api/orders, GET /api/website-deposits), so the reference IS the
   credential. A date plus four digits is only 9,000 candidates per day, which
   is enumerable in minutes and leaks the customer's phone, bundle, amount and
   payment status — plus a live checkout_url for a website request that is
   still awaiting payment.

   Every reference generated from here therefore carries a 4-hex crypto suffix:
     9,000 digits x 65,536 suffixes = 589,824,000 candidates per day.
   Both halves come from crypto.random*, never Math.random() — V8's
   Math.random() is xorshift128+ and recoverable from a handful of outputs.

   Shapes accepted, oldest first. Legacy references stay valid forever: they
   are already in the database, printed on receipts and pasted into WhatsApp.
     WD-<32 hex>            website requests before 2026-12-08
     VD-YYMMDD-NNNN         orders before this change
     WD-YYMMDD-NNNN         website requests on 2026-12-08 only
     VD-YYMMDD-NNNN-xxxx    orders from this change on
     WD-YYMMDD-NNNN-xxxx    website requests from this change on

   Browser mirrors of these two patterns live in assets/js/website-request.js
   (generator) and assets/js/website-payment.js (validator). Those are plain
   scripts with no module import, so if this file changes, change them too —
   scripts/test-reference-entropy.js fails if they drift apart.
   ============================================================================ */

const { randomBytes, randomInt } = require("crypto");

/* Hex suffix is case-insensitive on the way in: references get read aloud,
   copied off a receipt and retyped by hand. Callers lowercase before lookup. */
const ORDER_REF = /^VD-\d{6}-\d{4}(?:-[0-9a-fA-F]{4})?$/;
const WEBSITE_REF = /^WD-(?:[a-f0-9]{32}|\d{6}-\d{4}(?:-[0-9a-fA-F]{4})?)$/;

/* Back-compatibility is for LOOKING UP, never for MINTING.

   WEBSITE_REF deliberately still accepts the bare `WD-YYMMDD-NNNN` form that
   PR #30 issued for one day, because rows in that shape exist and their
   customers still track them. But that shape is only 9,000 candidates a day.
   The create path must not accept it, or anyone can POST a weak reference and
   mint a row whose checkout_url is then enumerable — reopening through the
   front door exactly what the suffix was added to close.

   So creating a request requires a reference that is actually unguessable:
   the 128-bit legacy hex (nothing mints it any more, but it is strong, and
   refusing it would only break fixtures) or the current suffixed form. */
const WEBSITE_REF_STRONG = /^WD-(?:[a-f0-9]{32}|\d{6}-\d{4}-[0-9a-fA-F]{4})$/;

const yymmdd = (date) => date.toISOString().slice(2, 10).replace(/-/g, "");

/* The unguessable part: four digits and four hex, all from the CSPRNG. */
function secret() {
  return `${randomInt(1000, 10000)}-${randomBytes(2).toString("hex")}`;
}

function genReference(date = new Date()) {
  return `VD-${yymmdd(date)}-${secret()}`;
}

function genWebsiteReference(date = new Date()) {
  return `WD-${yymmdd(date)}-${secret()}`;
}

/* Candidates an attacker must try for one calendar day. Exposed for the test
   suite so the security property is asserted, not assumed. */
const DAILY_KEYSPACE = 9000 * 65536;

/* References get read aloud, copied off a receipt and retyped by hand, so the
   hex tail may arrive in either case. Canonical stored form is an UPPERCASE
   two-letter prefix and a lowercase tail — lowercasing the whole string would
   break the prefix the patterns require, so normalise both halves separately. */
function normalizeReference(ref) {
  const s = String(ref || "").trim();
  return s.slice(0, 3).toUpperCase() + s.slice(3).toLowerCase();
}

module.exports = { genReference, genWebsiteReference, normalizeReference, ORDER_REF, WEBSITE_REF, WEBSITE_REF_STRONG, DAILY_KEYSPACE };
