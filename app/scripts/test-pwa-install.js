#!/usr/bin/env node
'use strict';
/* ============================================================================
   test-pwa-install.js — the "Add to home screen" pop-up.

   Two things are worth testing here:

   1. HONESTY PER PLATFORM. Only a browser that fired `beforeinstallprompt`
      can install in one tap. An iPhone, a desktop browser and a link opened
      inside WhatsApp cannot — so on those the sheet must show the real taps
      instead of a button that does nothing. A green "Install app" button on
      iOS would be a lie the customer discovers with their own thumbs.

   2. IT IS ACTUALLY WIRED UP. A prompt nobody can receive is decoration: every
      public page must link the manifest and load pwa.js, the manifest must stay
      installable, and the service worker must precache both.

   Runs assets/js/pwa.js in a stubbed DOM (same technique as
   test-home-carousel.js) — no browser, no dependencies.
   ============================================================================ */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PWA_SRC = fs.readFileSync(path.join(ROOT, 'assets/js/pwa.js'), 'utf8');

const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const WHATSAPP_ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A546B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 WhatsApp/2.24.1';
const FB_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.0]';
const DESKTOP_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

let checks = 0;
let fails = 0;
function ok(cond, msg) {
  checks++;
  if (cond) console.log('  ✔ ' + msg);
  else { fails++; console.log('  ✘ FAIL  ' + msg); }
}
const section = (t) => console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 62 - t.length)));

