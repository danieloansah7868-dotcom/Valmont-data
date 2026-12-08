/* ============================================================================
   Valmont Data — PWA bootstrap (self-contained, loaded on every page).
   ----------------------------------------------------------------------------
   • registers the service worker (app shell + offline, see /sw.js)
   • pops up an "Add to home screen" sheet so customers can install the app
   • notifies when a new app version is ready and offers one-tap refresh
   • shows a connection pill when the user goes offline (and a toast on return)
   • keeps a permanent "Add to Home Screen" button in every page footer, so the
     offer is one scroll away even on a visit where the pop-up stays quiet

   THE INSTALL SHEET, HONESTLY
   ---------------------------
   Only Chrome/Edge/Samsung Internet/Desktop Chrome fire `beforeinstallprompt`,
   which is the only event that can install an app in one tap. iOS Safari never
   fires it — no web page can open the Share sheet for you — so on an iPhone the
   sheet shows the three real taps instead of a button that pretends to work.
   The same applies to links opened inside WhatsApp/Facebook/Instagram: those
   in-app browsers cannot install anything, so the sheet says "open in your
   browser first" rather than offering a dead button.

   Everything is styled by an injected <style> block, so the sheet looks right
   on pages that do not load assets/css/style.css (store.html, storefront.html)
   and at any folder depth. Only assets/js/pwa.js has to be included.

   Public handle: window.vdInstall → { open(force), close(), mode(), installed() }
   Any button on the site can offer it again with onclick="vdInstall.open(true)".
   ============================================================================ */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* tiny toast — same DOM contract as storefront.js's toast()          */
  /* ------------------------------------------------------------------ */
  function toast(html, isErr, ms) {
    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    const t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : '');
    t.innerHTML = html;
    wrap.appendChild(t);
    setTimeout(() => t.remove(), ms || 4500);
  }

  /* ------------------------------------------------------------------ */
  /* install sheet                                                      */
  /* ------------------------------------------------------------------ */
  const DISMISS_KEY = 'vd-install-dismissed';   // timestamp of a firm answer (cool-off below)
  const VIEWS_KEY = 'vd-install-views';         // page views this session
  const SHOWN_KEY = 'vd-install-shown';         // already offered this session
  /* Cadence: the sheet may ask once per visit, every visit. A soft "not now"
     (×, backdrop, Escape, "Not now", "Remind me next visit") rests only for the
     current visit, so it is back on the next one. Only a firm answer — "Got it"
     after reading the steps, or turning down the browser's own install dialog —
     buys a short cool-off, and one day is plenty. */
  const REASK_MS = 24 * 3600 * 1000;
  const ARM_MS = 12000;                         // never interrupt the first 12s
  const ICON = '/assets/img/valmont-data-favicon.png?v=2';

  /* Mid-task pages: an install pop-up here would cost a sale or a login. */
  const SKIP_PAGES = [
    /(^|\/)admin\.html$/,
    /(^|\/)offline\.html$/,
    /(^|\/)otp\.html$/,
    /(^|\/)signin\.html$/,
    /(^|\/)signup\.html$/,
    /(^|\/)website-payment\.html$/,
    /(^|\/)build-your-website\.html$/,
  ];

  const ua = () => String(navigator.userAgent || '');
  const isIOS = () => /iphone|ipad|ipod/i.test(ua()) ||
    (navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1); // iPadOS 13+
  const isAndroid = () => /android/i.test(ua());
  const isMobile = () => isIOS() || isAndroid() || /mobile/i.test(ua());
  /* Link tapped inside WhatsApp/Facebook/Instagram/Telegram → in-app browser. */
  const isInAppBrowser = () => /(?:^|[^a-z])(?:wv|whatsapp|fbav|fb_iab|fban|fbios|instagram|telegram|tiktok|twitter|line\/)(?:[^a-z]|$)/i.test(ua());
  const isSafari = () => /safari/i.test(ua()) && !/chrome|crios|chromium|android|edg|opr\//i.test(ua());

  const readStore = (key) => { try { return localStorage.getItem(key); } catch (e) { return null; } };
  const writeStore = (key, value) => { try { localStorage.setItem(key, String(value)); } catch (e) { /* private mode */ } };

  const isStandalone = () =>
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    window.navigator.standalone === true; // iOS Safari home-screen web app

  let deferredPrompt = null;
  let sheet = null;
  let armed = false;
  let engaged = false;
  let views = 0;
  /* Session-scoped, not page-scoped: a visitor who browses five pages must not
     get the same sheet five times, and "Remind me next visit" has to mean the
     next visit rather than the next click. sessionStorage survives navigation
     inside the tab and dies with it, which is exactly that meaning. */
  let shownThisSession = false;
  try {
    views = Number(sessionStorage.getItem(VIEWS_KEY) || 0) + 1;
    sessionStorage.setItem(VIEWS_KEY, String(views));
    shownThisSession = sessionStorage.getItem(SHOWN_KEY) === '1';
  } catch (e) { views = 1; }
  const markShown = () => {
    shownThisSession = true;
    try { sessionStorage.setItem(SHOWN_KEY, '1'); } catch (e) { /* private mode */ }
  };
  let dismissedAt = Number(readStore(DISMISS_KEY)) || 0;

  /** Which install path this device can actually take. */
  function installMode() {
    if (deferredPrompt) return 'prompt';          // one tap — the browser does it
    if (isInAppBrowser()) return 'in-app';        // must leave the in-app browser
    if (isIOS()) return 'ios';                    // Safari Share sheet, 3 taps
    if (isAndroid()) return 'android';            // Chrome ⋮ → Add to Home screen
    return 'desktop';                             // address-bar install icon
  }

  const COPY = {
    prompt: {
      steps: [],
      go: 'Install app',
      later: 'Not now',
      note: 'Installs straight from your browser — no app store, no download wait.',
    },
    ios: {
      steps: [
        ['Tap the <b>Share</b> button in the Safari bar', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5"/><path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/></svg>'],
        ['Scroll and tap <b>Add to Home Screen</b>', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'],
        ['Tap <b>Add</b> — the icon lands on your home screen', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5 10-11"/></svg>'],
      ],
      go: 'Got it',
      later: 'Remind me next visit',
      note: 'iPhone installs from Safari only — Chrome and Facebook links cannot add the icon.',
    },
    android: {
      steps: [
        ['Tap the <b>⋮ menu</b> at the top right of Chrome', '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>'],
        ['Tap <b>Add to Home screen</b> or <b>Install app</b>', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'],
        ['Tap <b>Add</b> to confirm', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5 10-11"/></svg>'],
      ],
      go: 'Got it',
      later: 'Remind me next visit',
      note: 'Chrome usually offers to install by itself after a couple of visits.',
    },
    'in-app': {
      steps: [
        ['Tap <b>⋮</b> (or <b>•••</b>) in this app\'s browser', '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>'],
        ['Choose <b>Open in Chrome</b> or <b>Open in Safari</b>', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>'],
        ['Then add Valmont Data to your home screen from there', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'],
      ],
      go: 'Got it',
      later: 'Remind me next visit',
      note: 'You opened this link inside another app — in-app browsers cannot install apps.',
    },
    desktop: {
      steps: [
        ['Click the <b>install icon</b> at the right of the address bar', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="12" rx="2"/><path d="M12 9v5m0 0l-2-2m2 2l2-2M8 20h8"/></svg>'],
        ['Click <b>Install</b> in the pop-up', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5 10-11"/></svg>'],
      ],
      go: 'Got it',
      later: 'Remind me next visit',
      note: 'Installed as a window of its own — no browser tabs, opens in one click.',
    },
  };

  const PERKS = [
    ['One tap to buy data', 'MTN, Telecel and AirtelTigo straight from your home screen.'],
    ['Looks like a real app', 'Full screen with its own icon — no app store, no download.'],
    ['Opens instantly', 'The shop shell is cached on your phone, so it opens at once — live prices still need a signal.'],
  ];

  /* ------------------------------------------------------------------ */
  /* injected stylesheet — self-contained on purpose (see header)       */
  /* ------------------------------------------------------------------ */

  /* Mirrors .toast-wrap/.toast/.pwa-update/.conn-pill/.btn from
     assets/css/style.css, used only on the two pages that do not load it. */
  const FALLBACK_CSS = `
.toast-wrap { position: fixed; bottom: 22px; right: 22px; z-index: 200; display: grid; gap: 10px; }
.toast { background: #0e2444; border: 1px solid rgba(248,250,252,0.22); border-left: 4px solid #d9772a; color: #dbe4f2; font-size: 14px; padding: 13px 16px; border-radius: 12px; max-width: 330px; box-shadow: 0 16px 40px rgba(0,0,0,0.45); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.toast.err { border-left-color: #ff5c4d; }
.pwa-update { position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 220; width: min(460px, calc(100vw - 32px)); background: #0e2444; border: 1px solid rgba(248,250,252,0.22); border-left: 4px solid #2fe68f; border-radius: 14px; padding: 12px 14px; box-shadow: 0 18px 48px rgba(0,0,0,0.5); display: flex; gap: 10px; align-items: center; font-size: 13.5px; color: #dbe4f2; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.pwa-update b { color: #fff; white-space: nowrap; }
.conn-pill { position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 210; background: #ff5c4d; color: #fff; font-size: 13px; font-weight: 700; padding: 10px 18px; border-radius: 999px; box-shadow: 0 10px 30px rgba(0,0,0,0.45); display: flex; align-items: center; gap: 8px; white-space: nowrap; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.pwa-update .btn { font: inherit; font-size: 13px; font-weight: 700; padding: 8px 14px; border-radius: 10px; cursor: pointer; border: 1.5px solid rgba(248,250,252,0.22); background: transparent; color: #dbe4f2; }
.pwa-update .btn-orange { background: #d9772a; border-color: #d9772a; color: #1a0f00; }
@media (max-width: 720px) { .pwa-update { bottom: calc(86px + env(safe-area-inset-bottom, 0px)); } }
`;

  function injectStyles() {
    if (document.getElementById('vd-pwa-style')) return;
    const style = document.createElement('style');
    style.id = 'vd-pwa-style';
    style.textContent = `
.vd-inst { position: fixed; inset: 0; z-index: 4000; display: flex; align-items: flex-end; justify-content: center; }
.vd-inst[hidden] { display: none; }
.vd-inst-back { position: absolute; inset: 0; background: rgba(4, 10, 24, 0.66); backdrop-filter: blur(3px); animation: vd-inst-fade 0.22s ease both; }
.vd-inst-sheet {
  position: relative; width: min(440px, 100%); max-height: 92vh; overflow: auto;
  background: linear-gradient(178deg, #12305c 0%, #0b1f3a 42%, #091a31 100%);
  color: #f2f6fc; border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 22px 22px 0 0; padding: 20px 20px calc(20px + env(safe-area-inset-bottom, 0px));
  box-shadow: 0 -18px 60px rgba(0, 0, 0, 0.55); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  animation: vd-inst-up 0.32s cubic-bezier(0.16, 1, 0.3, 1) both;
}
.vd-inst-grip { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); width: 42px; height: 4px; border-radius: 999px; background: rgba(255, 255, 255, 0.24); }
.vd-inst-x {
  position: absolute; top: 12px; right: 12px; width: 32px; height: 32px; border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.07); color: #dbe5f5;
  font-size: 18px; line-height: 1; cursor: pointer; display: grid; place-items: center; padding: 0;
}
.vd-inst-x:hover { background: rgba(255, 255, 255, 0.16); }
.vd-inst-head { display: flex; align-items: center; gap: 13px; margin: 6px 34px 16px 0; }
.vd-inst-icon { width: 54px; height: 54px; border-radius: 15px; flex: none; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4); background: #fff; }
.vd-inst-kicker { margin: 0; font-size: 10.5px; font-weight: 800; letter-spacing: 0.16em; text-transform: uppercase; color: #ff9b3d; }
.vd-inst-title { margin: 3px 0 0; font-size: 18.5px; line-height: 1.28; font-weight: 800; color: #fff; }
.vd-inst-perks { list-style: none; margin: 0 0 14px; padding: 0; display: grid; gap: 9px; }
.vd-inst-perks li { position: relative; padding-left: 30px; font-size: 13.5px; line-height: 1.45; color: #cdd9ec; }
.vd-inst-perks b { color: #fff; display: block; font-size: 14px; }
.vd-inst-perks li::before {
  content: ""; position: absolute; left: 0; top: 2px; width: 20px; height: 20px; border-radius: 50%;
  background: rgba(255, 138, 30, 0.16); border: 1px solid rgba(255, 138, 30, 0.45);
}
.vd-inst-perks li::after {
  content: "✓"; position: absolute; left: 0; top: 2px; width: 20px; height: 20px;
  display: grid; place-items: center; font-size: 11px; font-weight: 900; color: #ff9b3d;
}
.vd-inst-steps { margin: 0 0 16px; padding: 14px; border-radius: 15px; background: rgba(255, 255, 255, 0.055); border: 1px solid rgba(255, 255, 255, 0.11); }
.vd-inst-steps h3 { margin: 0 0 11px; font-size: 11px; font-weight: 800; letter-spacing: 0.12em; text-transform: uppercase; color: #9fb2d0; }
.vd-inst-steps ol { list-style: none; counter-reset: vdstep; margin: 0; padding: 0; display: grid; gap: 11px; }
.vd-inst-steps li { counter-increment: vdstep; position: relative; padding-left: 30px; font-size: 13.5px; line-height: 1.45; color: #dce6f5; }
.vd-inst-steps li::before {
  content: counter(vdstep); position: absolute; left: 0; top: 0; width: 21px; height: 21px; border-radius: 50%;
  background: #ff8a1e; color: #20120a; font-size: 11.5px; font-weight: 900; display: grid; place-items: center;
}
.vd-inst-steps b { color: #fff; }
.vd-inst-glyph { display: inline-block; width: 15px; height: 15px; vertical-align: -3px; margin-left: 5px; }
.vd-inst-glyph svg { width: 15px; height: 15px; fill: none; stroke: #ff9b3d; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.vd-inst-actions { display: flex; flex-direction: column; gap: 9px; }
.vd-inst-go, .vd-inst-later {
  font: inherit; font-size: 15px; font-weight: 800; padding: 14px 18px; border-radius: 13px; cursor: pointer;
  border: 1.5px solid transparent; transition: transform 0.12s ease, background 0.12s ease;
}
.vd-inst-go { background: #ff8a1e; color: #23130a; box-shadow: 0 10px 26px rgba(255, 138, 30, 0.3); }
.vd-inst-go:hover { background: #ffa04d; transform: translateY(-1px); }
.vd-inst-later { background: transparent; border-color: rgba(255, 255, 255, 0.22); color: #c6d4e8; font-size: 13.5px; padding: 11px 16px; }
.vd-inst-later:hover { border-color: rgba(255, 255, 255, 0.4); color: #fff; }
.vd-inst-note { margin: 12px 0 0; font-size: 11.5px; line-height: 1.5; color: #8ea3c2; text-align: center; }
.vd-footer-install {
  display: inline-flex; align-items: center; gap: 7px; margin-top: 12px; padding: 10px 16px;
  border-radius: 999px; border: 1px solid rgba(255, 138, 30, 0.55); background: rgba(255, 138, 30, 0.12);
  color: #ff9b3d; font-size: 12.5px; font-weight: 800; letter-spacing: 0.02em; cursor: pointer; font-family: inherit;
}
.vd-footer-install:hover { background: rgba(255, 138, 30, 0.22); color: #ffb066; }
@media (min-width: 620px) {
  .vd-inst { align-items: center; padding: 20px; }
  .vd-inst-sheet { border-radius: 22px; padding-bottom: 22px; animation-name: vd-inst-pop; }
  .vd-inst-grip { display: none; }
  .vd-inst-actions { flex-direction: row; }
  .vd-inst-go { flex: 1; }
  .vd-inst-later { flex: none; }
}
@keyframes vd-inst-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes vd-inst-up { from { transform: translateY(28px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
@keyframes vd-inst-pop { from { transform: scale(0.96) translateY(10px); opacity: 0; } to { transform: scale(1) translateY(0); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .vd-inst-back, .vd-inst-sheet { animation: none; }
  .vd-inst-go:hover, .vd-inst-later:hover { transform: none; }
}
/* Never cover the site's own welcome splash (index.html). */
html.is-welcoming .vd-inst { display: none; }
`;
    // Two pages (store.html, storefront.html) carry their own inline theme and
    // never load assets/css/style.css — so the toast, the update bar and the
    // offline pill would arrive unstyled there. Give them the same look, but
    // only when the shared stylesheet really is absent.
    const themed = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .some((l) => /(?:^|\/)style\.css/.test(l.getAttribute('href') || ''));
    if (!themed) style.textContent += FALLBACK_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  const glyph = (svg) => '<span class="vd-inst-glyph">' + svg + '</span>';

  function sheetHtml(mode) {
    const copy = COPY[mode] || COPY.desktop;
    const steps = copy.steps.length
      ? '<div class="vd-inst-steps"><h3>How to add it</h3><ol>' +
        copy.steps.map((s) => '<li>' + s[0] + glyph(s[1]) + '</li>').join('') +
        '</ol></div>'
      : '';
    return '<div class="vd-inst-back" data-vd-close></div>' +
      '<div class="vd-inst-sheet" role="dialog" aria-modal="true" aria-labelledby="vd-inst-title">' +
        '<span class="vd-inst-grip" aria-hidden="true"></span>' +
        '<button class="vd-inst-x" type="button" data-vd-close aria-label="Close">×</button>' +
        '<div class="vd-inst-head">' +
          '<img class="vd-inst-icon" src="' + ICON + '" alt="" width="54" height="54">' +
          '<div>' +
            '<p class="vd-inst-kicker">Valmont Data · free app</p>' +
            '<h2 class="vd-inst-title" id="vd-inst-title">Add Valmont Data to your home screen</h2>' +
          '</div>' +
        '</div>' +
        '<ul class="vd-inst-perks">' +
          PERKS.map((p) => '<li><b>' + p[0] + '</b>' + p[1] + '</li>').join('') +
        '</ul>' +
        steps +
        '<div class="vd-inst-actions">' +
          '<button class="vd-inst-go" type="button" data-vd-go>' + copy.go + '</button>' +
          '<button class="vd-inst-later" type="button" data-vd-later>' + copy.later + '</button>' +
        '</div>' +
        '<p class="vd-inst-note">' + copy.note + '</p>' +
      '</div>';
  }

  function dismiss(forDays) {
    if (forDays) writeStore(DISMISS_KEY, Date.now());
    closeSheet();
  }

  function closeSheet() {
    if (!sheet) return;
    sheet.remove();
    sheet = null;
    document.removeEventListener('keydown', onKeydown);
  }

  function onKeydown(e) {
    if (e.key === 'Escape') dismiss(false);
  }

  async function primaryAction(mode) {
    if (mode === 'prompt' && deferredPrompt) {
      const prompt = deferredPrompt;
      deferredPrompt = null;
      try { prompt.prompt(); } catch (e) { /* browser refused — fall back to steps */ }
      const choice = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
      if (choice && choice.outcome === 'accepted') {
        closeSheet();
        toast('Valmont Data installed 🎉 Look for the icon on your home screen.');
        return;
      }
      // They saw the browser's own install dialog and turned it down. Chasing
      // that with our manual steps would be nagging, so treat it as a firm
      // answer: one day of quiet, then it may ask again.
      dismiss(true);
      return;
    }
    dismiss(true); // instruction modes: "Got it" = firm answer, one day of quiet
  }

  function openSheet(force) {
    if (sheet) {
      // Already open — re-render in case a better install path appeared.
      const mode = installMode();
      sheet.innerHTML = sheetHtml(mode);
      wireSheet(mode);
      return;
    }
    if (!force && !canShow()) return;
    injectStyles();
    const mode = installMode();
    sheet = document.createElement('div');
    sheet.className = 'vd-inst';
    sheet.setAttribute('data-vd-inst', '');
    sheet.innerHTML = sheetHtml(mode);
    document.body.appendChild(sheet);
    wireSheet(mode);
    markShown();
  }

  function wireSheet(mode) {
    sheet.querySelector('[data-vd-go]').addEventListener('click', () => primaryAction(mode));
    sheet.querySelectorAll('[data-vd-close]').forEach((n) => n.addEventListener('click', () => dismiss(false)));
    // "Not now" / "Remind me next visit" means exactly that: the next visit.
    // Session-only — no cross-visit mute, so the offer returns for real
    // customers on their next visit instead of disappearing for days.
    sheet.querySelector('[data-vd-later]').addEventListener('click', () => dismiss(false));
    // Re-rendering an open sheet calls this again — do not stack listeners.
    document.removeEventListener('keydown', onKeydown);
    document.addEventListener('keydown', onKeydown);
    const go = sheet.querySelector('[data-vd-go]');
    setTimeout(() => { try { go.focus({ preventScroll: true }); } catch (e) { go.focus(); } }, 60);
  }

  /* A permanent home for the offer, down at the bottom of every page: the
     footer button summons the sheet on demand, so a customer who waved the
     pop-up away can always change their mind without hunting for it. */
  function addFooterInstall() {
    if (isStandalone()) return;                  // already installed — nothing to offer
    const col = document.querySelector('footer .footer-grid > div');
    if (!col || col.querySelector('[data-vd-footer-install]')) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'vd-footer-install';
    b.setAttribute('data-vd-footer-install', '');
    b.innerHTML = '📲 Add to Home Screen — free app';
    b.addEventListener('click', () => openSheet(true));
    col.appendChild(b);
  }

  /** All the reasons not to interrupt this visitor right now. */
  function canShow() {
    if (isStandalone()) return false;                      // already installed
    if (shownThisSession) return false;                    // once per visit
    if (!armed) return false;                              // give them 12s first
    if (!document.body) return false;
    if (document.documentElement.classList.contains('is-welcoming')) return false; // brand splash
    if (SKIP_PAGES.some((re) => re.test(location.pathname))) return false;
    if (Date.now() - dismissedAt < REASK_MS) return false;  // 1-day cool-off after a firm answer
    // Second page view, or real engagement on this one — not a drive-by.
    return views >= 2 || engaged;
  }

  function maybeShow() {
    if (canShow()) openSheet(false);
  }

  /* ---- engagement + timing ---- */
  function onEngage() {
    if (engaged) return;
    engaged = true;
    maybeShow();
  }
  ['scroll', 'touchstart', 'pointerdown'].forEach((evt) =>
    window.addEventListener(evt, onEngage, { passive: true, once: true })
  );
  window.addEventListener('click', onEngage, { once: true });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();                 // we drive the prompt from our own sheet
    deferredPrompt = e;
    if (sheet) openSheet(false);        // upgrade an open sheet to one-tap install
    else maybeShow();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    closeSheet();
    toast('Valmont Data installed 🎉 Look for the icon on your home screen.');
  });

  /* Public handle — any page can offer the install sheet on purpose. */
  window.vdInstall = {
    open: (force) => openSheet(force === true),
    close: () => dismiss(false),
    mode: installMode,
    installed: isStandalone,
    dismissedUntil: () => dismissedAt + REASK_MS,
  };

  /* ------------------------------------------------------------------ */
  /* service worker registration + update flow                          */
  /* ------------------------------------------------------------------ */
  function offerRefresh() {
    if (document.querySelector('.pwa-update')) return;
    const bar = document.createElement('div');
    bar.className = 'pwa-update';
    bar.innerHTML =
      '<b>A new version is ready.</b><span style="flex:1"></span>' +
      '<button class="btn btn-orange btn-sm" type="button" data-pu-go>Update</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-pu-x aria-label="Dismiss">×</button>';
    document.body.appendChild(bar);

    bar.querySelector('[data-pu-go]').addEventListener('click', () => {
      navigator.serviceWorker.getRegistration().then((reg) => {
        const w = reg && (reg.waiting || reg.installing);
        if (w) w.postMessage({ type: 'SKIP_WAITING' });
        else location.reload();
      });
    });
    bar.querySelector('[data-pu-x]').addEventListener('click', () => bar.remove());
  }

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        // A worker was already waiting (e.g. from a previous session): activate
        // it straight away instead of leaving the phone on a stale shell that
        // keeps serving yesterday's code. The controllerchange handler below
        // reloads once so the new shell takes over. Updates that arrive WHILE
        // browsing still use the gentle "new version ready" bar.
        if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });

        reg.addEventListener('updatefound', () => {
          const w = reg.installing;
          if (!w) return;
          w.addEventListener('statechange', () => {
            if (w.state === 'installed' && navigator.serviceWorker.controller) offerRefresh();
            if (w.state === 'activated' && navigator.serviceWorker.controller) {
              toast('App updated to the latest version ✅');
            }
          });
        });

        // Reload once the new worker (activated after SKIP_WAITING) takes control.
        let refreshing = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (refreshing) return;
          refreshing = true;
          location.reload();
        });
      })
      .catch((err) => console.warn('[pwa] service worker registration failed', err));
  }

  /* ------------------------------------------------------------------ */
  /* online / offline awareness                                         */
  /* ------------------------------------------------------------------ */
  let pill = null;
  function setOffline(offline) {
    if (offline) {
      if (!pill) {
        pill = document.createElement('div');
        pill.className = 'conn-pill';
        pill.innerHTML = '📡 You\'re offline — reconnect to buy data';
        document.body.appendChild(pill);
      }
    } else if (pill) {
      pill.remove();
      pill = null;
      toast('Back online ✅');
    }
  }
  window.addEventListener('offline', () => setOffline(true));
  window.addEventListener('online', () => setOffline(false));
  setOffline(!navigator.onLine);

  /* ------------------------------------------------------------------ */
  injectStyles();   // toasts / update bar / offline pill are styled from here too
  registerSW();
  // The footer button exists from first paint (pwa.js is deferred, so the
  // footer is already parsed); on the off chance it is not, wait for it.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addFooterInstall);
  else addFooterInstall();
  // Arm the sheet after the visitor has had a moment to read the page, then
  // re-check once more in case the browser delivers beforeinstallprompt late.
  setTimeout(() => { armed = true; maybeShow(); }, ARM_MS);
  window.addEventListener('load', () => setTimeout(maybeShow, 1500));
})();
