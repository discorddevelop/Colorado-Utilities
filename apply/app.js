const APPLY_TOKEN_KEY = 'txops_apply_token';
const ADMIN_TOKEN_KEY = 'txops_admin_token';

const el = (id) => document.getElementById(id);

function getApiBaseUrl() {
  return (window.TXOPS_CONFIG?.API_BASE_URL || '').trim().replace(/\/+$/, '');
}

function getToken() {
  return (
    localStorage.getItem(APPLY_TOKEN_KEY) ||
    sessionStorage.getItem(APPLY_TOKEN_KEY) ||
    localStorage.getItem(ADMIN_TOKEN_KEY) ||
    sessionStorage.getItem(ADMIN_TOKEN_KEY) ||
    ''
  );
}

function clearApplyToken() {
  localStorage.removeItem(APPLY_TOKEN_KEY);
  sessionStorage.removeItem(APPLY_TOKEN_KEY);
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
  ['view-auth', 'view-loading', 'view-list', 'view-consent', 'view-form', 'view-done'].forEach((v) => {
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
    clearApplyToken();
    el('user-bar').hidden = true;
    showView('view-auth');
    throw new Error('Please sign in with Discord.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let activeForm = null;
let activeMathChallenge = null;
let monitor = null;

function createMonitor() {
  const startedAt = Date.now();
  let lastMouseLeaveAt = 0;
  let blurStartedAt = null;
  let recentKeyTimestamps = [];
  let totalTypedChars = 0;
  let activeTypingMs = 0;
  let lastKeyAt = 0;
  let maxWpm = 0;
  let lastSpikeAt = 0;

  const state = {
    startedAt,
    consentAcceptedAt: new Date().toISOString(),
    wpmSpikes: [],
    pasteEvents: [],
    blurEvents: [],
    mouseLeaves: [],
    contextMenuEvents: [],
    copyCutEvents: [],
    keystrokes: [],
    activeQuestion: null,
  };

  const relTime = () => Date.now() - startedAt;

  const pushKey = (evt) => {
    if (state.keystrokes.length < 15000) {
      state.keystrokes.push(evt);
    }
  };

  const onBlur = () => {
    if (blurStartedAt !== null) return;
    blurStartedAt = Date.now();
    pushKey({ t: relTime(), q: state.activeQuestion, type: 'blur' });
  };

  const onFocus = () => {
    if (blurStartedAt === null) return;
    const awayMs = Date.now() - blurStartedAt;
    blurStartedAt = null;
    if (awayMs >= 400) {
      state.blurEvents.push({ t: relTime(), awayMs, q: state.activeQuestion });
      pushKey({ t: relTime(), q: state.activeQuestion, type: 'focus', v: awayMs });
    }
  };

  const onVisibility = () => {
    if (document.hidden) onBlur();
    else onFocus();
  };

  const onMouseLeave = () => {
    const now = Date.now();
    if (now - lastMouseLeaveAt < 1000) return;
    lastMouseLeaveAt = now;
    state.mouseLeaves.push({ t: relTime(), q: state.activeQuestion });
    pushKey({ t: relTime(), q: state.activeQuestion, type: 'mouseleave' });
  };

  const onContextMenu = (e) => {
    const q = e.target?.dataset?.qid || state.activeQuestion;
    state.contextMenuEvents.push({ t: relTime(), q });
    pushKey({ t: relTime(), q, type: 'contextmenu' });
  };

  const onCopyCut = (e) => {
    const q = e.target?.dataset?.qid || state.activeQuestion;
    state.copyCutEvents.push({ t: relTime(), type: e.type, q });
    pushKey({ t: relTime(), q, type: e.type });
  };

  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('mouseleave', onMouseLeave);
  document.addEventListener('contextmenu', onContextMenu);
  document.addEventListener('copy', onCopyCut);
  document.addEventListener('cut', onCopyCut);

  return {
    recordFocus(qid) {
      state.activeQuestion = qid;
    },
    recordPaste(qid, text) {
      const pasted = String(text || '');
      state.pasteEvents.push({
        t: relTime(),
        q: qid,
        length: pasted.length,
        snippet: pasted.slice(0, 300),
      });
      pushKey({ t: relTime(), q: qid, type: 'paste', v: pasted.slice(0, 500) });
    },
    recordInput(qid, value, isPaste = false) {
      const now = Date.now();
      const t = relTime();
      pushKey({ t, q: qid, type: 'set', v: String(value || '') });

      if (!isPaste) {
        if (lastKeyAt && now - lastKeyAt < 5000) {
          activeTypingMs += now - lastKeyAt;
        }
        lastKeyAt = now;
        totalTypedChars += 1;
        recentKeyTimestamps.push(now);
        const cutoff = now - 5000;
        recentKeyTimestamps = recentKeyTimestamps.filter((ts) => ts >= cutoff);

        if (recentKeyTimestamps.length >= 15) {
          const spanSec = Math.max((now - recentKeyTimestamps[0]) / 1000, 1.5);
          const burstWpm = Math.round((recentKeyTimestamps.length / 5 / spanSec) * 60);
          if (burstWpm > maxWpm) maxWpm = burstWpm;
          const avgSoFar = activeTypingMs > 3000 ? (totalTypedChars / 5 / (activeTypingMs / 60000)) : 50;
          if ((burstWpm >= 135 || (avgSoFar >= 20 && burstWpm >= avgSoFar * 2.5 && burstWpm >= 95)) && now - lastSpikeAt > 4000) {
            lastSpikeAt = now;
            state.wpmSpikes.push({ t, q: qid, wpm: burstWpm, baselineWpm: Math.round(avgSoFar) });
          }
        }
      }
    },
    finalize() {
      onFocus();
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('mouseleave', onMouseLeave);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('copy', onCopyCut);
      document.removeEventListener('cut', onCopyCut);

      const avgWpm = activeTypingMs > 1000 ? Math.round((totalTypedChars / 5) / (activeTypingMs / 60000)) : 0;
      return {
        telemetry: {
          consentAcceptedAt: state.consentAcceptedAt,
          durationMs: Date.now() - startedAt,
          avgWpm,
          maxWpm: Math.max(maxWpm, avgWpm),
          wpmSpikes: state.wpmSpikes,
          pasteEvents: state.pasteEvents,
          blurEvents: state.blurEvents,
          tabSwitches: state.blurEvents.length,
          mouseLeaves: state.mouseLeaves,
          contextMenuEvents: state.contextMenuEvents,
          copyCutEvents: state.copyCutEvents,
        },
        keystrokes: state.keystrokes,
      };
    },
  };
}

function stopMonitor() {
  if (monitor) {
    monitor.finalize();
    monitor = null;
  }
}

async function openFormConsent(idOrSlug) {
  showBanner('');
  showView('view-loading');
  try {
    const { form } = await apiFetch(`/api/apply/forms/${encodeURIComponent(idOrSlug)}`);
    activeForm = form;
    el('consent-title').textContent = form.title;
    el('consent-desc').textContent = form.description || 'Please review the monitoring notice below before starting.';
    el('consent-checkbox').checked = false;
    el('consent-accept-btn').disabled = true;
    showView('view-consent');
  } catch (err) {
    showBanner(err.message, 'err');
    await loadFormsList();
  }
}

function startActiveForm() {
  if (!activeForm) return;
  stopMonitor();
  monitor = createMonitor();
  el('form-title-bar').textContent = activeForm.title;

  const container = el('questions-container');
  container.innerHTML = '';

  (activeForm.questions || []).forEach((q, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'q-block';
    const label = document.createElement('label');
    label.setAttribute('for', `q_${q.id}`);
    label.innerHTML = `${idx + 1}. ${escapeHtml(q.label)}${q.required !== false ? ' <span class="req">*</span>' : ''}`;
    wrap.appendChild(label);

    let input;
    if (q.type === 'select' && Array.isArray(q.options) && q.options.length) {
      input = document.createElement('select');
      input.innerHTML = `<option value="">Select an option...</option>` + q.options.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
    } else if (q.type === 'short') {
      input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 300;
    } else {
      input = document.createElement('textarea');
      input.rows = 4;
      input.maxLength = 3000;
    }
    input.id = `q_${q.id}`;
    input.dataset.qid = q.id;
    if (q.required !== false) input.required = true;

    let justPasted = false;
    input.addEventListener('focus', () => monitor?.recordFocus(q.id));
    input.addEventListener('paste', (e) => {
      justPasted = true;
      const text = e.clipboardData?.getData('text') || '';
      monitor?.recordPaste(q.id, text);
      setTimeout(() => { justPasted = false; }, 100);
    });
    input.addEventListener('input', () => {
      monitor?.recordInput(q.id, input.value, justPasted);
    });

    wrap.appendChild(input);
    container.appendChild(wrap);
  });

  // Render "I agree..." multi-choice + optional random math equation
  const agr = activeForm.agreements && typeof activeForm.agreements === 'object' ? activeForm.agreements : {};
  const agrOpts = Array.isArray(agr.options) ? agr.options : [];
  const agrBox = el('agreements-container');
  const agrList = el('agreements-list');
  activeMathChallenge = null;

  if (agrOpts.length || agr.includeMathCheck) {
    el('agreements-title').textContent = agr.title || 'I agree...';
    agrList.innerHTML = '';

    const items = agrOpts.map((opt, idx) => ({ kind: 'opt', idx, text: opt.text }));
    if (agr.includeMathCheck) {
      const a = Math.floor(Math.random() * 10) + 2;
      const b = Math.floor(Math.random() * 10) + 2;
      const isCorrect = Math.random() < 0.5;
      const offset = Math.random() < 0.5 ? 1 : 2;
      const shown = isCorrect ? a + b : a + b + (Math.random() < 0.5 ? offset : -offset);
      activeMathChallenge = { a, b, shown };
      items.push({ kind: 'math', text: `that ${a} + ${b} = ${shown}` });
    }

    // Fisher-Yates shuffle so traps and math checks are in random order
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }

    items.forEach((item) => {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:flex-start;gap:10px;padding:8px 10px;background:#2b2d31;border:1px solid #3f4147;border-radius:6px;cursor:pointer;font-size:14px';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.style.marginTop = '3px';
      if (item.kind === 'math') cb.dataset.agrMath = '1';
      else cb.dataset.agrIdx = String(item.idx);
      const span = document.createElement('span');
      span.textContent = item.text;
      row.appendChild(cb);
      row.appendChild(span);
      agrList.appendChild(row);
    });
    agrBox.hidden = false;
  } else {
    agrBox.hidden = true;
  }

  showView('view-form');
}

async function loadFormsList() {
  stopMonitor();
  activeForm = null;
  showView('view-loading');
  try {
    const { forms } = await apiFetch('/api/apply/forms');
    const container = el('forms-container');
    container.innerHTML = '';
    if (!forms.length) {
      container.innerHTML = '<p class="muted">There are no open applications right now. Check back later.</p>';
    } else {
      forms.forEach((f) => {
        const card = document.createElement('div');
        card.className = 'form-card';
        card.innerHTML = `
          <div>
            <h3>${escapeHtml(f.title)}</h3>
            <p>${escapeHtml(f.description || `${f.question_count} question(s)`)}</p>
          </div>
          <button type="button" class="btn btn-primary">Apply</button>
        `;
        card.querySelector('button').addEventListener('click', () => openFormConsent(f.slug || f.id));
        container.appendChild(card);
      });
    }
    showView('view-list');
  } catch (err) {
    showBanner(err.message, 'err');
  }
}

async function startSignIn() {
  try {
    const base = getApiBaseUrl();
    const redirectUri = `${window.location.origin}/auth/callback`;
    const returnTo = window.location.href;
    const url = `${base}/auth/admin/start?returnTo=${encodeURIComponent(returnTo)}&redirectUri=${encodeURIComponent(redirectUri)}`;
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || !data.authorizeUrl) throw new Error(data.error || 'Could not start Discord sign-in.');
    window.location.href = data.authorizeUrl;
  } catch (err) {
    showBanner(err.message, 'err');
  }
}

async function init() {
  el('signin-btn').addEventListener('click', startSignIn);
  el('signout-btn').addEventListener('click', () => {
    clearApplyToken();
    el('user-bar').hidden = true;
    stopMonitor();
    showView('view-auth');
  });
  el('consent-checkbox').addEventListener('change', (e) => {
    el('consent-accept-btn').disabled = !e.target.checked;
  });
  el('consent-accept-btn').addEventListener('click', startActiveForm);
  el('consent-back-btn').addEventListener('click', loadFormsList);
  el('cancel-form-btn').addEventListener('click', loadFormsList);
  el('done-back-btn').addEventListener('click', loadFormsList);

  el('apply-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeForm || !monitor) return;
    const btn = el('submit-btn');
    btn.disabled = true;
    showBanner('');
    try {
      const answers = {};
      (activeForm.questions || []).forEach((q) => {
        const input = el(`q_${q.id}`);
        answers[q.id] = input ? input.value.trim() : '';
      });
      const { telemetry, keystrokes } = monitor.finalize();
      monitor = null;

      const checkedIndexes = Array.from(document.querySelectorAll('#agreements-list input[data-agr-idx]:checked')).map((c) =>
        Number(c.dataset.agrIdx)
      );
      const mathCb = document.querySelector('#agreements-list input[data-agr-math]');
      const agreementResponse = {
        checkedIndexes,
        ...(activeMathChallenge
          ? { math: { ...activeMathChallenge, checked: Boolean(mathCb?.checked) } }
          : {}),
      };

      const res = await apiFetch(`/api/apply/forms/${encodeURIComponent(activeForm.id)}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answers, telemetry, keystrokes, agreementResponse }),
      });
      el('done-msg').textContent = `Your application (#${res.id}) for ${activeForm.title} has been submitted for review. You will receive a Discord DM once a decision is made.`;
      showView('view-done');
    } catch (err) {
      showBanner(err.message, 'err');
      btn.disabled = false;
    }
  });

  try {
    const me = await fetch(`${getApiBaseUrl()}/api/apply/me`, {
      headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
    }).then((r) => r.json());
    el('server-name').textContent = me.serverName || 'South Metro Fire Rescue';
    if (!me.authenticated) {
      showView('view-auth');
      return;
    }
    el('user-chip').innerHTML = `<span>${escapeHtml(me.user.global_name || me.user.username)}</span>`;
    el('user-bar').hidden = false;

    const params = new URLSearchParams(window.location.search);
    const formParam = params.get('form');
    if (formParam) {
      await openFormConsent(formParam);
    } else {
      await loadFormsList();
    }
  } catch {
    showView('view-auth');
  }
}

init();
