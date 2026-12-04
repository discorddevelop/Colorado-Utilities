const TOKEN_KEY = 'txops_admin_token';
const THEME_KEY = 'txops_theme';

const state = {
  guild: { roles: [], channels: [], categories: [] },
  settings: {},
  commands: [],
  permissions: {},
  requestableRoleIds: new Set(),
  staffHierarchyIds: new Set(),
};

const el = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getApiBaseUrl() {
  return (window.TXOPS_CONFIG?.API_BASE_URL || '').trim().replace(/\/+$/, '');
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
  banner.className = `notice ${type === 'error' ? 'notice-error' : 'notice-ok'}`;
  banner.textContent = message;
  banner.hidden = false;
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => {
    banner.hidden = true;
  }, 4500);
}

async function apiFetch(path, options = {}) {
  const base = getApiBaseUrl();
  if (!base) throw new Error('Bot Server URL is missing in config.js.');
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
    throw new Error('Session expired.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function populateSelect(selectEl, items, selectedValue, prefix = '', emptyLabel = 'Not set') {
  const options = [`<option value="">${escapeHtml(emptyLabel)}</option>`];
  for (const item of items) {
    const selected = item.id === selectedValue ? 'selected' : '';
    options.push(
      `<option value="${escapeHtml(item.id)}" ${selected}>${escapeHtml(prefix + item.name)}</option>`
    );
  }
  selectEl.innerHTML = options.join('');
}

function renderRoleChecklist(containerId, searchId, selectedSet) {
  const container = el(containerId);
  const query = el(searchId).value.trim().toLowerCase();
  const roles = state.guild.roles || [];

  if (!roles.length) {
    container.innerHTML = '<p class="empty-state">No roles available while bot is offline.</p>';
    return;
  }

  const filtered = roles.filter((r) => !query || r.name.toLowerCase().includes(query) || r.id.includes(query));
  if (!filtered.length) {
    container.innerHTML = '<p class="empty-state">No roles match that search.</p>';
    return;
  }

  container.innerHTML = filtered
    .map((role) => {
      const checked = selectedSet.has(role.id) ? 'checked' : '';
      const color = role.color && role.color !== '#000000' ? role.color : '#8894a3';
      return `
        <label class="role-item">
          <span class="role-left">
            <input type="checkbox" data-role-id="${escapeHtml(role.id)}" ${checked}>
            <span class="role-swatch" style="background:${escapeHtml(color)}"></span>
            <span>${escapeHtml(role.name)}</span>
          </span>
          <span class="mono subtitle">${escapeHtml(role.id)}</span>
        </label>
      `;
    })
    .join('');

  container.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    box.addEventListener('change', (e) => {
      const id = e.target.dataset.roleId;
      if (e.target.checked) selectedSet.add(id);
      else selectedSet.delete(id);
    });
  });
}

