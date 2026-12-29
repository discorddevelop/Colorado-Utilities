const TOKEN_KEY = 'txops_admin_token';
const THEME_KEY = 'txops_theme';
const PREVIEW_ROLE_KEY = 'txops_preview_role_id';

const state = {
  guild: { roles: [], channels: [], categories: [] },
  settings: {},
  commands: [],
  permissions: {},
  sectionPermissions: {},
  requestableRoleIds: new Set(),
  builtinDotCommands: [],
  builtinDotPerms: {},
  topicTemplate: '',
  topicWithSubjectTemplate: '',
  dotTemplates: {
    appealTemplate: '',
    fastpassTemplate: '',
    fastpassAppTemplate: '',
    transferTemplate: '',
    transferAppTemplate: '',
  },
  customDotCommands: [],
  savedEmbeds: [],
  editingEmbedId: null,
  embedFields: [],
  ticketCategoryRoles: {},
  panels: {},
  activePanelKey: 'verification',
  discordAutomodRules: [],
  liveDiscordAutomodRules: [],
  staffActivity: { inactivityDays: 7, totalStaff: 0, items: [] },
};

const el = (id) => document.getElementById(id);

let openPopoverClose = null;

document.addEventListener('click', (e) => {
  if (openPopoverClose && !e.target.closest('.ss-wrap')) {
    openPopoverClose();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openPopoverClose) {
    openPopoverClose();
  }
});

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
  return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
}

function getPreviewRoleId() {
  return sessionStorage.getItem(PREVIEW_ROLE_KEY) || '';
}

function setPreviewRoleId(roleId) {
  const cleaned = String(roleId || '').trim();
  if (cleaned) sessionStorage.setItem(PREVIEW_ROLE_KEY, cleaned);
  else sessionStorage.removeItem(PREVIEW_ROLE_KEY);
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
  const previewRoleId = getPreviewRoleId();
  const res = await fetch(`${base}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(previewRoleId ? { 'X-Preview-Role-Id': previewRoleId } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    window.location.reload();
    throw new Error('Session expired.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Custom searchable combobox replacing native select controls for roles, channels, and categories.
function createSearchSelect({ options, value = '', placeholder = 'Select...', onChange }) {
  const wrap = document.createElement('div');
  wrap.className = 'ss-wrap';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ss-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const popover = document.createElement('div');
  popover.className = 'ss-popover';
  popover.hidden = true;

  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'ss-search';
  search.placeholder = 'Type to search name or ID...';
  search.setAttribute('aria-label', 'Search options');

  const list = document.createElement('div');
  list.className = 'ss-list';
  list.setAttribute('role', 'listbox');

  popover.appendChild(search);
  popover.appendChild(list);
  wrap.appendChild(trigger);
  wrap.appendChild(popover);

  let currentValue = value;
  let activeIndex = 0;
  let filteredOptions = options;

  function renderTrigger() {
    const selected = options.find((o) => o.value === currentValue);
    const label = selected ? selected.label : placeholder;
    const swatch =
      selected?.color && selected.color !== '#000000'
        ? `<span class="role-swatch" style="background:${escapeHtml(selected.color)}"></span>`
        : '';
    trigger.innerHTML = `<span class="ss-trigger-label">${swatch}<span>${escapeHtml(label)}</span></span><span class="ss-caret" aria-hidden="true">v</span>`;
  }

  function close() {
    popover.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (openPopoverClose === close) openPopoverClose = null;
  }

  function selectItem(item) {
    currentValue = item.value;
    renderTrigger();
    close();
    if (onChange) onChange(currentValue);
  }

  function renderList() {
    const q = search.value.trim().toLowerCase();
    filteredOptions = options.filter(
      (o) => !q || o.label.toLowerCase().includes(q) || String(o.value).toLowerCase().includes(q)
    );
    if (activeIndex >= filteredOptions.length) activeIndex = 0;

    if (!filteredOptions.length) {
      list.innerHTML = '<p class="empty-state" style="padding:12px">No matches found.</p>';
      return;
    }

    list.innerHTML = '';
    filteredOptions.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ss-option${item.value === currentValue ? ' selected' : ''}${idx === activeIndex ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      const swatch =
        item.color && item.color !== '#000000'
          ? `<span class="role-swatch" style="background:${escapeHtml(item.color)}"></span>`
          : '';
      const idHtml = item.showId && item.value ? `<span class="ss-option-id">${escapeHtml(item.value)}</span>` : '';
      btn.innerHTML = `<span class="ss-option-main">${swatch}<span>${escapeHtml(item.label)}</span></span>${idHtml}`;
      btn.addEventListener('click', () => selectItem(item));
      list.appendChild(btn);
    });
  }

  function open() {
    if (openPopoverClose && openPopoverClose !== close) openPopoverClose();
    popover.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    openPopoverClose = close;
    search.value = '';
    activeIndex = 0;
    renderList();
    search.focus();
  }

  trigger.addEventListener('click', () => {
    if (popover.hidden) open();
    else close();
  });

  search.addEventListener('input', () => {
    activeIndex = 0;
    renderList();
  });

  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredOptions.length) {
        activeIndex = (activeIndex + 1) % filteredOptions.length;
        renderList();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredOptions.length) {
        activeIndex = (activeIndex - 1 + filteredOptions.length) % filteredOptions.length;
        renderList();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (filteredOptions[activeIndex]) selectItem(filteredOptions[activeIndex]);
    }
  });

  renderTrigger();
  return { element: wrap, getValue: () => currentValue };
}

function attachSearchSelectToNative(selectEl, options, selectedValue) {
  selectEl.hidden = true;
  selectEl.innerHTML = '';
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    if (o.value === selectedValue) opt.selected = true;
    selectEl.appendChild(opt);
  }
  selectEl.value = selectedValue || '';

  const prev = selectEl.nextElementSibling;
  if (prev && prev.classList.contains('ss-wrap')) prev.remove();

  const combo = createSearchSelect({
    options,
    value: selectedValue || '',
    onChange(val) {
      selectEl.value = val;
      selectEl.dispatchEvent(new Event('change'));
    },
  });
  selectEl.insertAdjacentElement('afterend', combo.element);
}

function buildRoleOptions(emptyLabel = 'Not set', suffix = '') {
  return [
    { value: '', label: emptyLabel },
    ...(state.guild.roles || []).map((r) => ({
      value: r.id,
      label: `@${r.name}${suffix}`,
      color: r.color,
      showId: true,
    })),
  ];
}

function buildChannelOptions(emptyLabel = 'Not set') {
  return [
    { value: '', label: emptyLabel },
    ...(state.guild.channels || []).map((c) => ({
      value: c.id,
      label: `#${c.name}`,
      showId: true,
    })),
  ];
}

function buildMediaArchiveChannelOptions(emptyLabel = 'Not set') {
  return [
    { value: '', label: emptyLabel },
    ...(state.guild.forums || []).map((c) => ({
      value: c.id,
      label: `[Forum] #${c.name}`,
      showId: true,
    })),
    ...(state.guild.channels || []).map((c) => ({
      value: c.id,
      label: `#${c.name}`,
      showId: true,
    })),
  ];
}