/* -------------------------------------------------------------------------- */
/* Stub DOM — just enough of a browser for pwa.js, and fully deterministic.   */
/* -------------------------------------------------------------------------- */
function makeWorld({ ua = IOS, path_ = '/index.html', standalone = false, stylesheets = ['/assets/css/style.css'], online = true, store = {}, session = {}, swWaiting = false } = {}) {
  const timers = [];
  const winListeners = {};
  const docListeners = {};

  function node(tag, extra) {
    const el = Object.assign({
      tag, children: [], style: {}, dataset: {}, attrs: {},
      className: '', textContent: '', _html: '',
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
        contains(c) { return this._s.has(c); }, toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k] !== undefined ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.removed = true; },
      addEventListener(ev, fn) { (this._l = this._l || {})[ev] = (this._l[ev] || []).concat(fn); },
      removeEventListener() {},
      dispatch(ev, arg) { ((this._l || {})[ev] || []).forEach((fn) => fn(arg)); },
      focus() { this.focused = true; },
      querySelector() { return this._stub || (this._stub = node('stub')); },
      querySelectorAll() { return [node('stub'), node('stub')]; },
    }, extra || {});
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,   // sheetNode() overrides it to mirror the DOM's re-render
      get() { return this._html; },
      set(v) { this._html = String(v); },
    });
    return el;
  }

  /* The sheet container: its querySelector returns per-selector stub buttons so
     the test can click the real handlers pwa.js attached. Re-setting innerHTML
     throws the stubs away, exactly like the DOM throws away the old nodes. */
  function sheetNode() {
    const el = node('div');
    let stubs = {};
    el.querySelector = (sel) => (stubs[sel] = stubs[sel] || node('button'));
    el.querySelectorAll = (sel) => (stubs[sel + ':all'] = stubs[sel + ':all'] || [node('button'), node('button')]);
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._html,
      set(v) { el._html = String(v); stubs = {}; },
    });
    return el;
  }

  const head = node('head');
  const body = node('body');
  const documentElement = node('html');
  /* A footer's first column, so pwa.js can wire its permanent install button.
     querySelector says "no button yet" until pwa.js appends one for real. */
  const footerCol = node('div');
  footerCol.querySelector = () => null;
  const footerGrid = node('div');
  footerGrid.appendChild(footerCol);

  const created = [];
  const document = {
    head, body, documentElement,
    createElement(tag) { const el = tag === 'div' ? sheetNode() : node(tag); created.push(el); return el; },
    getElementById(id) { return created.find((e) => e.attrs.id === id || e.id === id) || null; },
    querySelector(sel) {
      if (sel === '.toast-wrap') return created.find((e) => e.className === 'toast-wrap') || null;
      if (sel === '.pwa-update') return created.find((e) => e.className === 'pwa-update') || null;
      if (sel === 'footer .footer-grid > div') return footerCol;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.indexOf('link[rel="stylesheet"]') === 0) {
        return stylesheets.map((href) => ({ getAttribute: () => href }));
      }
      return [];
    },
    addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); },
    removeEventListener() {},
  };
  // createElement('style') sets .id via property in pwa.js — mirror it into attrs
  const origCreate = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = origCreate(tag);
    let idProp;
    Object.defineProperty(el, 'id', { get: () => idProp, set: (v) => { idProp = v; el.attrs.id = v; } });
    return el;
  };

  const localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const sessionStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(session, k) ? session[k] : null),
    setItem: (k, v) => { session[k] = String(v); },
    removeItem: (k) => { delete session[k]; },
  };

  let promptCalls = 0;
  let choice = { outcome: 'accepted' };
  /* A worker parked in reg.waiting: the app must tell it to skip waiting, so
     the test can prove returning phones never stay on a stale shell. */
  const waitingWorker = { msgs: [], postMessage(m) { this.msgs.push(m); } };
  /* What a real beforeinstallprompt event looks like to pwa.js: preventDefault()
     plus prompt()/userChoice. The handler stores the event itself, so the stub
     must be the event. */
  const deferred = { preventDefault() {}, prompt: () => { promptCalls++; }, userChoice: Promise.resolve(choice) };

  const navigator = {
    userAgent: ua, onLine: online, platform: /iPhone|iPad/.test(ua) ? 'iPhone' : 'Win32',
    maxTouchPoints: /iPhone|iPad|Android/.test(ua) ? 5 : 0,
    standalone: standalone === 'ios' ? true : false,
    serviceWorker: {
      register: () => Promise.resolve({ waiting: swWaiting ? waitingWorker : null, installing: null, addEventListener() {} }),
      addEventListener() {}, getRegistration: () => Promise.resolve({}),
    },
  };

  const window = {
    navigator,
    location: { pathname: path_ },
    matchMedia: (q) => ({
      matches: standalone === true && /display-mode/.test(q) ? true : false,
      addEventListener() {},
    }),
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); },
    removeEventListener() {},
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    localStorage, sessionStorage,
  };

  const context = {
    window, document, navigator, localStorage, sessionStorage,
    location: window.location,
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    console: { warn() {}, info() {}, log() {} },
    Promise, Date, Number, String, Array, Object, Math, Set, RegExp, JSON,
  };
  context.window.window = window;
  context.globalThis = context;
  vm.runInNewContext(PWA_SRC, context);

  const find = (className) => created.filter((e) => e.className === className).pop();
  const sheet = () => find('vd-inst');
  return {
    window, document, timers, created, store, session, footerCol,
    winListeners, docListeners,
    sheet,
    sheetHtml: () => (sheet() ? sheet()._html : ''),
    click: (sel) => sheet().querySelector(sel).dispatch('click'),
    fire: (ev, arg) => (winListeners[ev] || []).forEach((fn) => fn(arg || {})),
    fireDoc: (ev, arg) => (docListeners[ev] || []).forEach((fn) => fn(arg || {})),
    fireInstallPrompt: () => (winListeners.beforeinstallprompt || []).forEach((fn) => fn(deferred)),
    arm: () => timers.filter((t) => t.ms >= 1500).forEach((t) => t.fn()),
    promptCalls: () => promptCalls,
    deferred,
    setChoice: (outcome) => { choice = { outcome }; deferred.userChoice = Promise.resolve(choice); },
    styles: () => created.filter((e) => e.attrs.id === 'vd-pwa-style').map((e) => e._html || e.textContent).join(''),
    swWaiting: waitingWorker,
  };
}

