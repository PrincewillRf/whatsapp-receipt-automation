const ADMIN_KEY_STORAGE = 'slipbot_admin_key';

function getStoredAdminKey() {
  try {
    return window.sessionStorage.getItem(ADMIN_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function setStoredAdminKey(key) {
  state.adminKey = key || '';
  try {
    if (state.adminKey) {
      window.sessionStorage.setItem(ADMIN_KEY_STORAGE, state.adminKey);
    } else {
      window.sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    }
  } catch {
    // Ignore storage errors in private/restricted browsers
  }
}

const state = {
  activePhone: '',
  accounts: [],
  currencies: [],
  adminData: null,
  lastReceiptCode: '',
  adminKey: getStoredAdminKey(),
  activeView: 'sim',
};

const $ = (id) => document.getElementById(id);

function promptAdminKey(message = 'Enter your ADMIN_API_KEY to unlock protected admin endpoints.', focus = false) {
  const banner = $('admin-auth-banner');
  const msgEl = $('admin-auth-msg');
  if (!banner) return;
  if (msgEl) {
    msgEl.textContent = message;
  }
  banner.classList.remove('hidden');
  if (focus) {
    const inp = $('admin-key-input');
    if (inp) {
      inp.focus();
      inp.select();
    }
  }
}

function hideAdminAuthBanner() {
  const banner = $('admin-auth-banner');
  if (banner) banner.classList.add('hidden');
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatWaText(raw) {
  let html = esc(raw);
  // Links
  html = html.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener">$1</a>'
  );
  // Bold *text*
  html = html.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
  // Italic _text_
  html = html.replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!])/g, '$1<em>$2</em>');
  // Inline code `text`
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Line breaks
  html = html.replace(/\n/g, '<br/>');
  return html;
}

function formatMoney(amount, symbol, code) {
  const num = Number(amount || 0);
  const hasFrac = Math.abs(num % 1) > 0.001;
  const formatted = num.toLocaleString('en-US', {
    minimumFractionDigits: hasFrac ? 2 : 0,
    maximumFractionDigits: 2,
  });
  return `${symbol}${formatted}`;
}

function initials(name) {
  const parts = String(name || 'SB').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.adminKey && !headers['x-admin-key']) {
    headers['x-admin-key'] = state.adminKey;
  }
  const resp = await fetch(url, {
    ...opts,
    headers,
  });
  if (!resp.ok) {
    const errBody = await resp.json().catch(() => ({ error: resp.statusText }));
    const err = new Error(errBody.error || `Request failed (${resp.status})`);
    err.status = resp.status;
    if (resp.status === 401) {
      promptAdminKey(
        state.adminKey
          ? 'Invalid ADMIN_API_KEY. Please re-enter it to unlock.'
          : 'Enter your ADMIN_API_KEY to unlock protected admin endpoints.'
      );
    }
    throw err;
  }
  return resp.json();
}

// Health / Status Banner
async function loadHealth() {
  try {
    const data = await api('/health');
    $('env-status').textContent = `${data.dbMode.toUpperCase()} · Default ${data.defaultCurrency} · ${data.whatsappMode === 'live' ? 'WhatsApp Live' : 'Local Simulator'} · ${data.billingMode === 'paystack-live' ? 'Paystack Live' : 'Sandbox Billing'}`;
    // Production deployments disable the unauthenticated Simulator API: hide its tab.
    if (data.simulatorEnabled === false) {
      const simTab = $('tab-sim');
      if (simTab) simTab.classList.add('hidden');
      if (state.activeView === 'sim') switchView('admin');
    }
  } catch {
    $('env-status').textContent = 'Offline';
  }
}

// View Switcher
function switchView(view) {
  state.activeView = view;
  const isSim = view === 'sim';
  $('tab-sim').classList.toggle('active', isSim);
  $('tab-sim').setAttribute('aria-selected', String(isSim));
  $('tab-admin').classList.toggle('active', !isSim);
  $('tab-admin').setAttribute('aria-selected', String(!isSim));
  $('view-sim').classList.toggle('hidden', !isSim);
  $('view-admin').classList.toggle('hidden', isSim);
  if (!isSim) {
    loadAdminOverview().catch((err) => {
      if (err?.status !== 401) {
        toast(`Failed to load admin overview: ${err.message}`);
      }
    });
  } else {
    loadAccounts().catch((err) => {
      if (err?.status !== 401) {
        toast(`Failed to load accounts: ${err.message}`);
      }
    });
    if (state.activePhone) {
      loadMessages(state.activePhone).catch((err) => {
        if (err?.status !== 401) {
          toast(`Failed to load messages: ${err.message}`);
        }
      });
    }
  }
}

