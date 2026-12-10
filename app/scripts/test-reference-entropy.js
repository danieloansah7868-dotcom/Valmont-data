#!/usr/bin/env node
/* ============================================================================
   Reference entropy + back-compatibility.

   GET /api/orders and GET /api/website-deposits are unauthenticated and keyed
   on the reference alone, so the reference IS the credential — and for a
   website request still awaiting payment the response also carries a live
   checkout_url.

   Regression context: references used to be `VD-YYMMDD-NNNN`, which is 9,000
   candidates per day. A 126,000-request sweep of 14 dates, sending no
   credentials, recovered 25 orders and 20 distinct phone numbers with bundle,
   amount and payment status. lib/ids.js now appends 4 crypto hex chars, taking
   one day to ~590M candidates. This suite asserts that number instead of
   trusting it, and asserts that every already-issued reference still works.
   ============================================================================ */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  genReference, genWebsiteReference, normalizeReference,
  ORDER_REF, WEBSITE_REF, WEBSITE_REF_STRONG, DAILY_KEYSPACE,
} = require("../lib/ids");

const NEW_ORDER = /^VD-\d{6}-\d{4}-[0-9a-f]{4}$/;
const NEW_WEBSITE = /^WD-\d{6}-\d{4}-[0-9a-f]{4}$/;
const ymd = (d) => d.toISOString().slice(2, 10).replace(/-/g, "");

/* ---- generators issue the strengthened shape, every time ---- */
for (let i = 0; i < 500; i++) {
  assert.ok(NEW_ORDER.test(genReference()), "order reference is date + 4 digits + 4 hex");
  assert.ok(NEW_WEBSITE.test(genWebsiteReference()), "website reference is date + 4 digits + 4 hex");
}

/* ---- still organised by day, which was the whole point of the short form ---- */
assert.ok(genReference().startsWith(`VD-${ymd(new Date())}-`), "order reference is date-prefixed");
assert.ok(genWebsiteReference(new Date("2026-12-07T19:16:00Z")).startsWith("WD-261207-"), "the generator honours the date it is given");

/* ---- uniqueness at a realistic day's volume ---- */
const drawn = new Set();
for (let i = 0; i < 5000; i++) {
  const r = genReference();
  assert.ok(!drawn.has(r), `no duplicate reference in 5,000 draws: ${r}`);
  drawn.add(r);
}

/* ---- and the random halves are actually random, not degenerate ---- */
const tails = new Set([...drawn].map((r) => r.slice(-4)));
const digits = new Set([...drawn].map((r) => r.slice(10, 14)));   // "VD-" + 6 date chars + "-" = 10
assert.ok(tails.size > 3000, `the 4-hex tail varies (distinct in 5,000 draws: ${tails.size})`);
assert.ok(digits.size > 3000, `the 4-digit part varies too (distinct: ${digits.size})`);

/* ---- the security property, computed rather than assumed ---- */
assert.equal(DAILY_KEYSPACE, 9000 * 65536, "a day is 9,000 digit combos x 65,536 hex combos");
assert.ok(DAILY_KEYSPACE > 100_000_000, `a day has >100M candidates (was 9,000): ${DAILY_KEYSPACE}`);
const GUESSES = 126000;                       // exactly the sweep that worked before
const pHit = 1 - Math.pow(1 - 1 / DAILY_KEYSPACE, GUESSES);
assert.ok(pHit < 0.001, `a ${GUESSES.toLocaleString()}-request sweep finds one given order with p=${(pHit * 100).toFixed(4)}% — must stay under 0.1%`);

/* ---- normalisation: the hex tail may be retyped in either case ---- */
assert.equal(normalizeReference("  vd-261208-1234-A3F9  "), "VD-261208-1234-a3f9", "prefix uppercased, tail lowercased, trimmed");
assert.equal(normalizeReference("WD-40FCEC26D5815C098B3A4BFE30AE24D8"), "WD-40fcec26d5815c098b3a4bfe30ae24d8", "legacy hex normalises to its stored lowercase form");
assert.equal(normalizeReference(null), "", "missing input normalises to empty, never throws");

/* ---- back-compatibility: every already-issued reference still validates ---- */
const orderAccept = ["VD-261208-1234", "VD-261208-1234-a3f9", "VD-260101-9999-0000", "vd-261208-1234-A3F9"];
for (const r of orderAccept) {
  assert.ok(ORDER_REF.test(normalizeReference(r)), `ORDER_REF still accepts ${r}`);
}
const websiteAccept = [
  "WD-40fcec26d5815c098b3a4bfe30ae24d8",   // legacy 32-hex, still live in production
  "WD-261208-4821",                        // the one-day PR #30 short form
  "WD-261208-4821-a3f9",                   // current
  "wd-261208-4821-A3F9",                   // retyped by hand
];
for (const r of websiteAccept) {
  assert.ok(WEBSITE_REF.test(normalizeReference(r)), `WEBSITE_REF still accepts ${r}`);
}

/* ---- and rejects what it must ---- */
const reject = [
  "", "VD-261208-123", "VD-261208-12345", "VD-26120-1234-a3f9",
  "VD-261208-1234-a3f", "VD-261208-1234-a3f99", "VD-261208-1234-a3g9",
  "VD-261208-1234-a3f9-extra", "XD-261208-1234-a3f9",
  "WD-261208-482", "WD-40fcec26d5815c098b3a4bfe30ae24d",
  "VD-261208-1234-a3f9 OR 1=1", "VD-261208-1234-a3f9'\"",
];
for (const r of reject) {
  assert.ok(!ORDER_REF.test(normalizeReference(r)), `ORDER_REF rejects ${JSON.stringify(r)}`);
  assert.ok(!WEBSITE_REF.test(normalizeReference(r)), `WEBSITE_REF rejects ${JSON.stringify(r)}`);
}

