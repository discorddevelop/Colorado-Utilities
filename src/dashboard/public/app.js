const state = {
  activeTab: 'overview',
  autoRefresh: true,
  pollTimer: null,
  maintenanceEnabled: false,
  guildRoles: [],
  panelRoleIds: new Set(),
  botAdminRoleIds: new Set(),
  panelSections: [],
  panelPermissions: {},
  activePermSection: 'commands',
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
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  ['overview', 'commands', 'logs', 'errors', 'access', 'backups'].forEach((name) => {
    el(`panel-${name}`).hidden = name !== tabName;
  });

  if (tabName === 'overview') loadMetrics();
  if (tabName === 'commands') loadCommandLogs();
  if (tabName === 'logs') loadLogs();
  if (tabName === 'errors') loadErrors();
  if (tabName === 'access') loadAccess();
  if (tabName === 'backups') loadBackups();
}

function updateMaintenanceUI(maint) {
  state.maintenanceEnabled = Boolean(maint?.enabled);
  el('maint-badge').hidden = !state.maintenanceEnabled;
  if (maint?.reason) el('maint-reason-input').value = maint.reason;
  el('toggle-maint-btn').textContent = state.maintenanceEnabled
    ? 'Disable Maintenance Mode'
    : 'Enable Maintenance Mode';
}

async function loadMetrics() {
  try {
    const data = await apiFetch('/api/dev/metrics');
    const badge = el('bot-status-badge');
    badge.dataset.state = data.discord.ready ? 'online' : 'offline';
    badge.textContent = data.discord.ready ? 'Online' : 'Offline';

    el('metrics-updated').textContent = `Updated ${new Date(data.timestamp).toLocaleTimeString()}`;
    el('metric-rss').textContent = `${data.process.memory.rssMb} MB`;
    el('metric-heap').textContent = `Heap ${data.process.memory.heapUsedMb} / ${data.process.memory.heapTotalMb} MB`;
    el('metric-cpu').textContent = `${data.process.cpuPercent}%`;
    el('metric-node').textContent = `Node ${data.process.nodeVersion}`;
    el('metric-uptime').textContent = formatUptime(data.process.uptimeSeconds);
    el('metric-pid').textContent = `PID ${data.process.pid}`;
    el('metric-ping').textContent = data.discord.wsPingMs !== null ? `${data.discord.wsPingMs} ms` : 'Offline';
    el('metric-bot-tag').textContent = data.discord.userTag || 'Disconnected';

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
        <dt>Server</dt><dd>${escapeHtml(g.name)}</dd>
        <dt>Guild ID</dt><dd>${escapeHtml(g.id)}</dd>
        <dt>Owner ID</dt><dd>${escapeHtml(g.ownerId)}</dd>
        <dt>Population</dt><dd>${g.memberCount} members | ${g.channelCount} channels | ${g.roleCount} roles</dd>
        <dt>Commands</dt><dd>${data.discord.commandCount} loaded</dd>
      `
      : `<dt>Status</dt><dd>Bot is not connected to the target server.</dd>`;

    el('storage-kv').innerHTML = `
      <dt>Storage Backend</dt><dd>${escapeHtml(data.storage.backend || 'Unknown')}</dd>
      <dt>Location</dt><dd>${escapeHtml(data.storage.configFile)}</dd>
      <dt>Last Saved</dt><dd>${data.storage.lastSavedAt ? new Date(data.storage.lastSavedAt).toLocaleString() : 'Never'}</dd>
      <dt>Host RAM Free</dt><dd>${data.process.hostMemory.freeMb} / ${data.process.hostMemory.totalMb} MB</dd>
    `;
  } catch (err) {
    el('metrics-updated').textContent = `Telemetry error: ${err.message}`;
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
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No commands recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = data.commandLogs
      .map((item) => {
        const optsEntries = Object.entries(item.options || {}).filter(([k]) => k !== '_subcommand');
        const optsText = optsEntries.length ? optsEntries.map(([k, v]) => `${k}=${v}`).join(', ') : '-';
        const ch = item.channelName ? `#${item.channelName}` : item.channelId || '-';
        const badge =
          item.status === 'error'
            ? `<span class="cmd-badge error">error</span>`
            : `<span class="cmd-badge ok">ok</span>`;

        return `
          <tr>
            <td class="mono-cell">${new Date(item.executedAt).toLocaleString()}</td>
            <td class="mono-cell">${escapeHtml(item.commandName)}</td>
            <td>${escapeHtml(item.userTag)} <span class="subtitle">(${escapeHtml(item.userId)})</span></td>
            <td class="mono-cell">${escapeHtml(ch)}</td>
            <td class="mono-cell">${escapeHtml(optsText)}</td>
            <td class="mono-cell">${item.durationMs} ms</td>
            <td>${badge}${item.errorMessage ? `<div class="subtitle">${escapeHtml(item.errorMessage)}</div>` : ''}</td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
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
      container.innerHTML = '<p class="empty-state">No runtime logs match this filter.</p>';
      return;
    }

    container.innerHTML = data.logs
      .map(
        (entry) => `
        <div class="log-row">
          <span class="log-time">${new Date(entry.timestamp).toLocaleTimeString()}</span>
          <span class="log-level ${escapeHtml(entry.level)}">${escapeHtml(entry.level)}</span>
          <span class="log-source">${escapeHtml(entry.source)}</span>
          <span class="log-msg">${escapeHtml(entry.message)}${entry.meta ? ` <span class="subtitle">${escapeHtml(entry.meta)}</span>` : ''}</span>
        </div>
      `
      )
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="empty-state">Failed to load logs: ${escapeHtml(err.message)}</p>`;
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
          ${entry.stack ? `<pre class="error-stack">${escapeHtml(entry.stack)}</pre>` : ''}
        </article>
      `
      )
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="empty-state">Failed to load errors: ${escapeHtml(err.message)}</p>`;
  }
}

