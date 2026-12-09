const APPEAL_TOKEN_KEY = 'txops_appeal_token';
const ADMIN_TOKEN_KEY = 'txops_admin_token';

const el = (id) => document.getElementById(id);

function getApiBaseUrl() {
  return (window.TXOPS_CONFIG?.API_BASE_URL || '').trim().replace(/\/+$/, '');
}

function getToken() {
  return (
    localStorage.getItem(APPEAL_TOKEN_KEY) ||
    sessionStorage.getItem(APPEAL_TOKEN_KEY) ||
    localStorage.getItem(ADMIN_TOKEN_KEY) ||
    sessionStorage.getItem(ADMIN_TOKEN_KEY) ||
    ''
  );
}

function clearAppealToken() {
  localStorage.removeItem(APPEAL_TOKEN_KEY);
  sessionStorage.removeItem(APPEAL_TOKEN_KEY);
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showBanner(msg, type = 'ok') {
  const b = el('banner');
  if (!msg) {
    b.hidden = true;
    return;
  }
  b.textContent = msg;
  b.className = `notice ${type}`;
  b.hidden = false;
}

function showView(id) {
  ['view-auth', 'view-loading', 'view-not-banned', 'view-pending', 'view-form'].forEach((v) => {
    el(v).hidden = v !== id;
  });
}

async function apiFetch(path, options = {}) {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    clearAppealToken();
    el('user-bar').hidden = true;
    showView('view-auth');
    throw new Error('Please sign in with Discord.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function loadStatus() {
  showView('view-loading');
  showBanner('');
  try {
    const data = await apiFetch('/api/appeal/status');
    el('server-name').textContent = data.serverName || 'Colorado State Roleplay';
    el('not-banned-server').textContent = data.serverName || 'this server';
    if (data.guildIcon) {
      el('guild-icon').src = data.guildIcon;
      el('guild-icon').hidden = false;
    }

    const displayName = data.user.globalName || data.user.username || 'User';
    el('user-chip').innerHTML = `
      ${data.user.avatarUrl ? `<img src="${escapeHtml(data.user.avatarUrl)}" alt="">` : ''}
      <span>${escapeHtml(displayName)}</span>
    `;
    el('user-bar').hidden = false;

    const latest = data.latestAppeal;

    if (!data.isBanned) {
      if (latest) {
        const box = el('past-appeal-box');
        box.innerHTML = `<strong>Latest Appeal (#${latest.id}):</strong> ${escapeHtml(latest.status.toUpperCase())}${latest.review_note ? ` | Note: ${escapeHtml(latest.review_note)}` : ''}`;
        box.hidden = false;
      }
      showView('view-not-banned');
      return;
    }

    if (latest && latest.status === 'pending') {
      el('pending-id').textContent = `#${latest.id}`;
      el('pending-details').innerHTML = `
        <div><strong>Submitted:</strong> ${escapeHtml(new Date(latest.created_at).toLocaleString())}</div>
        <div style="margin-top:6px"><strong>Status:</strong> Pending Review</div>
      `;
      showView('view-pending');
      return;
    }

    if (data.banReason) {
      el('ban-reason-text').textContent = data.banReason;
      el('ban-reason-box').hidden = false;
    } else {
      el('ban-reason-box').hidden = true;
    }

    if (latest && latest.status === 'denied') {
      const box = el('prev-denied-box');
      box.innerHTML = `<strong>Previous Appeal (#${latest.id}) Denied:</strong> ${escapeHtml(latest.review_note || 'No reason provided.')}`;
      box.hidden = false;
    } else {
      el('prev-denied-box').hidden = true;
    }

    showView('view-form');
  } catch (err) {
    showBanner(err.message, 'error');
    if (!getToken()) showView('view-auth');
  }
}

el('signin-btn').addEventListener('click', async () => {
  const base = getApiBaseUrl();
  const returnTo = `${window.location.origin}/appeal`;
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
    showBanner(err.message, 'error');
  }
});

el('signout-btn').addEventListener('click', () => {
  clearAppealToken();
  el('user-bar').hidden = true;
  showView('view-auth');
  showBanner('Signed out.', 'ok');
});

el('appeal-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = el('submit-btn');
  btn.disabled = true;
  btn.textContent = 'Submitting...';
  showBanner('');
  try {
    const res = await apiFetch('/api/appeal/submit', {
      method: 'POST',
      body: JSON.stringify({
        whyBanned: el('f-why-banned').value.trim(),
        whyUnban: el('f-why-unban').value.trim(),
        howPrevent: el('f-how-prevent').value.trim(),
      }),
    });
    showBanner(`Ban appeal #${res.appeal.id} submitted successfully.`, 'ok');
    await loadStatus();
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Submit Ban Appeal';
  }
});

if (getToken()) {
  loadStatus();
} else {
  showView('view-auth');
}
