(function () {
  'use strict';
  const form = document.getElementById('websiteRequest');
  const networkError = document.getElementById('networkError');
  const error = document.getElementById('paymentError');
  const button = document.getElementById('depositButton');
  const pending = document.getElementById('pendingLink');
  const whatsappReady = document.getElementById('whatsappReady');
  const whatsappLink = document.getElementById('whatsappLink');
  const checkoutFallback = document.getElementById('checkoutFallback');
  const checkoutLink = document.getElementById('checkoutLink');
  const storageKey = 'vd_website_deposit_reference';
  let reference = sessionStorage.getItem(storageKey);
  function showReference() {
    if (!reference) return;
    document.getElementById('pendingReference').textContent = reference;
    document.getElementById('pendingStatus').href = '/website-payment.html?reference=' + encodeURIComponent(reference);
    pending.hidden = false;
  }
  showReference();
  /* 40-40-20: show exactly what is due now, per package, before Continue. */
  const FULL = { Starter: 3500, Popular: 5000, 'Auto-Sell': 6500 };
  const cedis = (n) => 'GH₵' + Number(n).toLocaleString('en-US');
  const planFor = (pkg) => FULL[pkg] ? { full: FULL[pkg], now: FULL[pkg] * 0.4, mid: FULL[pkg] * 0.4, final: FULL[pkg] * 0.2 } : null;
  function refreshPlan() {
    const checked = form.querySelector('[name="package"]:checked');
    const plan = planFor(checked ? checked.value : '');
    const line = document.getElementById('dueNowLine');
    if (line) line.innerHTML = plan
      ? 'Due now (40%): <b>' + cedis(plan.now) + '</b> of ' + cedis(plan.full) + ' — then ' + cedis(plan.mid) + ' (40%) at first-draft approval and ' + cedis(plan.final) + ' (20%) on delivery.'
      : 'Select a package to see exactly what is due now.';
    const put = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    put('consentNow', plan ? cedis(plan.now) : '—');
    put('consentMid', plan ? cedis(plan.mid) : '—');
    put('consentFinal', plan ? cedis(plan.final) : '—');
  }
  form.addEventListener('change', (e) => { if (e.target && e.target.name === 'package') refreshPlan(); });
  refreshPlan();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const networks = data.getAll('networks');
    if (!networks.length) { networkError.hidden = false; form.querySelector('[name="networks"]').focus(); return; }
    networkError.hidden = true; error.hidden = true;
    if (!data.get('consent')) {
      error.textContent = 'Please confirm the deposit and balance terms before continuing.';
      error.hidden = false; form.querySelector('[name="consent"]').focus(); return;
    }
    if (reference) {
      error.textContent = 'You already have a request in progress. Check its status before paying again.';
      error.hidden = false; showReference(); return;
    }
    // Reference: WD-261208-4821-a3f9 — date, four digits, four hex.
    // The random tail is the secret: both status endpoints are unauthenticated
    // and keyed on the reference alone, so four digits (9,000 candidates a day)
    // would be enumerable. The hex suffix takes that to ~590M a day.
    // Mirror of genWebsiteReference() in lib/ids.js — keep the two in sync.
    const stamp = new Date();
    const yymmdd = String(stamp.getFullYear()).slice(2) + String(stamp.getMonth() + 1).padStart(2, '0') + String(stamp.getDate()).padStart(2, '0');
    const rand = new Uint8Array(4); crypto.getRandomValues(rand);
    const digits = 1000 + (((rand[0] << 8) | rand[1]) % 9000);
    const hex = (((rand[2] << 8) | rand[3]) & 0xffff).toString(16).padStart(4, '0');
    reference = 'WD-' + yymmdd + '-' + digits + '-' + hex;
    sessionStorage.setItem(storageKey, reference);
    button.disabled = true;
    const payload = { reference, networks };
    for (const key of ['package', 'name', 'phone', 'business', 'domain', 'colours', 'features', 'notes']) payload[key] = data.get(key) || '';
    // The server enforces this too: a box ticked in a browser is not the same
    // thing as consent on record with the request. See lib/website-deposits.js.
    payload.consent = Boolean(data.get('consent'));
    const value = (key) => String(payload[key] || '').trim();
    const message = [
      'Hello Valmont Data, I would like to request a data website.', '',
      'Package: ' + value('package'),
      'Payment plan: 40-40-20 — ' + (planFor(value('package'))
        ? cedis(planFor(value('package')).now) + ' due now, ' + cedis(planFor(value('package')).mid) + ' at first draft, ' + cedis(planFor(value('package')).final) + ' on delivery'
        : '40% due now, 40% at first draft, 20% on delivery'),
      'Name: ' + value('name'),
      'Contact number: ' + value('phone'),
      'Business or website name: ' + value('business'),
      'Preferred domain: ' + (value('domain') || 'Not specified'),
      'Brand colours: ' + value('colours'),
      'Networks: ' + networks.join(', '),
      'Website features: ' + (value('features') || 'Not specified'),
      'Additional details: ' + (value('notes') || 'Not specified'),
      'Request reference: ' + reference, '',
      'My 40% kickoff payment is handled separately through Valmont-Pay. Please check its status using the reference.',
      'I will attach my logo here if I have one.'
    ].join('\n');
    whatsappLink.href = 'https://wa.me/233542451578?text=' + encodeURIComponent(message);
    whatsappReady.hidden = false;
    checkoutFallback.hidden = true;
    // Open the chat during the user gesture so popup blockers do not intercept it.
    // No message is sent until the customer presses Send in WhatsApp.
    let opened = false;
    let popup = null;
    try {
      popup = window.open('', '_blank');
      if (popup) {
        popup.opener = null;
        popup.location.replace(whatsappLink.href);
        opened = true;
      }
    } catch (_) {
      if (popup) try { popup.close(); } catch (_) { /* already closed */ }
    }
    try {
      const res = await fetch('/api/website-deposits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await res.json();
      if (!res.ok) {
        if (res.status === 400 || (res.status === 503 && !result.reference && result.error === 'Deposit checkout is not configured yet. Please contact us before paying.')) {
          sessionStorage.removeItem(storageKey); reference = null;
        }
        throw new Error(result.error || 'Checkout could not be confirmed.');
      }
      const destination = result.checkout_url || '/website-payment.html?reference=' + encodeURIComponent(reference);
      if (opened) {
        window.location.assign(destination);
      } else {
        // Keep both actions available rather than losing the WhatsApp link if a popup was blocked.
        checkoutLink.href = destination;
        checkoutFallback.hidden = false;
        showReference();
      }
    } catch (err) {
      error.textContent = err.message + (reference ? ' Keep your reference and contact us before paying again.' : '');
      error.hidden = false; showReference(); button.disabled = false;
    }
  });
})();