function renderCommandPermissions() {
  const tbody = el('cmd-perms-body');
  const catFilter = el('cmd-cat-filter').value;
  const search = el('cmd-perm-search').value.trim().toLowerCase();

  const filtered = state.commands.filter((cmd) => {
    if (catFilter !== 'all' && cmd.category !== catFilter) return false;
    if (search && !cmd.name.includes(search) && !cmd.description.toLowerCase().includes(search)) return false;
    return true;
  });

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-state">No commands match your filter.</td></tr>';
    return;
  }

  const roles = state.guild.roles || [];

  tbody.innerHTML = filtered
    .map((cmd) => {
      const rule = state.permissions[cmd.name] || {};
      const currentVal = rule.allowEveryone ? '__everyone__' : rule.minRoleId || '';

      const opts = [
        `<option value="" ${currentVal === '' ? 'selected' : ''}>Default (${escapeHtml(cmd.defaultAccess)})</option>`,
        `<option value="__everyone__" ${currentVal === '__everyone__' ? 'selected' : ''}>Everyone</option>`,
        ...roles.map(
          (r) =>
            `<option value="${escapeHtml(r.id)}" ${currentVal === r.id ? 'selected' : ''}>@${escapeHtml(r.name)} &amp; Above</option>`
        ),
      ];

      return `
        <tr>
          <td class="cmd-name">/${escapeHtml(cmd.name)}</td>
          <td>${escapeHtml(cmd.category)}</td>
          <td>${escapeHtml(cmd.description)}</td>
          <td>
            <select class="input-control cmd-perm-select" data-cmd-name="${escapeHtml(cmd.name)}" aria-label="Minimum role for ${escapeHtml(cmd.name)}">
              ${opts.join('')}
            </select>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.cmd-perm-select').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const name = e.target.dataset.cmdName;
      const val = e.target.value;
      if (val === '__everyone__') {
        state.permissions[name] = { minRoleId: '', allowEveryone: true };
      } else if (val) {
        state.permissions[name] = { minRoleId: val, allowEveryone: false };
      } else {
        state.permissions[name] = { minRoleId: '', allowEveryone: false };
      }
    });
  });
}

function hydrateSettingsForm() {
  const s = state.settings || {};
  el('setting-server-name').value = s.serverName || 'Texas State Roleplay';
  el('setting-prefix').value = s.prefix || '.';
  el('setting-invite-url').value = s.inviteUrl || '';
  const color = s.brandColor || '#1d3557';
  el('setting-brand-color').value = color;
  el('setting-brand-color-picker').value = color;

  document.querySelectorAll('[data-channel-key]').forEach((select) => {
    const key = select.dataset.channelKey;
    populateSelect(select, state.guild.channels || [], s.channels?.[key] || '', '#');
  });

  document.querySelectorAll('[data-role-key]').forEach((select) => {
    const key = select.dataset.roleKey;
    populateSelect(select, state.guild.roles || [], s.roles?.[key] || '', '@');
  });

  const am = s.automod || {};
  el('am-enabled').checked = Boolean(am.enabled);
  el('am-spam').checked = Boolean(am.antiSpam);
  el('am-raid').checked = Boolean(am.antiRaid);
  el('am-mention').checked = Boolean(am.antiMassMention);
  el('am-invite').checked = Boolean(am.antiInvite);
  el('am-words').checked = Boolean(am.wordFilter);
  el('am-spam-limit').value = am.spamLimit ?? 6;
  el('am-spam-window').value = am.spamWindowSec ?? 5;
  el('am-raid-threshold').value = am.raidThreshold ?? 8;
  el('am-raid-window').value = am.raidWindowSec ?? 15;
  el('am-max-mentions').value = am.maxMentions ?? 5;
  el('am-filtered-words').value = (am.filteredWords || []).join(', ');

  const tk = s.tickets || {};
  el('tk-enabled').checked = Boolean(tk.enabled);
  populateSelect(el('tk-category'), state.guild.categories || [], tk.categoryId || '');
  populateSelect(el('tk-closed-category'), state.guild.categories || [], tk.closedCategoryId || '');
  populateSelect(el('tk-staff-role'), state.guild.roles || [], tk.staffRoleId || '', '@');
  el('tk-categories').value = (tk.categories || ['General Support']).join('\n');

  const rr = s.roleRequests || {};
  el('rr-enabled').checked = Boolean(rr.enabled);
  el('rr-cooldown').value = rr.cooldownSeconds ?? 300;
  state.requestableRoleIds = new Set(rr.requestableRoleIds || []);
  renderRoleChecklist('rr-roles-list', 'rr-role-search', state.requestableRoleIds);

  const wc = s.welcome || {};
  el('wc-enabled').checked = Boolean(wc.enabled);
  el('wc-goodbye').checked = Boolean(wc.goodbyeEnabled);
  el('wc-title').value = wc.title || '';
  el('wc-message').value = wc.message || '';
  el('wc-goodbye-msg').value = wc.goodbyeMessage || '';

  const vf = s.verification || {};
  el('vf-enabled').checked = Boolean(vf.enabled);
  el('vf-rules').checked = Boolean(vf.requireRules);
  el('vf-antibot').checked = Boolean(vf.antiBotChallenge);
  el('vf-rules-text').value = vf.rulesText || '';

  const st = s.staff || {};
  el('st-inactivity-days').value = st.inactivityDays ?? 7;
  state.staffHierarchyIds = new Set(st.hierarchyRoleIds || []);
  renderRoleChecklist('st-roles-list', 'st-role-search', state.staffHierarchyIds);

  el('bk-auto-daily').checked = Boolean(s.backups?.autoDaily ?? true);
}

async function loadAllData() {
  try {
    const [me, guild, cfg, cmdData] = await Promise.all([
      apiFetch('/api/admin/me'),
      apiFetch('/api/admin/guild'),
      apiFetch('/api/admin/config'),
      apiFetch('/api/admin/commands'),
    ]);

    state.guild = guild;
    state.settings = cfg.settings || {};
    state.commands = cmdData.commands || [];
    state.permissions = cmdData.permissions || {};

    el('access-reason-badge').textContent = me.accessReason || 'Authorized';
    el('admin-user-chip').innerHTML = `
      <img src="${escapeHtml(me.user.avatarUrl)}" alt="" width="24" height="24">
      <span>${escapeHtml(me.user.globalName || me.user.username)}</span>
    `;
    el('guild-meta-line').textContent = guild.connected
      ? `Connected to ${guild.name} (${guild.memberCount} members) | ${state.commands.length} configurable commands`
      : 'Bot is currently offline.';

    const categories = Array.from(new Set(state.commands.map((c) => c.category))).sort();
    el('cmd-cat-filter').innerHTML = [
      '<option value="all">All categories</option>',
      ...categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`),
    ].join('');

    renderCommandPermissions();
    hydrateSettingsForm();
  } catch (err) {
    showBanner(`Failed to load portal data: ${err.message}`, 'error');
  }
}