/* ---- back-compatibility is for LOOKUP, never for MINTING ----
   WEBSITE_REF accepts the bare PR #30 form so rows issued in that one-day
   window keep resolving for their customers. WEBSITE_REF_STRONG does not: the
   create path must refuse a reference that is only 9,000 candidates a day, or
   the whole suffix scheme is bypassable by simply asking for a row without
   one — POST a bare ref, get an enumerable checkout_url back. */
assert.ok(WEBSITE_REF_STRONG.test("WD-261208-4821-a3f9"), "the strong pattern accepts the current form");
assert.ok(WEBSITE_REF_STRONG.test("WD-40fcec26d5815c098b3a4bfe30ae24d8"), "and 128-bit legacy hex, which is unguessable");
assert.ok(!WEBSITE_REF_STRONG.test("WD-261208-4821"), "but NOT the bare 4-digit form");
assert.ok(!WEBSITE_REF_STRONG.test("WD-261208-4821-ZZZZ"), "and not a non-hex suffix");
assert.ok(WEBSITE_REF.test("WD-261208-4821"), "the LOOKUP pattern still accepts it, so those rows keep resolving");
for (let i = 0; i < 200; i++) {
  assert.ok(WEBSITE_REF_STRONG.test(genWebsiteReference()), "every reference the generator issues is strong enough to mint with");
}

/* and the endpoint must actually enforce it, before it writes anything */
const depSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "website-deposits.js"), "utf8");
const gateAt = depSrc.indexOf("WEBSITE_REF_STRONG.test(reference)");
const insertAt = depSrc.indexOf("db.insert('website_requests'");
assert.ok(gateAt > -1, "POST /api/website-deposits checks WEBSITE_REF_STRONG");
assert.ok(insertAt > -1, "and still inserts website_requests");
assert.ok(gateAt < insertAt, "the strong-reference gate runs BEFORE the insert, not after it");

/* ---- the browser mirror must not drift from the server pattern ----
   assets/js/*.js are plain scripts with no module import, so website-payment.js
   carries its own copy of the pattern. Extract it from source and run the SAME
   accept/reject cases through it, or a future edit can silently desync them. */
const paySrc = fs.readFileSync(path.join(__dirname, "..", "assets", "js", "website-payment.js"), "utf8");
const found = paySrc.match(/\/(\^WD-[^/\n]+\$)\//);
assert.ok(found, "website-payment.js still carries its own WD- reference pattern");
const BROWSER_REF = new RegExp(found[1]);
for (const r of websiteAccept) assert.ok(BROWSER_REF.test(normalizeReference(r)), `browser validator accepts ${r}`);
for (const r of reject) assert.ok(!BROWSER_REF.test(normalizeReference(r)), `browser validator rejects ${JSON.stringify(r)}`);
for (let i = 0; i < 200; i++) {
  assert.ok(BROWSER_REF.test(genWebsiteReference()), "browser validator accepts what the server generator issues");
}
assert.ok(/slice\(0, 3\)\.toUpperCase\(\)/.test(paySrc), "website-payment.js normalises the prefix case like lib/ids.js does");

const reqSrc = fs.readFileSync(path.join(__dirname, "..", "assets", "js", "website-request.js"), "utf8");
assert.ok(/new Uint8Array\(4\)/.test(reqSrc), "the browser generator draws 4 random bytes — 2 for digits, 2 for hex");
assert.ok(/crypto\.getRandomValues/.test(reqSrc), "the browser generator uses the CSPRNG, not Math.random");
assert.ok(/padStart\(4, '0'\)/.test(reqSrc), "the browser generator zero-pads the hex tail to 4");
assert.ok(/'WD-' \+ yymmdd \+ '-' \+ digits \+ '-' \+ hex/.test(reqSrc), "the browser generator appends the hex tail");

/* ---- the server generator must not use Math.random either ----
   V8's Math.random() is xorshift128+ and recoverable from a few outputs.
   Strip comments first: lib/ids.js documents this rule in prose. */
const idsSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "ids.js"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
assert.ok(!/Math\.random/.test(idsSrc), "lib/ids.js never falls back to Math.random");
assert.ok(/randomInt|randomBytes/.test(idsSrc), "lib/ids.js draws from crypto");

/* ---- demo data exercises the new shape, so CI covers it end to end ---- */
const { buildDemo } = require("../lib/demo-data");
const demo = buildDemo({ now: new Date("2026-12-08T12:00:00Z") });
assert.ok(demo.orders.length > 0, "demo builds orders");
const shaped = demo.orders.filter((o) => NEW_ORDER.test(o.reference)).length;
assert.equal(shaped, demo.orders.length, `every demo order uses the strengthened reference (${shaped}/${demo.orders.length})`);
for (const o of demo.orders) assert.ok(ORDER_REF.test(o.reference), `demo order validates against ORDER_REF: ${o.reference}`);

console.log("Reference entropy + back-compatibility checks passed");
console.log(`  keyspace/day  : ${DAILY_KEYSPACE.toLocaleString()} (was 9,000)`);
console.log(`  ${GUESSES.toLocaleString()}-req sweep : p(hitting one given order) = ${(pHit * 100).toFixed(4)}%`);
console.log(`  demo orders   : ${shaped}/${demo.orders.length} on the strengthened shape`);