// Simulator Accounts Sidebar
async function loadAccounts() {
  const data = await api('/api/sim/accounts');
  state.accounts = data.accounts || [];

  const list = $('account-list');
  if (state.accounts.length === 0) {
    list.innerHTML = `<div style="font-size:12.5px;color:#64748b;padding:8px">No businesses yet. Enter a phone number above and send <strong>START</strong>.</div>`;
    return;
  }

  let html = '';
  for (const acc of state.accounts) {
    const isActive = acc.ownerPhone === state.activePhone;
    const usage =
      acc.quota.monthlyLimit === null
        ? `${acc.quota.monthlyUsed} sent`
        : `${acc.quota.monthlyUsed}/${acc.quota.monthlyLimit}`;
    html += `
      <button class="account-item ${isActive ? 'active' : ''}" data-phone="${esc(acc.ownerPhone)}">
        <div class="acc-avatar" style="background:${esc(acc.accentColor || '#0F766E')}">${esc(initials(acc.name))}</div>
        <div class="acc-meta">
          <div class="acc-top">
            <span class="acc-name">${esc(acc.name)}</span>
            <span class="badge ${esc(acc.quota.plan)}">${esc(acc.quota.plan)}</span>
          </div>
          <div class="acc-sub">
            <span>${esc(acc.currencySymbol.trim())} ${esc(acc.currencyCode)}</span>
            <span>·</span>
            <span>${esc(usage)}</span>
          </div>
        </div>
      </button>`;

    for (const s of acc.staff || []) {
      const staffActive = s.phone === state.activePhone;
      html += `
        <button class="account-item is-staff ${staffActive ? 'active' : ''}" data-phone="${esc(s.phone)}">
          <div class="acc-avatar">${esc(initials(s.label))}</div>
          <div class="acc-meta">
            <div class="acc-top">
              <span class="acc-name">${esc(s.label)}</span>
              <span class="badge staff">staff</span>
            </div>
            <div class="acc-sub">+${esc(s.phone)}</div>
          </div>
        </button>`;
    }
  }
  list.innerHTML = html;

  list.querySelectorAll('.account-item').forEach((btn) => {
    btn.addEventListener('click', () => selectPhone(btn.dataset.phone));
  });

  if (!state.activePhone && state.accounts[0]) {
    selectPhone(state.accounts[0].ownerPhone);
  }
}

async function selectPhone(phone) {
  state.activePhone = phone.replace(/\D+/g, '') || phone;
  // Normalize 0803... locally for matching active class
  if (state.activePhone.length === 11 && state.activePhone.startsWith('0')) {
    state.activePhone = '234' + state.activePhone.slice(1);
  }
  document.querySelectorAll('.account-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.phone === state.activePhone);
  });
  await loadMessages(state.activePhone);
}

function updateChatHeader(biz, phone) {
  const titleEl = $('chat-title');
  const subEl = $('chat-subtitle');
  const avatarEl = $('chat-avatar');
  const roleBadge = $('chat-role-badge');
  const quotaPill = $('chat-quota-pill');

  if (biz) {
    titleEl.textContent = biz.name || 'New Business (Onboarding)';
    avatarEl.textContent = initials(biz.name || 'SB');
    subEl.textContent = `+${phone} · ${biz.currencySymbol.trim()} ${biz.currencyCode}${biz.onboardingStep !== 'completed' ? ` · Onboarding: ${biz.onboardingStep}` : ''}`;
    roleBadge.className = `badge ${biz.role === 'staff' ? 'staff' : biz.quota.plan}`;
    roleBadge.textContent = biz.role === 'staff' ? 'STAFF' : biz.quota.plan.toUpperCase();
    roleBadge.classList.remove('hidden');

    quotaPill.textContent =
      biz.quota.monthlyLimit === null
        ? `${biz.quota.monthlyUsed} / ∞ receipts · No watermark`
        : `${biz.quota.monthlyUsed} / ${biz.quota.monthlyLimit} free receipts`;
    quotaPill.classList.remove('hidden');

    const tplSelect = $('sim-template-select');
    if (tplSelect) {
      tplSelect.value = biz.templateKey || 'modern';
    }
  } else {
    titleEl.textContent = `+${phone}`;
    avatarEl.textContent = 'WA';
    subEl.textContent = 'Unregistered WhatsApp number — send START to onboard in 1 min!';
    roleBadge.classList.add('hidden');
    quotaPill.classList.add('hidden');
  }
}