async function saveSettings() {
  const btn = el('save-settings-btn');
  btn.disabled = true;
  try {
    const channels = {};
    document.querySelectorAll('[data-channel-key]').forEach((s) => {
      channels[s.dataset.channelKey] = s.value;
    });
    const roles = {};
    document.querySelectorAll('[data-role-key]').forEach((s) => {
      roles[s.dataset.roleKey] = s.value;
    });

    const payload = {
      serverName: el('setting-server-name').value.trim(),
      prefix: el('setting-prefix').value.trim(),
      inviteUrl: el('setting-invite-url').value.trim(),
      brandColor: el('setting-brand-color').value.trim(),
      channels,
      roles,
      automod: {
        enabled: el('am-enabled').checked,
        antiSpam: el('am-spam').checked,
        spamLimit: Number(el('am-spam-limit').value) || 6,
        spamWindowSec: Number(el('am-spam-window').value) || 5,
        antiRaid: el('am-raid').checked,
        raidThreshold: Number(el('am-raid-threshold').value) || 8,
        raidWindowSec: Number(el('am-raid-window').value) || 15,
        antiMassMention: el('am-mention').checked,
        maxMentions: Number(el('am-max-mentions').value) || 5,
        antiInvite: el('am-invite').checked,
        wordFilter: el('am-words').checked,
        filteredWords: el('am-filtered-words').value,
      },
      tickets: {
        enabled: el('tk-enabled').checked,
        categoryId: el('tk-category').value,
        closedCategoryId: el('tk-closed-category').value,
        staffRoleId: el('tk-staff-role').value,
        categories: el('tk-categories').value,
      },
      roleRequests: {
        enabled: el('rr-enabled').checked,
        cooldownSeconds: Number(el('rr-cooldown').value) || 300,
        requestableRoleIds: Array.from(state.requestableRoleIds),
      },
      welcome: {
        enabled: el('wc-enabled').checked,
        title: el('wc-title').value,
        message: el('wc-message').value,
        goodbyeEnabled: el('wc-goodbye').checked,
        goodbyeMessage: el('wc-goodbye-msg').value,
      },
      verification: {
        enabled: el('vf-enabled').checked,
        requireRules: el('vf-rules').checked,
        antiBotChallenge: el('vf-antibot').checked,
        rulesText: el('vf-rules-text').value,
      },
      staff: {
        inactivityDays: Number(el('st-inactivity-days').value) || 7,
        hierarchyRoleIds: Array.from(state.staffHierarchyIds),
      },
      backups: {
        autoDaily: el('bk-auto-daily').checked,
      },
    };

    await apiFetch('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ settings: payload }),
    });
    showBanner('Settings saved to PostgreSQL and applied live.', 'ok');
  } catch (err) {
    showBanner(`Save failed: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function saveCommandPermissions() {
  const btn = el('save-perms-btn');
  btn.disabled = true;
  try {
    await apiFetch('/api/admin/commands', {
      method: 'PATCH',
      body: JSON.stringify({ permissions: state.permissions }),
    });
    showBanner('Command permissions saved and active immediately.', 'ok');
  } catch (err) {
    showBanner(`Could not save permissions: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  ['commands', 'general', 'automod', 'tickets', 'community'].forEach((id) => {
    el(`tab-${id}`).hidden = id !== name;
  });
}

function consumeHashParams() {
  if (!window.location.hash) return { authError: null };
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  const authError = params.get('authError');
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  if (token || authError) {
    window.history.replaceState({}, '', window.location.pathname + window.location.search);
  }
  return { authError };
}

function bindEvents() {
  const toggleTheme = () => {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  };
  el('theme-toggle-auth').addEventListener('click', toggleTheme);
  el('theme-toggle-main').addEventListener('click', toggleTheme);

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  el('cmd-cat-filter').addEventListener('change', renderCommandPermissions);
  el('cmd-perm-search').addEventListener('input', renderCommandPermissions);
  el('rr-role-search').addEventListener('input', () =>
    renderRoleChecklist('rr-roles-list', 'rr-role-search', state.requestableRoleIds)
  );
  el('st-role-search').addEventListener('input', () =>
    renderRoleChecklist('st-roles-list', 'st-role-search', state.staffHierarchyIds)
  );

  el('setting-brand-color-picker').addEventListener('input', (e) => {
    el('setting-brand-color').value = e.target.value;
  });
  el('setting-brand-color').addEventListener('input', (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
      el('setting-brand-color-picker').value = e.target.value;
    }
  });

  el('discord-signin-btn').addEventListener('click', () => {
    const base = getApiBaseUrl();
    const returnTo = `${window.location.origin}${window.location.pathname}`;
    window.location.href = `${base}/auth/admin/login?returnTo=${encodeURIComponent(returnTo)}`;
  });

  el('reload-data-btn').addEventListener('click', loadAllData);
  el('save-settings-btn').addEventListener('click', saveSettings);
  el('save-perms-btn').addEventListener('click', saveCommandPermissions);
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

  if (!getToken()) {
    el('auth-view').hidden = false;
    return;
  }

  el('portal-view').hidden = false;
  await loadAllData();
}

init();
