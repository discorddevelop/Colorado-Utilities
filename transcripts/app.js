const TOKEN_KEY = 'txops_admin_token';

const state = {
  transcripts: [],
  activeTicket: null,
};

const el = (id) => document.getElementById(id);

function getApiBaseUrl() {
  return (window.TXOPS_CONFIG?.API_BASE_URL || '').replace(/\/+$/, '');
}

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
}

function setToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function showBanner(msg, type = 'info') {
  const b = el('status-banner');
  if (!msg) {
    b.hidden = true;
    return;
  }
  b.textContent = msg;
  b.className = `notice ${type === 'error' ? 'error' : ''}`;
  b.hidden = false;
}

function consumeHashParams() {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return { authError: '' };
  const params = new URLSearchParams(hash);
  const token = params.get('token');
  const authError = params.get('authError') || '';
  if (token) setToken(token);
  if (token || authError) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return { authError };
}

async function apiFetch(path) {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (res.status === 401) {
    setToken('');
    el('app-view').hidden = true;
    el('auth-view').hidden = false;
    throw new Error('Session expired. Please sign in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function formatDateTime(iso) {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function formatBytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDiscordContent(raw) {
  let text = escapeHtml(raw || '');
  text = text.replace(
    /(https?:\/\/[^\s<]+)/gi,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
  );
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  text = text.replace(/&lt;@!?(\d{17,22})&gt;/g, '<span class="dc-mention">@user</span>');
  text = text.replace(/&lt;@&amp;(\d{17,22})&gt;/g, '<span class="dc-mention">@role</span>');
  text = text.replace(/&lt;#(\d{17,22})&gt;/g, '<span class="dc-mention">#channel</span>');
  return text;
}

function classifyMedia(att) {
  const ct = String(att.contentType || '').toLowerCase();
  const nameOrUrl = String(att.name || att.url || '').toLowerCase();
  if (ct.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i.test(nameOrUrl)) return 'image';
  if (ct.startsWith('video/') || /\.(mp4|webm|mov|m4v)(\?|$)/i.test(nameOrUrl)) return 'video';
  if (ct.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac)(\?|$)/i.test(nameOrUrl)) return 'audio';
  return 'file';
}

function renderAttachmentEl(att) {
  const kind = classifyMedia(att);
  const url = att.url;
  const name = att.name || 'attachment';

  if (kind === 'image') {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const img = document.createElement('img');
    img.src = url;
    img.alt = name;
    img.className = 'dc-att-img';
    img.loading = 'lazy';
    link.appendChild(img);
    return link;
  }

  if (kind === 'video') {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    video.preload = 'metadata';
    video.className = 'dc-att-video';
    return video;
  }

  if (kind === 'audio') {
    const audio = document.createElement('audio');
    audio.src = url;
    audio.controls = true;
    audio.preload = 'metadata';
    audio.className = 'dc-att-audio';
    return audio;
  }

  const card = document.createElement('a');
  card.href = url;
  card.target = '_blank';
  card.rel = 'noopener noreferrer';
  card.className = 'dc-att-file';
  card.innerHTML = `
    <div>
      <div class="dc-att-file-name">${escapeHtml(name)}</div>
      ${att.size ? `<div class="dc-att-file-size">${escapeHtml(formatBytes(att.size))}</div>` : ''}
    </div>
  `;
  return card;
}

function getTicketIdFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('id');
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function renderTranscriptList() {
  const container = el('transcripts-grid');
  if (!state.transcripts.length) {
    container.innerHTML = '<p class="empty-msg">No ticket transcripts found.</p>';
    return;
  }

  container.innerHTML = '';
  for (const t of state.transcripts) {
    const padded = String(t.ticket_number).padStart(4, '0');
    const name = t.channel_name || `ticket-${padded}`;
    const isOpen = String(t.status || '').toLowerCase() === 'open';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tkt-row';
    btn.innerHTML = `
      <div>
        <div class="tkt-title-line">
          <span class="tkt-name">#${escapeHtml(name)}</span>
          <span class="dc-pill">${escapeHtml(t.category || 'Support')}</span>
          <span class="dc-pill ${isOpen ? 'open' : 'closed'}">${isOpen ? 'Open' : 'Closed'}</span>
        </div>
        <div class="tkt-meta-line">
          <span>Opened by <strong>${escapeHtml(t.opener_tag || t.opener_id)}</strong></span>
          ${t.closed_by ? `<span>Closed by <strong>${escapeHtml(t.closed_by)}</strong></span>` : ''}
          ${t.close_reason ? `<span>How closed: <strong>${escapeHtml(t.close_reason)}</strong></span>` : ''}
        </div>
      </div>
      <div class="tkt-right">
        <span>${Number(t.message_count || 0)} messages | ${Number(t.media_count || 0)} media</span>
        <span>${escapeHtml(formatDateTime(t.closed_at || t.created_at))}</span>
      </div>
    `;
    btn.addEventListener('click', () => {
      window.history.pushState(null, '', `?id=${t.ticket_number}`);
      openTranscriptViewer(t.ticket_number);
    });
    container.appendChild(btn);
  }
}

async function loadTranscriptList() {
  el('viewer-view').hidden = true;
  el('list-view').hidden = false;
  showBanner('');

  const q = encodeURIComponent(el('search-input').value.trim());
  const status = encodeURIComponent(el('status-filter').value);
  try {
    const data = await apiFetch(`/api/admin/transcripts?q=${q}&status=${status}`);
    state.transcripts = data.transcripts || [];
    renderTranscriptList();
  } catch (err) {
    showBanner(err.message, 'error');
  }
}

async function openTranscriptViewer(ticketNumber) {
  el('list-view').hidden = true;
  el('viewer-view').hidden = false;
  showBanner('');
  el('v-messages').innerHTML = '<p class="empty-msg">Loading transcript...</p>';
  el('v-media-section').hidden = true;

  try {
    const data = await apiFetch(`/api/admin/transcripts/${ticketNumber}`);
    state.activeTicket = data;
    const { ticket, messages, media } = data;

    const channelTitle = ticket.channelName || `ticket-${String(ticket.ticketNumber).padStart(4, '0')}`;
    el('v-channel-name').textContent = channelTitle;
    el('v-category-pill').textContent = ticket.category || 'Support';
    const isOpen = String(ticket.status || '').toLowerCase() === 'open';
    el('v-status-pill').textContent = isOpen ? 'Open' : 'Closed';
    el('v-status-pill').className = `dc-pill ${isOpen ? 'open' : 'closed'}`;
    el('v-readonly-bar').textContent = `You are viewing an archived transcript of #${channelTitle}`;

    const metaItems = [
      `<span class="dc-meta-item">Opened By:<strong>${escapeHtml(ticket.openerTag || ticket.openerId)}</strong></span>`,
      `<span class="dc-meta-item">Closed By:<strong>${escapeHtml(ticket.closedBy || (isOpen ? 'Still open' : 'Unknown'))}</strong></span>`,
      `<span class="dc-meta-item">How Closed:<strong>${escapeHtml(ticket.closeReason || (isOpen ? 'Open' : 'Closed'))}</strong></span>`,
      `<span class="dc-meta-item">Opened:<strong>${escapeHtml(formatDateTime(ticket.createdAt))}</strong></span>`,
      ...(ticket.closedAt
        ? [`<span class="dc-meta-item">Closed:<strong>${escapeHtml(formatDateTime(ticket.closedAt))}</strong></span>`]
        : []),
    ];
    el('v-meta-bar').innerHTML = metaItems.join('');

    const msgContainer = el('v-messages');
    msgContainer.innerHTML = '';

    const welcomeEl = document.createElement('div');
    welcomeEl.className = 'dc-welcome';
    welcomeEl.innerHTML = `
      <div class="dc-welcome-icon">#</div>
      <h3>Welcome to #${escapeHtml(channelTitle)}!</h3>
      <p>This is the start of the #${escapeHtml(channelTitle)} channel. Opened by ${escapeHtml(ticket.openerTag || ticket.openerId)} on ${escapeHtml(formatDateTime(ticket.createdAt))}.</p>
    `;
    msgContainer.appendChild(welcomeEl);

    if (!messages.length) {
      const emptyEl = document.createElement('p');
      emptyEl.className = 'empty-msg';
      emptyEl.textContent = 'No messages recorded in this ticket.';
      msgContainer.appendChild(emptyEl);
    } else {
      let prevAuthor = null;
      let prevTime = 0;
      let prevDateKey = '';

      for (const m of messages) {
        const d = new Date(m.createdAt);
        const msgTime = d.getTime();
        const dateKey = Number.isNaN(msgTime) ? '' : d.toDateString();

        if (dateKey && dateKey !== prevDateKey) {
          prevDateKey = dateKey;
          prevAuthor = null;
          const divider = document.createElement('div');
          divider.className = 'dc-date-divider';
          divider.textContent = d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
          msgContainer.appendChild(divider);
        }

        const isGroupStart = m.deleted || m.authorId !== prevAuthor || msgTime - prevTime > 5 * 60 * 1000;
        prevAuthor = m.deleted ? null : m.authorId;
        prevTime = msgTime;

        const row = document.createElement('div');
        row.className = `dc-msg ${isGroupStart ? 'group-start' : ''} ${m.deleted ? 'is-deleted' : ''}`;

        const avCol = document.createElement('div');
        avCol.className = 'dc-avatar-col';
        if (isGroupStart) {
          if (m.avatar) {
            const img = document.createElement('img');
            img.src = m.avatar;
            img.alt = '';
            img.className = 'dc-avatar';
            avCol.appendChild(img);
          } else {
            const fb = document.createElement('div');
            fb.className = 'dc-avatar-fallback';
            fb.textContent = (m.displayName || '?').slice(0, 2).toUpperCase();
            avCol.appendChild(fb);
          }
        } else {
          const tSpan = document.createElement('span');
          tSpan.className = 'dc-hover-time';
          tSpan.textContent = formatShortTime(m.createdAt);
          avCol.appendChild(tSpan);
        }

        const body = document.createElement('div');
        body.className = 'dc-body';

        if (isGroupStart) {
          const head = document.createElement('div');
          head.className = 'dc-msg-head';
          const author = document.createElement('span');
          author.className = 'dc-author';
          author.textContent = m.displayName || m.authorTag;
          if (m.roleColor) author.style.color = m.roleColor;

          const time = document.createElement('span');
          time.className = 'dc-time';
          time.textContent = formatDateTime(m.createdAt);

          head.appendChild(author);
          head.appendChild(time);

          if (m.deleted) {
            const badge = document.createElement('span');
            badge.className = 'dc-deleted-badge';
            badge.textContent = 'Deleted';
            head.appendChild(badge);
          }

          body.appendChild(head);
        }

        if (m.content || m.deleted) {
          const contentEl = document.createElement('div');
          contentEl.className = 'dc-content';
          contentEl.innerHTML = m.content ? formatDiscordContent(m.content) : '<em>(no text content)</em>';
          if (m.edited) {
            const edSpan = document.createElement('span');
            edSpan.className = 'dc-edited-tag';
            edSpan.textContent = '(edited)';
            if (m.originalContent) {
              edSpan.title = `Original: ${m.originalContent}`;
            }
            contentEl.appendChild(edSpan);
          }
          body.appendChild(contentEl);
        }

        if (m.deleted) {
          const noteEl = document.createElement('div');
          noteEl.className = 'dc-deleted-note';
          const who = m.deletedBy ? ` by ${m.deletedBy}` : '';
          const when = m.deletedAt ? ` at ${formatDateTime(m.deletedAt)}` : '';
          noteEl.textContent = `This message was deleted${who}${when}.`;
          body.appendChild(noteEl);
        }

        if (Array.isArray(m.attachments) && m.attachments.length) {
          const attWrap = document.createElement('div');
          attWrap.className = 'dc-attachments';
          for (const att of m.attachments) {
            attWrap.appendChild(renderAttachmentEl(att));
          }
          body.appendChild(attWrap);
        }

        row.appendChild(avCol);
        row.appendChild(body);
        msgContainer.appendChild(row);
      }
    }

    if (Array.isArray(media) && media.length) {
      el('v-media-section').hidden = false;
      el('v-media-count').textContent = `${media.length} file${media.length === 1 ? '' : 's'}`;
      const grid = el('v-media-grid');
      grid.innerHTML = '';
      for (const item of media) {
        const card = document.createElement('div');
        card.className = 'dc-media-card';
        card.appendChild(renderAttachmentEl(item));
        const nameEl = document.createElement('div');
        nameEl.className = 'dc-media-card-name';
        nameEl.textContent = item.name || 'media';
        card.appendChild(nameEl);
        grid.appendChild(card);
      }
    }
  } catch (err) {
    showBanner(err.message, 'error');
    el('v-messages').innerHTML = `<p class="empty-msg">${escapeHtml(err.message)}</p>`;
  }
}

function downloadActiveTranscriptTxt() {
  if (!state.activeTicket) return;
  const { ticket, messages } = state.activeTicket;
  const header = [
    `Ticket Transcript: #${ticket.channelName} (Ticket #${ticket.ticketNumber})`,
    `Category: ${ticket.category || 'Support'}`,
    `Opened By: ${ticket.openerTag || ticket.openerId}`,
    `Closed By: ${ticket.closedBy || 'N/A'}`,
    `How Closed: ${ticket.closeReason || 'N/A'}`,
    `Exported: ${new Date().toISOString()}`,
    '',
  ];
  const lines = messages.map((m) => {
    const atts = (m.attachments || []).map((a) => a.url).filter(Boolean);
    const attStr = atts.length ? ` [Attachments: ${atts.join(', ')}]` : '';
    const flags = [];
    if (m.edited) flags.push('EDITED');
    if (m.deleted) flags.push(m.deletedBy ? `DELETED by ${m.deletedBy}` : 'DELETED');
    const flagStr = flags.length ? ` [${flags.join(' | ')}]` : '';
    return `[${new Date(m.createdAt).toISOString()}] ${m.authorTag} (${m.authorId})${flagStr}: ${m.content}${attStr}`;
  });
  const blob = new Blob([[...header, ...lines].join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `transcript-${ticket.channelName}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

function bindEvents() {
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

  el('signout-btn').addEventListener('click', () => {
    setToken('');
    window.location.reload();
  });

  el('back-to-list-btn').addEventListener('click', () => {
    window.history.pushState(null, '', window.location.pathname);
    loadTranscriptList();
  });

  el('refresh-list-btn').addEventListener('click', loadTranscriptList);
  el('status-filter').addEventListener('change', loadTranscriptList);

  let searchTimer = null;
  el('search-input').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadTranscriptList, 220);
  });

  el('download-txt-btn').addEventListener('click', downloadActiveTranscriptTxt);

  window.addEventListener('popstate', () => {
    const id = getTicketIdFromUrl();
    if (id) openTranscriptViewer(id);
    else loadTranscriptList();
  });
}

async function init() {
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

  try {
    const me = await apiFetch('/api/admin/transcripts/me');
    if (!me || !me.user) {
      throw new Error('Bot API is still updating. Refresh this page in a few seconds.');
    }
    el('server-name').textContent = me.serverName || 'Texas State Roleplay';
    el('access-badge').textContent = me.accessReason || 'Authorized';
    if (me.guildIcon) {
      el('guild-icon').src = me.guildIcon;
      el('guild-icon').hidden = false;
    }
    const avatarUrl = me.user.avatarUrl || '';
    const displayName = me.user.globalName || me.user.username || 'User';
    el('user-chip').innerHTML = `
      ${avatarUrl ? `<img src="${escapeHtml(avatarUrl)}" alt="" width="22" height="22">` : ''}
      <span>${escapeHtml(displayName)}</span>
    `;
    el('app-view').hidden = false;

    const ticketId = getTicketIdFromUrl();
    if (ticketId) {
      await openTranscriptViewer(ticketId);
    } else {
      await loadTranscriptList();
    }
  } catch (err) {
    el('auth-error').textContent = err.message;
    el('auth-error').hidden = false;
    el('auth-view').hidden = false;
  }
}

init();