function buildCategoryOptions(emptyLabel = 'Not set') {
  return [
    { value: '', label: emptyLabel },
    ...(state.guild.categories || []).map((c) => ({
      value: c.id,
      label: c.name,
      showId: true,
    })),
  ];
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

  const allRoles = Array.isArray(state.guild.roles) ? state.guild.roles : [];
  const teamDividers = allRoles.filter((r) => /^--.+--$/.test(String(r.name || '').trim()));
  const otherRoles = allRoles.filter((r) => !/^--.+--$/.test(String(r.name || '').trim()));
  const orderedRoles = [...teamDividers, ...otherRoles];
  const isReadOnly = Boolean(state.sectionPermissions?.commands?.view && !state.sectionPermissions?.commands?.edit);

  tbody.innerHTML = '';
  for (const cmd of filtered) {
    const rule = state.permissions[cmd.name] || {};
    const currentVal = rule.allowEveryone ? '__everyone__' : rule.minRoleId || '';
    const includeAbove = rule.includeAbove !== false;

    const options = [
      { value: '', label: `Default (${cmd.defaultAccess})` },
      { value: '__everyone__', label: 'Everyone' },
      ...orderedRoles.map((r) => ({
        value: r.id,
        label: `@${r.name}`,
        color: r.color,
        showId: true,
      })),
    ];

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="cmd-name">/${escapeHtml(cmd.name)}</td>
      <td>${escapeHtml(cmd.category)}</td>
      <td>${escapeHtml(cmd.description)}</td>
      <td class="perm-cell"></td>
    `;

    const wrap = document.createElement('div');
    wrap.className = 'perm-cell-wrap';

    const aboveLabel = document.createElement('label');
    aboveLabel.className = `perm-above-toggle${!currentVal || currentVal === '__everyone__' ? ' is-disabled' : ''}`;
    aboveLabel.title = 'Checked: this role and every role above it. Unchecked: only this exact role.';
    const aboveCb = document.createElement('input');
    aboveCb.type = 'checkbox';
    aboveCb.checked = includeAbove;
    aboveCb.disabled = isReadOnly || !currentVal || currentVal === '__everyone__';
    aboveCb.addEventListener('change', () => {
      const existing = state.permissions[cmd.name] || { minRoleId: '', allowEveryone: false };
      state.permissions[cmd.name] = { ...existing, includeAbove: aboveCb.checked };
    });
    const aboveText = document.createElement('span');
    aboveText.textContent = '& Above';
    aboveLabel.appendChild(aboveCb);
    aboveLabel.appendChild(aboveText);

    const combo = createSearchSelect({
      options,
      value: currentVal,
      onChange(val) {
        if (val === '__everyone__') {
          state.permissions[cmd.name] = { minRoleId: '', allowEveryone: true, includeAbove: true };
          aboveCb.disabled = true;
          aboveLabel.classList.add('is-disabled');
        } else if (val) {
          const prev = state.permissions[cmd.name];
          const nextAbove = prev && typeof prev.includeAbove === 'boolean' ? prev.includeAbove : true;
          state.permissions[cmd.name] = { minRoleId: val, allowEveryone: false, includeAbove: nextAbove };
          aboveCb.checked = nextAbove;
          aboveCb.disabled = isReadOnly;
          aboveLabel.classList.remove('is-disabled');
        } else {
          state.permissions[cmd.name] = { minRoleId: '', allowEveryone: false, includeAbove: true };
          aboveCb.disabled = true;
          aboveLabel.classList.add('is-disabled');
        }
      },
    });
    if (isReadOnly) {
      const trigger = combo.element.querySelector('.ss-trigger');
      if (trigger) trigger.disabled = true;
    }

    wrap.appendChild(combo.element);
    wrap.appendChild(aboveLabel);
    tr.querySelector('.perm-cell').appendChild(wrap);
    tbody.appendChild(tr);
  }
}

function renderDotCommands(focusLastCustom = false) {
  const container = el('dot-commands-list');
  if (!container) return;
  container.innerHTML = '';

  const prefix = state.settings?.prefix || '.';
  const builtins = state.builtinDotCommands || [];

  builtins.forEach((cmd) => {
    const row = document.createElement('div');
    row.className = 'dot-builtin-row';

    const top = document.createElement('div');
    top.className = 'dot-builtin-top';

    const info = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'dot-builtin-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'dot-cmd-name';
    nameEl.textContent = `${prefix}${cmd.name}`;

    const tagEl = document.createElement('span');
    tagEl.className = 'dot-tag';
    tagEl.textContent = 'Built-in';

    const usageEl = document.createElement('span');
    usageEl.className = 'dot-usage mono';
    usageEl.textContent = cmd.usage || `${prefix}${cmd.name}`;

    head.appendChild(nameEl);
    head.appendChild(tagEl);
    head.appendChild(usageEl);

    const descEl = document.createElement('p');
    descEl.className = 'dot-desc';
    descEl.textContent = cmd.description || '';

    info.appendChild(head);
    info.appendChild(descEl);

    const roleOptions = buildRoleOptions(`Default (${cmd.defaultAccess || 'Staff'})`, ' & Above');
    const roleCombo = createSearchSelect({
      options: roleOptions,
      value: state.builtinDotPerms[cmd.name] || '',
      onChange(val) {
        if (val) state.builtinDotPerms[cmd.name] = val;
        else delete state.builtinDotPerms[cmd.name];
      },
    });

    top.appendChild(info);
    top.appendChild(roleCombo.element);
    row.appendChild(top);

    if (cmd.name === 'topic') {
      const tplWrap = document.createElement('div');
      tplWrap.className = 'dot-topic-templates';

      const g1 = document.createElement('div');
      g1.className = 'field-group';
      const l1 = document.createElement('label');
      l1.setAttribute('for', 'dot-topic-tpl');
      l1.textContent = '.topic Default Message';
      const i1 = document.createElement('input');
      i1.type = 'text';
      i1.id = 'dot-topic-tpl';
      i1.className = 'input-control';
      i1.placeholder = '{rank} has initiated a topic change. Please move on to a new conversation.';
      i1.value = state.topicTemplate;
      i1.addEventListener('input', (e) => {
        state.topicTemplate = e.target.value;
      });
      g1.appendChild(l1);
      g1.appendChild(i1);

      const g2 = document.createElement('div');
      g2.className = 'field-group';
      const l2 = document.createElement('label');
      l2.setAttribute('for', 'dot-topic-args-tpl');
      l2.textContent = '.topic With Subject Message (.topic patrol)';
      const i2 = document.createElement('input');
      i2.type = 'text';
      i2.id = 'dot-topic-args-tpl';
      i2.className = 'input-control';
      i2.placeholder = '{rank} has initiated a topic change. New topic: {args}';
      i2.value = state.topicWithSubjectTemplate;
      i2.addEventListener('input', (e) => {
        state.topicWithSubjectTemplate = e.target.value;
      });
      g2.appendChild(l2);
      g2.appendChild(i2);

      tplWrap.appendChild(g1);
      tplWrap.appendChild(g2);
      row.appendChild(tplWrap);
    }

    const templateMeta = {
      appeal: { key: 'appealTemplate', label: '.appeal Message Template', rows: 5 },
      fastpass: { key: 'fastpassTemplate', label: '.fastpass Requirements Template', rows: 6 },
      fastpassapp: { key: 'fastpassAppTemplate', label: '.fastpassapp Questions Template', rows: 8 },
      transfer: { key: 'transferTemplate', label: '.transfer Requirements Template', rows: 6 },
      transferapp: { key: 'transferAppTemplate', label: '.transferapp Questions Template', rows: 8 },
    }[cmd.name];

    if (templateMeta) {
      const tplWrap = document.createElement('div');
      tplWrap.className = 'dot-topic-templates';
      tplWrap.style.gridTemplateColumns = '1fr';

      const g = document.createElement('div');
      g.className = 'field-group';
      const lbl = document.createElement('label');
      lbl.setAttribute('for', `dot-tpl-${cmd.name}`);
      lbl.textContent = templateMeta.label;
      const ta = document.createElement('textarea');
      ta.id = `dot-tpl-${cmd.name}`;
      ta.className = 'input-control';
      ta.rows = templateMeta.rows;
      ta.value = state.dotTemplates[templateMeta.key] || '';
      ta.addEventListener('input', (e) => {
        state.dotTemplates[templateMeta.key] = e.target.value;
      });
      g.appendChild(lbl);
      g.appendChild(ta);
      tplWrap.appendChild(g);
      row.appendChild(tplWrap);
    }

    container.appendChild(row);
  });

  const customRoleOptions = buildRoleOptions('Staff / Default', ' & Above');
  let lastNameInput = null;

  state.customDotCommands.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'custom-dot-row';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'input-control mono';
    nameInput.placeholder = 'commandname';
    nameInput.value = item.name || '';
    nameInput.setAttribute('aria-label', 'Dot command name');
    nameInput.addEventListener('input', (e) => {
      state.customDotCommands[idx].name = e.target.value.replace(/^\./, '').toLowerCase();
    });
    lastNameInput = nameInput;

    const respInput = document.createElement('input');
    respInput.type = 'text';
    respInput.className = 'input-control';
    respInput.placeholder = 'Plain-text response (supports {rank}, {user}, {args})';
    respInput.value = item.response || '';
    respInput.setAttribute('aria-label', 'Dot command response');
    respInput.addEventListener('input', (e) => {
      state.customDotCommands[idx].response = e.target.value;
    });

    const roleCombo = createSearchSelect({
      options: customRoleOptions,
      value: item.minRoleId || '',
      onChange(val) {
        state.customDotCommands[idx].minRoleId = val;
      },
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-ghost btn-sm';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      state.customDotCommands.splice(idx, 1);
      renderDotCommands();
    });

    row.appendChild(nameInput);
    row.appendChild(respInput);
    row.appendChild(roleCombo.element);
    row.appendChild(removeBtn);
    container.appendChild(row);
  });

  if (focusLastCustom && lastNameInput) {
    lastNameInput.focus();
  }
}

function hydrateSettingsForm() {
  const s = state.settings || {};
  el('setting-server-name').value = s.serverName || 'South Metro Fire Rescue';
  el('setting-prefix').value = s.prefix || '.';
  el('setting-invite-url').value = s.inviteUrl || '';
  const color = s.brandColor || '#00a1d8';
  el('setting-brand-color').value = color;
  el('setting-brand-color-picker').value = color;

  const chOptions = buildChannelOptions('Not set');
  const chWithForumsOptions = buildMediaArchiveChannelOptions('Not set');
  document.querySelectorAll('[data-channel-key]').forEach((select) => {
    const key = select.dataset.channelKey;
    const opts = key === 'suggestions' ? chWithForumsOptions : chOptions;
    attachSearchSelectToNative(select, opts, s.channels?.[key] || '');
  });

  const roleOptions = buildRoleOptions('Not set');
  document.querySelectorAll('[data-role-key]').forEach((select) => {
    const key = select.dataset.roleKey;
    attachSearchSelectToNative(select, roleOptions, s.roles?.[key] || '');
  });

  const dot = s.dotCommands || {};
  el('dot-enabled').checked = dot.enabled !== false;
  state.topicTemplate =
    dot.topicTemplate || '{rank} has initiated a topic change. Please move on to a new conversation.';
  state.topicWithSubjectTemplate =
    dot.topicWithSubjectTemplate || '{rank} has initiated a topic change. New topic: {args}';
  state.dotTemplates = {
    appealTemplate: dot.appealTemplate || '',
    fastpassTemplate: dot.fastpassTemplate || '',
    fastpassAppTemplate: dot.fastpassAppTemplate || '',
    transferTemplate: dot.transferTemplate || '',
    transferAppTemplate: dot.transferAppTemplate || '',
  };
  state.builtinDotPerms = { ...(dot.builtinPermissions || {}) };
  state.customDotCommands = Array.isArray(dot.custom) ? dot.custom.map((c) => ({ ...c })) : [];
  renderDotCommands();

  const logCfg = s.logging || {};
  const lm = logCfg.modules || {};
  el('log-enabled').checked = logCfg.enabled !== false;
  attachSearchSelectToNative(el('log-channel'), chOptions, logCfg.channelId || s.channels?.logs || '');
  el('log-mod-moderation').checked = lm.moderation?.enabled !== false;
  el('log-mod-punishments').checked = lm.moderation?.logPunishments !== false;
  el('log-mod-channels').checked = lm.moderation?.logChannelActions !== false;
  el('log-mod-automod').checked = lm.automod?.enabled !== false;
  el('log-mod-staff').checked = lm.staff?.enabled !== false;
  el('log-staff-infractions').checked = lm.staff?.logInfractions !== false;
  el('log-staff-investigations').checked = lm.staff?.logInvestigations !== false;
  el('log-staff-loas').checked = lm.staff?.logLoas !== false;
  el('log-staff-roster').checked = lm.staff?.logRosterChanges !== false;
  el('log-staff-media').checked = lm.staff?.logMedia !== false;
  el('log-mod-dotcommands').checked = lm.dotCommands?.enabled !== false;
  el('log-mod-messages').checked = lm.messages?.enabled !== false;
  el('log-msg-edits').checked = lm.messages?.logEdits !== false;
  el('log-msg-deletes').checked = lm.messages?.logDeletes !== false;
  el('log-msg-audit').checked = lm.messages?.useAuditLog !== false;
  el('log-mod-members').checked = lm.members?.enabled !== false;
  el('log-mem-joins').checked = lm.members?.logJoins !== false;
  el('log-mem-leaves').checked = lm.members?.logLeaves !== false;
  el('log-mem-roles').checked = lm.members?.logRoleChanges !== false;
  el('log-mem-nicks').checked = lm.members?.logNickChanges !== false;
  el('log-mem-audit').checked = lm.members?.useAuditLog !== false;
  el('log-mod-voice').checked = lm.voice?.enabled !== false;
  el('log-voice-joinleave').checked = lm.voice?.logJoinLeave !== false;
  el('log-voice-moves').checked = lm.voice?.logMoves !== false;
  el('log-voice-audit').checked = lm.voice?.useAuditLog !== false;
  el('log-mod-tickets').checked = lm.tickets?.enabled !== false;
  el('log-tkt-tickets').checked = lm.tickets?.logTickets !== false;
  el('log-tkt-rolereq').checked = lm.tickets?.logRoleRequests !== false;
  el('log-tkt-audit').checked = lm.tickets?.useAuditLog !== false;
  el('log-mod-server').checked = lm.server?.enabled !== false;
  el('log-srv-threads').checked = lm.server?.logThreads !== false;
  el('log-srv-channels').checked = lm.server?.logChannels !== false;
  el('log-srv-roles').checked = lm.server?.logRoles !== false;
  el('log-srv-bans').checked = lm.server?.logManualBans !== false;
  el('log-srv-audit').checked = lm.server?.useAuditLog !== false;
  const dmCfg = s.dmNotifications || {};
  el('dm-enabled').checked = dmCfg.enabled !== false;
  el('dm-moderation').checked = dmCfg.moderation !== false;
  el('dm-automod').checked = dmCfg.automod !== false;
  el('dm-infractions').checked = dmCfg.infractions !== false;
  el('dm-infraction-approvals').checked = dmCfg.infractionApprovals !== false;
  el('dm-suspensions').checked = dmCfg.suspensions !== false;
  el('dm-loas').checked = dmCfg.loas !== false;
  el('dm-tickets').checked = dmCfg.tickets !== false;
  el('dm-role-requests').checked = dmCfg.roleRequests !== false;
  el('dm-media').checked = dmCfg.media !== false;
  syncLogModuleSubStates();

  const am = s.automod || {};
  el('am-enabled').checked = Boolean(am.enabled);
  el('am-action').value = am.action || 'delete_warn';
  el('am-timeout-mins').value = am.timeoutMinutes ?? 5;
  attachSearchSelectToNative(el('am-bypass-role'), buildRoleOptions('None (Bot Admins only)', ' & Above'), am.bypassRoleId || '');
  attachSearchSelectToNative(
    el('am-invite-reviewer-role'),
    buildRoleOptions('Default (Staff Role & Above)', ' & Above'),
    am.inviteReviewerRoleId || ''
  );
  el('am-spam').checked = Boolean(am.antiSpam);
  el('am-duplicate').checked = Boolean(am.antiDuplicate);
  el('am-raid').checked = Boolean(am.antiRaid);
  el('am-mention').checked = Boolean(am.antiMassMention);
  el('am-invite').checked = Boolean(am.antiInvite);
  el('am-invite-tickets').checked = am.allowInvitesInTickets !== false;
  el('am-spam-limit').value = am.spamLimit ?? 6;
  el('am-spam-window').value = am.spamWindowSec ?? 5;
  el('am-raid-threshold').value = am.raidThreshold ?? 8;
  el('am-raid-window').value = am.raidWindowSec ?? 15;
  el('am-max-mentions').value = am.maxMentions ?? 5;
  el('am-discord-enabled').checked = am.discordAutomodEnabled !== false;
  state.discordAutomodRules = Array.isArray(am.discordRules)
    ? am.discordRules.map((r) => ({ ...r, matchKeywords: Array.isArray(r.matchKeywords) ? [...r.matchKeywords] : [] }))
    : [];
  const esc = am.warnEscalation || {};
  el('am-esc-enabled').checked = esc.enabled !== false;
  el('am-esc-window').value = esc.windowDays ?? 30;
  el('am-esc-notice').value = esc.noticeAt ?? 2;
  el('am-esc-final').value = esc.finalWarningAt ?? 4;
  el('am-esc-ban').value = esc.banAt ?? 5;
  renderDiscordAutomodRules();

  const tk = s.tickets || {};
  el('tk-enabled').checked = Boolean(tk.enabled);
  const catOptions = buildCategoryOptions('Not set');
  attachSearchSelectToNative(el('tk-category'), catOptions, tk.categoryId || '');
  attachSearchSelectToNative(el('tk-transcript-channel'), chOptions, tk.transcriptChannelId || '');
  attachSearchSelectToNative(el('tk-media-channel'), buildMediaArchiveChannelOptions('Not set'), tk.mediaChannelId || '');
  attachSearchSelectToNative(el('tk-transcript-viewer-role'), buildRoleOptions('Admin Panel Admins only', ' & Above'), tk.transcriptViewerRoleId || '');
  el('tk-categories').value = (tk.categories || ['General Support']).join('\n');
  state.ticketCategoryRoles = { ...(tk.categoryRoles || {}) };
  renderTicketCategoryRoles();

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
  renderExtraVerifiedRoles(vf.extraVerifiedRoleIds || []);

  const st = s.staff || {};
  el('st-inactivity-days').value = st.inactivityDays ?? 7;
  attachSearchSelectToNative(el('st-loa-role'), roleOptions, st.loaRoleId || '');
  attachSearchSelectToNative(el('st-loa-approver-role'), buildRoleOptions('Bot Admins only', ' & Above'), st.loaApproverMinRoleId || '');
  attachSearchSelectToNative(el('st-loa-approvals-channel'), chOptions, st.loaApprovalsChannelId || '');
  attachSearchSelectToNative(el('st-retired-role'), roleOptions, st.retiredRoleId || '');
  attachSearchSelectToNative(el('st-ac-channel'), chOptions, st.activityCheckChannelId || '');
  attachSearchSelectToNative(
    el('st-ac-approver-role'),
    buildRoleOptions('Default (Infraction Managers)', ' & Above'),
    st.activityCheckApproverMinRoleId || ''
  );

  const md = s.media || {};
  el('md-enabled').checked = md.enabled !== false;
  attachSearchSelectToNative(el('md-team-role'), roleOptions, md.mediaTeamRoleId || '');
  attachSearchSelectToNative(el('md-mgmt-role'), buildRoleOptions('Not set', ' & Above'), md.managementMinRoleId || '');
  attachSearchSelectToNative(el('md-approver-role'), buildRoleOptions('Not set', ' & Above'), md.approverMinRoleId || '');
  attachSearchSelectToNative(el('md-approvals-ch'), chOptions, md.approvalsChannelId || '');
  attachSearchSelectToNative(el('md-showcase-ch'), chOptions, md.showcaseChannelId || '');

  const inf = s.infractions || {};
  el('inf-enabled').checked = inf.enabled !== false;
  attachSearchSelectToNative(el('inf-channel'), chOptions, inf.channelId || '');
  attachSearchSelectToNative(el('inf-approvals-channel'), chOptions, inf.approvalsChannelId || '');
  attachSearchSelectToNative(el('inf-approver-role'), buildRoleOptions('Manage Server / Bot Admins', ' & Above'), inf.approverMinRoleId || '');
  attachSearchSelectToNative(el('inf-proof-exempt-role'), buildRoleOptions('None (proof optional for all)', ' & Above'), inf.proofExemptMinRoleId || '');
  attachSearchSelectToNative(el('inf-ui-category'), catOptions, inf.uiCategoryId || '');
  attachSearchSelectToNative(el('inf-investigator-role'), buildRoleOptions('Not set', ' & Above'), inf.investigatorRoleId || '');
  attachSearchSelectToNative(el('inf-remove-above-role'), buildRoleOptions('Staff Roles (default)', ' & Above'), inf.removeAboveRoleId || '');
  attachSearchSelectToNative(el('inf-ui-role'), roleOptions, inf.uiRoleId || '');
  attachSearchSelectToNative(el('inf-suspension-role'), roleOptions, inf.suspensionRoleId || '');
  attachSearchSelectToNative(el('inf-termination-role'), roleOptions, inf.terminationRoleId || '');
  attachSearchSelectToNative(el('inf-blacklist-role'), roleOptions, inf.blacklistRoleId || '');
  el('inf-max-warns').value = inf.maxWarnings ?? 3;
  el('inf-max-strikes').value = inf.maxStrikes ?? 3;
  el('inf-ui-title').value = inf.uiTitle || 'Under Investigation';
  el('inf-ui-message').value =
    inf.uiMessage ||
    'You have been placed under investigation. Your staff roles have been temporarily removed while leadership reviews this case. Please wait here for an investigator.';

  el('bk-auto-daily').checked = Boolean(s.backups?.autoDaily ?? true);

  state.panels = {
    verification: {
      title: 'Verification',
      description: 'Click the button below to review the rules and verify your account.',
      buttonLabel: 'Verify Account',
      color: '',
      imageUrl: '',
      footerText: '',
      ...(s.panels?.verification || {}),
    },
    tickets: {
      title: 'Support Tickets',
      description: 'Select a category below to open a private support ticket with staff.',
      buttonLabel: 'Choose a ticket category',
      color: '',
      imageUrl: '',
      footerText: '',
      ...(s.panels?.tickets || {}),
    },
    ...(s.panels || {}),
  };
  renderPanelTemplateEditor();
}

function renderPanelTemplateEditor() {
  const select = el('panel-tpl-select');
  const keys = Object.keys(state.panels);
  if (!keys.includes(state.activePanelKey)) state.activePanelKey = keys[0] || 'verification';

  const labels = { verification: 'Verification Panel', tickets: 'Ticket Panel' };
  select.innerHTML = keys
    .map((k) => `<option value="${escapeHtml(k)}" ${k === state.activePanelKey ? 'selected' : ''}>${escapeHtml(labels[k] || k)}</option>`)
    .join('');

  const p = state.panels[state.activePanelKey] || {};
  el('pt-title').value = p.title || '';
  el('pt-btn-label').value = p.buttonLabel || '';
  el('pt-color').value = p.color || '';
  el('pt-image').value = p.imageUrl || '';
  el('pt-footer').value = p.footerText || '';
  el('pt-desc').value = p.description || '';
}

function renderTicketCategoryRoles() {
  const grid = el('tk-category-roles-grid');
  const categories = el('tk-categories')
    .value.split(/\n+/)
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 15);

  // Drop roles for removed categories so deleted lines clean up immediately.
  const catSet = new Set(categories);
  for (const key of Object.keys(state.ticketCategoryRoles)) {
    if (!catSet.has(key)) delete state.ticketCategoryRoles[key];
  }

  if (!categories.length) {
    grid.innerHTML = '<p class="subtitle">Add at least one ticket category above.</p>';
    return;
  }

  grid.innerHTML = '';
  const opts = buildRoleOptions('Default Staff Role', ' & Above');
  for (const cat of categories) {
    const group = document.createElement('div');
    group.className = 'field-group';
    const lbl = document.createElement('label');
    lbl.textContent = cat;
    const combo = createSearchSelect({
      options: opts,
      value: state.ticketCategoryRoles[cat] || '',
      onChange(val) {
        if (val) state.ticketCategoryRoles[cat] = val;
        else delete state.ticketCategoryRoles[cat];
      },
    });
    group.appendChild(lbl);
    group.appendChild(combo.element);
    grid.appendChild(group);
  }
}

function closeRolePreviewMenu() {
  const menu = el('role-preview-menu');
  const trigger = el('role-preview-trigger');
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function renderRolePreviewList(queryText = '') {
  const listEl = el('role-preview-list');
  if (!listEl) return;
  const activeId = getPreviewRoleId();
  const q = String(queryText || '').trim().toLowerCase();
  const roles = Array.isArray(state.guild?.roles) ? state.guild.roles : [];
  const items = [
    { id: '', name: 'Yourself (Full Access)', color: '' },
    ...roles.map((r) => ({ id: r.id, name: `@${r.name}`, color: r.color || '' })),
  ].filter((item) => !q || item.name.toLowerCase().includes(q) || item.id.includes(q));

  listEl.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.padding = '8px';
    empty.textContent = 'No matching roles';
    listEl.appendChild(empty);
    return;
  }

  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ss-option${item.id === activeId ? ' selected' : ''}`;
    const dot =
      item.color && item.color !== '#000000'
        ? `<span class="role-swatch" style="background:${escapeHtml(item.color)}"></span>`
        : '';
    btn.innerHTML = `<span class="ss-option-main">${dot}<span>${escapeHtml(item.name)}</span></span>`;
    btn.addEventListener('click', () => {
      closeRolePreviewMenu();
      setPreviewRoleId(item.id);
      loadAllData();
    });
    listEl.appendChild(btn);
  }
}