function renderRoleList(containerId, searchInputId, selectedSet) {
  const container = el(containerId);
  const query = el(searchInputId).value.trim().toLowerCase();

  if (!state.guildRoles.length) {
    container.innerHTML = '<p class="empty-state">No Discord roles available while bot is offline.</p>';
    return;
  }

  const filtered = state.guildRoles.filter(
    (r) => !query || r.name.toLowerCase().includes(query) || r.id.includes(query)
  );
  if (!filtered.length) {
    container.innerHTML = '<p class="empty-state">No roles match your filter.</p>';
    return;
  }

  container.innerHTML = filtered
    .map((role) => {
      const checked = selectedSet.has(role.id) ? 'checked' : '';
      const color = role.color && role.color !== '#000000' ? role.color : '#98a4b3';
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
      if (e.target.checked) selectedSet.add(id);
      else selectedSet.delete(id);
    });
  });
}

async function loadAccess() {
  try {
    const data = await apiFetch('/api/dev/access');
    el('allow-owner-checkbox').checked = Boolean(data.adminAccess.allowGuildOwner);
    el('allowed-users-input').value = (data.adminAccess.allowedUserIds || []).join('\n');
    el('botadmin-users-input').value = (data.botAdmins?.userIds || []).join('\n');
    el('guild-owner-id').textContent = data.guildOwnerId || 'offline';

    if (data.adminPagesUrl) {
      el('admin-url-link').href = data.adminPagesUrl;
      el('admin-url-link').textContent = data.adminPagesUrl;
    }

    state.guildRoles = data.guildRoles || [];
    state.panelRoleIds = new Set(data.adminAccess.allowedRoleIds || []);
    state.botAdminRoleIds = new Set(data.botAdmins?.roleIds || []);
    state.panelSections = data.panelSections || [];
    state.panelPermissions = data.panelPermissions || {};
    if (state.panelSections.length && !state.panelSections.some((s) => s.id === state.activePermSection)) {
      state.activePermSection = state.panelSections[0].id;
    }
    renderRoleList('roles-checklist', 'role-search-input', state.panelRoleIds);
    renderRoleList('botadmin-roles-list', 'botadmin-role-search', state.botAdminRoleIds);
    renderPanelPermissionsUI();
  } catch (err) {
    showToast(`Failed to load access config: ${err.message}`);
  }
}

function getSectionRule(secId) {
  if (!state.panelPermissions[secId]) {
    state.panelPermissions[secId] = {
      restricted: false,
      viewRoleIds: [],
      viewUserIds: [],
      editRoleIds: [],
      editUserIds: [],
    };
  }
  return state.panelPermissions[secId];
}

