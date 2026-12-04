const state = {
  activeTab: 'overview',
  autoRefresh: true,
  pollTimer: null,
  guildRoles: [],
  selectedRoleIds: new Set(),
};

const el = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatUptime(seconds) {
  const s = Number(seconds) || 0;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  return `${m}m ${rem}s`;
}

function showToast(message) {
  const toast = el('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    toast.hidden = true;
  }, 4000);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  if (res.status === 401) {
    window.location.reload();
    throw new Error('Session expired.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  ['overview', 'commands', 'logs', 'errors', 'access'].forEach((name) => {
    el(`panel-${name}`).hidden = name !== tabName;
  });

  if (tabName === 'overview') loadMetrics();
  if (tabName === 'commands') loadCommandLogs();
  if (tabName === 'logs') loadLogs();
  if (tabName === 'errors') loadErrors();
  if (tabName === 'access') loadAccess();
}

async function loadMetrics() {
  try {
    const data = await apiFetch('/api/dev/metrics');
    const badge = el('bot-status-badge');
    badge.dataset.state = data.discord.ready ? 'online' : 'offline';
    badge.textContent = data.discord.ready ? 'Bot Online' : 'Bot Offline';

    el('metrics-updated').textContent = `Last updated: ${new Date(data.timestamp).toLocaleTimeString()}`;
    el('metric-rss').textContent = `${data.process.memory.rssMb} MB`;
    el('metric-heap').textContent = `Heap: ${data.process.memory.heapUsedMb} / ${data.process.memory.heapTotalMb} MB`;
    el('metric-cpu').textContent = `${data.process.cpuPercent}%`;
    el('metric-node').textContent = `Node ${data.process.nodeVersion} (${data.process.platform})`;
    el('metric-uptime').textContent = formatUptime(data.process.uptimeSeconds);
    el('metric-pid').textContent = `PID: ${data.process.pid}`;
    el('metric-ping').textContent = data.discord.wsPingMs !== null ? `${data.discord.wsPingMs} ms` : 'Offline';
    el('metric-bot-tag').textContent = data.discord.userTag || 'Not connected';

    el('tab-cmd-count').textContent = String(data.telemetry.commandLogCount ?? 0);
    el('tab-log-count').textContent = String(data.telemetry.logCount);
    el('tab-error-count').textContent = String(data.telemetry.errorCount);

    const warn = el('storage-warning');
    if (!data.storage.isMountedVolumeHint) {
      el('storage-path-warn').textContent = data.storage.dataDir;
      warn.hidden = false;
    } else {
      warn.hidden = true;
    }

    const g = data.discord.targetGuild;
    el('guild-kv').innerHTML = g
      ? `
        <dt>Server Name</dt><dd>${escapeHtml(g.name)}</dd>
        <dt>Guild ID</dt><dd>${escapeHtml(g.id)}</dd>
        <dt>Owner ID</dt><dd>${escapeHtml(g.ownerId)}</dd>
        <dt>Members</dt><dd>${g.memberCount}</dd>
        <dt>Channels / Roles</dt><dd>${g.channelCount} channels / ${g.roleCount} roles</dd>
        <dt>Slash Commands</dt><dd>${data.discord.commandCount} loaded</dd>
      `
      : `<dt>Status</dt><dd>Bot is not connected to the target guild yet.</dd>`;

    el('storage-kv').innerHTML = `
      <dt>Backend</dt><dd>${escapeHtml(data.storage.backend || 'Unknown')}</dd>
      <dt>Location</dt><dd>${escapeHtml(data.storage.configFile)}</dd>
      <dt>Last Saved</dt><dd>${data.storage.lastSavedAt ? new Date(data.storage.lastSavedAt).toLocaleString() : 'Never'}</dd>
      <dt>Host RAM Free</dt><dd>${data.process.hostMemory.freeMb} / ${data.process.hostMemory.totalMb} MB</dd>
    `;
  } catch (err) {
    el('metrics-updated').textContent = `Failed to load telemetry: ${err.message}`;
  }
}

