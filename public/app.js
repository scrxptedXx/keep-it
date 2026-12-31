(function () {
  'use strict';

  const app = document.getElementById('app');

  let state = null; // last /api/state response
  let view = 'loading'; // loading | auth | group | main
  let authMode = 'login';
  let editingGoal = false;
  let openPanel = null; // null | 'league' | 'leave' | 'password' | 'delete'
  let flash = null; // { type: 'error' | 'ok', text, where: 'top' | 'settings' }

  // ---------- helpers ----------

  function esc(v) {
    return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // The user's own calendar day. The server uses it so the day boundary
  // follows the player's local midnight, not the server's.
  function localDate() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function setFlash(type, text, where) {
    flash = text ? { type, text, where: where || 'top' } : null;
  }

  function flashHtml() {
    if (!flash || !flash.text) return '';
    return `<p class="msg ${flash.type === 'ok' ? 'ok' : 'error'}">${esc(flash.text)}</p>`;
  }

  // Drop the session and show the login screen.
  function goToAuth(message) {
    state = null;
    view = 'auth';
    authMode = 'login';
    editingGoal = false;
    openPanel = null;
    flash = message ? { type: 'ok', text: message, where: 'top' } : null;
    render();
  }

  async function api(method, url, body) {
    const headers = { 'X-Local-Date': localDate() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* empty body */
    }
    if (!res.ok) {
      const err = new Error(data.error || 'Something went wrong. Try again.');
      err.status = res.status;
      // A 401 on anything except the login/signup calls means the session is gone.
      if (res.status === 401 && url !== '/api/login' && url !== '/api/register') {
        goToAuth();
      }
      throw err;
    }
    return data;
  }

  function prettyDate(d) {
    const [y, m, dd] = d.split('-').map(Number);
    return new Date(y, m - 1, dd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function dotTitle(item) {
    const words = { done: 'kept', missed: 'missed', pending: 'not yet', none: 'before you started' };
    return `${prettyDate(item.date)}: ${words[item.state]}`;
  }

  // ---------- views ----------

  function authHtml() {
    const isLogin = authMode === 'login';
    return `
      <div class="wrap">
        <header class="hero">
          <div class="logo">KEEP<span>IT</span></div>
          <p class="tag">One resolution. Check in every day. Beat your friends.</p>
        </header>
        <div class="card">
          <div class="tabs">
            <button class="tab ${isLogin ? 'active' : ''}" data-action="auth-mode" data-mode="login" type="button">Log in</button>
            <button class="tab ${!isLogin ? 'active' : ''}" data-action="auth-mode" data-mode="signup" type="button">Sign up</button>
          </div>
          <form id="auth-form" class="form">
            <label class="field"><span>Username</span>
              <input class="input" name="username" autocomplete="username" maxlength="20" required>
            </label>
            <label class="field"><span>Password</span>
              <input class="input" name="password" type="password" maxlength="72" minlength="6"
                autocomplete="${isLogin ? 'current-password' : 'new-password'}" required>
            </label>
            ${flashHtml()}
            <button class="btn btn-primary" type="submit">${isLogin ? 'Log in' : 'Create account'}</button>
          </form>
        </div>
        <p class="hint">Keep your resolution on a day: +10 points. Miss a day: −5 points and your streak resets.</p>
      </div>`;
  }

  function groupHtml() {
    return `
      <div class="wrap">
        <header class="topbar">
          <div class="logo"><span>KEEP</span>IT</div>
          <button class="btn btn-ghost" data-action="logout" type="button">Log out</button>
        </header>
        ${flashHtml()}
        <div class="card">
          <h2>Start a league</h2>
          <p class="sub">You and your friends compete. The lowest score loses.</p>
          <form id="create-form" class="form">
            <label class="field"><span>League name</span>
              <input class="input" name="name" maxlength="30" placeholder="e.g. The Quitters" required>
            </label>
            <label class="field"><span>Stake for last place (optional)</span>
              <input class="input" name="stake" maxlength="60" placeholder="e.g. Buys coffee for a week">
            </label>
            <button class="btn btn-primary" type="submit">Create league</button>
          </form>
        </div>
        <div class="card">
          <h2>Join with a code</h2>
          <p class="sub">Got a code from a friend? Enter it here.</p>
          <form id="join-form" class="form row-form">
            <input class="input code-input" name="code" maxlength="6" placeholder="ABC123" autocapitalize="characters" autocomplete="off" required>
            <button class="btn" type="submit">Join</button>
          </form>
        </div>
      </div>`;
  }

  function goalCardHtml() {
    const hasGoal = Boolean(state.goal);
    if (hasGoal && !editingGoal) {
      return `
        <section class="card goal">
          <div class="label">Your resolution</div>
          <div class="goal-text">${esc(state.goal)}</div>
          <button class="link" data-action="edit-goal" type="button">Change it</button>
        </section>`;
    }
    return `
      <section class="card goal">
        <div class="label">${hasGoal ? 'Change your resolution' : 'Set your resolution'}</div>
        ${hasGoal ? '' : '<p class="sub">One clear action you can do every day. Keep it small enough to win.</p>'}
        <form id="goal-form" class="form">
          <input class="input" name="goal" maxlength="100" placeholder="e.g. Walk 10 minutes after lunch"
            value="${esc(state.goal)}" required>
          <button class="btn btn-primary" type="submit">${hasGoal ? 'Save' : 'Lock it in'}</button>
        </form>
      </section>`;
  }

  function todayCardHtml() {
    const me = state.me;
    const date = prettyDate(state.today);

    if (!me.hasGoal) {
      return `
        <section class="card today">
          <div class="label">${date}</div>
          <p class="sub">Set your resolution first. Then check in here each day.</p>
        </section>`;
    }
    if (me.todayDone) {
      return `
        <section class="card today done">
          <div class="label">${date}</div>
          <div class="done-big">✓ Kept it today</div>
          <p class="sub">+10 points. Come back tomorrow${me.streak > 1 ? ` to keep your ${me.streak}-day streak alive` : ''}.</p>
        </section>`;
    }
    return `
      <section class="card today">
        <div class="label">${date}</div>
        <p class="sub">Did you keep your resolution today?</p>
        ${me.streak > 0 ? `<p class="warn">⚠ Your ${me.streak}-day streak is on the line. Check in before midnight.</p>` : ''}
        <button class="btn-check" data-action="checkin" type="button">I kept it today</button>
      </section>`;
  }

  function historyHtml() {
    const dots = state.me.history
      .map((h) => `<span class="dot ${h.state}" title="${esc(dotTitle(h))}"></span>`)
      .join('');
    return `
      <div class="history">
        <div class="label">Last 14 days</div>
        <div class="dots">${dots}</div>
        <div class="history-legend">
          <span><i class="l-done"></i>Kept</span>
          <span><i class="l-missed"></i>Missed</span>
          <span><i class="l-pending"></i>Today</span>
        </div>
      </div>`;
  }

  function boardHtml() {
    const g = state.group;
    const rows = state.leaderboard
      .map((e, i) => {
        const status = !e.hasGoal ? 'not started' : e.todayDone ? '✓ today' : '– today';
        const streak = e.streak > 0 ? `${e.streak}-day streak` : 'no streak';
        return `
          <li class="lb-row ${e.isMe ? 'me' : ''} ${i === 0 && state.leaderboard.length > 1 ? 'first' : ''}">
            <span class="rank">${i + 1}</span>
            <span class="who">
              <span class="name">${esc(e.username)}${e.isMe ? '<em>you</em>' : ''}</span>
              <span class="rgoal">${e.goal ? esc(e.goal) : 'No resolution yet'}</span>
            </span>
            <span class="side">
              <span class="pts ${e.points < 0 ? 'neg' : ''}">${e.points}</span>
              <span class="sub2">${status} · ${streak}</span>
            </span>
          </li>`;
      })
      .join('');

    return `
      <section class="card league">
        <div class="league-head">
          <div>
            <div class="label">League</div>
            <h2>${esc(g.name)}</h2>
            ${g.stake ? `<div class="stake">Last place: ${esc(g.stake)}</div>` : ''}
          </div>
          <span class="pill">${g.memberCount} ${g.memberCount === 1 ? 'player' : 'players'}</span>
        </div>
        <ol class="board">${rows}</ol>
        <div class="invite">
          <span class="label">Invite code</span>
          <div class="invite-row">
            <code class="code">${esc(g.code)}</code>
            <button class="btn small" data-action="copy-code" type="button">Copy</button>
          </div>
        </div>
        ${g.memberCount === 1 ? '<p class="invite-hint">Share this code with friends so they can join.</p>' : ''}
      </section>`;
  }

  function settingHtml(id, title, body) {
    const open = openPanel === id;
    return `
      <div class="setting">
        <button class="setting-head" type="button" data-action="toggle-panel" data-panel="${id}" aria-expanded="${open}">
          <span>${esc(title)}</span>
          <span class="chev ${open ? 'open' : ''}" aria-hidden="true">›</span>
        </button>
        ${open ? `<div class="setting-body">${body}</div>` : ''}
      </div>`;
  }

  function settingsHtml() {
    const g = state.group;
    const sections = [];

    if (g.isOwner) {
      sections.push(
        settingHtml(
          'league',
          'League settings',
          `
          <form id="league-form" class="form">
            <label class="field"><span>League name</span>
              <input class="input" name="name" maxlength="30" value="${esc(g.name)}" required>
            </label>
            <label class="field"><span>Stake for last place (optional)</span>
              <input class="input" name="stake" maxlength="60" value="${esc(g.stake)}" placeholder="e.g. Buys coffee for a week">
            </label>
            <button class="btn btn-primary" type="submit">Save league</button>
          </form>`
        )
      );
    }

    sections.push(
      settingHtml(
        'leave',
        'Leave league',
        `
        <div class="form">
          <p class="sub">Leave <strong>${esc(g.name)}</strong>? Your check-ins are kept if you join again.</p>
          <div class="btn-row">
            <button class="btn btn-danger" data-action="confirm-leave" type="button">Confirm leave</button>
            <button class="btn" data-action="cancel-panel" type="button">Cancel</button>
          </div>
        </div>`
      )
    );

    sections.push(
      settingHtml(
        'password',
        'Change password',
        `
        <form id="password-form" class="form">
          <label class="field"><span>Current password</span>
            <input class="input" name="currentPassword" type="password" autocomplete="current-password" required>
          </label>
          <label class="field"><span>New password (at least 6 characters)</span>
            <input class="input" name="newPassword" type="password" minlength="6" maxlength="72" autocomplete="new-password" required>
          </label>
          <button class="btn btn-primary" type="submit">Change password</button>
        </form>`
      )
    );

    sections.push(
      settingHtml(
        'delete',
        'Delete account',
        `
        <form id="delete-form" class="form">
          <p class="sub danger-note">This deletes your account, points and check-ins for good. This cannot be undone.</p>
          <label class="field"><span>Confirm your password</span>
            <input class="input" name="password" type="password" autocomplete="current-password" required>
          </label>
          <div class="btn-row">
            <button class="btn btn-danger" type="submit">Delete my account</button>
            <button class="btn" data-action="cancel-panel" type="button">Cancel</button>
          </div>
        </form>`
      )
    );

    const settingsFlash = flash && flash.where === 'settings' ? flashHtml() : '';

    return `
      <section class="card settings">
        <div class="label">Settings</div>
        ${settingsFlash}
        <div class="settings-list">${sections.join('')}</div>
      </section>`;
  }

  function mainHtml() {
    const me = state.me;
    const topFlash = flash && flash.where !== 'settings' ? flashHtml() : '';
    let missedLine = '';
    if (me.hasGoal) {
      missedLine = `<p class="missed-line">${
        me.missed === 0 ? 'No missed days yet. Keep it that way.' : `Missed days so far: ${me.missed}`
      }</p>`;
    }
    return `
      <div class="wrap">
        <header class="topbar">
          <div class="logo">KEEP<span>IT</span></div>
          <div class="me">
            <span>@${esc(state.user.username)}</span>
            <button class="btn btn-ghost" data-action="logout" type="button">Log out</button>
          </div>
        </header>
        ${topFlash}
        ${goalCardHtml()}
        ${todayCardHtml()}
        <div class="stats">
          <div class="stat"><div class="num ${me.points < 0 ? 'neg' : ''}">${me.points}</div><div class="stat-label">Points</div></div>
          <div class="stat"><div class="num">${me.streak}</div><div class="stat-label">Day streak</div></div>
          <div class="stat"><div class="num">${me.longest}</div><div class="stat-label">Best streak</div></div>
        </div>
        ${missedLine}
        ${historyHtml()}
        ${boardHtml()}
        ${settingsHtml()}
      </div>`;
  }

  function render() {
    if (view === 'auth') app.innerHTML = authHtml();
    else if (view === 'group') app.innerHTML = groupHtml();
    else if (view === 'main') app.innerHTML = mainHtml();
    else app.innerHTML = '<div class="wrap"><p class="hint">Loading…</p></div>';
  }

  function applyState(next) {
    state = next;
    view = state.group ? 'main' : 'group';
    editingGoal = false;
    openPanel = null;
  }

  // Reload state without touching flash/open panels (used by the timer and after actions).
  async function refresh() {
    try {
      state = await api('GET', '/api/state');
      render();
    } catch {
      /* a 401 is already handled inside api() */
    }
  }

  // ---------- events ----------

  app.addEventListener('click', async (ev) => {
    const el = ev.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'auth-mode') {
      authMode = el.dataset.mode;
      flash = null;
      render();
    } else if (action === 'logout') {
      try {
        await api('POST', '/api/logout');
      } catch {
        /* ignore */
      }
      goToAuth();
    } else if (action === 'edit-goal') {
      editingGoal = true;
      flash = null;
      render();
      const input = app.querySelector('#goal-form input[name="goal"]');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    } else if (action === 'checkin') {
      el.disabled = true;
      flash = null;
      try {
        await api('POST', '/api/checkin');
        state = await api('GET', '/api/state');
      } catch (e) {
        setFlash('error', e.message, 'top');
      }
      render();
    } else if (action === 'copy-code') {
      try {
        await navigator.clipboard.writeText(state.group.code);
        el.textContent = 'Copied!';
        setTimeout(() => {
          if (el.isConnected) el.textContent = 'Copy';
        }, 1500);
      } catch {
        el.textContent = 'Select and copy';
      }
    } else if (action === 'toggle-panel') {
      const panel = el.dataset.panel;
      openPanel = openPanel === panel ? null : panel;
      flash = null;
      render();
    } else if (action === 'cancel-panel') {
      openPanel = null;
      flash = null;
      render();
    } else if (action === 'confirm-leave') {
      el.disabled = true;
      flash = null;
      try {
        await api('POST', '/api/group/leave');
        applyState(await api('GET', '/api/state'));
        setFlash('ok', 'You left the league. Your check-ins are kept.', 'top');
      } catch (e) {
        setFlash('error', e.message, 'settings');
      }
      render();
    }
  });

  app.addEventListener('submit', async (ev) => {
    const form = ev.target;
    ev.preventDefault();
    const data = new FormData(form);

    try {
      if (form.id === 'auth-form') {
        flash = null;
        await api('POST', authMode === 'login' ? '/api/login' : '/api/register', {
          username: data.get('username'),
          password: data.get('password'),
        });
        applyState(await api('GET', '/api/state'));
        flash = null;
        render();
      } else if (form.id === 'create-form') {
        flash = null;
        await api('POST', '/api/group/create', { name: data.get('name'), stake: data.get('stake') });
        applyState(await api('GET', '/api/state'));
        flash = null;
        render();
      } else if (form.id === 'join-form') {
        flash = null;
        await api('POST', '/api/group/join', { code: data.get('code') });
        applyState(await api('GET', '/api/state'));
        flash = null;
        render();
      } else if (form.id === 'goal-form') {
        flash = null;
        await api('PUT', '/api/goal', { goal: data.get('goal') });
        state = await api('GET', '/api/state');
        editingGoal = false;
        flash = null;
        render();
      } else if (form.id === 'league-form') {
        await api('PATCH', '/api/group', { name: data.get('name'), stake: data.get('stake') });
        state = await api('GET', '/api/state');
        setFlash('ok', 'League saved.', 'settings');
        render();
      } else if (form.id === 'password-form') {
        await api('POST', '/api/account/password', {
          currentPassword: data.get('currentPassword'),
          newPassword: data.get('newPassword'),
        });
        setFlash('ok', 'Password changed.', 'settings');
        render();
      } else if (form.id === 'delete-form') {
        await api('POST', '/api/account/delete', { password: data.get('password') });
        state = null;
        view = 'auth';
        authMode = 'login';
        editingGoal = false;
        openPanel = null;
        setFlash('ok', 'Your account was deleted.', 'top');
        render();
      }
    } catch (e) {
      // Keep what the user typed, except passwords.
      const keep = {};
      for (const [k, v] of data.entries()) if (!/password/i.test(k)) keep[k] = v;
      const inSettings = form.id === 'league-form' || form.id === 'password-form' || form.id === 'delete-form';
      setFlash('error', e.message, inSettings ? 'settings' : 'top');
      render();
      const again = document.getElementById(form.id);
      if (again && again.elements) {
        for (const k in keep) {
          const input = again.elements[k];
          if (input) input.value = keep[k];
        }
      }
    }
  });

  // ---------- boot ----------

  (async function boot() {
    try {
      applyState(await api('GET', '/api/state'));
      flash = null;
      render();
    } catch (e) {
      if (view === 'loading') {
        view = 'auth';
        if (e.status !== 401) setFlash('error', 'Could not reach the server. Reload the page.', 'top');
        render();
      }
    }
  })();

  // Light auto-refresh so the league board stays current.
  // Skip while a settings panel or a text field is open so typed input is not lost.
  setInterval(() => {
    if (view !== 'main' || !state || openPanel) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
    refresh();
  }, 15000);
})();