function renderPanelPermissionsUI() {
  const tabsEl = el('panel-perm-tabs');
  const editorEl = el('panel-perm-editor');
  if (!state.panelSections.length) {
    editorEl.innerHTML = '<p class="empty-state">No sections loaded.</p>';
    return;
  }

  tabsEl.innerHTML = state.panelSections
    .map((sec) => {
      const rule = getSectionRule(sec.id);
      const active = sec.id === state.activePermSection ? ' active' : '';
      const tag = rule.restricted ? '<span class="perm-sec-tag">Restricted</span>' : '';
      return `<button type="button" class="perm-sec-btn${active}" data-sec-id="${escapeHtml(sec.id)}"><span>${escapeHtml(sec.label)}</span>${tag}</button>`;
    })
    .join('');

  tabsEl.querySelectorAll('.perm-sec-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activePermSection = btn.dataset.secId;
      renderPanelPermissionsUI();
    });
  });

  const sec = state.panelSections.find((s) => s.id === state.activePermSection) || state.panelSections[0];
  const rule = getSectionRule(sec.id);

  editorEl.innerHTML = `
    <label class="checkbox-row">
      <input type="checkbox" id="perm-sec-restricted" ${rule.restricted ? 'checked' : ''}>
      <span><strong>Restrict "${escapeHtml(sec.label)}"</strong> to the roles and users selected below</span>
    </label>
    <p class="subtitle">When unchecked, everyone who can open the Admin Panel can view and edit this section. Edit permission automatically includes View.</p>
    <div class="perm-cols">
      <div>
        <div class="field-group">
          <label for="perm-view-users">Can View: User IDs</label>
          <textarea id="perm-view-users" class="input-control textarea-mono" rows="2" placeholder="123456789012345678">${escapeHtml((rule.viewUserIds || []).join('\n'))}</textarea>
        </div>
        <div class="field-group">
          <label for="perm-view-role-search">Can View: Roles</label>
          <input type="search" id="perm-view-role-search" class="input-control" placeholder="Filter roles...">
        </div>
        <div id="perm-view-roles" class="roles-checklist"></div>
      </div>
      <div>
        <div class="field-group">
          <label for="perm-edit-users">Can Edit: User IDs</label>
          <textarea id="perm-edit-users" class="input-control textarea-mono" rows="2" placeholder="123456789012345678">${escapeHtml((rule.editUserIds || []).join('\n'))}</textarea>
        </div>
        <div class="field-group">
          <label for="perm-edit-role-search">Can Edit: Roles</label>
          <input type="search" id="perm-edit-role-search" class="input-control" placeholder="Filter roles...">
        </div>
        <div id="perm-edit-roles" class="roles-checklist"></div>
      </div>
    </div>
  `;

  const viewSet = new Set(rule.viewRoleIds || []);
  const editSet = new Set(rule.editRoleIds || []);

  const syncRoleChecklists = () => {
    renderRoleList('perm-view-roles', 'perm-view-role-search', viewSet);
    renderRoleList('perm-edit-roles', 'perm-edit-role-search', editSet);
    el('perm-view-roles').addEventListener('change', () => {
      rule.viewRoleIds = Array.from(viewSet);
    });
    el('perm-edit-roles').addEventListener('change', () => {
      rule.editRoleIds = Array.from(editSet);
    });
  };

  syncRoleChecklists();
  el('perm-view-role-search').addEventListener('input', () =>
    renderRoleList('perm-view-roles', 'perm-view-role-search', viewSet)
  );
  el('perm-edit-role-search').addEventListener('input', () =>
    renderRoleList('perm-edit-roles', 'perm-edit-role-search', editSet)
  );

  el('perm-sec-restricted').addEventListener('change', (e) => {
    rule.restricted = e.target.checked;
    renderPanelPermissionsUI();
  });
  el('perm-view-users').addEventListener('input', (e) => {
    rule.viewUserIds = e.target.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  });
  el('perm-edit-users').addEventListener('input', (e) => {
    rule.editUserIds = e.target.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  });
}