/* Some paths (the native prompt's userChoice) resolve on a microtask, so the
   assertions run inside an async main. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {

section('iPhone / Safari — no beforeinstallprompt exists');
{
  const w = makeWorld({ ua: IOS, path_: '/index.html' });
  w.fire('scroll');           // engagement
  w.arm();                    // 12s arming timer + post-load re-check
  const html = w.sheetHtml();
  ok(!!w.sheet(), 'the sheet pops up on an iPhone');
  ok(/Add Valmont Data to your home screen/.test(html), 'it asks for the home screen, in plain words');
  ok(/Share/.test(html) && /Add to Home Screen/.test(html), 'it gives the real Safari steps (Share → Add to Home Screen)');
  const stepsBlock = /<div class="vd-inst-steps">([\s\S]*?)<\/div>/.exec(html);
  ok(!!stepsBlock && (stepsBlock[1].match(/<li>/g) || []).length === 3, 'exactly three numbered taps');
  ok(/>Got it</.test(html) && !/>Install app</.test(html), 'no button pretends to install on iOS — the CTA is "Got it"');
  ok(/Safari only/.test(html), 'it says why: iPhone installs from Safari only');
  ok(w.promptCalls() === 0, 'nothing calls a prompt that iOS does not have');
}

section('iPhone link opened inside WhatsApp / Facebook');
{
  for (const [name, agent] of [['WhatsApp', WHATSAPP_ANDROID], ['Facebook', FB_IPHONE]]) {
    const w = makeWorld({ ua: agent, path_: '/bundles/mtn/10gb.html' });
    w.fire('touchstart'); w.arm();
    const html = w.sheetHtml();
    ok(!!w.sheet(), name + ': the sheet still appears');
    ok(/Open in Chrome|Open in Safari/.test(html), name + ': it tells them to leave the in-app browser first');
    ok(/in-app browsers cannot install/.test(html), name + ': and says plainly why');
  }
}

section('Android Chrome — beforeinstallprompt is available');
{
  const w = makeWorld({ ua: ANDROID_CHROME, path_: '/index.html' });
  w.fire('scroll'); w.arm();
  ok(/Chrome/.test(w.sheetHtml()) && /Add to Home screen/.test(w.sheetHtml()), 'before the event: manual Chrome menu steps, not a dead button');

  w.fireInstallPrompt();
  const html = w.sheetHtml();
  ok(/>Install app</.test(html), 'once the browser offers the prompt, the sheet upgrades to one-tap "Install app"');
  ok(!/vd-inst-steps/.test(html), 'and drops the manual steps — one tap is enough');

  w.click('[data-vd-go]');
  ok(w.promptCalls() === 1, 'tapping it calls the native install prompt exactly once');
}

section('Desktop Chrome');
{
  const w = makeWorld({ ua: DESKTOP_CHROME, path_: '/store.html' });
  w.fire('click'); w.arm();
  ok(/install icon/.test(w.sheetHtml()), 'it points at the address-bar install icon');
  w.fireInstallPrompt();
  ok(/>Install app</.test(w.sheetHtml()), 'with a real prompt available it offers one-tap install');
}

section('When it must stay quiet');
{
  const installed = makeWorld({ ua: IOS, standalone: true });
  installed.fire('scroll'); installed.arm();
  ok(!installed.sheet(), 'already installed (display-mode: standalone) → no pop-up');

  const iosApp = makeWorld({ ua: IOS, standalone: 'ios' });
  iosApp.fire('scroll'); iosApp.arm();
  ok(!iosApp.sheet(), 'already installed (iOS navigator.standalone) → no pop-up');

  for (const p of ['/admin.html', '/otp.html', '/signin.html', '/website-payment.html', '/offline.html']) {
    const w = makeWorld({ ua: IOS, path_: p });
    w.fire('scroll'); w.arm();
    ok(!w.sheet(), p + ' is mid-task → no pop-up');
  }

  const dismissed = makeWorld({ ua: IOS, store: { 'vd-install-dismissed': String(Date.now() - 3600 * 1000) } });
  dismissed.fire('scroll'); dismissed.arm();
  ok(!dismissed.sheet(), 'a firm answer an hour ago → the 1-day cool-off holds');

  const cooled = makeWorld({ ua: IOS, store: { 'vd-install-dismissed': String(Date.now() - 2 * 24 * 3600 * 1000) } });
  cooled.fire('scroll'); cooled.arm();
  ok(!!cooled.sheet(), '…two days later the cool-off is over and it may ask again');

  const fresh = makeWorld({ ua: IOS, store: { 'vd-install-dismissed': String(Date.now() - 8 * 24 * 3600 * 1000) } });
  fresh.fire('scroll'); fresh.arm();
  ok(!!fresh.sheet(), '…and a week-old mute written by an older version has long expired');

  const impatient = makeWorld({ ua: IOS });
  impatient.fire('scroll');
  ok(!impatient.sheet(), 'engagement alone is not enough — the first 12 seconds are theirs');
  impatient.arm();
  ok(!!impatient.sheet(), 'armed + engaged → it appears');

  const driveBy = makeWorld({ ua: IOS });
  driveBy.arm();
  ok(!driveBy.sheet(), 'a visitor who never touches the page is not interrupted');

  const secondPage = makeWorld({ ua: IOS, session: { 'vd-install-views': '1' } });
  secondPage.arm();
  ok(!!secondPage.sheet(), 'second page view in the session counts as interest');

  const splash = makeWorld({ ua: IOS });
  splash.document.documentElement.classList.add('is-welcoming');
  splash.fire('scroll'); splash.arm();
  ok(!splash.sheet(), 'the index.html brand splash is never covered');
}

section('Dismiss, escape and the public handle');
{
  const w = makeWorld({ ua: IOS });
  w.fire('scroll'); w.arm();
  w.click('[data-vd-later]');
  ok(w.sheet().removed === true, '"Remind me next visit" closes the sheet');
  ok(!w.store['vd-install-dismissed'], '…on iOS that is session-only: it returns on the next visit');

  const w2 = makeWorld({ ua: ANDROID_CHROME });
  w2.fireInstallPrompt(); w2.fire('scroll'); w2.arm();
  w2.click('[data-vd-later]');
  ok(!w2.store['vd-install-dismissed'], '"Not now" on a real install offer is session-only too');
  const w2next = makeWorld({ ua: ANDROID_CHROME, session: {} });
  w2next.fireInstallPrompt(); w2next.fire('scroll'); w2next.arm();
  ok(!!w2next.sheet(), '…so the one-tap offer is back on the next visit');

  const w3 = makeWorld({ ua: IOS, path_: '/admin.html' });
  ok(typeof w3.window.vdInstall.open === 'function', 'window.vdInstall.open() exists on every page');
  w3.window.vdInstall.open(true);
  ok(!!w3.sheet(), 'so any button can offer the install sheet on purpose, even where it is suppressed');
  ok(w3.window.vdInstall.installed() === false, 'vdInstall.installed() reports install state');
  ok(typeof w3.window.vdInstall.mode() === 'string', 'vdInstall.mode() names the install path this device can take');

  const w4 = makeWorld({ ua: IOS });
  w4.fire('scroll'); w4.arm();
  w4.fireDoc('keydown', { key: 'Escape' });
  ok(w4.sheet().removed === true, 'Escape closes the sheet');
  ok(!w4.store['vd-install-dismissed'], 'closing it by hand is session-only too');
}

section('Styles travel with the script');
{
  const themed = makeWorld({ ua: IOS });
  const css = themed.styles();
  ok(/\.vd-inst-sheet/.test(css), 'the sheet injects its own stylesheet (no dependency on style.css)');
  ok(/@media \(min-width: 620px\)/.test(css), 'bottom sheet on a phone, centred dialog on a desktop');
  ok(/prefers-reduced-motion/.test(css), 'respects reduced motion');
  ok(!/\.pwa-update/.test(css), 'does not duplicate the shared theme when style.css is loaded');

  const bare = makeWorld({ ua: IOS, path_: '/store.html', stylesheets: [] });
  ok(/\.pwa-update/.test(bare.styles()) && /\.conn-pill/.test(bare.styles()),
    'store.html/storefront.html load no style.css → the toast, update bar and offline pill get a fallback look');
}

section('Every public page can actually receive the prompt');
{
  const pages = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.html')) pages.push(path.relative(ROOT, full));
    }
  })(ROOT);

  const missingManifest = [];
  const missingScript = [];
  const missingIcon = [];
  for (const rel of pages) {
    if (rel === 'offline.html') continue;   // must stay dependency-free
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (!/rel=["']manifest["']/.test(html)) missingManifest.push(rel);
    if (!/assets\/js\/pwa\.js/.test(html)) missingScript.push(rel);
    if (!/apple-touch-icon/.test(html)) missingIcon.push(rel);
  }
  ok(pages.length > 50, 'audited ' + pages.length + ' pages');
  ok(missingManifest.length === 0, 'every page links the web app manifest' + (missingManifest.length ? ' — missing: ' + missingManifest.join(', ') : ''));
  ok(missingScript.length === 0, 'every page loads assets/js/pwa.js' + (missingScript.length ? ' — missing: ' + missingScript.join(', ') : ''));
  ok(missingIcon.length === 0, 'every page has an apple-touch-icon for the home-screen image' + (missingIcon.length ? ' — missing: ' + missingIcon.join(', ') : ''));

  const offline = fs.readFileSync(path.join(ROOT, 'offline.html'), 'utf8');
  ok(!/assets\/js\/pwa\.js/.test(offline), 'offline.html stays a standalone page with no script dependency');
}

section('manifest.json stays installable');
{
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  ok(m.name === 'Valmont Data' && !!m.short_name, 'name + short_name present');
  ok(m.start_url === '/' && m.scope === '/', 'start_url and scope present');
  ok(m.display === 'standalone', 'display: standalone (no browser chrome)');
  ok(m.background_color && m.theme_color, 'splash colours present');
  const sizes = m.icons.map((i) => i.sizes);
  ok(sizes.some((s) => /^512x512$/.test(s)), 'a 512×512 icon is declared');
  ok(m.icons.some((i) => i.purpose === 'maskable'), 'a maskable icon is declared (Android adapts it to the launcher shape)');
  ok(m.icons.every((i) => fs.existsSync(path.join(ROOT, i.src.split('?')[0]))), 'every declared icon file exists on disk');
}

section('The service worker precaches the install path');
{
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  ok(/'\/assets\/js\/pwa\.js'/.test(sw), 'pwa.js is in the precached app shell');
  ok(/'\/manifest\.json'/.test(sw), 'manifest.json is in the precached app shell');
  ok(/CACHE_NAME = 'valmontdata-v(\d+)'/.test(sw), 'the cache is versioned, so a changed shell replaces the old one');
  ok(/addEventListener\('fetch'/.test(sw), 'it has a fetch handler (an installability requirement)');
  const version = Number(/CACHE_NAME = 'valmontdata-v(\d+)'/.exec(sw)[1]);
  const styleCss = fs.readFileSync(path.join(ROOT, 'assets/css/style.css'), 'utf8');
  ok(!/\.pwa-install\b/.test(styleCss), 'the retired install bar is gone from style.css (the sheet styles itself)');
  ok(version >= 37, 'cache bumped to v' + version + ' for the new shell');
}

section('Once per visit — "remind me next visit" means the next visit');
{
  const session = {};   // one browser tab browsing several pages
  const p1 = makeWorld({ ua: IOS, path_: '/index.html', session });
  p1.fire('scroll'); p1.arm();
  ok(!!p1.sheet(), 'page 1: the sheet appears');
  p1.click('[data-vd-later]');
  ok(!p1.store['vd-install-dismissed'], 'page 1: a soft dismissal never mutes across visits');

  const p2 = makeWorld({ ua: IOS, path_: '/bundles/mtn/10gb.html', session });
  p2.fire('scroll'); p2.arm();
  ok(!p2.sheet(), 'page 2 of the same visit: it does not nag again');

  const p3 = makeWorld({ ua: IOS, path_: '/about.html', session: {} });
  p3.fire('scroll'); p3.arm();
  ok(!!p3.sheet(), 'a later visit (new session) may ask again');
}

section('The footer keeps a permanent way back in');
{
  const w = makeWorld({ ua: IOS, path_: '/index.html' });
  const btn = w.footerCol.children.find((c) => c.attrs['data-vd-footer-install'] !== undefined);
  ok(!!btn, 'every footer gets an "Add to Home Screen" button from pwa.js');
  ok(!!btn && /Add to Home Screen/.test(btn.innerHTML), '…labelled in plain words, not a dead link');
  btn.dispatch('click');
  ok(!!w.sheet(), 'tapping it opens the sheet on demand — even before the 12s arm');

  const installed = makeWorld({ ua: IOS, standalone: true });
  ok(installed.footerCol.children.length === 0, 'an already-installed app gets no footer button');

  ok(/\.vd-footer-install/.test(w.styles()), 'the footer button ships its own styling');
}

section('A returning phone never stays on a stale shell');
{
  const w = makeWorld({ ua: IOS, swWaiting: true });
  await tick();   // register() resolves on a microtask
  ok(w.swWaiting.msgs.some((m) => m.type === 'SKIP_WAITING'),
    'a waiting worker is activated straight away — no "Update" tap, no stale code');

  const calm = makeWorld({ ua: IOS });
  await tick();
  ok(calm.swWaiting.msgs.length === 0, 'with nothing waiting, nothing is forced');
}

section('A declined native prompt is a real "no"');
{
  const w = makeWorld({ ua: ANDROID_CHROME, path_:'/index.html' });
  w.fireInstallPrompt(); w.fire('scroll'); w.arm();
  ok(/>Install app</.test(w.sheetHtml()), 'the one-tap offer is on screen');
  w.setChoice('dismissed');
  w.click('[data-vd-go]');
  await tick();
  ok(w.sheet().removed === true, 'turning down the browser dialog closes our sheet');
  ok(!!w.store['vd-install-dismissed'], 'and cools off for a day — it does not chase them with manual steps');
}

console.log('\n' + '─'.repeat(62));
if (fails) { console.log(`PWA INSTALL SUITE: ${fails} of ${checks} checks FAILED`); process.exit(1); }
console.log(`PWA INSTALL SUITE: all ${checks} checks passed`);

})().catch((err) => { console.error(err); process.exit(1); });