function renderRolePreviewControls(me, guild) {
  const wrap = el('role-preview-control');
  const label = el('role-preview-trigger-label');
  const banner = el('role-preview-banner');
  const bannerText = el('role-preview-banner-text');

  if (!me.canImpersonate) {
    wrap.hidden = true;
    banner.hidden = true;
    closeRolePreviewMenu();
    setPreviewRoleId('');
    return;
  }

  wrap.hidden = false;
  const activeId = me.previewRole?.id || '';
  if (!activeId && getPreviewRoleId()) {
    setPreviewRoleId('');
  }

  if (label) {
    label.textContent = me.previewRole ? `@${me.previewRole.name}` : 'View as';
  }
  renderRolePreviewList(el('role-preview-search')?.value || '');

  if (me.previewRole) {
    banner.hidden = false;
    banner.classList.toggle('is-denied', !me.previewRole.allowed);
    bannerText.textContent = me.previewRole.allowed
      ? `Previewing as @${me.previewRole.name} (${me.previewRole.reason}). Permissions and saves behave as this role.`
      : `Previewing as @${me.previewRole.name}: Admin Panel access would be denied.`;
  } else {
    banner.hidden = true;
  }
}

async function loadAllData() {
  try {
    const [me, guild] = await Promise.all([
      apiFetch('/api/admin/me'),
      apiFetch('/api/admin/guild'),
    ]);

    state.guild = guild;
    state.sectionPermissions = me.sectionPermissions || {};

    el('access-reason-badge').textContent = me.previewRole
      ? `Role Preview: @${me.previewRole.name}`
      : me.accessReason || 'Authorized';
    el('admin-user-chip').innerHTML = `
      <img src="${escapeHtml(me.user.avatarUrl)}" alt="" width="24" height="24">
      <span>${escapeHtml(me.user.globalName || me.user.username)}</span>
    `;

    renderRolePreviewControls(me, guild);

    const navEl = el('portal-nav-tabs');
    const ctxEl = el('portal-context-bar');
    const deniedCard = el('preview-denied-card');

    if (me.previewRole && !me.previewRole.allowed) {
      navEl.hidden = true;
      ctxEl.hidden = true;
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.hidden = true;
      });
      el('preview-denied-title').textContent = `Access Denied as @${me.previewRole.name}`;
      el('preview-denied-reason').textContent =
        me.previewRole.reason || 'This role does not have access to the Admin Panel.';
      deniedCard.hidden = false;
      return;
    }

    navEl.hidden = false;
    ctxEl.hidden = false;
    deniedCard.hidden = true;

    const [cfg, cmdData] = await Promise.all([
      apiFetch('/api/admin/config'),
      apiFetch('/api/admin/commands'),
    ]);

    state.settings = cfg.settings || {};
    state.builtinDotCommands = Array.isArray(cfg.builtinDotCommands) ? cfg.builtinDotCommands : [];
    state.commands = cmdData.commands || [];
    state.permissions = cmdData.permissions || {};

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
    initEmbedStudioPickers();
    if (state.sectionPermissions.embeds?.view !== false) {
      await loadSavedEmbeds();
    }
    applySectionPermissions();
  } catch (err) {
    showBanner(`Failed to load portal data: ${err.message}`, 'error');
  }
}

function syncLogModuleSubStates(changedParentId = null) {
  document.querySelectorAll('[data-log-parent]').forEach((card) => {
    const parentId = card.dataset.logParent;
    const parentInput = el(parentId);
    const subList = card.querySelector('.log-sub-list');
    if (!parentInput || !subList) return;
    const active = parentInput.checked;
    subList.classList.toggle('is-dimmed', !active);
    subList.querySelectorAll('input[type="checkbox"]').forEach((sub) => {
      if (!active) {
        sub.checked = false;
      } else if (changedParentId === parentId) {
        sub.checked = true;
      }
      sub.disabled = !active;
    });
  });
}

const TAB_LOCK_SVG =
  '<svg class="tab-lock-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7.5" width="9" height="6.5" rx="1.5"/><path d="M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5"/></svg>';

function syncTranscriptsFrame(forceReload = false) {
  const frame = el('transcripts-frame');
  if (!frame) return;
  const params = new URLSearchParams(window.location.search);
  const ticketId = params.get('id') || params.get('ticket') || '';
  const previewKey = getPreviewRoleId() || 'self';
  const targetSrc = `/transcripts/?embed=1${ticketId ? `&id=${encodeURIComponent(ticketId)}` : ''}`;
  if (forceReload || frame.dataset.loadedKey !== `${targetSrc}|${previewKey}`) {
    frame.dataset.loadedKey = `${targetSrc}|${previewKey}`;
    frame.src = targetSrc;
  }
}

