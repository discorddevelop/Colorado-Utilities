const state = {
  activeTab: 'overview',
  autoRefresh: true,
  pollTimer: null,
  maintenanceEnabled: false,
  guildRoles: [],
  panelMinRoleId: '',
  botAdminMinRoleId: '',
  panelSections: [],
  panelPermissions: {},
  activePermSection: 'commands',
};

let openPopoverClose = null;
document.addEventListener('click', (e) => {
  if (openPopoverClose && !e.target.closest('.ss-wrap')) openPopoverClose();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openPopoverClose) openPopoverClose();
});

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
  ['overview', 'commands', 'logs', 'errors', 'access', 'cleanup', 'backups'].forEach((name) => {
    el(`panel-${name}`).hidden = name !== tabName;
  });

  if (tabName === 'overview') loadMetrics();
  if (tabName === 'commands') loadCommandLogs();
  if (tabName === 'logs') loadLogs();
  if (tabName === 'errors') loadErrors();
  if (tabName === 'access') loadAccess();
  if (tabName === 'cleanup') loadCleanupRecords();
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
  loadDbUsage();
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function loadDbUsage() {
  const summary = el('db-usage-summary');
  const cacheSummary = el('db-cache-summary');
  const bar = el('db-total-bar');
  const tbody = el('db-usage-body');
  if (!summary || !tbody) return;

  try {
    const data = await apiFetch('/api/dev/db-usage');
    if (data.messageCache) {
      cacheSummary.textContent = `Message cache: ${data.messageCache.size.toLocaleString()} / ${data.messageCache.max.toLocaleString()} slots`;
    }
    if (!data.connected) {
      summary.textContent = 'PostgreSQL is not connected.';
      tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No database connected.</td></tr>';
      return;
    }

    const freeQuotaBytes = 1024 * 1024 * 1024; // 1 GB reference
    const pctOfQuota = Math.min(100, (data.totalBytes / freeQuotaBytes) * 100);
    bar.style.width = `${Math.max(pctOfQuota, data.totalBytes > 0 ? 1 : 0).toFixed(2)}%`;
    summary.textContent = `Total database size: ${formatBytes(data.totalBytes)} (${pctOfQuota.toFixed(2)}% of 1 GB reference) | User tables: ${formatBytes(data.dataBytes)}`;

    if (!data.tables.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No tables found.</td></tr>';
      return;
    }

    const denom = Math.max(data.dataBytes, 1);
    tbody.innerHTML = data.tables
      .map((t) => {
        const share = (t.totalBytes / denom) * 100;
        return `
          <tr>
            <td><strong>${escapeHtml(t.label)}</strong></td>
            <td class="mono-cell">${escapeHtml(t.name)}</td>
            <td class="mono-cell">${t.rowCount.toLocaleString()}</td>
            <td class="mono-cell">${escapeHtml(formatBytes(t.totalBytes))}</td>
            <td>
              <div class="db-share-cell">
                <div class="db-share-track"><div class="db-share-fill" style="width:${Math.min(100, share).toFixed(1)}%"></div></div>
                <span class="mono-cell">${share.toFixed(1)}%</span>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    summary.textContent = `Database usage error: ${err.message}`;
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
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

function createRoleCombobox({ value = '', emptyLabel = 'None', onChange }) {
  const options = [
    { value: '', label: emptyLabel },
    ...state.guildRoles.map((r) => ({
      value: r.id,
      label: `@${r.name} & Above`,
      color: r.color,
      showId: true,
    })),
  ];

  const wrap = document.createElement('div');
  wrap.className = 'ss-wrap';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ss-trigger';

  const popover = document.createElement('div');
  popover.className = 'ss-popover';
  popover.hidden = true;

  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'ss-search';
  search.placeholder = 'Search role name or ID...';

  const list = document.createElement('div');
  list.className = 'ss-list';

  popover.appendChild(search);
  popover.appendChild(list);
  wrap.appendChild(trigger);
  wrap.appendChild(popover);

  let currentValue = value || '';
  let filtered = options;
  let activeIndex = 0;

  function renderTrigger() {
    const sel = options.find((o) => o.value === currentValue) || options[0];
    const swatch =
      sel.color && sel.color !== '#000000'
        ? `<span class="role-swatch" style="background:${escapeHtml(sel.color)}"></span>`
        : '';
    trigger.innerHTML = `<span class="ss-trigger-label">${swatch}<span>${escapeHtml(sel.label)}</span></span><span class="ss-caret" aria-hidden="true">v</span>`;
  }

  function close() {
    popover.hidden = true;
    if (openPopoverClose === close) openPopoverClose = null;
  }

  function pick(item) {
    currentValue = item.value;
    renderTrigger();
    close();
    if (onChange) onChange(currentValue);
  }

  function renderList() {
    const q = search.value.trim().toLowerCase();
    filtered = options.filter((o) => !q || o.label.toLowerCase().includes(q) || String(o.value).includes(q));
    if (activeIndex >= filtered.length) activeIndex = 0;
    if (!filtered.length) {
      list.innerHTML = '<p class="empty-state" style="padding:10px">No matching roles.</p>';
      return;
    }
    list.innerHTML = '';
    filtered.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ss-option${item.value === currentValue ? ' selected' : ''}${idx === activeIndex ? ' active' : ''}`;
      const swatch =
        item.color && item.color !== '#000000'
          ? `<span class="role-swatch" style="background:${escapeHtml(item.color)}"></span>`
          : '';
      const idHtml = item.showId ? `<span class="ss-option-id">${escapeHtml(item.value)}</span>` : '';
      btn.innerHTML = `<span class="ss-option-main">${swatch}<span>${escapeHtml(item.label)}</span></span>${idHtml}`;
      btn.addEventListener('click', () => pick(item));
      list.appendChild(btn);
    });
  }

  trigger.addEventListener('click', () => {
    if (!popover.hidden) {
      close();
      return;
    }
    if (openPopoverClose && openPopoverClose !== close) openPopoverClose();
    popover.hidden = false;
    openPopoverClose = close;
    search.value = '';
    activeIndex = 0;
    renderList();
    search.focus();
  });

  search.addEventListener('input', () => {
    activeIndex = 0;
    renderList();
  });

  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && filtered.length) {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % filtered.length;
      renderList();
    } else if (e.key === 'ArrowUp' && filtered.length) {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + filtered.length) % filtered.length;
      renderList();
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      pick(filtered[activeIndex]);
    }
  });

  renderTrigger();
  return wrap;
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
    state.panelMinRoleId = data.adminAccess.minRoleId || '';
    state.botAdminMinRoleId = data.botAdmins?.minRoleId || '';
    state.panelSections = data.panelSections || [];
    state.panelPermissions = data.panelPermissions || {};
    if (state.panelSections.length && !state.panelSections.some((s) => s.id === state.activePermSection)) {
      state.activePermSection = state.panelSections[0].id;
    }

    const botAdminSlot = el('botadmin-min-role-slot');
    botAdminSlot.innerHTML = '';
    botAdminSlot.appendChild(
      createRoleCombobox({
        value: state.botAdminMinRoleId,
        emptyLabel: 'None (Owner & Dev only)',
        onChange: (val) => {
          state.botAdminMinRoleId = val;
        },
      })
    );

    const panelSlot = el('panel-min-role-slot');
    panelSlot.innerHTML = '';
    panelSlot.appendChild(
      createRoleCombobox({
        value: state.panelMinRoleId,
        emptyLabel: 'None (Owner & User IDs only)',
        onChange: (val) => {
          state.panelMinRoleId = val;
        },
      })
    );

    renderPanelPermissionsUI();
  } catch (err) {
    showToast(`Failed to load access config: ${err.message}`);
  }
}