function renderMessageBubble(m) {
  const row = document.createElement('div');
  row.className = `msg-row ${m.direction}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (m.messageType === 'image' && m.mediaUrl) {
    bubble.classList.add('has-image');
    const img = document.createElement('img');
    img.src = m.mediaUrl;
    img.alt = m.receiptNumber ? `Receipt ${m.receiptNumber}` : 'Receipt PNG';
    img.className = 'bubble-receipt-img';
    img.addEventListener('click', () =>
      openLightbox(m.mediaUrl, m.receiptNumber || 'Receipt PNG')
    );
    bubble.appendChild(img);
  }

  const textDiv = document.createElement('div');
  textDiv.innerHTML = formatWaText(m.body || '');
  bubble.appendChild(textDiv);

  if (m.mediaUrl) {
    const actions = document.createElement('div');
    actions.className = 'bubble-actions';

    const dl = document.createElement('a');
    dl.href = m.mediaUrl;
    dl.download = `${m.receiptNumber || 'receipt'}.png`;
    dl.className = 'bubble-link';
    dl.textContent = 'Download PNG';
    actions.appendChild(dl);

    const view = document.createElement('button');
    view.type = 'button';
    view.className = 'bubble-link';
    view.textContent = 'Zoom Preview';
    view.addEventListener('click', () =>
      openLightbox(
        m.mediaUrl,
        m.receiptNumber || 'Receipt PNG',
        m.receiptNumber ? `/v/${encodeURIComponent(m.receiptNumber)}` : ''
      )
    );
    actions.appendChild(view);

    if (m.receiptNumber) {
      const verify = document.createElement('a');
      verify.href = `/v/${encodeURIComponent(m.receiptNumber)}`;
      verify.target = '_blank';
      verify.rel = 'noopener';
      verify.className = 'bubble-link';
      verify.textContent = 'Verify QR';
      actions.appendChild(verify);
    }

    bubble.appendChild(actions);
  }

  const time = document.createElement('div');
  time.className = 'bubble-time';
  time.textContent = formatTime(m.createdAt);
  bubble.appendChild(time);

  row.appendChild(bubble);
  return row;
}

function setLastReceiptCode(code) {
  state.lastReceiptCode = code || '';
  const paidBtn = $('chip-paid-code');
  const waybillBtn = $('chip-waybill');
  const verifyBtn = $('chip-verify-v');
  if (paidBtn) paidBtn.textContent = code ? `PAID ${code}` : 'PAID';
  if (waybillBtn) waybillBtn.textContent = code ? `WAYBILL ${code}` : 'WAYBILL';
  if (verifyBtn) verifyBtn.textContent = code ? `Open /v/${code}` : 'Verify /v/';
}

async function loadMessages(phone) {
  const data = await api(`/api/sim/messages?phone=${encodeURIComponent(phone)}`);
  updateChatHeader(data.business, data.phone);

  const container = $('chat-messages');
  container.innerHTML = '';

  let latestCode = '';
  for (const m of data.messages || []) {
    if (m.receiptNumber) latestCode = m.receiptNumber;
  }
  setLastReceiptCode(latestCode);

  if (!data.messages || data.messages.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>WhatsApp Chat Ready</h3>
        <p>${data.business ? `Send a natural sale message like <em>"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."</em>` : `This number hasn't onboarded yet. Click <strong>START</strong> below to walk through the 1-minute setup flow!`}</p>
      </div>`;
    return;
  }

  for (const m of data.messages) {
    container.appendChild(renderMessageBubble(m));
  }
  container.scrollTop = container.scrollHeight;
}

async function sendMessage({ text, imageBase64, imageMimeType }) {
  if (!state.activePhone) {
    toast('Open or select a WhatsApp number first.');
    return;
  }
  const container = $('chat-messages');
  const empty = container.querySelector('.empty-state');
  if (empty) empty.remove();

  // Optimistic outgoing user bubble
  container.appendChild(
    renderMessageBubble({
      direction: 'in',
      messageType: 'text',
      body: text || '[Logo Photo Uploaded]',
      createdAt: new Date().toISOString(),
    })
  );

  // Typing indicator
  const typing = document.createElement('div');
  typing.className = 'msg-row out';
  typing.innerHTML = `<div class="bubble typing-bubble">Generating reply…</div>`;
  container.appendChild(typing);
  container.scrollTop = container.scrollHeight;

  try {
    const res = await api('/api/sim/send', {
      method: 'POST',
      body: JSON.stringify({
        phone: state.activePhone,
        text,
        imageBase64,
        imageMimeType,
      }),
    });

    typing.remove();
    for (const r of res.replies || []) {
      if (r.receipt?.receiptNumber) {
        setLastReceiptCode(r.receipt.receiptNumber);
      }
      container.appendChild(
        renderMessageBubble({
          direction: 'out',
          messageType: r.type,
          body: r.type === 'image' ? r.caption : r.text,
          mediaUrl: r.receipt ? r.receipt.imageUrl : null,
          receiptNumber: r.receipt ? r.receipt.receiptNumber : null,
          createdAt: new Date().toISOString(),
        })
      );
    }
    container.scrollTop = container.scrollHeight;
    updateChatHeader(res.business, state.activePhone);
    loadAccounts();
  } catch (err) {
    typing.remove();
    toast(`Error: ${err.message}`);
  }
}

// Lightbox
function openLightbox(imageUrl, title, verifyUrl) {
  $('lightbox-title').textContent = title;
  $('lightbox-img').src = imageUrl;
  $('lightbox-download').href = imageUrl;
  $('lightbox-download').download = `${title}.png`;
  const vLink = $('lightbox-verify');
  if (verifyUrl) {
    vLink.href = verifyUrl;
    vLink.classList.remove('hidden');
  } else {
    vLink.classList.add('hidden');
  }
  $('lightbox').classList.remove('hidden');
}

// Owner Admin Console
async function loadCurrencies() {
  const data = await api('/api/admin/currencies');
  state.currencies = data.presets || [];
  const select = $('edit-currency-preset');
  select.innerHTML =
    `<option value="">— Custom Currency —</option>` +
    state.currencies
      .map(
        (c) =>
          `<option value="${esc(c.code)}|${esc(c.symbol)}">${esc(c.code)} (${esc(c.symbol.trim())}) — ${esc(c.label)}</option>`
      )
      .join('');
}

const SETTING_LABELS = {
  pro_monthly_price_ngn: 'Pro Monthly Price (₦)',
  pro_mode_b_monthly_cap: 'Pro Mode B Cap / mo',
  payg_starter_price_ngn: 'Starter Pack Price (₦)',
  payg_starter_credits: 'Starter Receipt Credits',
  payg_starter_mode_b: 'Starter Mode B Credits',
  payg_growth_price_ngn: 'Growth Pack Price (₦)',
  payg_growth_credits: 'Growth Receipt Credits',
  payg_growth_mode_b: 'Growth Mode B Credits',
  payg_mode_b_addon_price_ngn: 'Mode B Add-on Price (₦)',
  payg_mode_b_addon_credits: 'Mode B Add-on Credits',
  payg_custom_template_credit_cost: 'Custom Template Credit Cost',
};

function renderChannels(channels = []) {
  const tbody = $('admin-channels-body');
  if (!channels.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:20px">No WhatsApp channels configured yet. Click <strong>+ Add Number</strong> or set <code>WHATSAPP_PHONE_NUMBER_ID</code> in <code>.env</code>.</td></tr>`;
    return;
  }

  tbody.innerHTML = channels
    .map((ch) => {
      const statusBadges = [
        ch.isActive
          ? '<span class="badge pro">Active</span>'
          : '<span class="badge inactive">Inactive</span>',
        ch.isDefault ? '<span class="badge staff">Default</span>' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `
        <tr>
          <td><strong>${esc(ch.label)}</strong></td>
          <td><code>${esc(ch.phoneNumberId)}</code></td>
          <td>${esc(ch.displayPhoneNumber || '—')}</td>
          <td><code>${esc(ch.tokenPreview || 'missing')}</code></td>
          <td>${statusBadges}</td>
          <td>
            <div class="btn-group">
              ${
                !ch.isDefault
                  ? `<button class="btn-outline" data-ch-default="${esc(ch.id)}">Set Default</button>`
                  : ''
              }
              <button class="btn-outline ${ch.isActive ? 'btn-outline-danger' : ''}" data-ch-toggle="${esc(ch.id)}" data-active="${ch.isActive ? '1' : '0'}">
                ${ch.isActive ? 'Deactivate' : 'Activate'}
              </button>
            </div>
          </td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-ch-default]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/channels/${encodeURIComponent(btn.dataset.chDefault)}/default`, {
          method: 'POST',
        });
        toast('Default WhatsApp number switched!');
        await Promise.all([loadAdminOverview(), loadHealth()]);
      } catch (err) {
        toast(`Failed: ${err.message}`);
      }
    });
  });

  tbody.querySelectorAll('[data-ch-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const isCurrentlyActive = btn.dataset.active === '1';
      try {
        await api(`/api/admin/channels/${encodeURIComponent(btn.dataset.chToggle)}`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive: !isCurrentlyActive }),
        });
        toast(!isCurrentlyActive ? 'WhatsApp channel activated.' : 'WhatsApp channel deactivated.');
        await Promise.all([loadAdminOverview(), loadHealth()]);
      } catch (err) {
        toast(`Failed: ${err.message}`);
      }
    });
  });
}