function applySectionPermissions() {
  const perms = state.sectionPermissions || {};
  const allTabs = ['commands', 'dotcommands', 'infractions', 'embeds', 'general', 'logging', 'dms', 'automod', 'tickets', 'transcripts', 'community', 'applications'];
  let firstVisible = null;
  let canEditAnySetting = false;

  for (const id of allTabs) {
    const permKey = id === 'logging' || id === 'dms' ? 'general' : id;
    const rule = perms[permKey] || { view: true, edit: true };
    const btn = document.querySelector(`.tab-btn[data-tab="${id}"]`);
    const panel = el(`tab-${id}`);
    if (!btn || !panel) continue;

    btn.hidden = !rule.view;
    if (rule.view && !firstVisible) firstVisible = id;
    if (id !== 'commands' && id !== 'transcripts' && rule.edit) canEditAnySetting = true;

    const readOnly = rule.view && !rule.edit;
    const existingLock = btn.querySelector('.tab-lock-icon');
    if (readOnly && !existingLock) {
      btn.insertAdjacentHTML('beforeend', TAB_LOCK_SVG);
      btn.title = 'View only (cannot edit)';
    } else if (!readOnly && existingLock) {
      existingLock.remove();
      btn.title = '';
    }

    if (id === 'transcripts') continue;

    panel
      .querySelectorAll(
        'input, textarea, select, button.ss-trigger, #add-dot-cmd-btn, #embed-save-draft-btn, #embed-post-btn, #embed-repost-one-btn, #embed-repost-all-btn, #embed-add-field-btn'
      )
      .forEach((ctrl) => {
        if (
          ctrl.id === 'cmd-cat-filter' ||
          ctrl.id === 'cmd-perm-search' ||
          ctrl.id === 'am-log-rule' ||
          ctrl.id === 'am-log-search' ||
          ctrl.type === 'search'
        ) {
          return;
        }
        ctrl.disabled = readOnly;
      });

    if (id === 'commands') {
      const savePermsBtn = el('save-perms-btn');
      if (savePermsBtn) {
        savePermsBtn.disabled = readOnly;
        savePermsBtn.textContent = readOnly ? 'View Only' : 'Save Permissions';
      }
    }
  }

  const saveSettingsBtn = el('save-settings-btn');
  if (saveSettingsBtn) {
    saveSettingsBtn.disabled = !canEditAnySetting;
    saveSettingsBtn.textContent = canEditAnySetting ? 'Save Settings' : 'View Only';
  }

  const ctxEl = el('portal-context-bar');
  if (firstVisible) {
    el('preview-denied-card').hidden = true;
    const requestedTab = new URLSearchParams(window.location.search).get('tab');
    const requestedBtn = requestedTab ? document.querySelector(`.tab-btn[data-tab="${requestedTab}"]`) : null;
    const currentActive = document.querySelector('.tab-btn.active');
    if (requestedBtn && !requestedBtn.hidden && !state._consumedInitialTab) {
      state._consumedInitialTab = true;
      switchTab(requestedTab);
    } else if (!currentActive || currentActive.hidden) {
      switchTab(firstVisible);
    } else if (currentActive.dataset.tab === 'transcripts') {
      syncTranscriptsFrame(true);
      if (ctxEl) ctxEl.hidden = true;
    }
  } else {
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.hidden = true;
    });
    if (ctxEl) ctxEl.hidden = true;
    el('preview-denied-title').textContent = 'No Visible Sections';
    el('preview-denied-reason').textContent =
      'This role can sign in to the Admin Panel, but all panel sections are restricted from viewing.';
    el('preview-denied-card').hidden = false;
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
      logging: {
        enabled: el('log-enabled').checked,
        channelId: el('log-channel').value,
        modules: {
          moderation: {
            enabled: el('log-mod-moderation').checked,
            logPunishments: el('log-mod-punishments').checked,
            logChannelActions: el('log-mod-channels').checked,
          },
          automod: { enabled: el('log-mod-automod').checked },
          staff: {
            enabled: el('log-mod-staff').checked,
            logInfractions: el('log-staff-infractions').checked,
            logInvestigations: el('log-staff-investigations').checked,
            logLoas: el('log-staff-loas').checked,
            logRosterChanges: el('log-staff-roster').checked,
            logMedia: el('log-staff-media').checked,
          },
          dotCommands: { enabled: el('log-mod-dotcommands').checked },
          messages: {
            enabled: el('log-mod-messages').checked,
            logEdits: el('log-msg-edits').checked,
            logDeletes: el('log-msg-deletes').checked,
            useAuditLog: el('log-msg-audit').checked,
          },
          members: {
            enabled: el('log-mod-members').checked,
            logJoins: el('log-mem-joins').checked,
            logLeaves: el('log-mem-leaves').checked,
            logRoleChanges: el('log-mem-roles').checked,
            logNickChanges: el('log-mem-nicks').checked,
            useAuditLog: el('log-mem-audit').checked,
          },
          voice: {
            enabled: el('log-mod-voice').checked,
            logJoinLeave: el('log-voice-joinleave').checked,
            logMoves: el('log-voice-moves').checked,
            useAuditLog: el('log-voice-audit').checked,
          },
          tickets: {
            enabled: el('log-mod-tickets').checked,
            logTickets: el('log-tkt-tickets').checked,
            logRoleRequests: el('log-tkt-rolereq').checked,
            useAuditLog: el('log-tkt-audit').checked,
          },
          server: {
            enabled: el('log-mod-server').checked,
            logThreads: el('log-srv-threads').checked,
            logChannels: el('log-srv-channels').checked,
            logRoles: el('log-srv-roles').checked,
            logManualBans: el('log-srv-bans').checked,
            useAuditLog: el('log-srv-audit').checked,
          },
        },
      },
      dmNotifications: {
        enabled: el('dm-enabled').checked,
        moderation: el('dm-moderation').checked,
        automod: el('dm-automod').checked,
        infractions: el('dm-infractions').checked,
        infractionApprovals: el('dm-infraction-approvals').checked,
        suspensions: el('dm-suspensions').checked,
        loas: el('dm-loas').checked,
        tickets: el('dm-tickets').checked,
        roleRequests: el('dm-role-requests').checked,
        media: el('dm-media').checked,
      },
      dotCommands: {
        enabled: el('dot-enabled').checked,
        topicTemplate: state.topicTemplate.trim(),
        topicWithSubjectTemplate: state.topicWithSubjectTemplate.trim(),
        appealTemplate: (state.dotTemplates.appealTemplate || '').trim(),
        fastpassTemplate: (state.dotTemplates.fastpassTemplate || '').trim(),
        fastpassAppTemplate: (state.dotTemplates.fastpassAppTemplate || '').trim(),
        transferTemplate: (state.dotTemplates.transferTemplate || '').trim(),
        transferAppTemplate: (state.dotTemplates.transferAppTemplate || '').trim(),
        builtinPermissions: state.builtinDotPerms,
        custom: state.customDotCommands,
      },
      automod: {
        enabled: el('am-enabled').checked,
        action: el('am-action').value,
        timeoutMinutes: Number(el('am-timeout-mins').value) || 5,
        bypassRoleId: el('am-bypass-role').value,
        antiSpam: el('am-spam').checked,
        antiDuplicate: el('am-duplicate').checked,
        spamLimit: Number(el('am-spam-limit').value) || 6,
        spamWindowSec: Number(el('am-spam-window').value) || 5,
        antiRaid: el('am-raid').checked,
        raidThreshold: Number(el('am-raid-threshold').value) || 8,
        raidWindowSec: Number(el('am-raid-window').value) || 15,
        antiMassMention: el('am-mention').checked,
        maxMentions: Number(el('am-max-mentions').value) || 5,
        antiInvite: el('am-invite').checked,
        allowInvitesInTickets: el('am-invite-tickets').checked,
        inviteReviewerRoleId: el('am-invite-reviewer-role').value,
        discordAutomodEnabled: el('am-discord-enabled').checked,
        discordRules: state.discordAutomodRules,
        warnEscalation: {
          enabled: el('am-esc-enabled').checked,
          windowDays: Number(el('am-esc-window').value) || 30,
          noticeAt: Number(el('am-esc-notice').value) || 2,
          finalWarningAt: Number(el('am-esc-final').value) || 4,
          banAt: Number(el('am-esc-ban').value) || 5,
        },
      },
      tickets: {
        enabled: el('tk-enabled').checked,
        categoryId: el('tk-category').value,
        transcriptChannelId: el('tk-transcript-channel').value,
        mediaChannelId: el('tk-media-channel').value,
        transcriptViewerRoleId: el('tk-transcript-viewer-role').value,
        categories: el('tk-categories').value,
        categoryRoles: state.ticketCategoryRoles,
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
        extraVerifiedRoleIds: Array.from(document.querySelectorAll('#vf-extra-roles input[type="checkbox"]:checked')).map((c) => c.value),
      },
      staff: {
        inactivityDays: Number(el('st-inactivity-days').value) || 7,
        loaRoleId: el('st-loa-role').value,
        loaApproverMinRoleId: el('st-loa-approver-role').value,
        loaApprovalsChannelId: el('st-loa-approvals-channel').value,
        activityCheckChannelId: el('st-ac-channel').value,
        activityCheckApproverMinRoleId: el('st-ac-approver-role').value,
        retiredRoleId: el('st-retired-role').value,
        hierarchyRoleIds: [],
      },
      media: {
        enabled: el('md-enabled').checked,
        mediaTeamRoleId: el('md-team-role').value,
        managementMinRoleId: el('md-mgmt-role').value,
        approverMinRoleId: el('md-approver-role').value,
        approvalsChannelId: el('md-approvals-ch').value,
        showcaseChannelId: el('md-showcase-ch').value,
      },
      infractions: {
        enabled: el('inf-enabled').checked,
        channelId: el('inf-channel').value,
        approvalsChannelId: el('inf-approvals-channel').value,
        approverMinRoleId: el('inf-approver-role').value,
        proofExemptMinRoleId: el('inf-proof-exempt-role').value,
        uiCategoryId: el('inf-ui-category').value,
        investigatorRoleId: el('inf-investigator-role').value,
        removeAboveRoleId: el('inf-remove-above-role').value,
        uiRoleId: el('inf-ui-role').value,
        suspensionRoleId: el('inf-suspension-role').value,
        terminationRoleId: el('inf-termination-role').value,
        blacklistRoleId: el('inf-blacklist-role').value,
        maxWarnings: Number(el('inf-max-warns').value) || 3,
        maxStrikes: Number(el('inf-max-strikes').value) || 3,
        uiTitle: el('inf-ui-title').value.trim(),
        uiMessage: el('inf-ui-message').value.trim(),
      },
      backups: {
        autoDaily: el('bk-auto-daily').checked,
      },
      panels: state.panels,
    };

    await apiFetch('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ settings: payload }),
    });
    showBanner('Settings saved to PostgreSQL and applied live.', 'ok');
    if (el('tab-community') && !el('tab-community').hidden) {
      loadStaffActivity();
    }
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

const AUTOMOD_MODE_OPTIONS = [
  ['log_only', 'Log Only (No Follow-Up Punishment)'],
  ['dm_only', 'Send DM Notice Only'],
  ['warn', 'Add Warning + DM (triggers 30d Warn Escalation)'],
  ['timeout', 'Timeout Member + DM'],
  ['kick', 'Kick Member + DM'],
  ['ban', 'Ban Member + DM'],
  ['escalate_medium', '7-Day Escalation (1:DM -> 2:Warn -> 3:1d -> 4:3d -> 5:Ban)'],
];

function renderDiscordAutomodRules() {
  const container = el('am-discord-rules-list');
  if (!container) return;
  const rules = state.discordAutomodRules || [];
  if (!rules.length) {
    container.innerHTML = '<p class="empty-state">No Discord AutoMod rules configured.</p>';
    return;
  }

  const live = state.liveDiscordAutomodRules || [];
  const readOnly = state.sectionPermissions.automod?.view && !state.sectionPermissions.automod?.edit;

  container.innerHTML = '';
  rules.forEach((rule) => {
    const card = document.createElement('div');
    card.className = 'dot-builtin-row';

    const liveOpts = [
      '<option value="">Auto-match by rule name</option>',
      ...live.map(
        (lr) =>
          `<option value="${escapeHtml(lr.id)}" ${lr.id === rule.discordRuleId ? 'selected' : ''}>${escapeHtml(lr.name)}${lr.enabled ? '' : ' (disabled)'}</option>`
      ),
    ].join('');

    const modeOpts = AUTOMOD_MODE_OPTIONS.map(
      ([val, label]) => `<option value="${val}" ${val === rule.mode ? 'selected' : ''}>${escapeHtml(label)}</option>`
    ).join('');

    card.innerHTML = `
      <div class="dot-builtin-top" style="grid-template-columns:1fr 220px 260px">
        <div>
          <label class="checkbox-row" style="margin:0">
            <input type="checkbox" class="am-rule-enabled" ${rule.enabled !== false ? 'checked' : ''} ${readOnly ? 'disabled' : ''}>
            <span class="dot-cmd-name">${escapeHtml(rule.label)}</span>
          </label>
          <p class="dot-desc">Auto-matches rule names containing: <code>${escapeHtml((rule.matchKeywords || []).join(', ') || rule.key)}</code></p>
        </div>
        <select class="input-control am-rule-discord-id" aria-label="Linked Discord AutoMod Rule" ${readOnly ? 'disabled' : ''}>${liveOpts}</select>
        <select class="input-control am-rule-mode" aria-label="Follow-up punishment" ${readOnly ? 'disabled' : ''}>${modeOpts}</select>
      </div>
      <div class="field-group" style="margin:0">
        <label style="font-size:12px">DM Message sent to member (when action includes a DM)</label>
        <textarea class="input-control am-rule-dm" rows="2" ${readOnly ? 'disabled' : ''}>${escapeHtml(rule.dmMessage || '')}</textarea>
      </div>
      <div class="form-grid" style="margin-top:10px;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px">
        <div class="field-group" style="margin:0">
          <label style="font-size:12px">Blocked Words (newline or comma, max 1000)</label>
          <textarea class="input-control am-rule-blocked" rows="3" placeholder="word1, *word2*" ${readOnly ? 'disabled' : ''}>${escapeHtml((rule.blockedWords || []).join('\n'))}</textarea>
        </div>
        <div class="field-group" style="margin:0">
          <label style="font-size:12px">Regex Patterns (1 per line, max 10)</label>
          <textarea class="input-control am-rule-regex" rows="3" placeholder="(?i)pattern" ${readOnly ? 'disabled' : ''}>${escapeHtml((rule.regexPatterns || []).join('\n'))}</textarea>
        </div>
        <div class="field-group" style="margin:0">
          <label style="font-size:12px">Allowed Words (newline or comma, max 100)</label>
          <textarea class="input-control am-rule-allowed" rows="3" placeholder="safe_word1, safe_word2" ${readOnly ? 'disabled' : ''}>${escapeHtml((rule.allowedWords || []).join('\n'))}</textarea>
        </div>
      </div>
    `;

    card.querySelector('.am-rule-enabled').addEventListener('change', (e) => {
      rule.enabled = e.target.checked;
    });
    card.querySelector('.am-rule-discord-id').addEventListener('change', (e) => {
      rule.discordRuleId = e.target.value;
    });
    card.querySelector('.am-rule-mode').addEventListener('change', (e) => {
      rule.mode = e.target.value;
    });
    card.querySelector('.am-rule-dm').addEventListener('input', (e) => {
      rule.dmMessage = e.target.value;
    });
    card.querySelector('.am-rule-blocked').addEventListener('input', (e) => {
      rule.blockedWords = e.target.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    });
    card.querySelector('.am-rule-regex').addEventListener('input', (e) => {
      rule.regexPatterns = e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    });
    card.querySelector('.am-rule-allowed').addEventListener('input', (e) => {
      rule.allowedWords = e.target.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    });

    container.appendChild(card);
  });
}

async function loadLiveDiscordAutomodRules() {
  if (state.sectionPermissions.automod?.view === false) return;
  try {
    const data = await apiFetch('/api/admin/discord-automod-rules');
    state.liveDiscordAutomodRules = Array.isArray(data.rules) ? data.rules : [];
    renderDiscordAutomodRules();
  } catch {
    // Non-fatal if bot is offline or missing ManageGuild.
  }
}

