const state = {
  activePhone: '',
  accounts: [],
  currencies: [],
  adminData: null,
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
  const resp = await fetch(url, {
    ...opts,
    headers,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: resp.statusText }));
    throw new Error(err.error || `Request failed (${resp.status})`);
  }
  return resp.json();
}

// Health / Status Banner
async function loadHealth() {
  try {
    const data = await api('/health');
    $('env-status').textContent = `${data.dbMode.toUpperCase()} · Default ${data.defaultCurrency} · ${data.whatsappMode === 'live' ? 'WhatsApp Live' : 'Local Simulator'} · ${data.billingMode === 'paystack-live' ? 'Paystack Live' : 'Sandbox Billing'}`;
  } catch {
    $('env-status').textContent = 'Offline';
  }
}

// View Switcher
function switchView(view) {
  const isSim = view === 'sim';
  $('tab-sim').classList.toggle('active', isSim);
  $('tab-sim').setAttribute('aria-selected', String(isSim));
  $('tab-admin').classList.toggle('active', !isSim);
  $('tab-admin').setAttribute('aria-selected', String(!isSim));
  $('view-sim').classList.toggle('hidden', !isSim);
  $('view-admin').classList.toggle('hidden', isSim);
  if (!isSim) {
    loadAdminOverview();
  } else {
    loadAccounts();
    if (state.activePhone) loadMessages(state.activePhone);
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
      openLightbox(m.mediaUrl, m.receiptNumber || 'Receipt PNG')
    );
    actions.appendChild(view);

    bubble.appendChild(actions);
  }

  const time = document.createElement('div');
  time.className = 'bubble-time';
  time.textContent = formatTime(m.createdAt);
  bubble.appendChild(time);

  row.appendChild(bubble);
  return row;
}

async function loadMessages(phone) {
  const data = await api(`/api/sim/messages?phone=${encodeURIComponent(phone)}`);
  updateChatHeader(data.business, data.phone);

  const container = $('chat-messages');
  container.innerHTML = '';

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

async function loadAdminOverview() {
  const data = await api('/api/admin/overview');
  state.adminData = data;
  const { stats, businesses, receipts } = data;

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
      <div class="stat-label">Paid Upgrades</div>
      <div class="stat-value">${stats.paidPayments}</div>
      <div class="stat-sub">Pro @ ₦${Number(data.platform.proMonthlyPriceNgn).toLocaleString()}/mo</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Billing Revenue</div>
      <div class="stat-value">₦${Number(stats.totalRevenueNgn).toLocaleString()}</div>
      <div class="stat-sub">Default: ${esc(data.platform.defaultCurrencyCode)} (${esc(data.platform.defaultCurrencySymbol)})</div>
    </div>`;

  const tbody = $('admin-businesses-body');
  if (!businesses.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:24px">No businesses yet.</td></tr>`;
  } else {
    tbody.innerHTML = businesses
      .map((b) => {
        const usage =
          b.quota.monthlyLimit === null
            ? `${b.quota.monthlyUsed} / ∞`
            : `${b.quota.monthlyUsed} / ${b.quota.monthlyLimit}`;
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
            <td>${b.quota.showWatermark ? 'ON' : 'OFF'}</td>
            <td>${b.modeBEnabled ? '<span class="badge mode-b">Mode B</span>' : 'Mode A'}</td>
            <td>
              <button class="btn-outline" data-edit="${esc(b.id)}">Customize</button>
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
  $('edit-watermark').value =
    biz.showWatermarkOverride === null
      ? 'auto'
      : biz.showWatermarkOverride
      ? 'on'
      : 'off';
  $('edit-accent').value = biz.accentColor || '#0F766E';
  $('edit-accent-hex').value = biz.accentColor || '#0F766E';
  $('edit-mode-b').checked = Boolean(biz.modeBEnabled);
  $('edit-footer').value = biz.footerNote || '';

  const matchingPreset = state.currencies.find((c) => c.code === biz.currencyCode);
  $('edit-currency-preset').value = matchingPreset
    ? `${matchingPreset.code}|${matchingPreset.symbol}`
    : '';

  $('edit-modal').classList.remove('hidden');
}

// Wire Events
document.addEventListener('DOMContentLoaded', async () => {
  await Promise.all([loadHealth(), loadCurrencies(), loadAccounts()]);

  $('tab-sim').addEventListener('click', () => switchView('sim'));
  $('tab-admin').addEventListener('click', () => switchView('admin'));

  $('new-phone-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('new-phone-input').value.trim();
    if (!val) return;
    $('new-phone-input').value = '';
    await selectPhone(val);
    $('chat-input').focus();
  });

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chat-input').value.trim();
    if (!text) return;
    $('chat-input').value = '';
    sendMessage({ text });
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      sendMessage({ text: chip.dataset.text });
    });
  });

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
    await api('/api/sim/clear', {
      method: 'POST',
      body: JSON.stringify({ phone: state.activePhone }),
    });
    await loadMessages(state.activePhone);
    toast('Chat transcript cleared');
  });

  $('refresh-admin-btn').addEventListener('click', loadAdminOverview);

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
      showWatermarkOverride: wm === 'auto' ? null : wm === 'on',
      accentColor: $('edit-accent-hex').value.trim().toUpperCase(),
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

  $('lightbox-close').addEventListener('click', () =>
    $('lightbox').classList.add('hidden')
  );
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });
  $('edit-modal').addEventListener('click', (e) => {
    if (e.target === $('edit-modal')) closeEdit();
  });
});