async function loadBackups() {
  const tbody = el('backups-body');
  try {
    const data = await apiFetch('/api/dev/backups');
    if (!data.backups.length) {
      tbody.innerHTML = '<tr><td colspan="3" class="empty-state">No backups created yet. Click Create Backup Now to store a snapshot.</td></tr>';
      return;
    }
    tbody.innerHTML = data.backups
      .map(
        (b) => `
        <tr>
          <td class="mono-cell">#${b.id}</td>
          <td>${escapeHtml(b.created_by)}</td>
          <td class="mono-cell">${new Date(b.created_at).toLocaleString()}</td>
        </tr>
      `
      )
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="3" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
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
  el('toggle-poll-btn').addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    el('toggle-poll-btn').setAttribute('aria-pressed', String(state.autoRefresh));
    el('toggle-poll-btn').textContent = `Auto-refresh: ${state.autoRefresh ? 'On' : 'Paused'}`;
  });
  el('clear-logs-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/logs/clear', { method: 'POST' });
    showToast('Runtime logs cleared.');
    loadLogs();
    loadMetrics();
  });

  el('refresh-errors-btn').addEventListener('click', loadErrors);
  el('clear-errors-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/errors/clear', { method: 'POST' });
    showToast('Error log cleared.');
    loadErrors();
    loadMetrics();
  });

  el('role-search-input').addEventListener('input', () =>
    renderRoleList('roles-checklist', 'role-search-input', state.panelRoleIds)
  );
  el('botadmin-role-search').addEventListener('input', () =>
    renderRoleList('botadmin-roles-list', 'botadmin-role-search', state.botAdminRoleIds)
  );

  el('save-access-btn').addEventListener('click', async () => {
    const users = el('allowed-users-input').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    await apiFetch('/api/dev/access', {
      method: 'PATCH',
      body: JSON.stringify({
        allowGuildOwner: el('allow-owner-checkbox').checked,
        allowedUserIds: users,
        allowedRoleIds: Array.from(state.panelRoleIds),
      }),
    });
    showToast('Admin Panel access rules saved.');
  });

  el('save-botadmins-btn').addEventListener('click', async () => {
    const users = el('botadmin-users-input').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    await apiFetch('/api/dev/bot-admins', {
      method: 'PATCH',
      body: JSON.stringify({
        userIds: users,
        roleIds: Array.from(state.botAdminRoleIds),
      }),
    });
    showToast('Global Bot Admins saved.');
  });

  el('save-panelperms-btn').addEventListener('click', async () => {
    await apiFetch('/api/dev/panel-permissions', {
      method: 'PATCH',
      body: JSON.stringify({ panelPermissions: state.panelPermissions }),
    });
    showToast('Admin Panel section permissions saved.');
  });

  el('toggle-maint-btn').addEventListener('click', async () => {
    const res = await apiFetch('/api/dev/maintenance', {
      method: 'POST',
      body: JSON.stringify({
        enabled: !state.maintenanceEnabled,
        reason: el('maint-reason-input').value.trim(),
      }),
    });
    updateMaintenanceUI(res.maintenance);
    showToast(res.maintenance.enabled ? 'Maintenance mode enabled.' : 'Maintenance mode disabled.');
  });

  el('restart-bot-btn').addEventListener('click', async () => {
    if (!window.confirm('Restart the bot container now?')) return;
    await apiFetch('/api/dev/restart', { method: 'POST' });
    showToast('Restart triggered. Northflank will bring the container back in a few seconds.');
  });

  el('reload-commands-btn').addEventListener('click', async () => {
    const btn = el('reload-commands-btn');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/dev/commands/reload', { method: 'POST' });
      showToast(`Synced ${res.registered} slash command(s) to Discord.`);
      loadMetrics();
    } catch (err) {
      showToast(`Sync failed: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  el('refresh-backups-btn').addEventListener('click', loadBackups);
  el('create-backup-btn').addEventListener('click', async () => {
    const btn = el('create-backup-btn');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/dev/backups', { method: 'POST' });
      showToast(`Backup #${res.backup?.id || ''} saved to PostgreSQL.`);
      loadBackups();
    } catch (err) {
      showToast(`Backup failed: ${err.message}`);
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
        ? 'Access denied. This panel is restricted to the bot developer.'
        : 'Discord sign-in failed. Check OAuth2 settings.';
    errEl.hidden = false;
    window.history.replaceState({}, '', '/');
  }

  try {
    const res = await fetch('/api/dev/me', { credentials: 'same-origin' });
    const me = await res.json();
    if (!me.authenticated) {
      el('auth-gate').hidden = false;
      if (!me.oauthConfigured) el('auth-config-note').hidden = false;
      return;
    }

    el('dev-user-chip').innerHTML = `
      <img src="${escapeHtml(me.user.avatarUrl)}" alt="" width="24" height="24">
      <span>${escapeHtml(me.user.globalName || me.user.username)}</span>
    `;
    updateMaintenanceUI(me.maintenance);
    el('app-shell').hidden = false;
    await loadMetrics();
    startPolling();
  } catch (err) {
    el('auth-gate').hidden = false;
    el('auth-error').textContent = `Server unreachable: ${err.message}`;
    el('auth-error').hidden = false;
  }
}

init();