async function loadCommandLogs() {
  const tbody = el('cmd-logs-body');
  try {
    const status = el('cmd-status-filter').value;
    const search = el('cmd-search-input').value.trim();
    const params = new URLSearchParams({ status, search, limit: '150' });
    const data = await apiFetch(`/api/dev/command-logs?${params.toString()}`);

    if (!data.commandLogs.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No commands recorded yet. Run a slash command in Discord to see it here.</td></tr>';
      return;
    }

    tbody.innerHTML = data.commandLogs
      .map((item) => {
        const optsEntries = Object.entries(item.options || {}).filter(([k]) => k !== '_subcommand');
        const optsText = optsEntries.length
          ? optsEntries.map(([k, v]) => `${k}=${v}`).join(', ')
          : '-';
        const channelLabel = item.channelName ? `#${item.channelName}` : item.channelId || '-';
        const statusHtml =
          item.status === 'error'
            ? `<span class="cmd-badge error" title="${escapeHtml(item.errorMessage || 'Failed')}">error</span>`
            : `<span class="cmd-badge ok">ok</span>`;

        return `
          <tr>
            <td class="mono-cell">${new Date(item.executedAt).toLocaleString()}</td>
            <td class="mono-cell">${escapeHtml(item.commandName)}</td>
            <td>${escapeHtml(item.userTag)} <span class="muted">(${escapeHtml(item.userId)})</span></td>
            <td class="mono-cell">${escapeHtml(channelLabel)}</td>
            <td class="mono-cell">${escapeHtml(optsText)}</td>
            <td class="mono-cell">${item.durationMs} ms</td>
            <td>${statusHtml}${item.errorMessage ? `<div class="muted">${escapeHtml(item.errorMessage)}</div>` : ''}</td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Failed to load command logs: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadLogs() {
  const container = el('logs-container');
  try {
    const level = el('log-level-filter').value;
    const search = el('log-search-input').value.trim();
    const params = new URLSearchParams({ level, search, limit: '250' });
    const data = await apiFetch(`/api/dev/logs?${params.toString()}`);

    if (!data.logs.length) {
      container.innerHTML = '<p class="empty-state">No log entries match your current filter.</p>';
      return;
    }

    container.innerHTML = data.logs
      .map(
        (entry) => `
        <div class="log-row">
          <span class="log-time">${new Date(entry.timestamp).toLocaleTimeString()}</span>
          <span class="log-level ${escapeHtml(entry.level)}">${escapeHtml(entry.level)}</span>
          <span class="log-source">${escapeHtml(entry.source)}</span>
          <span class="log-msg">${escapeHtml(entry.message)}${entry.meta ? ` <span class="muted">${escapeHtml(entry.meta)}</span>` : ''}</span>
        </div>
      `
      )
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="empty-state">Error loading logs: ${escapeHtml(err.message)}</p>`;
  }
}

async function loadErrors() {
  const container = el('errors-container');
  try {
    const data = await apiFetch('/api/dev/errors?limit=100');
    el('tab-error-count').textContent = String(data.errors.length);

    if (!data.errors.length) {
      container.innerHTML = '<p class="empty-state">No errors recorded since startup.</p>';
      return;
    }

    container.innerHTML = data.errors
      .map(
        (entry) => `
        <article class="error-item">
          <div class="error-head">
            <span>${escapeHtml(entry.source)}</span>
            <span>${new Date(entry.timestamp).toLocaleString()}</span>
          </div>
          <p class="error-title">${escapeHtml(entry.message)}</p>
          ${entry.meta ? `<p class="muted">Meta: ${escapeHtml(entry.meta)}</p>` : ''}
          ${entry.stack ? `<pre class="error-stack">${escapeHtml(entry.stack)}</pre>` : ''}
        </article>
      `
      )
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="empty-state">Failed to fetch errors: ${escapeHtml(err.message)}</p>`;
  }
}

function renderRoleChecklist() {
  const container = el('roles-checklist');
  const query = el('role-search-input').value.trim().toLowerCase();

  if (!state.guildRoles.length) {
    container.innerHTML = '<p class="empty-state">No Discord roles available. Connect the bot to your server first.</p>';
    return;
  }

  const filtered = state.guildRoles.filter(
    (r) => !query || r.name.toLowerCase().includes(query) || r.id.includes(query)
  );

  if (!filtered.length) {
    container.innerHTML = '<p class="empty-state">No roles match that search.</p>';
    return;
  }

  container.innerHTML = filtered
    .map((role) => {
      const checked = state.selectedRoleIds.has(role.id) ? 'checked' : '';
      const color = role.color && role.color !== '#000000' ? role.color : '#9aa8b8';
      return `
        <label class="role-item">
          <span class="role-left">
            <input type="checkbox" data-role-id="${escapeHtml(role.id)}" ${checked}>
            <span class="role-swatch" style="background:${escapeHtml(color)}"></span>
            <span>${escapeHtml(role.name)}</span>
          </span>
          <span class="role-id">${escapeHtml(role.id)}</span>
        </label>
      `;
    })
    .join('');

  container.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    box.addEventListener('change', (e) => {
      const id = e.target.dataset.roleId;
      if (e.target.checked) state.selectedRoleIds.add(id);
      else state.selectedRoleIds.delete(id);
    });
  });
}

async function loadAccess() {
  try {
    const data = await apiFetch('/api/dev/access');
    el('allow-owner-checkbox').checked = Boolean(data.adminAccess.allowGuildOwner);
    el('allowed-users-input').value = (data.adminAccess.allowedUserIds || []).join('\n');
    el('guild-owner-id').textContent = data.guildOwnerId || 'offline';

    if (data.adminPagesUrl) {
      el('admin-url-link').href = data.adminPagesUrl;
      el('admin-url-link').textContent = data.adminPagesUrl;
      el('admin-url-banner').hidden = false;
    } else {
      el('admin-url-banner').hidden = true;
    }

    state.guildRoles = data.guildRoles || [];
    state.selectedRoleIds = new Set(data.adminAccess.allowedRoleIds || []);
    renderRoleChecklist();
  } catch (err) {
    showToast(`Failed to load access rules: ${err.message}`);
  }
}

async function saveAccess() {
  const rawUsers = el('allowed-users-input').value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    await apiFetch('/api/dev/access', {
      method: 'PATCH',
      body: JSON.stringify({
        allowGuildOwner: el('allow-owner-checkbox').checked,
        allowedUserIds: rawUsers,
        allowedRoleIds: Array.from(state.selectedRoleIds),
      }),
    });
    showToast('Admin Website access rules saved.');
    loadAccess();
  } catch (err) {
    showToast(`Failed to save access rules: ${err.message}`);
  }
}

function startPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    if (!state.autoRefresh) return;
    if (state.activeTab === 'overview') loadMetrics();
    if (state.activeTab === 'commands') loadCommandLogs();
    if (state.activeTab === 'logs') loadLogs();
    if (state.activeTab === 'errors') loadErrors();
  }, 5000);
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  el('refresh-metrics-btn').addEventListener('click', loadMetrics);
  el('cmd-status-filter').addEventListener('change', loadCommandLogs);
  el('cmd-search-input').addEventListener('input', loadCommandLogs);
  el('refresh-cmds-btn').addEventListener('click', loadCommandLogs);
  el('clear-cmds-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/command-logs/clear', { method: 'POST' });
    showToast('Command logs cleared.');
    loadCommandLogs();
    loadMetrics();
  });
  el('log-level-filter').addEventListener('change', loadLogs);
  el('log-search-input').addEventListener('input', loadLogs);
  el('role-search-input').addEventListener('input', renderRoleChecklist);

  el('toggle-poll-btn').addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    const btn = el('toggle-poll-btn');
    btn.setAttribute('aria-pressed', String(state.autoRefresh));
    btn.textContent = `Auto-refresh: ${state.autoRefresh ? 'On' : 'Paused'}`;
  });

  el('clear-logs-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/logs/clear', { method: 'POST' });
    showToast('Log buffer cleared.');
    loadLogs();
    loadMetrics();
  });

  el('refresh-errors-btn').addEventListener('click', loadErrors);
  el('clear-errors-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/errors/clear', { method: 'POST' });
    showToast('Error buffer cleared.');
    loadErrors();
    loadMetrics();
  });

  el('save-access-btn').addEventListener('click', saveAccess);

  el('reload-commands-btn').addEventListener('click', async () => {
    const btn = el('reload-commands-btn');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/dev/commands/reload', { method: 'POST' });
      showToast(`Reloaded ${res.loaded.length} command(s), registered ${res.registered} on Discord.`);
      loadMetrics();
    } catch (err) {
      showToast(`Reload failed: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  el('logout-btn').addEventListener('click', async () => {
    await fetch('/auth/dev/logout', { method: 'POST', credentials: 'same-origin' });
    window.location.reload();
  });
}

async function init() {
  bindEvents();

  const params = new URLSearchParams(window.location.search);
  const authError = params.get('authError');
  if (authError) {
    const errEl = el('auth-error');
    errEl.textContent =
      authError === 'forbidden'
        ? 'Access denied. This console is restricted to the bot developer account.'
        : 'Discord sign-in failed. Check OAuth2 credentials and redirect URI.';
    errEl.hidden = false;
    window.history.replaceState({}, '', '/');
  }

  try {
    const res = await fetch('/api/dev/me', { credentials: 'same-origin' });
    const me = await res.json();

    if (!me.authenticated) {
      el('auth-gate').hidden = false;
      if (!me.oauthConfigured) {
        el('auth-config-note').hidden = false;
      }
      return;
    }

    el('dev-user-chip').innerHTML = `
      <img src="${escapeHtml(me.user.avatarUrl)}" alt="" width="24" height="24">
      <span>${escapeHtml(me.user.globalName || me.user.username)}</span>
    `;

    el('app-shell').hidden = false;
    await loadMetrics();
    startPolling();
  } catch (err) {
    el('auth-gate').hidden = false;
    el('auth-error').textContent = `Unable to contact server: ${err.message}`;
    el('auth-error').hidden = false;
  }
}

init();