function renderSettingsForm(settings = []) {
  const form = $('settings-form');
  const orderedKeys = Object.keys(SETTING_LABELS);
  const byKey = new Map(settings.map((s) => [s.key, s]));
  const keys = [
    ...orderedKeys.filter((k) => byKey.has(k)),
    ...settings.map((s) => s.key).filter((k) => !orderedKeys.includes(k)),
  ];

  form.innerHTML = keys
    .map((key) => {
      const s = byKey.get(key);
      const label = SETTING_LABELS[key] || key;
      return `
        <div class="form-row">
          <label for="setting-${esc(key)}">${esc(label)}</label>
          <input id="setting-${esc(key)}" data-setting-key="${esc(key)}" type="number" min="0" step="1" value="${esc(s?.value ?? '')}" required />
          <span class="setting-desc">${esc(s?.description ?? '')}</span>
        </div>`;
    })
    .join('');
}

async function loadAdminOverview() {
  const data = await api('/api/admin/overview');
  state.adminData = data;
  const { stats, businesses, receipts, channels, settings } = data;

  $('admin-stats').innerHTML = `
    <div class="stat-card">
      <div class="stat-label">Businesses</div>
      <div class="stat-value">${stats.totalBusinesses}</div>
      <div class="stat-sub">${stats.proBusinesses} Pro · ${stats.freeBusinesses} Free</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Receipts This Month</div>
      <div class="stat-value">${stats.receiptsThisMonth}</div>
      <div class="stat-sub">${stats.totalReceipts} total all-time</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Paid Orders</div>
      <div class="stat-value">${stats.paidPayments}</div>
      <div class="stat-sub">Pro @ ₦${Number(data.platform.proMonthlyPriceNgn).toLocaleString()}/mo</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Billing Revenue</div>
      <div class="stat-value">₦${Number(stats.totalRevenueNgn).toLocaleString()}</div>
      <div class="stat-sub">${(channels || []).filter((c) => c.isActive).length} active WA line(s)</div>
    </div>`;

  renderChannels(channels || []);
  renderSettingsForm(settings || []);

  const tbody = $('admin-businesses-body');
  if (!businesses.length) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align:center;color:#64748b;padding:24px">No businesses yet.</td></tr>`;
  } else {
    tbody.innerHTML = businesses
      .map((b) => {
        const usage =
          b.quota.monthlyLimit === null
            ? `${b.quota.monthlyUsed} / ∞`
            : `${b.quota.monthlyUsed} / ${b.quota.monthlyLimit}`;
        const creditsLabel = `${b.receiptCreditsBalance ?? 0} rcp · ${b.modeBCreditsBalance ?? 0} B`;
        const tplLabel = `${b.templateKey || 'modern'}${b.hasCustomTemplate ? ' (bg)' : ''}`;
        const sigLabel = b.signatureImage
          ? 'Photo'
          : b.signatureText
          ? `Text: ${b.signatureText}`
          : 'None';
        const hasSig = Boolean(b.signatureImage || b.signatureText);
        return `
          <tr>
            <td>
              <div class="biz-cell">
                <span class="biz-dot" style="background:${esc(b.accentColor)}"></span>
                <div>
                  <div class="biz-name">${esc(b.name || 'Onboarding…')}</div>
                  <div class="biz-prefix">Prefix: ${esc(b.receiptPrefix)} · ${b.staff.length} staff</div>
                </div>
              </div>
            </td>
            <td>+${esc(b.ownerPhone)}</td>
            <td><strong>${esc(b.currencySymbol.trim())}</strong> ${esc(b.currencyCode)}</td>
            <td><span class="badge ${esc(b.plan)}">${esc(b.plan)}</span></td>
            <td>${esc(usage)}</td>
            <td>${esc(creditsLabel)}</td>
            <td>${esc(b.modeBUsedThisMonth ?? 0)}</td>
            <td>${esc(tplLabel)}</td>
            <td>${esc(sigLabel)}</td>
            <td>${b.quota.showWatermark ? 'ON' : 'OFF'}</td>
            <td>${b.modeBEnabled ? '<span class="badge mode-b">Mode B</span>' : 'Mode A'}</td>
            <td>
              <div class="btn-group">
                <button type="button" class="btn-outline" data-edit="${esc(b.id)}">Customize</button>
                ${hasSig ? `<button type="button" class="btn-outline" data-clear-sig="${esc(b.id)}">Clear Sig</button>` : ''}
                <button type="button" class="btn-outline" data-migrate="${esc(b.id)}">Migrate #</button>
              </div>
            </td>
          </tr>`;
      })
      .join('');

    tbody.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const biz = businesses.find((x) => x.id === btn.dataset.edit);
        if (biz) openEditModal(biz);
      });
    });

    tbody.querySelectorAll('[data-clear-sig]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.clearSig;
        if (!id) return;
        try {
          await api(`/api/admin/businesses/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ signatureImage: null, signatureText: null }),
          });
          toast('Signature cleared!');
          await Promise.all([loadAdminOverview(), loadAccounts()]);
        } catch (err) {
          toast(`Failed to clear signature: ${err.message}`);
        }
      });
    });

    tbody.querySelectorAll('[data-migrate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const biz = businesses.find((x) => x.id === btn.dataset.migrate);
        if (biz) openMigrateModal(biz);
      });
    });
  }

  const grid = $('admin-receipts-grid');
  if (!receipts.length) {
    grid.innerHTML = `<div style="color:#64748b;font-size:13px">No receipts generated yet.</div>`;
  } else {
    grid.innerHTML = receipts
      .map(
        (r) => `
        <div class="rcp-card" data-img="${esc(r.imageUrl)}" data-title="${esc(r.receiptNumber)}" data-verify="${esc(r.verifyUrl)}">
          <img class="rcp-thumb" src="${esc(r.imageUrl)}" alt="Receipt ${esc(r.receiptNumber)}" loading="lazy" />
          <div class="rcp-info">
            <div class="rcp-top">
              <span>${esc(r.receiptNumber)}</span>
              <span>${esc(formatMoney(r.total, r.currencySymbol, r.currencyCode))}</span>
            </div>
            <div class="rcp-sub">${esc(r.businessName)} → ${esc(r.customerName)}</div>
          </div>
        </div>`
      )
      .join('');

    grid.querySelectorAll('.rcp-card').forEach((card) => {
      card.addEventListener('click', () =>
        openLightbox(card.dataset.img, card.dataset.title, card.dataset.verify)
      );
    });
  }
}

function openEditModal(biz) {
  $('edit-biz-id').value = biz.id;
  $('edit-biz-name').value = biz.name || '';
  $('edit-prefix').value = biz.receiptPrefix || 'RCP';
  $('edit-currency-code').value = biz.currencyCode || 'NGN';
  $('edit-currency-symbol').value = biz.currencySymbol || '₦';
  $('edit-plan').value = biz.plan || 'free';
  $('edit-monthly-limit').value = biz.customMonthlyLimit ?? '';
  $('edit-receipt-credits').value = biz.receiptCreditsBalance ?? 0;
  $('edit-modeb-credits').value = biz.modeBCreditsBalance ?? 0;
  $('edit-modeb-used').value = biz.modeBUsedThisMonth ?? 0;
  $('edit-watermark').value =
    biz.showWatermarkOverride === null
      ? 'auto'
      : biz.showWatermarkOverride
      ? 'on'
      : 'off';
  $('edit-accent').value = biz.accentColor || '#0F766E';
  $('edit-accent-hex').value = biz.accentColor || '#0F766E';
  $('edit-template-key').value = biz.templateKey || 'modern';
  const clearBgEl = $('edit-clear-custom-bg');
  clearBgEl.checked = false;
  clearBgEl.disabled = !biz.hasCustomTemplate;
  $('edit-custom-bg-status').textContent = biz.hasCustomTemplate
    ? 'Clear saved custom background'
    : 'None uploaded';
  const hasSig = Boolean(biz.signatureImage || biz.signatureText);
  const clearSigEl = $('edit-clear-signature');
  clearSigEl.checked = false;
  clearSigEl.disabled = !hasSig;
  $('edit-signature-status').textContent = biz.signatureImage
    ? 'Clear saved signature photo'
    : biz.signatureText
    ? `Clear typed signature ("${biz.signatureText}")`
    : 'No signature saved';
  $('edit-mode-b').checked = Boolean(biz.modeBEnabled);
  $('edit-footer').value = biz.footerNote || '';

  const matchingPreset = state.currencies.find((c) => c.code === biz.currencyCode);
  $('edit-currency-preset').value = matchingPreset
    ? `${matchingPreset.code}|${matchingPreset.symbol}`
    : '';

  $('edit-modal').classList.remove('hidden');
}

function openMigrateModal(biz) {
  $('migrate-biz-id').value = biz.id;
  $('migrate-biz-name').textContent = biz.name || 'Unnamed Business';
  $('migrate-old-phone').textContent = `+${biz.ownerPhone}`;
  $('migrate-new-phone').value = '';
  $('migrate-modal').classList.remove('hidden');
  setTimeout(() => $('migrate-new-phone').focus(), 20);
}

async function retryProtectedLoads() {
  const tasks = [loadCurrencies(), loadAccounts()];
  if (state.activeView === 'admin') {
    tasks.push(loadAdminOverview());
  }
  await Promise.all(tasks);
  if (state.activeView === 'sim' && state.activePhone) {
    await loadMessages(state.activePhone);
  }
}

// Wire Events
document.addEventListener('DOMContentLoaded', async () => {
  // Attach all UI event listeners FIRST so controls always work even if protected endpoints return 401.
  $('tab-sim').addEventListener('click', () => switchView('sim'));
  $('tab-admin').addEventListener('click', () => switchView('admin'));

  const openPhoneFromInput = async (e) => {
    if (e) e.preventDefault();
    const val = $('new-phone-input').value.trim();
    if (!val) {
      $('new-phone-input').focus();
      return;
    }
    $('new-phone-input').value = '';
    try {
      await selectPhone(val);
      $('chat-input').focus();
    } catch (err) {
      if (err?.status !== 401) {
        toast(`Failed to open chat: ${err.message}`);
      }
    }
  };
  $('new-phone-form').addEventListener('submit', openPhoneFromInput);
  const openPhoneBtn = $('open-phone-btn');
  if (openPhoneBtn) {
    openPhoneBtn.addEventListener('click', openPhoneFromInput);
  }

  const adminKeyForm = $('admin-key-form');
  if (adminKeyForm) {
    adminKeyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('admin-key-input');
      const key = (input?.value || '').trim();
      if (!key) {
        promptAdminKey('Please enter your ADMIN_API_KEY.', true);
        return;
      }
      setStoredAdminKey(key);
      try {
        await retryProtectedLoads();
        hideAdminAuthBanner();
        if (input) input.value = '';
        toast('Admin access unlocked.');
      } catch (err) {
        if (err?.status === 401) {
          setStoredAdminKey('');
          promptAdminKey('Invalid ADMIN_API_KEY. Please try again.', true);
        } else {
          toast(`Failed to unlock: ${err.message}`);
        }
      }
    });
  }

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chat-input').value.trim();
    if (!text) return;
    $('chat-input').value = '';
    sendMessage({ text });
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const action = chip.dataset.action;
      if (action === 'paid-last') {
        if (!state.lastReceiptCode) {
          toast('Generate an INVOICE or receipt first.');
          return;
        }
        sendMessage({ text: `PAID ${state.lastReceiptCode} Moniepoint` });
        return;
      }
      if (action === 'waybill-last') {
        if (!state.lastReceiptCode) {
          toast('Generate a receipt or invoice first.');
          return;
        }
        sendMessage({ text: `WAYBILL ${state.lastReceiptCode}` });
        return;
      }
      if (action === 'verify-last') {
        if (!state.lastReceiptCode) {
          toast('Generate a receipt or invoice first.');
          return;
        }
        window.open(`/v/${encodeURIComponent(state.lastReceiptCode)}`, '_blank', 'noopener');
        return;
      }
      if (action === 'update-signature') {
        if (!state.activePhone) {
          toast('Select or open a business chat first.');
          return;
        }
        sendMessage({ text: 'UPDATE SIGNATURE' }).then(() => {
          $('logo-file-input').click();
        });
        return;
      }
      sendMessage({ text: chip.dataset.text });
    });
  });

  const simTemplateSelect = $('sim-template-select');
  if (simTemplateSelect) {
    simTemplateSelect.addEventListener('change', (e) => {
      const tpl = e.target.value;
      if (!state.activePhone) {
        toast('Select or open a business chat first.');
        return;
      }
      sendMessage({ text: `UPDATE TEMPLATE ${tpl}` });
    });
  }

  $('upload-logo-btn').addEventListener('click', () => $('logo-file-input').click());
  $('logo-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      sendMessage({
        text: '',
        imageBase64: reader.result,
        imageMimeType: file.type || 'image/png',
      });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  $('clear-chat-btn').addEventListener('click', async () => {
    if (!state.activePhone) return;
    try {
      await api('/api/sim/clear', {
        method: 'POST',
        body: JSON.stringify({ phone: state.activePhone }),
      });
      await loadMessages(state.activePhone);
      toast('Chat transcript cleared');
    } catch (err) {
      if (err?.status !== 401) {
        toast(`Failed to clear chat: ${err.message}`);
      }
    }
  });

  $('refresh-admin-btn').addEventListener('click', () => {
    loadAdminOverview().catch((err) => {
      if (err?.status !== 401) {
        toast(`Failed to refresh admin: ${err.message}`);
      }
    });
  });

  $('edit-currency-preset').addEventListener('change', (e) => {
    const val = e.target.value;
    if (!val) return;
    const [code, symbol] = val.split('|');
    $('edit-currency-code').value = code;
    $('edit-currency-symbol').value = symbol;
  });

  $('edit-accent').addEventListener('input', (e) => {
    $('edit-accent-hex').value = e.target.value.toUpperCase();
  });
  $('edit-accent-hex').addEventListener('input', (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
      $('edit-accent').value = e.target.value;
    }
  });

  const closeEdit = () => $('edit-modal').classList.add('hidden');
  $('edit-modal-close').addEventListener('click', closeEdit);
  $('edit-cancel-btn').addEventListener('click', closeEdit);

  $('edit-business-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('edit-biz-id').value;
    const limitRaw = $('edit-monthly-limit').value.trim();
    const wm = $('edit-watermark').value;
    const payload = {
      name: $('edit-biz-name').value.trim(),
      receiptPrefix: $('edit-prefix').value.trim().toUpperCase(),
      currencyCode: $('edit-currency-code').value.trim().toUpperCase(),
      currencySymbol: $('edit-currency-symbol').value,
      plan: $('edit-plan').value,
      customMonthlyLimit: limitRaw ? Number.parseInt(limitRaw, 10) : null,
      receiptCreditsBalance: Number.parseInt($('edit-receipt-credits').value || '0', 10) || 0,
      modeBCreditsBalance: Number.parseInt($('edit-modeb-credits').value || '0', 10) || 0,
      modeBUsedThisMonth: Number.parseInt($('edit-modeb-used').value || '0', 10) || 0,
      showWatermarkOverride: wm === 'auto' ? null : wm === 'on',
      accentColor: $('edit-accent-hex').value.trim().toUpperCase(),
      templateKey: $('edit-template-key').value,
      ...($('edit-clear-custom-bg').checked ? { customTemplateBg: null } : {}),
      ...($('edit-clear-signature').checked ? { signatureImage: null, signatureText: null } : {}),
      modeBEnabled: $('edit-mode-b').checked,
      footerNote: $('edit-footer').value.trim(),
    };

    try {
      await api(`/api/admin/businesses/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      closeEdit();
      toast('Account updated! New receipts will use these settings.');
      await Promise.all([loadAdminOverview(), loadAccounts()]);
    } catch (err) {
      toast(`Failed to save: ${err.message}`);
    }
  });

  // Add WhatsApp Channel Form
  const channelForm = $('add-channel-form');
  $('toggle-add-channel-btn').addEventListener('click', () => {
    channelForm.classList.toggle('hidden');
  });
  $('cancel-add-channel-btn').addEventListener('click', () => {
    channelForm.classList.add('hidden');
    channelForm.reset();
  });
  channelForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/channels', {
        method: 'POST',
        body: JSON.stringify({
          label: $('ch-label').value.trim(),
          phoneNumberId: $('ch-phone-id').value.trim(),
          displayPhoneNumber: $('ch-display').value.trim(),
          accessToken: $('ch-token').value.trim(),
          isDefault: $('ch-default').checked,
        }),
      });
      channelForm.reset();
      channelForm.classList.add('hidden');
      toast('WhatsApp number added!');
      await Promise.all([loadAdminOverview(), loadHealth()]);
    } catch (err) {
      toast(`Failed to add number: ${err.message}`);
    }
  });

  // Save Dynamic Pricing & Settings
  $('save-settings-btn').addEventListener('click', async () => {
    const inputs = $('settings-form').querySelectorAll('[data-setting-key]');
    const settings = {};
    inputs.forEach((inp) => {
      settings[inp.dataset.settingKey] = Number.parseInt(inp.value, 10);
    });
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      });
      toast('Pricing & credit packs saved (cache refreshed)!');
      await loadAdminOverview();
    } catch (err) {
      toast(`Failed to save pricing: ${err.message}`);
    }
  });

  // Owner Number Migration Modal
  const closeMigrate = () => $('migrate-modal').classList.add('hidden');
  $('migrate-modal-close').addEventListener('click', closeMigrate);
  $('migrate-cancel-btn').addEventListener('click', closeMigrate);
  $('migrate-modal').addEventListener('click', (e) => {
    if (e.target === $('migrate-modal')) closeMigrate();
  });
  $('migrate-owner-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('migrate-biz-id').value;
    const newOwnerPhone = $('migrate-new-phone').value.trim();
    try {
      await api(`/api/admin/businesses/${encodeURIComponent(id)}/migrate-owner`, {
        method: 'POST',
        body: JSON.stringify({ newOwnerPhone }),
      });
      closeMigrate();
      toast('Owner WhatsApp number migrated!');
      await Promise.all([loadAdminOverview(), loadAccounts()]);
    } catch (err) {
      toast(`Migration failed: ${err.message}`);
    }
  });

  $('lightbox-close').addEventListener('click', () =>
    $('lightbox').classList.add('hidden')
  );
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });
  $('edit-modal').addEventListener('click', (e) => {
    if (e.target === $('edit-modal')) closeEdit();
  });

  // Initial data fetches run AFTER all handlers are wired, with graceful 401 handling.
  try {
    const results = await Promise.all([
      loadHealth().catch((err) => err),
      loadCurrencies().catch((err) => err),
      loadAccounts().catch((err) => err),
    ]);
    const unauthorized = results.find((r) => r && r.status === 401);
    if (unauthorized) {
      promptAdminKey(
        state.adminKey
          ? 'Invalid ADMIN_API_KEY. Please re-enter it to unlock.'
          : 'Enter your ADMIN_API_KEY to unlock protected admin endpoints.'
      );
    } else {
      const failed = results.find((r) => r instanceof Error);
      if (failed) {
        console.warn('Startup fetch warning:', failed);
      }
    }
  } catch (err) {
    if (err?.status === 401) {
      promptAdminKey('Enter your ADMIN_API_KEY to unlock protected admin endpoints.');
    } else {
      console.warn('Startup load failed:', err);
    }
  }
});
