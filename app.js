const TOKEN_KEY = 'txops_admin_token';
const API_OVERRIDE_KEY = 'txops_api_base_url';
const THEME_KEY = 'txops_theme';

const el = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getApiBaseUrl() {
  const configured = (window.TXOPS_CONFIG?.API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return (localStorage.getItem(API_OVERRIDE_KEY) || '').trim().replace(/\/+$/, '');
}

function getToken() {
  return sessionStorage.getItem(TOKEN_KEY) || '';
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(THEME_KEY, next);
  const label = next === 'dark' ? 'Light Mode' : 'Dark Mode';
  el('theme-toggle-auth').textContent = label;
  el('theme-toggle-main').textContent = label;
}

function showBanner(message, type = 'ok') {
  const banner = el('status-banner');
  banner.className = `alert ${type === 'error' ? 'alert-error' : 'alert-ok'}`;
  banner.textContent = message;
  banner.hidden = false;
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => {
    banner.hidden = true;
  }, 4500);
}

async function apiFetch(path, options = {}) {
  const base = getApiBaseUrl();
  if (!base) {
    throw new Error('Bot Server URL is not configured.');
  }
  const token = getToken();
  const res = await fetch(`${base}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  if (res.status === 401) {
    sessionStorage.removeItem(TOKEN_KEY);
    window.location.reload();
    throw new Error('Session expired. Please sign in again.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function populateSelect(selectEl, items, selectedValue, prefix = '') {
  const options = ['<option value="">Not set</option>'];
  for (const item of items) {
    const selected = item.id === selectedValue ? 'selected' : '';
    options.push(
      `<option value="${escapeHtml(item.id)}" ${selected}>${escapeHtml(prefix + item.name)} (${escapeHtml(item.id)})</option>`
    );
  }
  selectEl.innerHTML = options.join('');
}

async function loadPortalData() {
  try {
    const [me, guild, cfg] = await Promise.all([
      apiFetch('/api/admin/me'),
      apiFetch('/api/admin/guild'),
      apiFetch('/api/admin/config'),
    ]);

    el('access-reason-badge').textContent = me.accessReason || 'Authorized';
    el('admin-user-chip').innerHTML = `
      <img src="${escapeHtml(me.user.avatarUrl)}" alt="" width="24" height="24">
      <span>${escapeHtml(me.user.globalName || me.user.username)}</span>
    `;

    el('guild-meta-line').textContent = guild.connected
      ? `Connected to ${guild.name} (${guild.memberCount} members)`
      : 'Bot is currently offline. Channel and role pickers will populate once the bot connects.';

    const s = cfg.settings || {};
    el('setting-server-name').value = s.serverName || 'Texas State Roleplay';
    el('setting-prefix').value = s.prefix || '.';
    const color = s.brandColor || '#1d4ed8';
    el('setting-brand-color').value = color;
    el('setting-brand-color-picker').value = color;

    document.querySelectorAll('[data-channel-key]').forEach((select) => {
      const key = select.dataset.channelKey;
      populateSelect(select, guild.channels || [], s.channels?.[key] || '', '#');
    });

    document.querySelectorAll('[data-role-key]').forEach((select) => {
      const key = select.dataset.roleKey;
      populateSelect(select, guild.roles || [], s.roles?.[key] || '', '@');
    });
  } catch (err) {
    showBanner(`Failed to load bot settings: ${err.message}`, 'error');
  }
}

async function saveSettings() {
  const btn = el('save-settings-btn');
  btn.disabled = true;
  try {
    const channels = {};
    document.querySelectorAll('[data-channel-key]').forEach((select) => {
      channels[select.dataset.channelKey] = select.value;
    });

    const roles = {};
    document.querySelectorAll('[data-role-key]').forEach((select) => {
      roles[select.dataset.roleKey] = select.value;
    });

    const payload = {
      serverName: el('setting-server-name').value.trim(),
      prefix: el('setting-prefix').value.trim(),
      brandColor: el('setting-brand-color').value.trim(),
      channels,
      roles,
    };

    await apiFetch('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ settings: payload }),
    });
    showBanner('Settings saved and synced to the live bot.', 'ok');
  } catch (err) {
    showBanner(`Could not save settings: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

function consumeHashParams() {
  if (!window.location.hash) return { authError: null };
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  const authError = params.get('authError');

  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
  }
  if (token || authError) {
    window.history.replaceState({}, '', window.location.pathname + window.location.search);
  }
  return { authError };
}

function bindEvents() {
  const toggleTheme = () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  };
  el('theme-toggle-auth').addEventListener('click', toggleTheme);
  el('theme-toggle-main').addEventListener('click', toggleTheme);

  el('setting-brand-color-picker').addEventListener('input', (e) => {
    el('setting-brand-color').value = e.target.value;
  });
  el('setting-brand-color').addEventListener('input', (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
      el('setting-brand-color-picker').value = e.target.value;
    }
  });

  el('discord-signin-btn').addEventListener('click', () => {
    let base = getApiBaseUrl();
    if (!base) {
      const inputVal = el('api-url-input').value.trim().replace(/\/+$/, '');
      if (!inputVal) {
        el('auth-error').textContent = 'Enter your Northflank Bot Server URL first.';
        el('auth-error').hidden = false;
        return;
      }
      localStorage.setItem(API_OVERRIDE_KEY, inputVal);
      base = inputVal;
    }
    const returnTo = `${window.location.origin}${window.location.pathname}`;
    window.location.href = `${base}/auth/admin/login?returnTo=${encodeURIComponent(returnTo)}`;
  });

  el('reload-data-btn').addEventListener('click', loadPortalData);
  el('save-settings-btn').addEventListener('click', saveSettings);

  el('signout-btn').addEventListener('click', () => {
    sessionStorage.removeItem(TOKEN_KEY);
    window.location.reload();
  });
}

async function init() {
  applyTheme(localStorage.getItem(THEME_KEY) || 'light');
  bindEvents();

  const { authError } = consumeHashParams();
  if (authError) {
    el('auth-error').textContent = authError;
    el('auth-error').hidden = false;
  }

  const base = getApiBaseUrl();
  if (!window.TXOPS_CONFIG?.API_BASE_URL) {
    el('api-setup-box').hidden = false;
    el('api-url-input').value = base;
  }

  if (!getToken() || !base) {
    el('auth-view').hidden = false;
    return;
  }

  el('portal-view').hidden = false;
  await loadPortalData();
}

init();