function getSectionRule(secId) {
  if (!state.panelPermissions[secId]) {
    state.panelPermissions[secId] = {
      restricted: false,
      viewMinRoleId: '',
      editMinRoleId: '',
      viewUserIds: [],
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
      <span><strong>Restrict "${escapeHtml(sec.label)}"</strong> by minimum role (and above) or user IDs</span>
    </label>
    <p class="subtitle">When unchecked, everyone who can sign into the Admin Panel can view and edit this section. Edit automatically grants View.</p>
    <div class="perm-cols">
      <div>
        <div class="field-group">
          <label>Can View: Minimum Role (and Above)</label>
          <div id="perm-view-role-slot"></div>
        </div>
        <div class="field-group">
          <label for="perm-view-users">Extra View User IDs (optional)</label>
          <textarea id="perm-view-users" class="input-control textarea-mono" rows="2" placeholder="123456789012345678">${escapeHtml((rule.viewUserIds || []).join('\n'))}</textarea>
        </div>
      </div>
      <div>
        <div class="field-group">
          <label>Can Edit: Minimum Role (and Above)</label>
          <div id="perm-edit-role-slot"></div>
        </div>
        <div class="field-group">
          <label for="perm-edit-users">Extra Edit User IDs (optional)</label>
          <textarea id="perm-edit-users" class="input-control textarea-mono" rows="2" placeholder="123456789012345678">${escapeHtml((rule.editUserIds || []).join('\n'))}</textarea>
        </div>
      </div>
    </div>
  `;

  el('perm-view-role-slot').appendChild(
    createRoleCombobox({
      value: rule.viewMinRoleId || '',
      emptyLabel: 'None (Bot Admins & User IDs only)',
      onChange: (val) => {
        rule.viewMinRoleId = val;
      },
    })
  );

  el('perm-edit-role-slot').appendChild(
    createRoleCombobox({
      value: rule.editMinRoleId || '',
      emptyLabel: 'None (Bot Admins & User IDs only)',
      onChange: (val) => {
        rule.editMinRoleId = val;
      },
    })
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

const CLEANUP_SUBFILTERS = {
  staff_infractions: [
    ['all', 'All Infractions'],
    ['warn', 'Warnings'],
    ['strike', 'Strikes'],
    ['suspension', 'Suspensions'],
    ['under_investigation', 'Under Investigation'],
    ['demotion', 'Demotions'],
    ['termination', 'Terminations'],
    ['staff_blacklist', 'Staff Blacklist'],
    ['revoked_ended', 'Revoked / Ended Only'],
    ['pending', 'Pending Approval Only'],
  ],
  staff_records: [
    ['all', 'All Staff Records'],
    ['promote', 'Promotions'],
    ['demote', 'Demotions'],
    ['infract', 'Infractions'],
    ['note', 'Staff Notes'],
    ['remove', 'Staff Removals'],
  ],
  mod_cases: [
    ['all', 'All Mod Cases'],
    ['warn', 'Warnings'],
    ['timeout', 'Timeouts'],
    ['untimeout', 'Untimeouts'],
    ['kick', 'Kicks'],
    ['ban', 'Bans'],
    ['unban', 'Unbans'],
  ],
  staff_loas: [
    ['all', 'All LOAs'],
    ['pending', 'Pending'],
    ['approved', 'Approved'],
    ['denied', 'Denied'],
    ['ended', 'Ended'],
  ],
  staff_suspensions: [
    ['all', 'All Suspensions'],
    ['active', 'Active'],
    ['restored', 'Restored'],
  ],
  investigations: [
    ['all', 'All Investigations'],
    ['open', 'Open'],
    ['cleared', 'Cleared'],
    ['terminated', 'Terminated'],
  ],
  role_requests: [
    ['all', 'All Role Requests'],
    ['pending', 'Pending'],
    ['approved', 'Approved'],
    ['denied', 'Denied'],
  ],
  media_submissions: [
    ['all', 'All Media Submissions'],
    ['pending', 'Pending'],
    ['approved', 'Approved'],
    ['denied', 'Denied'],
  ],
  automod_logs: [
    ['all', 'All Automod Triggers'],
    ['word_filter', 'Word Filter'],
    ['invite', 'Discord Invites'],
    ['spam', 'Message Spam'],
    ['duplicate', 'Duplicate Spam'],
    ['mass_mention', 'Mass Mention'],
    ['anti_raid', 'Anti-Raid'],
  ],
  command_logs: [
    ['all', 'All Command Logs'],
    ['ok', 'Succeeded (ok)'],
    ['error', 'Failed (error)'],
  ],
  cached_messages: [['all', 'All Cached Messages']],
  staff_activity: [['all', 'All Activity Rows']],
};

const cleanupState = {
  totalCount: 0,
  rows: [],
  selectedIds: new Set(),
};

function populateCleanupSubfilters() {
  const cat = el('cleanup-category').value;
  const opts = CLEANUP_SUBFILTERS[cat] || [['all', 'All']];
  el('cleanup-subfilter').innerHTML = opts
    .map(([val, label]) => `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`)
    .join('');
}

function updateCleanupActionButtons() {
  const selBtn = el('cleanup-delete-selected-btn');
  const allBtn = el('cleanup-delete-all-btn');
  selBtn.textContent = `Delete Selected (${cleanupState.selectedIds.size})`;
  selBtn.disabled = cleanupState.selectedIds.size === 0;
  allBtn.textContent = `Delete All Matching (${cleanupState.totalCount})`;
  allBtn.disabled = cleanupState.totalCount === 0;
}

async function loadCleanupRecords() {
  const tbody = el('cleanup-body');
  const summary = el('cleanup-summary');
  cleanupState.selectedIds.clear();
  el('cleanup-select-all').checked = false;
  updateCleanupActionButtons();

  const category = el('cleanup-category').value;
  const subFilter = el('cleanup-subfilter').value || 'all';
  const userId = el('cleanup-user-id').value.trim();

  tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Loading matching records...</td></tr>';

  try {
    const params = new URLSearchParams({ category, subFilter, userId, limit: '150' });
    const data = await apiFetch(`/api/dev/records?${params.toString()}`);
    cleanupState.totalCount = Number(data.totalCount || 0);
    cleanupState.rows = Array.isArray(data.rows) ? data.rows : [];
    updateCleanupActionButtons();

    summary.textContent = `Found ${cleanupState.totalCount.toLocaleString()} matching record(s)${cleanupState.totalCount > cleanupState.rows.length ? ` (showing newest ${cleanupState.rows.length})` : ''}.`;

    if (!cleanupState.rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No matching records found.</td></tr>';
      return;
    }

    tbody.innerHTML = cleanupState.rows
      .map(
        (r) => `
        <tr>
          <td><input type="checkbox" class="cleanup-row-cb" data-pk="${escapeHtml(r.pk)}" aria-label="Select record ${escapeHtml(r.pk)}"></td>
          <td class="mono-cell">${escapeHtml(r.pk)}</td>
          <td>${escapeHtml(r.user_tag || r.user_id || '-')}${r.user_id ? ` <span class="subtitle">(${escapeHtml(r.user_id)})</span>` : ''}</td>
          <td class="mono-cell">${escapeHtml(r.type_label || '-')}</td>
          <td>${escapeHtml(String(r.summary || '').slice(0, 140) || '-')}</td>
          <td class="mono-cell">${r.created_at ? new Date(r.created_at).toLocaleString() : '-'}</td>
        </tr>
      `
      )
      .join('');

    tbody.querySelectorAll('.cleanup-row-cb').forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) cleanupState.selectedIds.add(cb.dataset.pk);
        else cleanupState.selectedIds.delete(cb.dataset.pk);
        el('cleanup-select-all').checked =
          cleanupState.rows.length > 0 && cleanupState.selectedIds.size === cleanupState.rows.length;
        updateCleanupActionButtons();
      });
    });
  } catch (err) {
    summary.textContent = `Error: ${err.message}`;
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
  }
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

  populateCleanupSubfilters();
  el('cleanup-category').addEventListener('change', () => {
    populateCleanupSubfilters();
    loadCleanupRecords();
  });
  el('cleanup-subfilter').addEventListener('change', loadCleanupRecords);
  el('cleanup-load-btn').addEventListener('click', loadCleanupRecords);
  el('cleanup-my-id-btn').addEventListener('click', () => {
    if (state.devUserId) {
      el('cleanup-user-id').value = state.devUserId;
      loadCleanupRecords();
    }
  });
  el('cleanup-select-all').addEventListener('change', (e) => {
    const checked = e.target.checked;
    cleanupState.selectedIds.clear();
    el('cleanup-body')
      .querySelectorAll('.cleanup-row-cb')
      .forEach((cb) => {
        cb.checked = checked;
        if (checked) cleanupState.selectedIds.add(cb.dataset.pk);
      });
    updateCleanupActionButtons();
  });
  el('cleanup-delete-selected-btn').addEventListener('click', async () => {
    const ids = Array.from(cleanupState.selectedIds);
    if (!ids.length) return;
    const category = el('cleanup-category').value;
    if (!window.confirm(`Permanently delete ${ids.length} selected record(s) from ${category}?`)) return;
    const res = await apiFetch('/api/dev/records/delete', {
      method: 'POST',
      body: JSON.stringify({ category, ids }),
    });
    showToast(`Deleted ${res.deletedCount} record(s).`);
    loadCleanupRecords();
    loadDbUsage();
  });
  el('cleanup-reset-all-btn')?.addEventListener('click', async () => {
    const ok = window.confirm(
      'FRESH SERVER RESET: This will permanently clear ALL logs, cases, infractions, tickets, transcripts, appeals, LOAs, activity checks, and message cache.\n\nYour Admin Panel settings (bot_config) and Saved Embeds will be KEPT.\n\nProceed?'
    );
    if (!ok) return;
    const btn = el('cleanup-reset-all-btn');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/dev/reset-server-data', { method: 'POST', body: '{}' });
      showToast(`Fresh reset complete: cleared ${res.tablesCleared} tables, re-enrolled ${res.staffEnrolled} staff.`);
      loadCleanupRecords();
      loadDbUsage();
    } catch (err) {
      showToast(`Reset failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  el('cleanup-delete-all-btn').addEventListener('click', async () => {
    if (!cleanupState.totalCount) return;
    const category = el('cleanup-category').value;
    const subFilter = el('cleanup-subfilter').value || 'all';
    const userId = el('cleanup-user-id').value.trim();
    const scope = `${category}${subFilter !== 'all' ? ` (${subFilter})` : ''}${userId ? ` for user ${userId}` : ' (ALL USERS)'}`;
    if (!window.confirm(`Permanently delete ALL ${cleanupState.totalCount} matching record(s) in ${scope}?`)) return;
    const res = await apiFetch('/api/dev/records/delete', {
      method: 'POST',
      body: JSON.stringify({ category, subFilter, userId, deleteAllMatching: true }),
    });
    showToast(`Deleted ${res.deletedCount} record(s).`);
    loadCleanupRecords();
    loadDbUsage();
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

  el('save-access-btn').addEventListener('click', async () => {
    const users = el('allowed-users-input').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    await apiFetch('/api/dev/access', {
      method: 'PATCH',
      body: JSON.stringify({
        allowGuildOwner: el('allow-owner-checkbox').checked,
        minRoleId: state.panelMinRoleId,
        allowedUserIds: users,
        allowedRoleIds: [],
      }),
    });
    showToast('Admin Panel access rules saved.');
  });

  el('save-botadmins-btn').addEventListener('click', async () => {
    const users = el('botadmin-users-input').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    await apiFetch('/api/dev/bot-admins', {
      method: 'PATCH',
      body: JSON.stringify({
        minRoleId: state.botAdminMinRoleId,
        userIds: users,
        roleIds: [],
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

    state.devUserId = me.user?.id || '';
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