async function syncDiscordAutomodRulesToServer() {
  const btn = el('am-discord-push-btn');
  if (btn) btn.disabled = true;
  try {
    await saveSettings();
    const res = await apiFetch('/api/admin/discord-automod-sync', { method: 'POST' });
    const results = Array.isArray(res.results) ? res.results : [];
    const created = results.filter((r) => r.status === 'created').length;
    const updated = results.filter((r) => r.status === 'updated').length;
    const skipped = results.filter((r) => r.status === 'skipped').length;
    const errors = results.filter((r) => r.status === 'error');
    const summary = `Synced AutoMod: ${created} created, ${updated} updated, ${skipped} skipped${errors.length ? `, ${errors.length} error(s): ${errors.map((e) => `${e.label} (${e.detail})`).join('; ')}` : ''}.`;
    showToast(summary, errors.length ? 'error' : 'success');
    await loadLiveDiscordAutomodRules();
  } catch (err) {
    showToast(`AutoMod sync failed: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadAutomodLogs() {
  const tbody = el('am-logs-body');
  if (!tbody) return;
  if (state.sectionPermissions.automod?.view === false) return;

  const ruleType = el('am-log-rule')?.value || 'all';
  const search = el('am-log-search')?.value?.trim() || '';
  tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Loading flagged messages...</td></tr>';

  try {
    const params = new URLSearchParams({ ruleType, search, limit: '100' });
    const data = await apiFetch(`/api/admin/automod-logs?${params.toString()}`);
    const rows = Array.isArray(data.logs) ? data.logs : [];
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No flagged messages found.</td></tr>';
      return;
    }

    tbody.innerHTML = rows
      .map((r) => {
        const ch = r.channel_name ? `#${r.channel_name}` : r.channel_id ? `#${r.channel_id}` : '-';
        const why = r.matched_detail
          ? `<strong>${escapeHtml(r.trigger_reason)}</strong><div class="subtitle">${escapeHtml(r.matched_detail)}</div>`
          : `<strong>${escapeHtml(r.trigger_reason)}</strong>`;
        const msg = r.message_content ? escapeHtml(r.message_content) : '<span class="subtitle">(no message text)</span>';
        return `
          <tr>
            <td class="mono">${r.created_at ? escapeHtml(new Date(r.created_at).toLocaleString()) : '-'}</td>
            <td><strong>${escapeHtml(r.user_tag)}</strong><div class="subtitle mono">${escapeHtml(r.user_id)}</div></td>
            <td class="mono">${escapeHtml(ch)}</td>
            <td>${why}</td>
            <td>${escapeHtml(r.action_taken)}</td>
            <td style="white-space:pre-wrap;word-break:break-word;max-width:360px">${msg}</td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  ['commands', 'dotcommands', 'infractions', 'embeds', 'general', 'logging', 'dms', 'automod', 'tickets', 'transcripts', 'community', 'applications'].forEach((id) => {
    const panel = el(`tab-${id}`);
    if (panel) panel.hidden = id !== name;
  });
  const ctxEl = el('portal-context-bar');
  if (ctxEl) ctxEl.hidden = name === 'transcripts';
  if (name === 'transcripts') {
    syncTranscriptsFrame(false);
  }
  if (name === 'automod') {
    loadLiveDiscordAutomodRules();
    loadAutomodLogs();
  }
  if (name === 'community') {
    loadStaffActivity();
  }
  if (name === 'applications') {
    loadApplications();
  }
}

function formatRelativeAgo(isoStr) {
  if (!isoStr) return 'Not tracked yet';
  const diffMs = Math.max(0, Date.now() - new Date(isoStr).getTime());
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h ago` : `${days}d ago`;
}

function formatTimeRemaining(ms) {
  if (ms === null || ms === undefined) return 'Starts on next check';
  if (ms <= 0) return 'Due on next check';
  const totalHours = Math.ceil(ms / 3600000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0 && hours > 0) return `${days}d ${hours}h left`;
  if (days > 0) return `${days}d left`;
  return `${Math.max(1, hours)}h left`;
}

function renderStaffActivityTable() {
  const tbody = el('st-activity-tbody');
  const summary = el('st-activity-summary');
  if (!tbody) return;

  const { inactivityDays, totalStaff, items } = state.staffActivity || { inactivityDays: 7, totalStaff: 0, items: [] };
  const q = (el('st-activity-search')?.value || '').trim().toLowerCase();
  const filtered = q
    ? items.filter(
        (m) =>
          (m.displayName || '').toLowerCase().includes(q) ||
          (m.username || '').toLowerCase().includes(q) ||
          (m.rankName || '').toLowerCase().includes(q) ||
          (m.userId || '').includes(q)
      )
    : items;

  if (summary) {
    const dueCount = items.filter((m) => m.status === 'due').length;
    const exemptCount = items.filter((m) => m.status === 'exempt').length;
    summary.textContent = `${totalStaff} Staff Team member${totalStaff === 1 ? '' : 's'} | Threshold: ${inactivityDays} day${inactivityDays === 1 ? '' : 's'} | Due: ${dueCount} | Exempt: ${exemptCount}`;
  }

  tbody.innerHTML = '';
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">${totalStaff ? 'No staff members match your filter.' : 'No members with the Staff Team role found.'}</td></tr>`;
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');

    let badgeClass = 'is-ok';
    let badgeText = formatTimeRemaining(item.msRemaining);
    if (item.status === 'exempt') {
      badgeClass = 'is-muted';
      badgeText = `Exempt (${item.exemptReason})`;
    } else if (item.status === 'not_tracked') {
      badgeClass = 'is-muted';
      badgeText = `${inactivityDays}d (not enrolled yet)`;
    } else if (item.status === 'due') {
      badgeClass = 'is-due';
      badgeText = 'Due on next check';
    } else if (item.status === 'warning') {
      badgeClass = 'is-warn';
    }

    const lastActiveTitle = item.lastActiveAt ? new Date(item.lastActiveAt).toLocaleString() : 'No tracked activity yet';
    const noticeTitle = item.noticeAt ? `Notice eligible at ${new Date(item.noticeAt).toLocaleString()}` : '';

    tr.innerHTML = `
      <td>
        <div class="staff-member-cell">
          <img class="staff-member-avatar" src="${escapeHtml(item.avatarUrl)}" alt="">
          <div>
            <div class="staff-member-name">${escapeHtml(item.displayName)}</div>
            <div class="staff-member-handle">@${escapeHtml(item.username)}</div>
          </div>
        </div>
      </td>
      <td>${escapeHtml(item.rankName)}</td>
      <td class="mono">${item.messagesCount} msgs &middot; ${item.commandsCount} cmds &middot; ${item.voiceMinutes}m VC</td>
      <td title="${escapeHtml(lastActiveTitle)}">${escapeHtml(formatRelativeAgo(item.lastActiveAt))}</td>
      <td title="${escapeHtml(noticeTitle)}"><span class="activity-badge ${badgeClass}">${escapeHtml(badgeText)}</span></td>
    `;
    tbody.appendChild(tr);
  }
}

async function loadStaffActivity() {
  const tbody = el('st-activity-tbody');
  const summary = el('st-activity-summary');
  if (!tbody) return;
  try {
    const data = await apiFetch('/api/admin/staff-activity');
    state.staffActivity = data || { inactivityDays: 7, totalStaff: 0, items: [] };
    renderStaffActivityTable();
  } catch (err) {
    if (summary) summary.textContent = err.message || 'Failed to load staff activity.';
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">${escapeHtml(err.message || 'Failed to load staff activity.')}</td></tr>`;
  }
}

// --- Visual Embed Studio ---

function formatDiscordMarkdown(raw) {
  const escaped = escapeHtml(raw || '');
  return escaped
    .split('\n')
    .map((line) => {
      if (line.startsWith('-# ')) {
        return `<span class="dc-subtext">${line.slice(3)}</span>`;
      }
      return line
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.+?)\*/g, '<em>$1</em>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
    })
    .join('\n');
}

function readEmbedFormData() {
  return {
    id: state.editingEmbedId,
    name: el('em-name').value.trim() || 'Untitled Embed',
    channelId: el('em-channel').value,
    content: el('em-content').value,
    embedData: {
      title: el('em-title').value,
      description: el('em-description').value,
      color: el('em-color').value.trim() || '#00a1d8',
      authorName: el('em-author-name').value,
      authorIcon: el('em-author-icon').value,
      thumbnailUrl: el('em-thumb').value,
      imageUrl: el('em-image').value,
      footerText: el('em-footer-text').value,
      footerIcon: el('em-footer-icon').value,
      timestamp: el('em-timestamp').checked,
      fields: state.embedFields.map((f) => ({ ...f })),
      attachments: el('em-attachments')
        .value.split(/\n+/)
        .map((u) => u.trim())
        .filter(Boolean),
    },
  };
}

function renderEmbedPreview() {
  const { content, embedData } = readEmbedFormData();
  const contentEl = el('dc-preview-content');
  if (content.trim()) {
    contentEl.innerHTML = formatDiscordMarkdown(content);
    contentEl.hidden = false;
  } else {
    contentEl.hidden = true;
  }

  const embedBox = el('dc-preview-embed');
  const color = /^#[0-9a-fA-F]{6}$/.test(embedData.color) ? embedData.color : '#00a1d8';
  embedBox.style.borderLeftColor = color;

  const authorHtml = embedData.authorName
    ? `<div class="dc-author">${embedData.authorIcon ? `<img src="${escapeHtml(embedData.authorIcon)}" alt="" width="18" height="18">` : ''}<span>${escapeHtml(embedData.authorName)}</span></div>`
    : '';
  const titleHtml = embedData.title ? `<div class="dc-title">${escapeHtml(embedData.title)}</div>` : '';
  const descHtml = embedData.description
    ? `<div class="dc-desc">${formatDiscordMarkdown(embedData.description)}</div>`
    : '';

  const validFields = (embedData.fields || []).filter((f) => f.name?.trim() || f.value?.trim());
  const fieldsHtml = validFields.length
    ? `<div class="dc-fields">${validFields
        .map(
          (f) =>
            `<div class="dc-field${f.inline ? ' inline' : ''}"><div class="dc-field-name">${escapeHtml(f.name || 'Field')}</div><div class="dc-field-val">${formatDiscordMarkdown(f.value || '')}</div></div>`
        )
        .join('')}</div>`
    : '';

  const thumbHtml = embedData.thumbnailUrl
    ? `<img class="dc-thumb" src="${escapeHtml(embedData.thumbnailUrl)}" alt="" width="72" height="72">`
    : '';
  const imageHtml = embedData.imageUrl
    ? `<img class="dc-image" src="${escapeHtml(embedData.imageUrl)}" alt="">`
    : '';

  const footerParts = [];
  if (embedData.footerText) footerParts.push(escapeHtml(embedData.footerText));
  if (embedData.timestamp) footerParts.push(new Date().toLocaleTimeString());
  const footerHtml = footerParts.length
    ? `<div class="dc-footer">${embedData.footerIcon ? `<img src="${escapeHtml(embedData.footerIcon)}" alt="" width="18" height="18">` : ''}<span>${footerParts.join(' | ')}</span></div>`
    : '';

  const hasAnyEmbed = Boolean(authorHtml || titleHtml || descHtml || fieldsHtml || imageHtml || thumbHtml || footerHtml);
  const atts = embedData.attachments || [];
  const attBox = el('dc-preview-attachments');

  if (atts.length) {
    attBox.hidden = false;
    attBox.innerHTML = atts
      .map((u) =>
        /\.(png|jpe?g|gif|webp)(\?|$)/i.test(u)
          ? `<img class="dc-image" src="${escapeHtml(u)}" alt="">`
          : `<div class="subtitle mono" style="margin-top:4px">File: ${escapeHtml(u)}</div>`
      )
      .join('');
  } else {
    attBox.hidden = true;
    attBox.innerHTML = '';
  }

  if (!hasAnyEmbed && atts.length) {
    embedBox.hidden = true;
    return;
  }
  embedBox.hidden = false;

  const emptyHint = !hasAnyEmbed
    ? '<div class="dc-desc" style="color:#949ba4">Start typing on the left to preview your Discord embed live.</div>'
    : '';

  embedBox.innerHTML = `
    <div class="dc-embed-grid">
      <div class="dc-embed-body">
        ${authorHtml}
        ${titleHtml}
        ${descHtml}
        ${emptyHint}
        ${fieldsHtml}
      </div>
      ${thumbHtml}
    </div>
    ${imageHtml}
    ${footerHtml}
  `;
}

function renderEmbedFieldsEditor() {
  const list = el('em-fields-list');
  if (!state.embedFields.length) {
    list.innerHTML = '<p class="subtitle">No fields added.</p>';
    return;
  }
  list.innerHTML = '';
  state.embedFields.forEach((field, idx) => {
    const row = document.createElement('div');
    row.className = 'em-field-row';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'input-control';
    nameInput.placeholder = 'Field name';
    nameInput.value = field.name || '';
    nameInput.addEventListener('input', (e) => {
      state.embedFields[idx].name = e.target.value;
      renderEmbedPreview();
    });

    const valInput = document.createElement('input');
    valInput.type = 'text';
    valInput.className = 'input-control';
    valInput.placeholder = 'Field value';
    valInput.value = field.value || '';
    valInput.addEventListener('input', (e) => {
      state.embedFields[idx].value = e.target.value;
      renderEmbedPreview();
    });

    const inlineLbl = document.createElement('label');
    inlineLbl.className = 'checkbox-row';
    const inlineCb = document.createElement('input');
    inlineCb.type = 'checkbox';
    inlineCb.checked = Boolean(field.inline);
    inlineCb.addEventListener('change', (e) => {
      state.embedFields[idx].inline = e.target.checked;
      renderEmbedPreview();
    });
    inlineLbl.appendChild(inlineCb);
    inlineLbl.appendChild(document.createTextNode('Inline'));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-ghost btn-sm';
    delBtn.textContent = 'Remove';
    delBtn.addEventListener('click', () => {
      state.embedFields.splice(idx, 1);
      renderEmbedFieldsEditor();
      renderEmbedPreview();
    });

    row.appendChild(nameInput);
    row.appendChild(valInput);
    row.appendChild(inlineLbl);
    row.appendChild(delBtn);
    list.appendChild(row);
  });
}

