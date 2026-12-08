/* ============================================================================
   ValmontAI — 24/7 Website Assistant for Valmont Data (valmontdata.com)
   ----------------------------------------------------------------------------
   Implements the FINAL ValmontAI prompt: instant answers about bundles,
   delivery and orders; guides visitors to checkout; never invents prices or
   availability.

   • Rule-based intent brain (answerFor) — deterministic, formal English,
     2-3 lines, exactly per the ValmontAI prompt rules.
   • Live stock sync — network availability is read from the public catalogue
     endpoint GET /api/bundles (the same live float data the storefront uses),
     so stock answers reflect the current bundle database. The config-file
     stock notice is only the fallback when live data can't be fetched.
   • Self-injecting widget — add this one <script> to any page and the
     launcher + chat panel appear bottom-right (replaces the old
     "Valmont support is here!" WhatsApp-only widget).
   • Config from /valmontai-data-config.json with hardcoded fallbacks, so the
     assistant still answers even if the config file is missing.
   ============================================================================ */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Business info — defaults from valmontai-data-config.json (fallback) */
  /* ------------------------------------------------------------------ */
  const DEFAULT_CONFIG = {
    businessName: 'Valmont Data',
    website: 'https://www.valmontdata.com',
    whatsapp: '0542451578',
    products: 'Mobile data bundles — MTN, Telecel, AirtelTigo',
    howToBuy: 'Choose network, tap bundle, enter recipient line, confirm, then pay',
    delivery: 'Honest delivery — we don\u2019t promise instant. It takes 5 minutes to 3 hours, so timing can vary — you get updates until your bundle lands.',
    stockNotice: 'MTN, Telecel, AirtelTigo running low — some bundles paused while restocking',
    warning: 'Wrong numbers are not refundable.',
  };

  /* The site-wide search vocabulary (lib/keywords.js). One list of words drives
     the landing pages, the on-site catalogue search, this assistant and the
     WhatsApp bot, so a synonym added there works everywhere at once. It is
     optional here: if the script is missing the assistant behaves exactly as
     it did before. */
  let KW = null;
  try {
    if (typeof window !== 'undefined' && window.ValmontKeywords) KW = window.ValmontKeywords;
    else if (typeof require === 'function') KW = require('../../lib/keywords.js');
  } catch (e) { KW = null; }

  const NETWORK_NAMES = { mtn: 'MTN', telecel: 'Telecel', airteltigo: 'AirtelTigo' };
  const NETWORK_ALIASES = [
    { code: 'mtn', keys: ['mtn'] },
    { code: 'telecel', keys: ['telecel', 'vodafone', 'voda'] },
    { code: 'airteltigo', keys: ['airteltigo', 'airtel', 'tigo'] },
  ];
  // Networks the configured stock notice applies to ("other networks" are fine).
  const STOCK_NOTICE_CODES = ['mtn', 'telecel', 'airteltigo'];

  let config = { ...DEFAULT_CONFIG };
  let stock = null; // live catalogue snapshot from /api/bundles
  let stockFetchedAt = 0;

  /* ------------------------------------------------------------------ */
  /* Live stock — fetched from the same API the storefront uses.        */
  /* Never invent availability: if the fetch fails we answer with the    */
  /* configured stock notice instead of claiming anything.              */
  /* ------------------------------------------------------------------ */
  function detectNetwork(text) {
    if (KW && KW.detectNetwork) return KW.detectNetwork(text);
    const t = ' ' + text.toLowerCase() + ' ';
    for (const n of NETWORK_ALIASES) {
      if (n.keys.some((k) => t.includes(k))) return n.code;
    }
    return null;
  }

  function networkSummary(code) {
    if (!stock || !Array.isArray(stock.bundles)) return null;
    const bundles = stock.bundles.filter((b) => b.network === code);
    if (!bundles.length) return null;
    const available = bundles.filter((b) => b.available !== false);
    return {
      code,
      name: (stock.networks && stock.networks.find((n) => n.code === code)?.name) || NETWORK_NAMES[code] || code.toUpperCase(),
      total: bundles.length,
      availableCount: available.length,
      ok: available.length > 0,
    };
  }

  async function loadStock(force) {
    // Cache live data for 60s (the storefront itself refetches on every page view).
    if (!force && stock && Date.now() - stockFetchedAt < 60 * 1000) return stock;
    try {
      const res = await fetch('/api/bundles', { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('bad status ' + res.status);
      stock = await res.json();
      stockFetchedAt = Date.now();
    } catch (e) {
      stock = null; // fall back to configured stock notice
    }
    return stock;
  }

  /* ------------------------------------------------------------------ */
  /* The brain — intent matching. Returns { text, actions } or a Promise */
  /* of one. Rules follow the FINAL ValmontAI prompt exactly.           */
  /* ------------------------------------------------------------------ */
  const has = (t, ...words) => words.some((w) => t.includes(w));

  async function answerFor(rawText) {
    const text = ' ' + rawText.toLowerCase().replace(/[^\w\s']/g, ' ').replace(/\s+/g, ' ') + ' ';
    const net = detectNetwork(rawText);
    const wa = 'https://wa.me/233' + String(config.whatsapp).replace(/^0/, '');
    const whatsappAction = [{ label: '💬 WhatsApp ' + config.whatsapp, href: wa, kind: 'wa' }];
    const buyAction = [{ label: 'Buy data →', href: '/#buy' }];
    const trackAction = [{ label: 'Track my order →', href: '/status.html' }];

    /* Intent signals */
    const asksHowTo = has(text, ' how do i', ' how to', ' steps', ' process', ' way to ');
    const asksPrice = has(text, ' price', ' how much', ' cost', ' cedi', ' ghc', ' gh ', ' cheap', ' expensive');
    const asksBuy = has(text, ' buy', ' order', ' purchase', ' get data', ' bundle', ' data plan', ' plan');
    const asksStock = has(text, ' available', ' availability', ' in stock', ' out of stock', ' sold out', ' stock',
      ' working', ' do you have', ' do u have', ' got any', ' have any', ' can i buy', ' can i get',
      ' any bundle', ' any data', ' service down', ' down now', ' networks');

    /* 1 — Greeting / help */
    if (has(text, ' hello', ' hi ', ' hey', ' good morning', ' good afternoon', ' good evening', ' how far', ' akwaaba')
        || /^(help|menu|start)\s*$/.test(text.trim())) {
      return {
        text: 'Hello! Welcome to Valmont Data. How can I help you buy data today?',
        chips: true,
      };
    }

    /* 5 — Wrong number / refund (checked early — dispute intent is explicit) */
    if (has(text, ' wrong number', ' mistyp', ' entered the wrong', ' sent to wrong', ' refund', ' reverse',
      ' return policy', ' cancel my order', ' incorrect number', ' number mistake', ' mistake on the number')) {
      return {
        text: 'Please double-check the recipient number before paying — wrong numbers are not refundable.' +
          '\nFor assistance, please WhatsApp ' + config.whatsapp + '.',
        actions: whatsappAction,
      };
    }

    /* 6 — Track order / missing delivery */
    if (has(text, ' track', ' status of', ' where is my', ' order status', ' my order', ' receipt',
      " haven't received", ' havent received', ' not received', " didn't receive", ' didnt receive')) {
      return {
        text: 'You can track your order via the Track Order menu at the top of the website.',
        actions: trackAction.concat(whatsappAction),
      };
    }

    /* Vocabulary router — a query that means a specific page goes to that page.
       Uses lib/keywords.js, so the hrefs can never drift from the generated
       landing pages (they come from CATEGORIES[id].page). It sits after the
       explicit dispute and tracking rules (those always win) and before the
       stock rule, so "can I buy on whatsapp" or "do you have big bundles"
       reaches the page that actually answers it instead of a stock notice.
       A visitor clearly asking for a human skips the router entirely. */
    if (!has(text, ' human', ' agent', ' speak to', ' customer care', ' complaint', ' office', ' contact ')) {
      const routed = pageAnswer(rawText, { buyAction, whatsappAction, wa, asksHowTo });
      if (routed) return routed;
    }

    /* 3 — Stock / availability — answered from LIVE data (rule 9: never invent).
       "How do I buy…" / "…price?" are how-to questions, not stock questions.
       Explicit stock wording ("do you have", "available", "any bundles") wins
       over generic purchase words; a bare network name ("MTN") is also an
       availability question. */
    const bareNetwork = net && !asksStock && !asksHowTo && !asksPrice && !asksBuy &&
      !has(text, ' refund', ' track', ' deliver', ' install', ' pay', ' whatsapp', ' contact');
    if ((asksStock || bareNetwork) && !asksHowTo && !asksPrice && !(asksBuy && !asksStock)) {
      const stockReply = await stockAnswer(net);
      if (stockReply) return stockReply;
    }

    /* 4 — Delivery time */
    if (has(text, ' deliver', ' delivery', ' how fast', ' how long', ' how quickly', ' how soon', ' instant', ' arrive', ' receive', ' credited', ' wait')) {
      return {
        text: config.delivery + ' Delivery starts as soon as payment confirms.',
      };
    }

    /* 7 — Install app / PWA.
       assets/js/pwa.js owns the platform truth (window.vdInstall.mode()), so
       this answer can never promise an iPhone a one-tap install button that
       iOS does not have. The action opens that same sheet. */
    if (has(text, ' install', ' app', ' home screen', ' homescreen', ' pwa', ' download app', ' one tap', ' one-tap', ' offline load')) {
      const installMode = (typeof window !== 'undefined' && window.vdInstall && typeof window.vdInstall.mode === 'function')
        ? window.vdInstall.mode() : null;
      const how = installMode === 'ios'
        ? 'On an iPhone: tap Share in the Safari bar, then "Add to Home Screen", then Add.'
        : installMode === 'in-app'
          ? 'You opened this link inside another app — open it in Chrome or Safari first, then add it to your home screen.'
          : installMode === 'prompt'
            ? 'Tap "Install app" below and your browser does the rest.'
            : 'Use your browser menu → "Add to Home screen".';
      return {
        text: 'You can add Valmont Data to your home screen: its own icon, full-screen, and it opens instantly — live prices still need a signal. ' + how,
        actions: [{ label: '📲 Show me how', kind: 'install' }],
      };
    }

    /* Payment methods */
    if (has(text, ' pay', ' payment', ' momo', ' mobile money', ' mtn money', ' card', ' visa', ' mastercard', ' checkout')) {
      return {
        text: 'You pay directly on the website with Mobile Money or card via secure Valmont-Pay checkout. ' +
          'Choose your network, tap a bundle, enter the recipient line, confirm, then pay.',
        actions: buyAction,
      };
    }

    /* 2 — How to buy / bundle inquiry / prices */
    if (asksBuy || asksHowTo || asksPrice) {
      const pricing = asksPrice;
      return {
        text: 'Choose your network (MTN, Telecel, etc.), tap your preferred bundle, enter the recipient line, confirm, then pay. ' +
          'Delivery is honest — we don\u2019t promise instant. It takes 5 minutes to 3 hours, so timing can vary, and you get updates until your bundle lands.' +
          (pricing ? '\nBundle prices are shown live in the Buy Data section on the homepage — tap a bundle to see its price.' : ''),
        actions: buyAction,
      };
    }

    /* Contact / human support / hours */
    if (has(text, ' whatsapp', ' contact', ' call', ' phone number', ' speak', ' human', ' agent', ' person', ' customer care', ' support', ' email', ' office', ' location', ' accra', ' open now', ' hours', ' 24/7', ' 24 7')) {
      return {
        text: 'For more information, please WhatsApp ' + config.whatsapp + '. ValmontAI is available 24/7 here on the website.',
        actions: whatsappAction,
      };
    }

    /* Thanks / goodbye */
    if (has(text, ' thank', ' thanks', ' thank you', ' appreciated', ' okay thanks', ' bye', ' good night', ' later')) {
      return {
        text: 'You\'re welcome! Tap Buy Data whenever you need a bundle — you\'ll get honest updates until your data lands. Have a great day!',
      };
    }

    /* 8 — Unknown */
    return {
      text: 'For more information, please WhatsApp ' + config.whatsapp + '.',
      actions: whatsappAction,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Vocabulary router.                                                  */
  /* ------------------------------------------------------------------ */
  const ROUTE_TEXT = {
    cheap: 'Every bundle we sell at the low end of the price list is on one page, cheapest first, with the price per GB so you can compare properly.',
    big: 'Large bundles — including the biggest we sell — are listed on one page, with the price per GB for each so you can see where the value is.',
    'auto-top-up': 'You can switch on automatic top-up: pick a line, a bundle and how low it has to fall, and we re-buy it. Every charge sends a MoMo prompt you approve with your PIN — nothing is taken silently.',
    whatsapp: 'You can buy on WhatsApp without opening the website. Send "hi" for the menus, or type a quick order like "2gb mtn 0241234567".',
    reseller: 'You can open a free reseller store: pick a name, set your markup, share your link, and earn on every bundle sold through it.',
    prefixes: 'Which network a number belongs to depends on its prefix. Our prefix list shows every Ghanaian range and flags the ones that overlap.',
    referral: 'Every account gets a referral code. When a friend signs up with it and makes a first purchase, you both get credit towards future orders.',
    'non-expiry': 'Non-expiry means there is no validity clock — unused data stays on the line. Every non-expiry bundle we sell is MTN.',
    rollover: 'Rollover bundles are valid for 60 days and unused data carries over inside that window. They are the Telecel and AirtelTigo bundles.',
  };

  /**
   * Turn a raw query into "here is the page that answers that", using the
   * shared vocabulary. Returns null when the query does not clearly mean one
   * of those pages, so the existing rule chain continues untouched.
   */
  function pageAnswer(rawText, ctx) {
    if (!KW || !KW.expandQuery) return null;
    let expanded;
    try { expanded = KW.expandQuery(rawText); } catch (e) { return null; }
    const cats = expanded.categories || [];

    /* 1. an explicit size we actually stock → the bundle's own page(s) */
    if (expanded.sizes && expanded.sizes.length && stock && Array.isArray(stock.bundles)) {
      const want = expanded.sizes;
      const net = expanded.networks && expanded.networks.length ? expanded.networks[0] : null;
      const hits = stock.bundles.filter((b) => b.size_mb && want.indexOf(Number(b.size_mb)) !== -1);
      if (hits.length) {
        const pick = (net ? hits.filter((h) => h.network === net) : hits).concat(net ? hits.filter((h) => h.network !== net) : []);
        const first = pick[0];
        const label = KW.sizeLabel(first.size_mb);
        const actions = pick.slice(0, 3).map((h) => ({
          label: (NETWORK_NAMES[h.network] || h.network) + ' ' + label + ' →',
          href: '/bundles/' + h.network + '/' + KW.sizeSlug(h.size_mb) + '.html',
        }));
        actions.push({ label: 'Buy Data →', href: '/#buy' });
        const askedNetHasIt = !net || hits.some((h) => h.network === net);
        const where = pick.map((h) => NETWORK_NAMES[h.network] || h.network);
        const text = askedNetHasIt
          ? 'We have ' + label + (pick.length > 1 ? ' on ' + pick.length + ' networks' : ' on ' + where[0]) +
            ' — open a bundle for its live price, or pick it in the Buy Data section.'
          : (NETWORK_NAMES[net] || net) + ' has no ' + label + ' bundle — we have ' + label + ' on ' +
            where.slice(0, 2).join(' and ') + ' instead.';
        return { text: text, actions: actions };
      }
      /* Size asked for, size not sold — say so plainly (from live data) instead
         of dropping the visitor into the generic "WhatsApp us" fallback. */
      if (stock.bundles.some((b) => b.size_mb)) {
        const asked = KW.sizeLabel(want[0]);
        const sizes = stock.bundles.map((b) => Number(b.size_mb)).sort((a, b) => a - b);
        const smallest = KW.sizeLabel(sizes[0]);
        const largest = KW.sizeLabel(sizes[sizes.length - 1]);
        const netName = net ? (NETWORK_NAMES[net] || net) : null;
        return {
          text: (netName ? netName + ' has no ' + asked + ' bundle' : 'We do not sell a ' + asked + ' bundle') +
            ' — our sizes run from ' + smallest + ' to ' + largest + '. The full price list is on the bundles page.',
          actions: [{ label: 'All bundles & prices →', href: '/bundles/' }].concat(ctx.buyAction),
        };
      }
    }

    /* 2. a page the vocabulary says this query means */
    const order = ['auto-top-up', 'whatsapp', 'reseller', 'prefixes', 'referral', 'cheap', 'big', 'non-expiry', 'rollover'];
    for (const id of order) {
      if (cats.indexOf(id) === -1) continue;
      const cat = KW.CATEGORIES[id];
      if (!cat || !cat.page || !ROUTE_TEXT[id]) continue;
      return {
        text: ROUTE_TEXT[id],
        actions: [{ label: cat.label + ' →', href: cat.page }].concat(ctx.buyAction),
      };
    }
    return null;
  }

  /* Stock answer built from LIVE data; falls back to the configured notice. */
  async function stockAnswer(net) {
    await loadStock(false);
    const wa = 'https://wa.me/233' + String(config.whatsapp).replace(/^0/, '');
    const fallback = {
      text: 'Heads up: ' + config.stockNotice + '. Other networks are unaffected.',
    };

    if (!stock || !Array.isArray(stock.bundles)) {
      // Can't read live stock — use the configured notice (never invent).
      return net ? {
        text: 'Heads up: ' + config.stockNotice + '. Other networks are unaffected.\nPlease check the ' +
          (NETWORK_NAMES[net] || net.toUpperCase()) + ' section for available bundles.',
        actions: [{ label: 'Check bundles →', href: '/#buy' }],
      } : fallback;
    }

    if (stock.sales_paused) return {
      text: 'All MTN, Telecel and AirtelTigo data bundles are currently out of stock. Please check back later.',
      actions: [{ label: 'Check bundles →', href: '/#buy' }],
    };

    if (net) {
      const s = networkSummary(net);
      if (!s) return { ...fallback, text: fallback.text };
      if (s.ok) {
        return {
          text: s.name + ' is available. ' + s.availableCount + ' of ' + s.total +
            ' ' + s.name + ' bundle' + (s.total === 1 ? ' is' : 's are') +
            ' in stock right now — open Buy Data, pick ' + s.name + ', and tap a bundle to order.',
          actions: [{ label: 'Buy ' + s.name + ' data →', href: '/#buy' }],
        };
      }
      return {
        text: 'Heads up: ' + s.name + ' is currently running low on stock — some bundles are paused while we restock. ' +
          'Other networks are unaffected. Please check back shortly.',
        actions: [{ label: 'Other bundles →', href: '/#buy' }].concat([{ label: '💬 WhatsApp ' + config.whatsapp, href: wa, kind: 'wa' }]),
      };
    }

    // General stock question — summarise from live data.
    const summaries = STOCK_NOTICE_CODES.map(networkSummary).filter(Boolean);
    if (!summaries.length) return fallback;
    const down = summaries.filter((s) => !s.ok).map((s) => s.name);
    const up = summaries.filter((s) => s.ok);
    if (down.length) {
      return {
        text: 'Heads up: ' + down.join(', ') +
          ' ' + (down.length === 1 ? 'is' : 'are') + ' running low on stock — some bundles are paused while we restock. ' +
          (up.length ? up.map((s) => s.name).join(' and ') + ' ' + (up.length === 1 ? 'is' : 'are') + ' available. ' : '') +
          'Other networks are unaffected.',
        actions: [{ label: 'Check bundles →', href: '/#buy' }],
      };
    }
    return {
      text: 'All networks are in stock right now — MTN, Telecel and AirtelTigo bundles are available. ' +
        'Open Buy Data, choose your network, and tap a bundle to order. We don\'t promise instant — you\'ll get updates until your bundle lands.',
      actions: [{ label: 'Buy data →', href: '/#buy' }],
    };
  }

  /* ------------------------------------------------------------------ */
  /* Widget UI (browser only)                                           */
  /* ------------------------------------------------------------------ */
  const ICON_CHAT = '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  const ICON_SEND = '<svg viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';

  const CHIPS = [
    'How do I buy data?',
    'Is MTN available?',
    'How fast is delivery?',
    'Track my order',
    'Wrong number',
    'Install the app',
  ];

  let panel, msgsEl, inputEl, launcher, tipEl;
  let opened = false;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function scrollDown() {
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function addMsg(text, who, actions) {
    const el = document.createElement('div');
    el.className = 'vai-msg ' + (who === 'user' ? 'vai-msg-user' : 'vai-msg-bot');
    let html = esc(text);
    if (actions && actions.length) {
      html += '<div class="vai-msg-actions">' + actions.map((a) =>
        // kind:'install' has no href — it opens the add-to-home-screen sheet
        // from assets/js/pwa.js instead of navigating anywhere.
        a.kind === 'install'
          ? '<button type="button" class="vai-action vai-action-install" data-vai-install>' + esc(a.label) + '</button>'
          : '<a class="vai-action ' + (a.kind === 'wa' ? 'vai-action-wa' : '') + '" href="' + esc(a.href) + '"' +
            (/^https?:/.test(a.href) ? ' target="_blank" rel="noopener"' : '') + '>' + esc(a.label) + '</a>'
      ).join('') + '</div>';
    }
    el.innerHTML = html;
    msgsEl.appendChild(el);
    const installBtn = el.querySelector('[data-vai-install]');
    if (installBtn) {
      installBtn.addEventListener('click', () => {
        if (window.vdInstall && typeof window.vdInstall.open === 'function') window.vdInstall.open(true);
      });
    }
    scrollDown();
    return el;
  }

  function showTyping() {
    const t = document.createElement('div');
    t.className = 'vai-typing';
    t.innerHTML = '<i></i><i></i><i></i>';
    msgsEl.appendChild(t);
    scrollDown();
    return t;
  }

  function renderChips() {
    const wrap = panel.querySelector('.vai-chips');
    wrap.innerHTML = '';
    CHIPS.forEach((label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vai-chip';
      b.textContent = label;
      b.addEventListener('click', () => {
        handleUser(label);
      });
      wrap.appendChild(b);
    });
  }

  async function handleUser(text) {
    text = (text || '').trim();
    if (!text) return;
    addMsg(text, 'user');
    inputEl.value = '';
    const typing = showTyping();
    let reply;
    try {
      reply = await answerFor(text);
    } catch (e) {
      reply = { text: 'For more information, please WhatsApp ' + config.whatsapp + '.',
        actions: [{ label: '💬 WhatsApp ' + config.whatsapp, href: 'https://wa.me/233' + String(config.whatsapp).replace(/^0/, ''), kind: 'wa' }] };
    }
    setTimeout(() => {
      typing.remove();
      addMsg(reply.text, 'bot', reply.actions);
    }, 450 + Math.min(text.length * 12, 500));
  }

  function openPanel() {
    panel.classList.add('vai-open');
    launcher.setAttribute('aria-expanded', 'true');
    if (tipEl) tipEl.hidden = true;
    if (!opened) {
      opened = true;
      addMsg('Hello! Welcome to Valmont Data. How can I help you buy data today?', 'bot');
      renderChips();
      loadStock(true); // warm the live stock cache in the background
    }
    setTimeout(() => inputEl && inputEl.focus(), 120);
  }

  function closePanel() {
    panel.classList.remove('vai-open');
    launcher.setAttribute('aria-expanded', 'false');
  }

  function buildWidget() {
    if (document.querySelector('.vai-launcher')) return;

    launcher = document.createElement('button');
    launcher.type = 'button';
    launcher.className = 'vai-launcher';
    launcher.id = 'vaiLauncher';
    launcher.title = 'Chat with ValmontAI';
    launcher.setAttribute('aria-label', 'Open ValmontAI assistant');
    launcher.setAttribute('aria-expanded', 'false');
    launcher.innerHTML = ICON_CHAT + '<span class="vai-dot" aria-hidden="true"></span>' +
      '<div class="vai-launcher-tip" id="vaiTip" hidden>👋 ValmontAI is here — ask me anything!</div>';

    panel = document.createElement('div');
    panel.className = 'vai-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'ValmontAI chat');
    panel.innerHTML =
      '<div class="vai-header">' +
        '<div class="vai-header-avatar">' + ICON_CHAT + '</div>' +
        '<div class="vai-header-text"><b>ValmontAI</b>' +
        '<span><i class="vai-dot"></i> Online · 24/7 assistant</span></div>' +
        '<div class="vai-header-actions">' +
          '<button type="button" class="vai-icon-btn" data-vai-close aria-label="Close chat">' + ICON_CLOSE + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="vai-msgs"></div>' +
      '<div class="vai-chips"></div>' +
      '<form class="vai-input-row">' +
        '<input class="vai-input" type="text" maxlength="300" placeholder="Type your message…" aria-label="Message ValmontAI" autocomplete="off">' +
        '<button type="submit" class="vai-send" aria-label="Send">' + ICON_SEND + '</button>' +
      '</form>' +
      '<div class="vai-foot">Valmont Data · Valmont Group — Accra, Ghana</div>';

    document.body.appendChild(launcher);
    document.body.appendChild(panel);

    msgsEl = panel.querySelector('.vai-msgs');
    inputEl = panel.querySelector('.vai-input');
    tipEl = launcher.querySelector('#vaiTip');

    launcher.addEventListener('click', () => (panel.classList.contains('vai-open') ? closePanel() : openPanel()));
    panel.querySelector('[data-vai-close]').addEventListener('click', closePanel);
    panel.querySelector('.vai-input-row').addEventListener('submit', (e) => {
      e.preventDefault();
      handleUser(inputEl.value);
    });

    // First-visit tooltip: show after 4s, hide after 12s or once opened.
    setTimeout(() => { if (!opened && tipEl) tipEl.hidden = false; }, 4000);
    setTimeout(() => { if (tipEl) tipEl.hidden = true; }, 16000);
  }

  /* ------------------------------------------------------------------ */
  /* Bootstrap                                                          */
  /* ------------------------------------------------------------------ */
  async function init() {
    if (typeof document === 'undefined') return;
    // Admin console is staff-only — no customer assistant there.
    if (/\/admin\.html(\?|#|$)/.test(location.pathname)) return;

    buildWidget();

    try {
      const res = await fetch('/valmontai-data-config.json', { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const loaded = await res.json();
        config = { ...DEFAULT_CONFIG, ...loaded };
      }
    } catch (e) { /* defaults stand */ }

    loadStock(false); // warm cache so stock answers are instant
  }

  // Expose the brain for Node tests (scripts/test-valmontai.js).
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { answerFor, loadStock, detectNetwork, networkSummary, DEFAULT_CONFIG };
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
