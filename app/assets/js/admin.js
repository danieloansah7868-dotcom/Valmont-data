/* Admin console — float, prices sync, orders, P&L, SMS leads export, webhook audit. */

(function () {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const TOKEN_KEY = "vd_admin_token";
  const fmt = (n) => "GH₵" + Number(n).toFixed(2);
  const NET_NAMES = { mtn: "MTN", telecel: "Telecel", airteltigo: "AirtelTigo" };
  const escapeHtml = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));

  let activePlDays = 7;
  let syncReviewData = null;

  function token() { return sessionStorage.getItem(TOKEN_KEY) || ""; }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token(),
        ...(opts.headers || {}),
      },
    });
    if (res.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      location.reload();
      throw new Error("UNAUTHORIZED");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  /* ---------- login ---------- */
  $("#loginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#loginErr").innerHTML = "";
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: $("#loginPass").value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Login failed");
      sessionStorage.setItem(TOKEN_KEY, data.token);
      enter();
    } catch (err) {
      $("#loginErr").innerHTML = `<div class="notice" style="margin-top:12px">${err.message}</div>`;
    }
  });

  function enter() {
    const lv = $("#loginView");
    const dv = $("#dashView");
    if (lv) lv.style.display = "none";
    if (dv) dv.style.display = "block";
    loadFloat();
    loadCatalog();
    loadOrders();
    loadPl(activePlDays);
    loadWebhooks();
  }
  if (token()) enter();

  $("#logoutBtn")?.addEventListener("click", () => {
    sessionStorage.removeItem(TOKEN_KEY);
    location.reload();
  });

  /* ---------- seed initial float (one click, fresh deploy) ---------- */
  const seedBtn = $("#seedFloatBtn");
  if (seedBtn) {
    seedBtn.addEventListener("click", async () => {
      seedBtn.disabled = true;
      seedBtn.textContent = "Seeding…";
      try {
        const d = await api("/api/admin/float/seed", { method: "POST", body: "{}" });
        const msg = $("#seedFloatMsg");
        if (msg) {
          msg.textContent = d.message + " · " + d.results
            .map((r) => `${NET_NAMES[r.code] || r.code}: ${r.seeded ? "seeded " + fmt(d.seed_amount) : "already has " + fmt(r.balance)}`)
            .join(" · ");
        }
        loadFloat();
      } catch (err) {
        alert(err.message);
      } finally {
        seedBtn.disabled = false;
        seedBtn.textContent = "Seed initial float (GH₵500 / network)";
      }
    });
  }

  /* ---------- tabs ---------- */
  $$(".admin-tab").forEach((t) =>
    t.addEventListener("click", () => {
      $$(".admin-tab").forEach((x) => x.classList.remove("on"));
      t.classList.add("on");
      const activeTab = t.dataset.tab;
      ["float", "prices", "orders", "website", "reviews", "pl", "smsleads", "webhooks", "overview"].forEach((k) => {
        const panel = $("#tab-" + k);
        if (panel) panel.style.display = k === activeTab ? "block" : "none";
      });
      if (activeTab === "float") loadFloat();
      else if (activeTab === "prices") loadCatalog();
      else if (activeTab === "orders") loadOrders();
      else if (activeTab === "website") loadWebsiteRequests();
      else if (activeTab === "reviews") loadReviews();
      else if (activeTab === "pl") loadPl(activePlDays);
      else if (activeTab === "smsleads") loadSmsLeads();
      else if (activeTab === "webhooks") loadWebhooks();
      else if (activeTab === "overview") loadOverview();
    })
  );

  /* ---------- website build requests (Admin → Website Requests) ----------
     LAYOUT ONLY. Every value rendered here comes straight from the stored
     request row; nothing is inferred or invented. The payment badge is
     derived, never guessed: green only when the signed gateway reference is
     recorded AND the received amount matches the request amount to the pesewa
     AND the row itself says "paid". Anything else is an explicit
     "do not start work" warning. */

  /* Brand colours customers actually type into the free-text box. Longest name
     wins, so "royal blue" is never read as plain "blue". A colour we do not
     recognise still shows as a labelled, hatched dot — never a made-up hex. */
  const COLOUR_WORDS = [
    ["forest green", "#1f6b3a"], ["dark green", "#14663a"], ["olive green", "#7d8a3a"],
    ["royal blue", "#2f56c9"], ["light blue", "#8fc4ec"], ["sky blue", "#4aa8e0"],
    ["baby blue", "#a7d3f0"], ["dark blue", "#123a6b"], ["navy blue", "#16294d"],
    ["hot pink", "#e8479c"], ["dark red", "#a3162a"], ["wine red", "#7a2233"],
    ["off white", "#f6f4ee"], ["rose gold", "#b76e79"], ["dark grey", "#5b616b"],
    ["dark gray", "#5b616b"], ["light grey", "#c8cdd6"], ["light gray", "#c8cdd6"],
    ["navy", "#16294d"], ["blue", "#1f6feb"], ["white", "#ffffff"], ["black", "#14161a"],
    ["charcoal", "#3a3f47"], ["grey", "#8a9099"], ["gray", "#8a9099"], ["silver", "#c3c8cf"],
    ["red", "#d92d20"], ["maroon", "#7b1e2b"], ["burgundy", "#6d1a2c"], ["wine", "#7a2233"],
    ["coral", "#ff7a66"], ["pink", "#ef6fa4"], ["rose", "#e8547c"], ["magenta", "#c2369c"],
    ["orange", "#f0821e"], ["amber", "#f2a93b"], ["gold", "#d4a017"], ["yellow", "#f5c518"],
    ["mustard", "#d3a717"], ["cream", "#f6efdc"], ["ivory", "#fbf8ef"], ["beige", "#e3d5b8"],
    ["tan", "#cdae82"], ["khaki", "#b3a06f"], ["brown", "#7b4f2c"], ["bronze", "#a9772f"],
    ["copper", "#b06a3b"], ["green", "#1f9d55"], ["mint", "#a8e6c3"], ["olive", "#7d8a3a"],
    ["lime", "#a3d92f"], ["teal", "#0f8a8a"], ["turquoise", "#2ec4b6"], ["aqua", "#3ec9d6"],
    ["cyan", "#22b8cf"], ["purple", "#7a4bd0"], ["violet", "#8b5cf6"], ["indigo", "#4055c8"],
    ["lavender", "#b3a4ec"], ["plum", "#7d3b62"], ["mauve", "#c79ad0"], ["slate", "#5b6b80"],
    ["denim", "#2c4a70"], ["sand", "#dcc79c"], ["peach", "#ffc9a3"],
  ].sort((a, b) => b[0].length - a[0].length);

  const BUILD_STEPS = { not_started: "Not started", started: "Work started", completed: "Completed" };
  const money = (n) => "GH₵ " + Number(n || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  /* Legacy references (WD-<32 hex>) are too long to scan on a card: show a
     compact form; the Copy button and title keep the full string. */
  const shortRef = (s) => /^WD-[a-f0-9]{32}$/.test(String(s || "")) ? String(s).slice(0, 11) + "…" + String(s).slice(-4) : String(s || "");
  const digits = (value) => String(value == null ? "" : value).replace(/\D/g, "");
  const pesewas = (n) => Math.round(Number(n) * 100);

  /** Ghana numbers are stored as 0XXXXXXXXX; WhatsApp and tel: need 233XXXXXXXXX. */
  function intlPhone(phone) {
    const d = digits(phone);
    if (d.startsWith("233")) return d;
    if (d.startsWith("0") && d.length === 10) return "233" + d.slice(1);
    return d;
  }
  function prettyPhone(phone) {
    const d = digits(phone);
    const local = d.startsWith("233") && d.length === 12 ? "0" + d.slice(3) : d;
    return local.length === 10 ? `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}` : (d || "—");
  }
  /** "2026-12-07T19:16:00Z" → "07 Dec 2026, 7:16pm" (Accra time, GMT). */
  function whenText(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    const text = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit", month: "short", year: "numeric",
      hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Accra",
    }).format(date);
    return text.replace(/[\s\u00a0\u202f]+(am|pm)$/i, "$1");
  }
  /** Free-text list → items. Splits on line breaks, commas, semicolons, bullets. */
  function splitItems(raw, pattern, max) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return [];
    return text
      .split(pattern)
      .map((item) => item.replace(/^[-*\s]+/, "").replace(/[\s.]+$/, "").trim())
      .filter((item) => item.length > 1)
      .slice(0, max);
  }
  const parseItems = (raw, max) => splitItems(raw, /[\n;,•·]+|\.\s+|\s+[|]\s+/, max || 24);
  /** Brand colours → [{ label, hex|null }]. Splits "navy blue and orange" too,
      and accepts a typed hex code. Never invents a colour it does not know. */
  function parseColours(raw) {
    return splitItems(raw, /[\n;,|/]+|\s+(?:and|&|\+)\s+/i, 12).map((token) => {
      const literal = /^#?([0-9a-f]{6})$/i.exec(token.replace(/\s+/g, ""));
      if (literal) return { label: token, hex: "#" + literal[1].toLowerCase() };
      const lower = token.toLowerCase();
      const hit = COLOUR_WORDS.find(([name]) => lower === name || lower.includes(name));
      return { label: token, hex: hit ? hit[1] : null };
    });
  }
  /** Payment truth, read from the row: gateway reference + exact amount match. */
  function paymentState(r) {
    const expected = pesewas(r.amount);
    const received = r.received_amount == null || r.received_amount === "" ? null : Number(r.received_amount);
    const gateway = Boolean(r.provider_reference);
    const matched = received != null && Number.isFinite(received) && pesewas(received) === expected;
    const paid = gateway && matched && r.status === "paid";
    if (paid) return { paid: true, gateway, received, matched, tone: "paid", label: "PAID — CONFIRMED" };
    if (gateway && received != null && !matched) {
      return { paid: false, gateway, received, matched, tone: "review", label: "PAYMENT NOT CONFIRMED — AMOUNT MISMATCH" };
    }
    return { paid: false, gateway, received, matched, tone: "unpaid", label: "PAYMENT NOT CONFIRMED — DO NOT START WORK" };
  }
  const buildStatus = (r) => (BUILD_STEPS[r.build_status] ? r.build_status : "not_started");

  function swatches(colours) {
    if (!colours.length) return '<span class="wr-none">No colours given</span>';
    return `<div class="wr-swatches">${colours.map((c) =>
      `<span class="wr-swatch"><span class="wr-dot${c.hex ? "" : " unknown"}"${c.hex ? ` style="background:${c.hex}"` : ""}></span>${escapeHtml(c.label)}</span>`
    ).join("")}</div>`;
  }

  function requestCard(r) {
    const pay = paymentState(r);
    const build = buildStatus(r);
    const colours = parseColours(r.colours);
    const features = parseItems(r.features, 24);
    const networks = Array.isArray(r.networks) ? r.networks : [];
    const notes = String(r.notes || "").trim();
    const domain = String(r.domain || "").trim();
    const international = intlPhone(r.phone);
    const created = whenText(r.created_at);
    const waText = encodeURIComponent(
      `Hello ${r.customer_name || ""}, this is Valmont Data about your ${r.package} website request for ${r.business} (reference ${r.reference}).`.replace(/\s+/g, " ").trim()
    );

    const gatewayLine = pay.gateway
      ? `<span class="yes">confirmed</span> · ${escapeHtml(r.provider_reference)}`
      : `<span class="no">not confirmed</span>`;
    const receivedLine = pay.received == null
      ? `<span class="no">not confirmed</span>`
      : `<b>${money(pay.received)}</b>${pay.matched ? "" : ` <span class="no">(expected ${money(r.amount)})</span>`}`;
    const statusLine = [
      `Status: ${escapeHtml(String(r.status || "unknown").replace(/_/g, " "))}`,
      r.paid_at ? `Paid ${whenText(r.paid_at)}` : "",
      r.status === "checkout_unknown" ? "Checkout needs reconciliation in Valmont-Pay" : "",
    ].filter(Boolean).join(" · ");

    const buildAt = r.build_status_at ? whenText(r.build_status_at) : "";
    const buildNext = build === "not_started" ? "started" : build === "started" ? "completed" : null;
    const buildLabel = buildNext === "started" ? "Mark as Started" : buildNext === "completed" ? "Mark as Completed" : "✓ Build completed";
    // Requirement: if payment is not confirmed, BOTH build buttons are disabled
    // — not just "Mark as Started". An unpaid row that somehow reached "started"
    // must not offer an enabled "Mark as Completed" (the server 409s it anyway).
    const buildBlocked = !pay.paid && buildNext !== null;
    const progress = `<span class="wr-progress">Build progress: <span class="tag ${build}">${escapeHtml(BUILD_STEPS[build])}</span>${
      buildAt ? `<b>${escapeHtml(buildAt)}</b>${r.build_status_by ? ` · ${escapeHtml(r.build_status_by)}` : ""}` : "no build update recorded yet"
    }</span>`;

    return `
      <article class="wr-card is-${pay.tone}">
        <div class="wr-head">
          <div class="wr-head-main">
            <p class="wr-kicker">Website build request</p>
            <h4 class="wr-title">${escapeHtml(r.business || "Unnamed business")} <span class="wr-dash">—</span> <span class="wr-package">${escapeHtml(r.package || "—")}</span></h4>
            <p class="wr-helper">Only signed, amount-matched payments are marked paid.</p>
          </div>
          <div class="wr-head-side">
            <span class="wr-badge ${pay.tone}">${escapeHtml(pay.label)}</span>
            <p class="wr-check-line">Gateway: ${gatewayLine}</p>
            <p class="wr-check-line">Received: ${receivedLine}</p>
            <p class="wr-status-line">${statusLine}</p>
          </div>
        </div>

        <div class="wr-grid">
          <div class="wr-cell">
            <span class="wr-label">Amount</span>
            <span class="wr-amount">${money(r.amount)}</span>
            <span class="wr-amount-note">${escapeHtml(r.package || "")} · 40% kickoff due now (40-40-20)</span>
          </div>
          <div class="wr-cell">
            <span class="wr-label">Date</span>
            <span class="wr-value">${escapeHtml(created || "—")}</span>
          </div>
          <div class="wr-cell">
            <span class="wr-label">Reference</span>
            <span class="wr-ref">
              <code title="${escapeHtml(r.reference || "")}">${escapeHtml(shortRef(r.reference) || "—")}</code>
              <button class="wr-copy" type="button" data-wr-copy="${escapeHtml(r.reference || "")}">Copy</button>
            </span>
          </div>
          <div class="wr-cell">
            <span class="wr-label">Contact</span>
            <span class="wr-value">${escapeHtml(r.customer_name || "—")}</span>
            <span class="wr-contact-links">
              <a href="tel:+${escapeHtml(international)}">📞 ${escapeHtml(prettyPhone(r.phone))}</a>
              <a class="wa" href="https://wa.me/${escapeHtml(international)}?text=${waText}" target="_blank" rel="noopener">💬 WhatsApp</a>
            </span>
          </div>
        </div>

        <div class="wr-details">
          <div class="wr-box">
            <span class="wr-label">Colours</span>
            ${swatches(colours)}
          </div>
          <div class="wr-box">
            <span class="wr-label">Domain</span>
            ${domain
              ? `<span class="wr-domain">${escapeHtml(domain)}</span><div class="wr-domain-sub"><span class="wr-sub-label">Site colours</span>${swatches(colours)}</div>`
              : '<span class="wr-none">No domain provided — we will register one with the customer</span>'}
          </div>
          <div class="wr-box">
            <span class="wr-label">Networks</span>
            ${networks.length
              ? `<div class="wr-pills">${networks.map((n) => {
                  const key = String(n || "").toLowerCase().replace(/[^a-z]/g, "");
                  return `<span class="wr-pill ${escapeHtml(key)}">${escapeHtml(NET_NAMES[key] || n)}</span>`;
                }).join("")}</div>`
              : '<span class="wr-none">No networks selected</span>'}
          </div>
          <div class="wr-box">
            <span class="wr-label">Features</span>
            ${features.length
              ? `<ul class="wr-checks">${features.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`
              : '<span class="wr-none">No features listed</span>'}
          </div>
          <div class="wr-box wide">
            <span class="wr-label">Notes</span>
            <p class="wr-notes${notes ? "" : " empty"}">${escapeHtml(notes || "No notes provided")}</p>
          </div>
        </div>

        <div class="wr-actions">
          ${progress}
          <div class="wr-buttons">
            ${pay.paid
              ? `<button class="wr-btn done" type="button" disabled>✓ Payment confirmed</button>`
              : `<button class="wr-btn solid" type="button" data-wr-confirm="${escapeHtml(r.reference || "")}">Confirm Payment</button>`}
            <a class="wr-btn wa" href="https://wa.me/${escapeHtml(international)}?text=${waText}" target="_blank" rel="noopener">Message Customer</a>
            <button class="wr-btn${buildNext ? "" : " done"}" type="button"${buildNext ? ` data-wr-build="${escapeHtml(r.reference || "")}" data-wr-next="${buildNext}"` : ""}${buildNext && !buildBlocked ? "" : " disabled"}>${escapeHtml(buildLabel)}</button>
          </div>
          ${buildBlocked ? `<span class="wr-action-hint">⚠ Payment is not confirmed for this request — work cannot be marked as ${buildNext === "completed" ? "completed" : "started"}.</span>` : ""}
        </div>
      </article>`;
  }

  /** Clipboard write with the legacy fallback used elsewhere in the console. */
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through */ }
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand("copy"); } catch { copied = false; }
    area.remove();
    return copied;
  }

  let websiteRequestRows = [];
  let confirmTarget = null;

  async function loadWebsiteRequests() {
    const host = $("#websiteRequests");
    const summary = $("#websiteRequestSummary");
    if (!host) return;
    try {
      const result = await api("/api/admin/website-requests");
      websiteRequestRows = result.requests || [];
      if (summary) {
        const paidCount = websiteRequestRows.filter((r) => paymentState(r).paid).length;
        summary.innerHTML = websiteRequestRows.length
          ? `<b>${websiteRequestRows.length}</b> request${websiteRequestRows.length === 1 ? "" : "s"} · <b>${paidCount}</b> paid &amp; confirmed · <b>${websiteRequestRows.length - paidCount}</b> not confirmed`
          : "";
      }
      host.innerHTML = websiteRequestRows.length
        ? websiteRequestRows.map(requestCard).join("")
        : "<p>No website requests yet — they appear here the moment a customer submits the build-your-website form.</p>";

      $$("[data-wr-copy]", host).forEach((button) =>
        button.addEventListener("click", async () => {
          const value = button.dataset.wrCopy;
          if (!value) return;
          const copied = await copyText(value);
          const original = button.textContent;
          button.textContent = copied ? "Copied ✓" : "Select all";
          button.classList.toggle("done", copied);
          setTimeout(() => { button.textContent = original; button.classList.remove("done"); }, 2000);
        })
      );

      $$("[data-wr-confirm]", host).forEach((button) =>
        button.addEventListener("click", () => openConfirmPayment(button.dataset.wrConfirm))
      );

      $$("[data-wr-build]", host).forEach((button) =>
        button.addEventListener("click", () => markBuildStatus(button))
      );
    } catch (err) { host.textContent = 'Could not load website requests: ' + err.message; }
  }
  $("#refreshWebsiteRequests")?.addEventListener("click", loadWebsiteRequests);

  /* ---------- confirm payment (operator reconciliation only) ----------
     The signed Valmont-Pay webhook stays the normal path. This modal exists for
     the cases the webhook could not settle, and it holds the same line: the
     operator must have checked the transaction in Valmont-Pay, must record the
     gateway reference, and the amount must match the request exactly. */
  function openConfirmPayment(reference) {
    const row = websiteRequestRows.find((r) => r.reference === reference);
    const modal = $("#wrConfirmModal");
    if (!row || !modal) return;
    confirmTarget = row;
    $("#wrConfirmRef").textContent = row.reference;
    $("#wrConfirmBusiness").textContent = `${row.business} — ${row.package}`;
    $("#wrConfirmExpected").textContent = money(row.amount);
    $("#wrConfirmGateway").value = row.provider_reference || "";
    $("#wrConfirmAmount").value = Number(row.amount).toFixed(2);
    $("#wrConfirmAttest").checked = false;
    const message = $("#wrConfirmMsg");
    message.textContent = "";
    message.className = "wr-modal-msg";
    $("#wrConfirmSubmit").disabled = false;
    $("#wrConfirmSubmit").textContent = "Record confirmed payment";
    modal.hidden = false;
    setTimeout(() => $("#wrConfirmGateway").focus(), 40);
  }
  function closeConfirmPayment() {
    const modal = $("#wrConfirmModal");
    if (modal) modal.hidden = true;
    confirmTarget = null;
  }
  $$("[data-wr-close]").forEach((element) => element.addEventListener("click", closeConfirmPayment));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("#wrConfirmModal") && !$("#wrConfirmModal").hidden) closeConfirmPayment();
  });

  $("#wrConfirmSubmit")?.addEventListener("click", async () => {
    if (!confirmTarget) return;
    const button = $("#wrConfirmSubmit");
    const message = $("#wrConfirmMsg");
    const say = (text, tone) => { message.textContent = text; message.className = "wr-modal-msg " + tone; };
    const gateway = $("#wrConfirmGateway").value.trim();
    const amount = Number($("#wrConfirmAmount").value);

    if (!$("#wrConfirmAttest").checked) return say("Tick the box to confirm you checked this payment in Valmont-Pay.", "bad");
    if (gateway.length < 4) return say("Enter the gateway reference Valmont-Pay shows for this transaction.", "bad");
    if (!Number.isFinite(amount) || amount <= 0) return say("Enter the amount Valmont-Pay shows as received.", "bad");
    if (pesewas(amount) !== pesewas(confirmTarget.amount)) {
      return say(`Amount mismatch: Valmont-Pay shows ${money(amount)} but this request is ${money(confirmTarget.amount)}. Correct the amount or leave it for review.`, "bad");
    }

    button.disabled = true;
    button.textContent = "Recording…";
    try {
      await api("/api/admin/website-requests/confirm-payment", {
        method: "POST",
        body: JSON.stringify({
          reference: confirmTarget.reference,
          gateway_reference: gateway,
          received_amount: amount,
          verified_in_valmontpay: true,
        }),
      });
      say("Payment recorded as confirmed.", "good");
      setTimeout(closeConfirmPayment, 500);
      loadWebsiteRequests();
    } catch (err) {
      say(err.message, "bad");
      button.disabled = false;
      button.textContent = "Record confirmed payment";
    }
  });

  /* ---------- build progress: started / completed ----------
     Workflow state only. It never touches the payment fields, and the API
     refuses to advance a request whose payment is not confirmed. */
  async function markBuildStatus(button) {
    const reference = button.dataset.wrBuild;
    const next = button.dataset.wrNext;
    if (!reference || !next) return;
    const word = next === "completed" ? "completed" : "started";
    if (!window.confirm(`Mark ${shortRef(reference)} as ${word}?`)) return;
    button.disabled = true;
    try {
      await api("/api/admin/website-requests/build-status", {
        method: "POST",
        body: JSON.stringify({ reference, build_status: next }),
      });
    } catch (err) {
      alert(err.message);
    }
    loadWebsiteRequests();
  }

  /* ---------- float + supplier wallet ---------- */
  async function loadFloat() {
    try {
      const d = await api("/api/admin/float");
      let walletInfo = null;
      try {
        walletInfo = await api("/api/admin/wallet-balance");
      } catch {}

      const cards = $("#floatCards");
      if (cards && d.balances) {
        let cardsHtml = d.balances
          .map(
            (b) => `<div class="stat-card stat-card-${b.code}">
              <div class="label"><span class="net-chip ${b.code}">${NET_NAMES[b.code] || b.code}</span> float</div>
              <div class="value ${b.low ? "low" : "ok"}">${fmt(b.balance)}</div>
              <div class="sub">${b.low ? "⚠ LOW — below " + fmt(b.threshold) : "healthy"}</div>
            </div>`
          )
          .join("");

        if (walletInfo) {
          const supplierWallets = walletInfo.suppliers || [walletInfo];
          cardsHtml += supplierWallets.map((w) => `<div class="stat-card" style="border-top:3px solid ${w.ok ? "var(--orange)" : "#d33"}">
            <div class="label">${(w.supplier || "Supplier").replace(/^./, (c) => c.toUpperCase())} Wallet${w.priority ? ` · #${w.priority}` : ""}</div>
            <div class="value ${w.ok ? "ok" : "low"}">${w.ok ? fmt(w.balance) : "Unavailable"}</div>
            <div class="sub">${w.ok ? (w.mock ? "Simulated wallet" : "Live wholesale balance") : (w.error || "Health check failed")}</div>
          </div>`).join("");
        }

        cards.innerHTML = cardsHtml;
      }

      const ledger = $("#ledgerBody");
      if (ledger) {
        ledger.innerHTML = d.ledger && d.ledger.length
          ? d.ledger
              .map(
                (l) => `<tr>
                  <td>${new Date(l.created_at).toLocaleString("en-GH")}</td>
                  <td><span class="net-chip ${l.network}">${NET_NAMES[l.network] || l.network}</span></td>
                  <td>${l.direction}</td>
                  <td>${l.direction === "debit" ? "−" : "+"}${fmt(l.amount)}</td>
                  <td><b style="color:#fff">${fmt(l.balance_after)}</b></td>
                  <td>${l.note || ""}</td>
                </tr>`
              )
              .join("")
          : `<tr><td colspan="6" class="empty">No float ledger entries yet — top up float or seed initial float above to start.</td></tr>`;
      }
    } catch {
      // Handled by api()
    }
  }

  $("#topupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/admin/float/topup", {
        method: "POST",
        body: JSON.stringify({ network: $("#topupNet").value, amount: Number($("#topupAmount").value) }),
      });
      $("#topupAmount").value = "";
      loadFloat();
    } catch (err) {
      alert(err.message);
    }
  });

  /* ---------- prices & sync ---------- */
  async function loadCatalog() {
    try {
      const d = await api("/api/admin/bundles");
      const body = $("#catalogBody");
      if (!body) return;
      body.innerHTML = d.bundles && d.bundles.length
        ? d.bundles
            .map((b) => {
              const gb = b.size_mb >= 1024 ? b.size_mb / 1024 + "GB" : b.size_mb + "MB";
              const margin = Number((b.sell_price - b.cost_price).toFixed(2));
              const pct = b.cost_price > 0 ? ((margin / b.cost_price) * 100).toFixed(1) + "%" : "—";
              return `<tr>
                <td><span class="net-chip ${b.network_code}">${b.network_name || b.network_code}</span></td>
                <td><b>${gb}</b></td>
                <td>${b.validity_days ? b.validity_days + " days" : "No Expiry"}</td>
                <td>${fmt(b.cost_price)}</td>
                <td><b style="color:#fff">${fmt(b.sell_price)}</b></td>
                <td><span class="badge-ok">+${fmt(margin)} (${pct})</span></td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="6" class="empty">No bundles found in catalogue.</td></tr>`;
    } catch {
      // Handled by api()
    }
  }

  $("#btnSyncPrices")?.addEventListener("click", async () => {
    const btn = $("#btnSyncPrices");
    const msg = $("#syncStatusMsg");
    const reviewArea = $("#priceReviewArea");
    const reviewBody = $("#priceReviewBody");

    btn.disabled = true;
    btn.textContent = "Fetching RemaData prices…";
    if (msg) msg.innerHTML = "";

    try {
      const data = await api("/api/admin/remadata-prices");
      syncReviewData = data.bundles || [];

      let lossCount = 0;
      reviewBody.innerHTML = syncReviewData
        .map((b) => {
          const gb = b.size_mb >= 1024 ? b.size_mb / 1024 + "GB" : b.size_mb + "MB";
          if (b.is_loss) lossCount++;
          const costDiff = Number((b.new_cost - b.current_cost).toFixed(2));
          const diffStr = costDiff > 0 ? ` (+${fmt(costDiff)})` : costDiff < 0 ? ` (${fmt(costDiff)})` : " (same)";

          return `<tr class="${b.is_loss ? "row-loss" : ""}">
            <td><span class="net-chip ${b.network}">${b.network_name}</span></td>
            <td><b>${gb}</b></td>
            <td>${fmt(b.current_cost)}</td>
            <td><b style="color:var(--orange)">${fmt(b.new_cost)}</b><small style="color:var(--muted)">${diffStr}</small></td>
            <td>${fmt(b.current_sell)}</td>
            <td>${fmt(b.current_margin)}</td>
            <td>
              <input class="inp inp-suggested-sell" type="number" step="0.1"
                     data-id="${b.id}" data-cost="${b.new_cost}"
                     value="${b.is_loss ? b.suggested_sell.toFixed(2) : b.current_sell.toFixed(2)}"
                     style="width:110px;padding:6px 10px;font-size:13px;background:rgba(0,0,0,0.3)">
            </td>
            <td><b class="${b.is_loss ? "err" : ""}" id="margin-preview-${b.id}">${fmt(b.new_margin)}</b></td>
            <td>${b.is_loss ? '<span class="badge-loss">⚠️ AT LOSS</span>' : '<span class="badge-ok">✓ Margin OK</span>'}</td>
          </tr>`;
        })
        .join("");

      // Update margin preview on custom sell price input change
      $$(".inp-suggested-sell", reviewBody).forEach((inp) => {
        inp.addEventListener("input", () => {
          const id = inp.dataset.id;
          const cost = Number(inp.dataset.cost);
          const sell = Number(inp.value) || 0;
          const marginEl = $(`#margin-preview-${id}`);
          if (marginEl) {
            const m = Number((sell - cost).toFixed(2));
            marginEl.textContent = fmt(m);
            marginEl.className = sell <= cost ? "err" : "";
          }
        });
      });

      if (reviewArea) reviewArea.style.display = "block";
      if (msg) {
        msg.innerHTML = `<div class="notice ok" style="margin-top:10px">
          Fetched <b>${syncReviewData.length}</b> bundle costs from RemaData.
          ${lossCount > 0 ? `<b style="color:var(--red)">${lossCount} bundles</b> are selling at or below the new wholesale cost. Suggested sell prices have been calculated (+15% margin). Review below and click Apply.` : "All margins are healthy."}
        </div>`;
      }
    } catch (err) {
      if (msg) msg.innerHTML = `<div class="notice err" style="margin-top:10px">${err.message}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = "⚡ Sync prices from RemaData";
    }
  });

  $("#btnCancelPrices")?.addEventListener("click", () => {
    const reviewArea = $("#priceReviewArea");
    if (reviewArea) reviewArea.style.display = "none";
    const msg = $("#syncStatusMsg");
    if (msg) msg.innerHTML = "";
    syncReviewData = null;
  });

  $("#btnApplyPrices")?.addEventListener("click", async () => {
    if (!syncReviewData) return;
    const btn = $("#btnApplyPrices");
    btn.disabled = true;
    btn.textContent = "Applying updates…";

    const updates = [];
    $$(".inp-suggested-sell", $("#priceReviewBody")).forEach((inp) => {
      const id = Number(inp.dataset.id);
      const cost = Number(inp.dataset.cost);
      const sell = Number(inp.value);
      if (id && cost >= 0) {
        updates.push({ id, cost_price: cost, sell_price: sell > 0 ? sell : undefined });
      }
    });

    try {
      const res = await api("/api/admin/bundles/update-prices", {
        method: "POST",
        body: JSON.stringify({ updates }),
      });
      alert(res.message || "Prices updated successfully!");
      $("#priceReviewArea").style.display = "none";
      const msg = $("#syncStatusMsg");
      if (msg) msg.innerHTML = `<div class="notice ok">${res.message || "Prices updated and active in catalogue."}</div>`;
      syncReviewData = null;
      loadCatalog();
      loadFloat();
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Apply confirmed updates";
    }
  });

  /* ---------- orders + manual refund completion ---------- */
  async function loadOrders() {
    try {
      const status = $("#fStatus")?.value || "all";
      const network = $("#fNetwork")?.value || "all";
      const isFiltered = status !== "all" || network !== "all";
      const d = await api(`/api/admin/orders?status=${encodeURIComponent(status)}&network=${encodeURIComponent(network)}&limit=60`);
      const body = $("#ordersBody");
      if (!body) return;
      body.innerHTML = d.orders && d.orders.length
        ? d.orders
            .map((o) => {
              const actions = [];
              if (o.retryable) actions.push(`<button class="btn btn-ghost btn-sm" data-retry="${escapeHtml(o.reference)}">Retry</button>`);
              if (o.refund_completable) actions.push(`<button class="btn btn-orange btn-sm" data-complete-refund="${escapeHtml(o.reference)}">Mark gateway refund completed</button>`);
              const refundInfo = o.status === "refund_pending"
                ? `<small style="display:block;color:var(--orange);margin-top:4px">${escapeHtml(o.refund_note || "Awaiting manual gateway refund")}</small>`
                : "";
              return `<tr>
                <td><b style="color:#fff">${escapeHtml(o.reference)}</b></td>
                <td>${escapeHtml(o.phone)}</td>
                <td>${escapeHtml(o.bundle || "—")} <span class="net-chip ${escapeHtml(o.network || "")}">${escapeHtml(NET_NAMES[o.network] || "")}</span></td>
                <td>${fmt(o.amount)}</td>
                <td style="color:var(--muted)">${fmt(o.cost)}</td>
                <td>${fmt(o.margin)}</td>
                <td><span class="pill ${escapeHtml(o.status)}">${escapeHtml(o.status === "refund_pending" ? "refund pending" : o.status)}</span>${refundInfo}</td>
                <td>${Number(o.attempts || 0)}</td>
                <td>${o.supplier ? `<small style="display:block;color:var(--orange)">${escapeHtml(o.supplier)}</small>` : ""}${o.supplier_error ? `<span class="err">${escapeHtml(o.supplier_error)}</span>` : escapeHtml(o.supplier_ref || "—")}</td>
                <td>${actions.join(" ")}</td>
              </tr>`;
            })
            .join("")
        : `<tr><td colspan="10" class="empty">${isFiltered ? "No orders match the selected filters." : "No orders yet — they'll appear here after your first sale."}</td></tr>`;

      $$("[data-retry]").forEach((b) =>
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            const r = await api("/api/admin/orders/retry", {
              method: "POST",
              body: JSON.stringify({ reference: b.dataset.retry }),
            });
            alert(`${b.dataset.retry}: retried → ${r.ok ? "delivered" : r.reason || "failed"}`);
            loadOrders();
          } catch (err) {
            alert(err.message);
            b.disabled = false;
          }
        })
      );

      $$("[data-complete-refund]").forEach((b) =>
        b.addEventListener("click", async () => {
          const reference = b.dataset.completeRefund;
          const sure = window.confirm(
            `Confirm that you completed the real Valmont-Pay gateway refund for ${reference}. This does not submit a refund; it records your completed action.`
          );
          if (!sure) return;
          const note = window.prompt("Gateway reconciliation note (optional):", "") || "";
          b.disabled = true;
          try {
            await api("/api/admin/orders/refund-complete", {
              method: "POST",
              body: JSON.stringify({ reference, gateway_refund_completed: true, note }),
            });
            alert(`${reference}: refund completion recorded.`);
            loadOrders();
          } catch (err) {
            alert(err.message);
            b.disabled = false;
          }
        })
      );
    } catch {
      // Handled by api()
    }
  }

  $("#orderFilters")?.addEventListener("submit", (e) => {
    e.preventDefault();
    loadOrders();
  });

  /* ---------- review moderation (folded /api/account endpoint) ---------- */
  function reviewAudit(review) {
    const history = Array.isArray(review.moderation_history) ? review.moderation_history : [];
    if (!history.length) return "No moderation action yet";
    return history.slice(-2).map((entry) => {
      const when = entry.at ? new Date(entry.at).toLocaleString("en-GH") : "unknown time";
      return `${escapeHtml(entry.action || "action")} · ${escapeHtml(entry.by || "administrator")} · ${escapeHtml(when)}`;
    }).join("<br>");
  }

  async function loadReviews() {
    const message = $("#reviewAdminMsg");
    try {
      const network = $("#reviewNetwork")?.value || "all";
      const status = $("#reviewStatus")?.value || "all";
      const d = await api(`/api/reviews/admin?network=${encodeURIComponent(network)}&status=${encodeURIComponent(status)}&limit=100`);
      const body = $("#reviewsBody");
      if (!body) return;
      const rows = d.reviews || [];
      if (message) message.textContent = `${rows.length} review${rows.length === 1 ? "" : "s"} shown.`;
      body.innerHTML = rows.length
        ? rows.map((r) => {
            const verification = r.order_verification || {};
            const verified = verification.valid
              ? `<b style="color:var(--green)">✓ ${escapeHtml(verification.reason || "Delivered order verified")}</b>`
              : `<b style="color:var(--red)">✗ ${escapeHtml(verification.reason || "Order link could not be verified")}</b>`;
            const transition = r.status === "published" ? "removed" : "published";
            const action = r.status === "published" ? "Hide" : "Unhide";
            const stars = "★".repeat(Math.max(0, Math.min(5, Number(r.rating) || 0)));
            const size = Number(r.size_mb) >= 1024 ? `${Number(r.size_mb) / 1024}GB` : `${Number(r.size_mb)}MB`;
            return `<tr>
              <td><span class="net-chip ${escapeHtml(r.network || "")}">${escapeHtml(NET_NAMES[r.network] || r.network || "—")}</span> <b>${escapeHtml(size)}</b></td>
              <td><b style="color:var(--orange)">${stars}</b> ${Number(r.rating) || "—"}/5<br><b>${escapeHtml(r.title || "Untitled review")}</b><br><small style="color:var(--muted)">${escapeHtml(r.body || "No written comment")}</small></td>
              <td>${verified}<br><code>${escapeHtml(r.order_reference || verification.reference || "—")}</code><br><small>${escapeHtml(verification.order_status || "unknown")}</small></td>
              <td><span class="pill ${escapeHtml(r.status)}">${escapeHtml(r.status === "removed" ? "hidden" : r.status)}</span><br><small>${escapeHtml(r.author || "Valmont customer")}</small></td>
              <td><small>${reviewAudit(r)}</small></td>
              <td><button class="btn ${r.status === "published" ? "btn-ghost" : "btn-orange"} btn-sm" data-review-transition="${Number(r.id)}" data-review-status="${transition}">${action}</button></td>
            </tr>`;
          }).join("")
        : '<tr><td colspan="6" class="empty">No reviews match the selected filters.</td></tr>';

      $$("[data-review-transition]").forEach((button) => {
        button.addEventListener("click", async () => {
          const id = Number(button.dataset.reviewTransition);
          const nextStatus = button.dataset.reviewStatus;
          const action = nextStatus === "removed" ? "hide" : "unhide";
          if (!window.confirm(`Are you sure you want to ${action} this review? The review will be retained with its audit history.`)) return;
          button.disabled = true;
          try {
            await api("/api/reviews/admin", {
              method: "POST",
              body: JSON.stringify({ id, status: nextStatus }),
            });
            loadReviews();
          } catch (err) {
            alert(err.message);
            button.disabled = false;
          }
        });
      });
    } catch (error) {
      if (message) message.innerHTML = `<span class="err">${escapeHtml(error.message)}</span>`;
    }
  }

  $("#reviewFilters")?.addEventListener("submit", (e) => {
    e.preventDefault();
    loadReviews();
  });

  /* ---------- P&L ---------- */
  async function loadPl(days) {
    try {
      activePlDays = days;
      const d = await api(`/api/admin/pl?days=${days}`);
      const body = $("#plBody");
      if (!body) return;
      let total = { orders: 0, revenue: 0, cost: 0, margin: 0 };
      body.innerHTML = d.rows && d.rows.length
        ? d.rows
            .map((r) => {
              total.orders += Number(r.orders);
              total.revenue += Number(r.revenue);
              total.cost += Number(r.cost);
              total.margin += Number(r.margin);
              return `<tr>
                <td>${r.day}</td>
                <td><span class="net-chip ${r.network}">${NET_NAMES[r.network] || r.network}</span></td>
                <td>${r.orders}</td>
                <td>${fmt(r.revenue)}</td>
                <td style="color:var(--muted)">${fmt(r.cost)}</td>
                <td><b style="color:var(--green)">${fmt(r.margin)}</b></td>
              </tr>`;
            })
            .join("") +
          `<tr style="border-top:2px solid var(--line-strong)">
            <td><b style="color:#fff">Total</b></td><td></td>
            <td><b style="color:#fff">${total.orders}</b></td>
            <td><b style="color:#fff">${fmt(total.revenue)}</b></td>
            <td><b style="color:#fff">${fmt(total.cost)}</b></td>
            <td><b style="color:var(--green)">${fmt(total.margin)}</b></td>
          </tr>`
        : `<tr><td colspan="6" class="empty">No sales data yet — revenue and margin breakdown will appear here after orders are paid and delivered.</td></tr>`;
    } catch {
      // Handled by api()
    }
  }

  $$("[data-days]").forEach((b) =>
    b.addEventListener("click", () => {
      const days = Number(b.dataset.days);
      activePlDays = days;
      $$("[data-days]").forEach((btn) => {
        if (Number(btn.dataset.days) === activePlDays) {
          btn.className = "btn btn-orange btn-sm";
        } else {
          btn.className = "btn btn-ghost btn-sm";
        }
      });
      loadPl(days);
    })
  );

  /* ---------- webhooks ---------- */
  async function loadWebhooks() {
    try {
      const d = await api("/api/admin/webhooks?limit=25");
      const body = $("#webhooksBody");
      if (!body) return;
      body.innerHTML = d.webhooks && d.webhooks.length
        ? d.webhooks
            .map(
              (w) => `<tr>
                <td>${new Date(w.created_at).toLocaleString("en-GH")}</td>
                <td>${w.signature_valid ? '<b style="color:var(--green)">✓ valid</b>' : '<b style="color:var(--red)">✗ INVALID</b>'}</td>
                <td>${w.handled ? "✓" : "—"}</td>
                <td>${w.error ? `<span class="err">${w.error}</span>` : "—"}</td>
                <td style="font-size:11px;color:var(--muted);max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${JSON.stringify(w.payload).slice(0, 160)}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="empty">No webhook events yet — they appear after the first payment.</td></tr>`;
    } catch {
      // Handled by api()
    }
  }

  /* ---------- SMS leads (marketing opt-ins from the storefront popup) ---------- */
  let smsLeadPhones = [];

  async function loadSmsLeads() {
    try {
      const d = await api("/api/admin/sms-leads");
      smsLeadPhones = d.phones || [];
      const body = $("#smsLeadsBody");
      const countPill = $("#smsLeadCount");
      const copyBtn = $("#btnCopySmsLeads");

      if (countPill) countPill.textContent = `${d.count} lead${d.count === 1 ? "" : "s"}`;
      if (copyBtn) copyBtn.disabled = !smsLeadPhones.length;
      if (!body) return;

      body.innerHTML = d.leads && d.leads.length
        ? d.leads
            .map(
              (l, i) => `<tr>
                <td style="color:var(--muted)">${i + 1}</td>
                <td><b style="color:#fff;letter-spacing:0.03em">${l.phone}</b></td>
                <td>${l.network ? `<span class="net-chip ${l.network}">${NET_NAMES[l.network] || l.network}</span>` : "—"}</td>
                <td style="color:var(--muted)">${l.source || "storefront-popup"}</td>
                <td>${new Date(l.created_at).toLocaleString("en-GH")}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="empty">No SMS leads yet — the storefront popup auto-asks visitors for their number 10 seconds after landing. Leads appear here as they opt in.</td></tr>`;
    } catch {
      // Handled by api()
    }
  }

  $("#btnCopySmsLeads")?.addEventListener("click", async () => {
    if (!smsLeadPhones.length) return;
    // Comma-separated on one line — pastes straight into SMS blasting platforms
    const text = smsLeadPhones.join(",");
    const msg = $("#smsCopyMsg");
    const btn = $("#btnCopySmsLeads");
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch { /* fall through to legacy path */ }
    if (!copied) {
      // Legacy fallback (non-secure contexts / older browsers)
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { copied = document.execCommand("copy"); } catch { copied = false; }
      ta.remove();
    }
    if (msg) {
      msg.innerHTML = copied
        ? `<div class="notice ok" style="margin:10px 0 0">✅ Copied <b>${smsLeadPhones.length}</b> number${smsLeadPhones.length === 1 ? "" : "s"} to clipboard — paste into your SMS blasting platform.</div>`
        : `<div class="notice" style="margin:10px 0 0">Clipboard blocked by browser. Select &amp; copy manually: <b style="user-select:all">${text}</b></div>`;
    }
    if (btn && copied) {
      const original = btn.textContent;
      btn.textContent = "✅ Copied!";
      setTimeout(() => { btn.textContent = original; }, 2000);
    }
  });

  /* ---------- overview: WhatsApp, Referrals, Resellers ---------- */
  async function loadOverview() {
    try {
      const d = await api("/api/admin/overview");

      // WhatsApp stats
      const wa = d.whatsapp || {};
      $("#waStats").innerHTML =
        `<div><b>${wa.active_sessions || 0}</b> active sessions (24h)</div>` +
        `<div><b>${wa.total_orders || 0}</b> orders via WhatsApp</div>`;
      const msgs = (wa.recent_messages || []).slice(0, 10);
      $("#waMessages").innerHTML = msgs.length
        ? msgs.map(m => `<div style="padding:4px 0;border-bottom:1px solid var(--border)"><span style="color:var(--muted)">${m.direction === "inbound" ? "←" : "→"}</span> <b>${m.phone}</b>: ${(m.body || "").slice(0, 60)}</div>`).join("")
        : '<div style="color:var(--muted)">No recent messages</div>';

      // Referral stats
      const ref = d.referrals || {};
      $("#refStats").innerHTML =
        `<div><b>${ref.total || 0}</b> total referrals</div>` +
        `<div style="color:var(--green)"><b>${ref.rewarded || 0}</b> rewarded</div>` +
        `<div style="color:var(--orange)"><b>${ref.pending || 0}</b> pending</div>`;

      // Reseller stats
      const res = d.resellers || {};
      $("#resStats").innerHTML =
        `<div><b>${res.active || 0}</b> active stores (${res.total || 0} total)</div>` +
        `<div>Revenue: <b>GH₵${(res.total_revenue || 0).toFixed(2)}</b></div>` +
        `<div>Earnings paid: <b>GH₵${(res.total_earnings || 0).toFixed(2)}</b></div>`;
      const stores = (res.stores || []).filter(s => s.status === "active");
      $("#resStores").innerHTML = stores.length
        ? stores.map(s => `<div style="padding:4px 0;border-bottom:1px solid var(--border)"><b>${s.store_name}</b> <span style="color:var(--muted)">/s/${s.slug}</span> · ${s.markup_percent}% · ${s.total_orders} orders</div>`).join("")
        : '<div style="color:var(--muted)">No active stores yet</div>';

      // Channel breakdown
      const ch = d.orders_by_channel || {};
      const total = Object.values(ch).reduce((a, b) => a + b, 0);
      $("#channelStats").innerHTML = total
        ? Object.entries(ch).map(([k, v]) => {
            const pct = ((v / total) * 100).toFixed(1);
            return `<div style="display:flex;justify-content:space-between;padding:4px 0"><span>${k}</span><b>${v} (${pct}%)</b></div>`;
          }).join("")
        : '<div style="color:var(--muted)">No orders yet</div>';
    } catch (e) {
      $("#waStats").innerHTML = `<div style="color:var(--red)">Failed to load: ${e.message}</div>`;
    }
  }
})();