function loadEmbedIntoEditor(savedRow = null) {
  const chOptions = buildChannelOptions('Select target channel');
  if (!savedRow) {
    state.editingEmbedId = null;
    el('embed-editor-heading').textContent = 'Visual Embed Builder (New)';
    el('embed-save-draft-btn').hidden = false;
    el('embed-post-btn').textContent = 'Save & Post';
    el('embed-repost-one-btn').hidden = true;
    el('em-name').value = '';
    attachSearchSelectToNative(el('em-channel'), chOptions, '');
    el('em-content').value = '';
    el('em-title').value = '';
    el('em-description').value = '';
    const defaultColor = state.settings?.brandColor || '#00a1d8';
    el('em-color').value = defaultColor;
    el('em-color-picker').value = defaultColor;
    el('em-author-name').value = '';
    el('em-author-icon').value = '';
    el('em-thumb').value = '';
    el('em-image').value = '';
    el('em-footer-text').value = '';
    el('em-footer-icon').value = '';
    el('em-timestamp').checked = false;
    el('em-attachments').value = '';
    state.embedFields = [];
  } else {
    state.editingEmbedId = savedRow.id || null;
    const isPosted = Boolean(savedRow.id && savedRow.message_id);
    el('embed-editor-heading').textContent = savedRow.id
      ? `Editing Saved Embed #${savedRow.id}: ${savedRow.name}`
      : 'Imported Embed (Unsaved)';
    el('embed-save-draft-btn').hidden = isPosted;
    el('embed-post-btn').textContent = isPosted ? 'Save & Edit Embed' : 'Save & Post';
    el('embed-repost-one-btn').hidden = !savedRow.id;
    el('em-name').value = savedRow.name || '';
    attachSearchSelectToNative(el('em-channel'), chOptions, savedRow.channel_id || '');
    el('em-content').value = savedRow.content || '';
    const d = savedRow.embed_data || {};
    el('em-title').value = d.title || '';
    el('em-description').value = d.description || '';
    const c = /^#[0-9a-fA-F]{6}$/.test(d.color || '') ? d.color : '#00a1d8';
    el('em-color').value = c;
    el('em-color-picker').value = c;
    el('em-author-name').value = d.authorName || '';
    el('em-author-icon').value = d.authorIcon || '';
    el('em-thumb').value = d.thumbnailUrl || '';
    el('em-image').value = d.imageUrl || '';
    el('em-footer-text').value = d.footerText || '';
    el('em-footer-icon').value = d.footerIcon || '';
    el('em-timestamp').checked = Boolean(d.timestamp);
    el('em-attachments').value = Array.isArray(d.attachments) ? d.attachments.join('\n') : '';
    state.embedFields = Array.isArray(d.fields) ? d.fields.map((f) => ({ ...f })) : [];
  }

  renderEmbedFieldsEditor();
  renderEmbedPreview();
  renderSavedEmbedsList();
}

function initEmbedStudioPickers() {
  const chOptions = buildChannelOptions('Select a channel');
  attachSearchSelectToNative(el('embed-scan-channel'), chOptions, '');
  attachSearchSelectToNative(el('em-channel'), chOptions, el('em-channel').value || '');
  renderEmbedPreview();
}

function renderSavedEmbedsList() {
  const container = el('saved-embeds-list');
  if (!state.savedEmbeds.length) {
    container.innerHTML = '<p class="empty-state">No saved embeds yet. Build one below or copy one from a channel.</p>';
    return;
  }

  const channelMap = new Map((state.guild.channels || []).map((c) => [c.id, c]));
  const chOptions = buildChannelOptions('Select channel...');
  const canEdit = state.sectionPermissions?.embeds?.edit !== false;

  // Group saved embeds by assigned channel in the current server (unmatched/old-server channels grouped at top).
  const groups = new Map();
  for (const row of state.savedEmbeds) {
    const ch = channelMap.get(row.channel_id) || null;
    const key = ch ? ch.id : '__unassigned__';
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        channel: ch,
        label: ch ? `#${ch.name}` : 'Needs Channel (Old Server / Unassigned)',
        rows: [],
      });
    }
    groups.get(key).rows.push(row);
  }

  const sortedGroups = Array.from(groups.values()).sort((a, b) => {
    if (a.key === '__unassigned__') return -1;
    if (b.key === '__unassigned__') return 1;
    return a.label.localeCompare(b.label);
  });

  container.innerHTML = '';

  for (const group of sortedGroups) {
    group.rows.sort((a, b) => a.id - b.id);

    const groupEl = document.createElement('div');
    groupEl.className = `saved-embed-group${group.key === '__unassigned__' ? ' is-unassigned' : ''}`;

    const head = document.createElement('div');
    head.className = 'saved-embed-group-head';
    head.innerHTML = `
      <div class="saved-embed-group-title">
        <strong>${escapeHtml(group.label)}</strong>
        <span class="saved-embed-group-count">${group.rows.length}</span>
      </div>
    `;

    if (group.channel && canEdit) {
      const postGroupBtn = document.createElement('button');
      postGroupBtn.type = 'button';
      postGroupBtn.className = 'btn btn-secondary btn-sm';
      postGroupBtn.textContent = `Post All (${group.rows.length})`;
      postGroupBtn.addEventListener('click', async () => {
        if (!window.confirm(`Post all ${group.rows.length} embed(s) to #${group.channel.name}?`)) return;
        postGroupBtn.disabled = true;
        try {
          const res = await apiFetch(`/api/admin/embeds/channel/${group.channel.id}/post-all`, {
            method: 'POST',
            body: JSON.stringify({ repost: false }),
          });
          const failNote = res.failed?.length ? ` (${res.failed.length} failed)` : '';
          showBanner(`Posted ${res.posted}/${res.total} embed(s) to #${group.channel.name}.${failNote}`, 'ok');
          await loadSavedEmbeds();
        } catch (err) {
          showBanner(`Post failed: ${err.message}`, 'error');
        } finally {
          postGroupBtn.disabled = false;
        }
      });
      head.appendChild(postGroupBtn);
    }

    groupEl.appendChild(head);

    for (const row of group.rows) {
      const ch = channelMap.get(row.channel_id) || null;
      const statusText = !ch
        ? `Old channel (${row.channel_id})`
        : row.message_id
        ? 'Posted in Discord'
        : 'Ready to post';

      const div = document.createElement('div');
      div.className = `saved-embed-row${row.id === state.editingEmbedId ? ' active' : ''}`;

      const info = document.createElement('div');
      info.className = 'saved-embed-info';
      info.innerHTML = `
        <strong>${escapeHtml(row.name)}</strong>
        <div class="subtitle">${escapeHtml(statusText)}</div>
      `;

      const controls = document.createElement('div');
      controls.className = 'saved-embed-controls';

      const chSelectWrap = document.createElement('div');
      chSelectWrap.className = 'saved-embed-ch-picker';
      const chCombo = createSearchSelect({
        options: chOptions,
        value: ch ? ch.id : '',
        onChange: async (newChId) => {
          if (!newChId || newChId === row.channel_id) return;
          try {
            const res = await apiFetch(`/api/admin/embeds/${row.id}/channel`, {
              method: 'PATCH',
              body: JSON.stringify({ channelId: newChId }),
            });
            const updated = res.embed;
            const idx = state.savedEmbeds.findIndex((e) => e.id === row.id);
            if (idx !== -1 && updated) state.savedEmbeds[idx] = updated;
            const newCh = channelMap.get(newChId);
            showBanner(`Moved "${row.name}" to #${newCh ? newCh.name : newChId}.`, 'ok');
            renderSavedEmbedsList();
          } catch (err) {
            showBanner(`Channel update failed: ${err.message}`, 'error');
            renderSavedEmbedsList();
          }
        },
      });
      if (!canEdit) chCombo.element.style.pointerEvents = 'none';
      chSelectWrap.appendChild(chCombo.element);

      const actions = document.createElement('div');
      actions.className = 'action-row';
      actions.innerHTML = `
        <button type="button" class="btn btn-secondary btn-sm em-edit-btn">Edit</button>
        <button type="button" class="btn btn-secondary btn-sm em-repost-btn"${!ch ? ' disabled' : ''}>${row.message_id ? 'Repost' : 'Post'}</button>
        <button type="button" class="btn btn-ghost btn-sm em-del-btn">Delete</button>
      `;

      actions.querySelector('.em-edit-btn').addEventListener('click', () => loadEmbedIntoEditor(row));
      actions.querySelector('.em-repost-btn').addEventListener('click', async () => {
        if (!ch) return;
        try {
          await apiFetch(`/api/admin/embeds/${row.id}/post`, {
            method: 'POST',
            body: JSON.stringify({ repost: Boolean(row.message_id) }),
          });
          showBanner(`Posted "${row.name}" to #${ch.name}.`, 'ok');
          await loadSavedEmbeds();
        } catch (err) {
          showBanner(`Post failed: ${err.message}`, 'error');
        }
      });
      actions.querySelector('.em-del-btn').addEventListener('click', async () => {
        if (!window.confirm(`Delete saved embed "${row.name}"?`)) return;
        await apiFetch(`/api/admin/embeds/${row.id}`, { method: 'DELETE' });
        if (state.editingEmbedId === row.id) loadEmbedIntoEditor(null);
        await loadSavedEmbeds();
        showBanner('Saved embed deleted.', 'ok');
      });

      controls.appendChild(chSelectWrap);
      controls.appendChild(actions);
      div.appendChild(info);
      div.appendChild(controls);
      groupEl.appendChild(div);
    }

    container.appendChild(groupEl);
  }
}

async function loadSavedEmbeds() {
  if (state.sectionPermissions?.embeds?.view === false) return;
  try {
    const data = await apiFetch('/api/admin/embeds');
    state.savedEmbeds = data.embeds || [];
    renderSavedEmbedsList();
  } catch {
    // Non-fatal if user lacks embed view permission.
  }
}

async function saveEmbedFromEditor(postNow = false, repost = false) {
  const payload = readEmbedFormData();
  if (!payload.channelId) {
    showBanner('Pick a target Discord channel before saving.', 'error');
    return;
  }
  try {
    const res = await apiFetch('/api/admin/embeds', {
      method: 'POST',
      body: JSON.stringify({ ...payload, postNow, repost }),
    });
    await loadSavedEmbeds();
    loadEmbedIntoEditor(res.embed);
    showBanner(
      postNow
        ? repost
          ? `Reposted "${res.embed.name}" fresh to Discord.`
          : `Saved and posted "${res.embed.name}" to Discord.`
        : `Saved draft "${res.embed.name}".`,
      'ok'
    );
  } catch (err) {
    showBanner(`Embed save failed: ${err.message}`, 'error');
  }
}

async function scanChannelEmbeds() {
  const channelId = el('embed-scan-channel').value;
  if (!channelId) {
    showBanner('Select a channel to scan first.', 'error');
    return;
  }
  const box = el('channel-embeds-results');
  box.hidden = false;
  box.innerHTML = '<p class="empty-state">Scanning recent messages...</p>';

  try {
    const data = await apiFetch(`/api/admin/embeds/channel/${encodeURIComponent(channelId)}`);
    const found = data.found || [];
    if (!found.length) {
      box.innerHTML = '<p class="empty-state">No embeds found in the latest 50 messages of this channel.</p>';
      return;
    }

    box.innerHTML = '';
    found.forEach((item) => {
      const attNote = item.attachmentCount ? ` | ${item.attachmentCount} file(s)` : '';
      const title =
        item.embedData.title ||
        item.embedData.description?.slice(0, 50) ||
        item.content?.slice(0, 50) ||
        (item.attachmentCount ? `Image / File Message (${item.attachmentCount})` : 'Untitled Embed');
      const row = document.createElement('div');
      row.className = 'saved-embed-row';
      row.innerHTML = `
        <div>
          <strong>${escapeHtml(title)}</strong>
          <div class="subtitle">From ${escapeHtml(item.authorTag)} | ${new Date(item.createdAt).toLocaleDateString()}${attNote}</div>
        </div>
        <div class="action-row">
          <button type="button" class="btn btn-secondary btn-sm scan-load-btn">Load in Editor</button>
          <button type="button" class="btn btn-primary btn-sm scan-repost-btn">Copy &amp; Repost by Bot</button>
        </div>
      `;

      row.querySelector('.scan-load-btn').addEventListener('click', () => {
        loadEmbedIntoEditor({
          id: null,
          name: title.slice(0, 60),
          channel_id: channelId,
          content: item.content,
          embed_data: item.embedData,
        });
        showBanner('Loaded embed into Visual Builder. Edit or click Save & Post.', 'ok');
      });

      row.querySelector('.scan-repost-btn').addEventListener('click', async () => {
        try {
          const res = await apiFetch('/api/admin/embeds', {
            method: 'POST',
            body: JSON.stringify({
              name: title.slice(0, 60),
              channelId,
              content: item.content,
              embedData: item.embedData,
              postNow: true,
              repost: true,
            }),
          });
          await loadSavedEmbeds();
          loadEmbedIntoEditor(res.embed);
          showBanner(`Copied and reposted "${res.embed.name}" under your bot.`, 'ok');
        } catch (err) {
          showBanner(`Copy & repost failed: ${err.message}`, 'error');
        }
      });

      box.appendChild(row);
    });
  } catch (err) {
    box.innerHTML = `<p class="empty-state">Scan failed: ${escapeHtml(err.message)}</p>`;
  }
}

function consumeHashParams() {
  if (!window.location.hash) return { authError: null };
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  const authError = params.get('authError');
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(TOKEN_KEY, token);
  }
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
  el('rr-copy-mentions-btn')?.addEventListener('click', async () => {
    const orderedRoles = (state.guild.roles || [])
      .filter((r) => state.requestableRoleIds.has(r.id))
      .sort((a, b) => (b.position || 0) - (a.position || 0));
    if (!orderedRoles.length) {
      showBanner('No requestable roles are checked yet.', 'error');
      return;
    }
    const text = orderedRoles.map((r) => `<@&${r.id}>`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showBanner(`Copied ${orderedRoles.length} requestable role mention(s) in server order.`, 'ok');
  });
  el('tk-categories').addEventListener('input', renderTicketCategoryRoles);

  el('panel-tpl-select').addEventListener('change', (e) => {
    state.activePanelKey = e.target.value;
    renderPanelTemplateEditor();
  });

  const syncActivePanel = () => {
    const key = state.activePanelKey;
    if (!state.panels[key]) state.panels[key] = {};
    state.panels[key] = {
      title: el('pt-title').value,
      buttonLabel: el('pt-btn-label').value,
      color: el('pt-color').value,
      imageUrl: el('pt-image').value,
      footerText: el('pt-footer').value,
      description: el('pt-desc').value,
    };
  };
  ['pt-title', 'pt-btn-label', 'pt-color', 'pt-image', 'pt-footer', 'pt-desc'].forEach((id) =>
    el(id).addEventListener('input', syncActivePanel)
  );

  el('add-dot-cmd-btn').addEventListener('click', () => {
    state.customDotCommands.push({ name: '', response: '', minRoleId: '' });
    renderDotCommands(true);
  });

  // Embed Studio live preview & actions.
  [
    'em-content',
    'em-title',
    'em-description',
    'em-color',
    'em-author-name',
    'em-author-icon',
    'em-thumb',
    'em-image',
    'em-footer-text',
    'em-footer-icon',
    'em-attachments',
  ].forEach((id) => el(id).addEventListener('input', renderEmbedPreview));

  el('em-timestamp').addEventListener('change', renderEmbedPreview);
  el('em-color-picker').addEventListener('input', (e) => {
    el('em-color').value = e.target.value;
    renderEmbedPreview();
  });
  el('em-color').addEventListener('input', (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
      el('em-color-picker').value = e.target.value;
    }
    renderEmbedPreview();
  });

  el('em-add-field-btn').addEventListener('click', () => {
    state.embedFields.push({ name: '', value: '', inline: false });
    renderEmbedFieldsEditor();
    renderEmbedPreview();
  });

  el('embed-new-btn').addEventListener('click', () => loadEmbedIntoEditor(null));
  el('embed-save-draft-btn').addEventListener('click', () => saveEmbedFromEditor(false, false));
  el('embed-post-btn').addEventListener('click', () => saveEmbedFromEditor(true, false));
  el('embed-repost-one-btn').addEventListener('click', () => saveEmbedFromEditor(true, true));
  el('embed-scan-btn').addEventListener('click', scanChannelEmbeds);

  el('embed-repost-all-btn').addEventListener('click', async () => {
    if (!window.confirm('Repost all saved embeds fresh to their configured channels?')) return;
    const btn = el('embed-repost-all-btn');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/admin/embeds/repost-all', { method: 'POST' });
      await loadSavedEmbeds();
      showBanner(`Reposted ${res.posted} of ${res.total} saved embed(s).`, res.failed?.length ? 'error' : 'ok');
    } catch (err) {
      showBanner(`Repost all failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  el('setting-brand-color-picker').addEventListener('input', (e) => {
    el('setting-brand-color').value = e.target.value;
  });
  el('setting-brand-color').addEventListener('input', (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
      el('setting-brand-color-picker').value = e.target.value;
    }
  });

  el('discord-signin-btn').addEventListener('click', async () => {
    const base = getApiBaseUrl();
    const returnTo = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    const redirectUri = `${window.location.origin}/auth/callback`;
    try {
      const res = await fetch(
        `${base}/auth/admin/start?returnTo=${encodeURIComponent(returnTo)}&redirectUri=${encodeURIComponent(redirectUri)}`
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.authorizeUrl) {
        throw new Error(data.error || 'Could not start Discord sign-in.');
      }
      window.location.href = data.authorizeUrl;
    } catch (err) {
      el('auth-error').textContent = err.message;
      el('auth-error').hidden = false;
    }
  });

  document.querySelectorAll('[data-log-parent]').forEach((card) => {
    const parentId = card.dataset.logParent;
    const parentInput = el(parentId);
    if (parentInput) {
      parentInput.addEventListener('change', () => syncLogModuleSubStates(parentId));
    }
  });

  el('role-preview-trigger').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = el('role-preview-menu');
    const isOpening = menu.hidden;
    menu.hidden = !isOpening;
    el('role-preview-trigger').setAttribute('aria-expanded', String(isOpening));
    if (isOpening) {
      const search = el('role-preview-search');
      if (search) {
        search.value = '';
        renderRolePreviewList('');
        search.focus();
      }
    }
  });
  el('role-preview-search').addEventListener('input', (e) => {
    renderRolePreviewList(e.target.value);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#role-preview-control')) {
      closeRolePreviewMenu();
    }
  });
  const exitPreview = () => {
    closeRolePreviewMenu();
    setPreviewRoleId('');
    loadAllData();
  };
  el('role-preview-exit-btn').addEventListener('click', exitPreview);
  el('preview-denied-exit-btn').addEventListener('click', exitPreview);

  el('am-discord-refresh-btn')?.addEventListener('click', loadLiveDiscordAutomodRules);
  el('am-discord-push-btn')?.addEventListener('click', syncDiscordAutomodRulesToServer);
  el('am-log-rule')?.addEventListener('change', loadAutomodLogs);
  el('am-log-refresh-btn')?.addEventListener('click', loadAutomodLogs);
  let amSearchTimer = null;
  el('am-log-search')?.addEventListener('input', () => {
    clearTimeout(amSearchTimer);
    amSearchTimer = setTimeout(loadAutomodLogs, 250);
  });

  el('st-activity-refresh-btn')?.addEventListener('click', loadStaffActivity);
  el('st-activity-search')?.addEventListener('input', renderStaffActivityTable);

  el('app-create-btn')?.addEventListener('click', createOrImportApplication);
  el('app-agr-add-btn')?.addEventListener('click', () => {
    draftAgreements.options.push({ text: '', mustCheck: true });
    renderDraftAgreements();
  });
  el('app-agr-save-def-btn')?.addEventListener('click', saveDefaultAgreements);
  el('apps-refresh-btn')?.addEventListener('click', loadApplications);
  el('apps-subs-close-btn')?.addEventListener('click', () => {
    el('apps-subs-section').hidden = true;
    el('apps-review-section').hidden = true;
    stopReplay();
  });
  el('apps-rev-close-btn')?.addEventListener('click', () => {
    el('apps-review-section').hidden = true;
    stopReplay();
  });
  el('apps-copy-ai-btn')?.addEventListener('click', copyAnswersForAiChecker);
  el('apps-accept-btn')?.addEventListener('click', () => decideApplicationSubmission('accepted'));
  el('apps-deny-btn')?.addEventListener('click', () => decideApplicationSubmission('denied'));
  el('replay-q-select')?.addEventListener('change', () => setupReplayForQuestion(el('replay-q-select').value));
  el('replay-play-btn')?.addEventListener('click', toggleReplayPlay);
  el('replay-scrubber')?.addEventListener('input', (e) => renderReplayAtIndex(Number(e.target.value)));

  el('reload-data-btn').addEventListener('click', loadAllData);
  el('save-settings-btn').addEventListener('click', saveSettings);
  el('save-perms-btn').addEventListener('click', saveCommandPermissions);
  el('signout-btn').addEventListener('click', () => {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(PREVIEW_ROLE_KEY);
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

function renderExtraVerifiedRoles(selectedIds = []) {
  const box = el('vf-extra-roles');
  if (!box) return;
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const roles = (state.roles || []).filter((r) => !r.managed);
  box.innerHTML = '';
  if (!roles.length) {
    box.innerHTML = '<span class="subtitle">No roles loaded.</span>';
    return;
  }
  roles.forEach((r) => {
    const label = document.createElement('label');
    label.className = 'checkbox-row';
    label.style.margin = '0';
    label.innerHTML = `<input type="checkbox" value="${escapeHtml(r.id)}" ${selected.has(r.id) ? 'checked' : ''}><span>${escapeHtml(r.name)}</span>`;
    box.appendChild(label);
  });
}

let activeAppFormId = null;
let activeReviewSub = null;
let replayEvents = [];
let replayIdx = 0;
let replayTimer = null;
let draftAgreements = {
  title: 'I agree...',
  includeMathCheck: true,
  autoDenyOnFail: true,
  options: [
    { text: 'that all answers are written in my own words without AI.', mustCheck: true },
    { text: 'that using AI will get me blacklisted.', mustCheck: true },
    { text: 'that I did not read this and my application will be denied.', mustCheck: false },
  ],
};

function renderDraftAgreements() {
  const list = el('app-agr-options-list');
  if (!list) return;
  el('app-agr-math').checked = Boolean(draftAgreements.includeMathCheck);
  el('app-agr-autodeny').checked = draftAgreements.autoDenyOnFail !== false;
  list.innerHTML = '';
  draftAgreements.options.forEach((opt, idx) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:grid;grid-template-columns:1fr 180px auto;gap:8px;align-items:center';
    row.innerHTML = `
      <input type="text" class="input-control agr-text" placeholder="that using AI will get me blacklisted." value="${escapeHtml(opt.text || '')}">
      <select class="input-control agr-mode">
        <option value="must" ${opt.mustCheck !== false ? 'selected' : ''}>Must Check (Required)</option>
        <option value="trap" ${opt.mustCheck === false ? 'selected' : ''}>Trap (Do NOT Check)</option>
      </select>
      <button type="button" class="btn btn-danger btn-sm agr-del">Remove</button>
    `;
    row.querySelector('.agr-text').addEventListener('input', (e) => {
      draftAgreements.options[idx].text = e.target.value;
    });
    row.querySelector('.agr-mode').addEventListener('change', (e) => {
      draftAgreements.options[idx].mustCheck = e.target.value === 'must';
    });
    row.querySelector('.agr-del').addEventListener('click', () => {
      draftAgreements.options.splice(idx, 1);
      renderDraftAgreements();
    });
    list.appendChild(row);
  });
}

function getDraftAgreementsPayload() {
  return {
    title: 'I agree...',
    includeMathCheck: Boolean(el('app-agr-math')?.checked),
    autoDenyOnFail: el('app-agr-autodeny')?.checked !== false,
    options: draftAgreements.options
      .map((o) => ({ text: String(o.text || '').trim(), mustCheck: o.mustCheck !== false }))
      .filter((o) => o.text),
  };
}

async function loadDefaultAgreements() {
  try {
    const res = await apiFetch('/api/admin/applications-defaults');
    if (res?.defaultAgreements) {
      draftAgreements = {
        title: res.defaultAgreements.title || 'I agree...',
        includeMathCheck: Boolean(res.defaultAgreements.includeMathCheck),
        autoDenyOnFail: res.defaultAgreements.autoDenyOnFail !== false,
        options: Array.isArray(res.defaultAgreements.options) ? res.defaultAgreements.options.map((o) => ({ ...o })) : [],
      };
    }
  } catch {
    // Use local starter defaults.
  }
  renderDraftAgreements();
}

async function saveDefaultAgreements() {
  try {
    const payload = getDraftAgreementsPayload();
    await apiFetch('/api/admin/applications-defaults', {
      method: 'PUT',
      body: JSON.stringify({ defaultAgreements: payload }),
    });
    showToast('Saved default "I agree..." options for future applications.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function stopReplay() {
  if (replayTimer) {
    clearTimeout(replayTimer);
    replayTimer = null;
  }
  const btn = el('replay-play-btn');
  if (btn) btn.textContent = 'Play';
}

function parseImportedQuestions(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { title: null, description: null, questions: [] };
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return { title: null, description: null, questions: parsed };
      if (parsed && Array.isArray(parsed.questions)) {
        return { title: parsed.title || null, description: parsed.description || null, questions: parsed.questions };
      }
    } catch {
      // Fall back to line-by-line parsing.
    }
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d+[\.)]\s*/, '').trim())
    .filter(Boolean);
  return {
    title: null,
    description: null,
    questions: lines.map((label, i) => ({ id: `q_${i + 1}`, label, type: 'paragraph', required: true })),
  };
}

async function createOrImportApplication() {
  const rawQ = el('app-create-questions').value;
  const parsed = parseImportedQuestions(rawQ);
  const title = el('app-create-title').value.trim() || parsed.title || '';
  const description = el('app-create-desc').value.trim() || parsed.description || '';
  const open = el('app-create-open').checked;
  if (!title) return showToast('Enter an application title (or include "title" in imported JSON).', 'error');
  if (!parsed.questions.length) return showToast('Add at least one question.', 'error');

  try {
    await apiFetch('/api/admin/applications', {
      method: 'POST',
      body: JSON.stringify({ title, description, open, questions: parsed.questions, agreements: getDraftAgreementsPayload() }),
    });
    el('app-create-title').value = '';
    el('app-create-desc').value = '';
    el('app-create-questions').value = '';
    showToast(`Application "${title}" created.`, 'success');
    await loadDefaultAgreements();
    await loadApplications();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadApplications() {
  const list = el('apps-forms-list');
  if (!list) return;
  loadDefaultAgreements();
  try {
    const { forms } = await apiFetch('/api/admin/applications');
    list.innerHTML = '';
    if (!forms.length) {
      list.innerHTML = '<p class="empty-state">No applications created yet. Use the form above to create or import one.</p>';
      return;
    }
    forms.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'dot-builtin-row';
      const applyUrl = `${window.location.origin}/apply/?form=${encodeURIComponent(f.slug || f.id)}`;
      row.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div>
            <strong>${escapeHtml(f.title)}</strong>
            <span style="margin-left:8px;font-size:12px;padding:2px 8px;border-radius:99px;background:${f.open ? 'rgba(16,185,129,0.2)' : 'rgba(239,68,68,0.2)'};color:${f.open ? '#34d399' : '#f87171'}">${f.open ? 'Open' : 'Closed'}</span>
            <p class="subtitle" style="margin:4px 0 0">${escapeHtml(f.description || '')} (${Array.isArray(f.questions) ? f.questions.length : 0} questions, ${f.pending_submissions || 0} pending / ${f.total_submissions || 0} total)</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-sm app-btn-subs">Submissions (${f.total_submissions || 0})</button>
            <button type="button" class="btn btn-secondary btn-sm app-btn-copy">Copy Link</button>
            <button type="button" class="btn btn-secondary btn-sm app-btn-toggle">${f.open ? 'Close' : 'Reopen'}</button>
            <button type="button" class="btn btn-danger btn-sm app-btn-del">Delete</button>
          </div>
        </div>
      `;
      row.querySelector('.app-btn-subs').addEventListener('click', () => loadApplicationSubmissions(f.id, f.title));
      row.querySelector('.app-btn-copy').addEventListener('click', async () => {
        await navigator.clipboard.writeText(applyUrl).catch(() => {});
        showToast(`Copied link: ${applyUrl}`, 'success');
      });
      row.querySelector('.app-btn-toggle').addEventListener('click', async () => {
        await apiFetch(`/api/admin/applications/${f.id}`, { method: 'PATCH', body: JSON.stringify({ open: !f.open }) });
        await loadApplications();
      });
      row.querySelector('.app-btn-del').addEventListener('click', async () => {
        if (!confirm(`Delete "${f.title}" and all its submissions?`)) return;
        await apiFetch(`/api/admin/applications/${f.id}`, { method: 'DELETE' });
        await loadApplications();
      });
      list.appendChild(row);
    });
  } catch (err) {
    list.innerHTML = `<p class="empty-state">Error: ${escapeHtml(err.message)}</p>`;
  }
}

async function loadApplicationSubmissions(formId, formTitle) {
  activeAppFormId = formId;
  el('apps-subs-title').textContent = `Submissions: ${formTitle}`;
  el('apps-subs-section').hidden = false;
  el('apps-review-section').hidden = true;
  stopReplay();

  const tbody = el('apps-subs-tbody');
  tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Loading submissions...</td></tr>';
  try {
    const { submissions } = await apiFetch(`/api/admin/applications/${formId}/submissions`);
    tbody.innerHTML = '';
    if (!submissions.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No submissions yet.</td></tr>';
      return;
    }
    submissions.forEach((s) => {
      const tel = s.telemetry || {};
      const pastes = (tel.pasteEvents || []).length;
      const spikes = (tel.wpmSpikes || []).length;
      const tabs = (tel.blurEvents || []).length;
      const leaves = (tel.mouseLeaves || []).length;
      const clicks = (tel.contextMenuEvents || []).length + (tel.copyCutEvents || []).length;
      const flags = [];
      if (tel.agreementCheck && tel.agreementCheck.passed === false) flags.push('FAILED I AGREE CHECK');
      if (pastes) flags.push(`${pastes} paste`);
      if (spikes) flags.push(`${spikes} WPM spike`);
      if (tabs) flags.push(`${tabs} tab-out`);
      if (leaves) flags.push(`${leaves} mouse-leave`);
      if (clicks) flags.push(`${clicks} right-click/copy`);

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>#${s.id}</td>
        <td>${escapeHtml(s.user_tag)}<br><small style="color:#949ba4">${escapeHtml(s.user_id)}</small></td>
        <td><strong>${escapeHtml(String(s.status || 'pending').toUpperCase())}</strong></td>
        <td>${Math.round(tel.avgWpm || 0)} / ${Math.round(tel.maxWpm || 0)} WPM</td>
        <td style="color:${flags.length ? '#fbbf24' : '#34d399'}">${flags.length ? escapeHtml(flags.join(', ')) : 'Clean'}</td>
        <td>${new Date(s.created_at).toLocaleString()}</td>
        <td><button type="button" class="btn btn-primary btn-sm">Review</button></td>
      `;
      tr.querySelector('button').addEventListener('click', () => openSubmissionReview(s.id));
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Error: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function openSubmissionReview(subId) {
  stopReplay();
  try {
    const { submission } = await apiFetch(`/api/admin/application-submissions/${subId}`);
    activeReviewSub = submission;
    el('apps-rev-title').textContent = `Submission #${submission.id} - ${submission.form_title}`;
    el('apps-rev-meta').textContent = `Applicant: ${submission.user_tag} (${submission.user_id}) | Status: ${String(submission.status).toUpperCase()} | Submitted: ${new Date(submission.created_at).toLocaleString()}`;
    el('apps-rev-note').value = submission.review_note || '';

    const tel = submission.telemetry || {};
    const durSec = Math.round((Number(tel.durationMs) || 0) / 1000);
    const pastes = tel.pasteEvents || [];
    const spikes = tel.wpmSpikes || [];
    const blurs = tel.blurEvents || [];
    const leaves = tel.mouseLeaves || [];
    const rclicks = tel.contextMenuEvents || [];
    const copies = tel.copyCutEvents || [];

    const detailLines = [
      `<strong>Duration:</strong> ${Math.floor(durSec / 60)}m ${durSec % 60}s &nbsp;|&nbsp; <strong>Avg WPM:</strong> ${Math.round(tel.avgWpm || 0)} &nbsp;|&nbsp; <strong>Max WPM:</strong> ${Math.round(tel.maxWpm || 0)}`,
      `<strong>Pastes:</strong> ${pastes.length} &nbsp;|&nbsp; <strong>WPM Spikes:</strong> ${spikes.length} &nbsp;|&nbsp; <strong>Tab-Outs / Blurs:</strong> ${blurs.length} &nbsp;|&nbsp; <strong>Mouse Leaves:</strong> ${leaves.length} &nbsp;|&nbsp; <strong>Right-Clicks:</strong> ${rclicks.length} &nbsp;|&nbsp; <strong>Copy/Cut:</strong> ${copies.length}`,
    ];
    if (pastes.length) {
      detailLines.push(
        `<div style="margin-top:8px;color:#f87171"><strong>Detected Pastes:</strong><br>${pastes
          .map((p) => `[${(p.t / 1000).toFixed(1)}s | ${escapeHtml(p.q)}] (${p.length} chars): "${escapeHtml(p.snippet)}"`)
          .join('<br>')}</div>`
      );
    }
    if (spikes.length) {
      detailLines.push(
        `<div style="margin-top:6px;color:#fbbf24"><strong>WPM Spikes:</strong> ${spikes
          .map((sp) => `[${(sp.t / 1000).toFixed(1)}s | ${escapeHtml(sp.q)}] ${sp.wpm} WPM (baseline ${sp.baselineWpm})`)
          .join(' | ')}</div>`
      );
    }
    if (blurs.length) {
      detailLines.push(
        `<div style="margin-top:6px;color:#fbbf24"><strong>Window / Tab Leaves:</strong> ${blurs
          .map((b) => `[${(b.t / 1000).toFixed(1)}s] away ${(b.awayMs / 1000).toFixed(1)}s`)
          .join(' | ')}</div>`
      );
    }
    if (tel.agreementCheck) {
      const ac = tel.agreementCheck;
      const parts = [ac.passed ? '<span style="color:#34d399">PASSED</span>' : '<span style="color:#f87171">FAILED</span>'];
      if (ac.failedTraps?.length) parts.push(`Checked trap(s): ${escapeHtml(ac.failedTraps.join('; '))}`);
      if (ac.missedRequired?.length) parts.push(`Missed required: ${escapeHtml(ac.missedRequired.join('; '))}`);
      if (ac.mathCheck) {
        parts.push(
          `Math (${escapeHtml(ac.mathCheck.statement)}): ${ac.mathCheck.checked ? 'Checked' : 'Unchecked'} (${ac.mathCheck.passed ? 'Correct' : 'Wrong'})`
        );
      }
      detailLines.push(`<div style="margin-top:8px"><strong>"I agree..." Check:</strong> ${parts.join(' | ')}</div>`);
    }
    el('apps-rev-telemetry').innerHTML = detailLines.join('<br>');

    const questions = Array.isArray(submission.form_questions) ? submission.form_questions : [];
    const answers = submission.answers || {};
    el('apps-rev-answers').innerHTML = questions
      .map(
        (q, i) => `
        <div style="padding:12px;background:#1e1f22;border:1px solid #3f4147;border-radius:6px">
          <div style="font-weight:600;margin-bottom:6px">${i + 1}. ${escapeHtml(q.label)}</div>
          <div style="white-space:pre-wrap;color:#e2e8f0;font-size:13.5px">${escapeHtml(answers[q.id] || '(no answer)')}</div>
        </div>`
      )
      .join('');

    const qSel = el('replay-q-select');
    qSel.innerHTML = questions.map((q, i) => `<option value="${escapeHtml(q.id)}">Q${i + 1}: ${escapeHtml(q.label.slice(0, 40))}</option>`).join('');
    if (questions.length) {
      setupReplayForQuestion(questions[0].id);
    } else {
      replayEvents = [];
      el('replay-screen').textContent = '(No keystroke data)';
    }

    el('apps-review-section').hidden = false;
    el('apps-review-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function setupReplayForQuestion(qid) {
  stopReplay();
  const all = Array.isArray(activeReviewSub?.keystrokes) ? activeReviewSub.keystrokes : [];
  replayEvents = all.filter((e) => e.q === qid || (!e.q && e.type !== 'set'));
  replayIdx = 0;
  const scrub = el('replay-scrubber');
  scrub.max = Math.max(0, replayEvents.length - 1);
  scrub.value = 0;
  renderReplayAtIndex(0);
}

function renderReplayAtIndex(idx) {
  if (!replayEvents.length) {
    el('replay-screen').textContent = '(No typing events recorded for this question)';
    el('replay-time').textContent = '0.0s';
    el('replay-event-flag').textContent = '';
    return;
  }
  replayIdx = Math.min(Math.max(0, idx), replayEvents.length - 1);
  el('replay-scrubber').value = replayIdx;

  let text = '';
  let flag = '';
  for (let i = 0; i <= replayIdx; i++) {
    const ev = replayEvents[i];
    if (ev.type === 'set') text = ev.v || '';
    if (i === replayIdx) {
      if (ev.type === 'paste') flag = `PASTE DETECTED (${String(ev.v || '').length} chars)`;
      else if (ev.type === 'blur') flag = 'LEFT WINDOW / TABBED OUT';
      else if (ev.type === 'focus') flag = `RETURNED AFTER ${((Number(ev.v) || 0) / 1000).toFixed(1)}s AWAY`;
      else if (ev.type === 'mouseleave') flag = 'MOUSE LEFT WINDOW';
      else if (ev.type === 'contextmenu') flag = 'RIGHT-CLICK DETECTED';
      else if (ev.type === 'copy' || ev.type === 'cut') flag = `${ev.type.toUpperCase()} DETECTED`;
    }
  }
  el('replay-screen').textContent = text;
  el('replay-time').textContent = `${((Number(replayEvents[replayIdx]?.t) || 0) / 1000).toFixed(1)}s`;
  el('replay-event-flag').textContent = flag;
}

function toggleReplayPlay() {
  if (replayTimer) {
    stopReplay();
    return;
  }
  if (!replayEvents.length) return;
  if (replayIdx >= replayEvents.length - 1) replayIdx = 0;
  el('replay-play-btn').textContent = 'Pause';

  const step = () => {
    renderReplayAtIndex(replayIdx);
    if (replayIdx >= replayEvents.length - 1) {
      stopReplay();
      return;
    }
    const speed = Number(el('replay-speed').value) || 5;
    const dt = Math.max(15, Math.min(2000, ((replayEvents[replayIdx + 1].t || 0) - (replayEvents[replayIdx].t || 0)) / speed));
    replayIdx += 1;
    replayTimer = setTimeout(step, dt);
  };
  step();
}

async function copyAnswersForAiChecker() {
  if (!activeReviewSub) return;
  const questions = Array.isArray(activeReviewSub.form_questions) ? activeReviewSub.form_questions : [];
  const answers = activeReviewSub.answers || {};
  const text = questions
    .map((q, i) => `Q${i + 1}: ${q.label}\n${answers[q.id] || '(no answer)'}`)
    .join('\n\n');
  await navigator.clipboard.writeText(text).catch(() => {});
  showToast('Copied all applicant answers to clipboard for AI checking.', 'success');
}

async function decideApplicationSubmission(status) {
  if (!activeReviewSub) return;
  const note = el('apps-rev-note').value.trim();
  try {
    await apiFetch(`/api/admin/application-submissions/${activeReviewSub.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status, note }),
    });
    showToast(`Submission #${activeReviewSub.id} marked as ${status} (applicant DM'd).`, 'success');
    await loadApplicationSubmissions(activeAppFormId, activeReviewSub.form_title);
    await loadApplications();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

init();
