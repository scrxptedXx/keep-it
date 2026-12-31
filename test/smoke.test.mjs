// Black-box end-to-end tests for Keep It.
// Starts the real server on a free port with a temp data file and talks HTTP only.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let child;
let baseUrl;
let dataFile;

// ---------- date helpers ----------

function dateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localToday() {
  return dateStr(new Date());
}

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}

// ---------- server harness ----------

function startOnPort(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, KEEPIT_PORT: String(port), HOST: '127.0.0.1', KEEPIT_DATA: dataFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    const timer = setTimeout(() => {
      proc.kill();
      finish(reject, new Error(`Server did not start in time. Output: ${out}`));
    }, 10000);
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('running at')) finish(resolve, proc);
    });
    proc.stderr.on('data', (chunk) => {
      out += chunk;
    });
    proc.on('exit', () => {
      if (out.includes('already in use') || out.includes('EADDRINUSE')) {
        const err = new Error('Port is already in use');
        err.busy = true;
        finish(reject, err);
      } else {
        finish(reject, new Error(`Server exited early. Output: ${out}`));
      }
    });
  });
}

async function startServer() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 25000);
    try {
      const proc = await startOnPort(port);
      return { proc, port };
    } catch (err) {
      if (!err.busy) throw err;
    }
  }
  throw new Error('Could not find a free port for the server');
}

// ---------- HTTP client with its own cookie jar ----------

class Client {
  constructor() {
    this.cookies = new Map();
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async req(method, urlPath, body, opts = {}) {
    const headers = { 'X-Local-Date': opts.localDate ?? localToday() };
    if (this.cookies.size) headers.Cookie = this.cookieHeader();
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const i = pair.indexOf('=');
      if (i === -1) continue;
      const key = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value === '') this.cookies.delete(key);
      else this.cookies.set(key, value);
    }

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  }

  get(p, o) {
    return this.req('GET', p, undefined, o);
  }
  post(p, b, o) {
    return this.req('POST', p, b ?? {}, o);
  }
  put(p, b, o) {
    return this.req('PUT', p, b ?? {}, o);
  }
  patch(p, b, o) {
    return this.req('PATCH', p, b ?? {}, o);
  }
}

async function register(client, username, password = 'secret123') {
  const res = await client.post('/api/register', { username, password });
  assert.equal(res.status, 200, `register ${username}: ${JSON.stringify(res.data)}`);
  return client;
}

async function newUser(username, password = 'secret123') {
  const client = new Client();
  await register(client, username, password);
  return client;
}

async function createLeague(client, name, stake = '') {
  const res = await client.post('/api/group/create', { name, stake });
  assert.equal(res.status, 200, `create league ${name}: ${JSON.stringify(res.data)}`);
  const state = await client.get('/api/state');
  assert.equal(state.status, 200);
  return state.data.group;
}

function setGoal(client, goal, opts) {
  return client.put('/api/goal', { goal }, opts);
}

// ---------- lifecycle ----------

before(async () => {
  dataFile = path.join(os.tmpdir(), `keep-it-smoke-${process.pid}-${Date.now()}.json`);
  const started = await startServer();
  child = started.proc;
  baseUrl = `http://127.0.0.1:${started.port}`;
});

after(async () => {
  if (child && child.exitCode === null) {
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 2000);
    });
  }
  try {
    fs.rmSync(dataFile, { force: true });
  } catch {
    /* ignore */
  }
});

// ---------- tests ----------

test('happy path: health, register, league, goal, check-in, join, leaderboard', async () => {
  const anon = new Client();

  const health = await anon.get('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { ok: true });

  const unauth = await anon.get('/api/state');
  assert.equal(unauth.status, 401);
  assert.ok(unauth.data.error);

  // A registers
  const a = await newUser('alice');
  let state = (await a.get('/api/state')).data;
  assert.equal(state.user.username, 'alice');
  assert.equal(state.group, null);
  assert.equal(state.goal, '');
  assert.equal(state.me.hasGoal, false);
  assert.equal(state.me.points, 0);

  // A creates the league
  const group = await createLeague(a, 'The Quitters', 'Buys coffee for a week');
  assert.match(group.code, /^[A-Z0-9]{6}$/);
  assert.equal(group.name, 'The Quitters');
  assert.equal(group.stake, 'Buys coffee for a week');
  assert.equal(group.isOwner, true);
  assert.equal(group.memberCount, 1);

  // A sets a goal: no points yet
  assert.equal((await setGoal(a, 'Walk 10 minutes after lunch')).status, 200);
  state = (await a.get('/api/state')).data;
  assert.equal(state.goal, 'Walk 10 minutes after lunch');
  assert.equal(state.me.hasGoal, true);
  assert.equal(state.me.points, 0);
  assert.equal(state.me.streak, 0);
  assert.equal(state.me.todayDone, false);
  assert.equal(state.me.history.length, 14);
  assert.equal(state.me.history[13].state, 'pending');

  // A checks in
  const checkin = await a.post('/api/checkin');
  assert.equal(checkin.status, 200);
  assert.equal(checkin.data.ok, true);
  state = (await a.get('/api/state')).data;
  assert.equal(state.me.points, 10);
  assert.equal(state.me.streak, 1);
  assert.equal(state.me.longest, 1);
  assert.equal(state.me.todayDone, true);
  assert.equal(state.me.missed, 0);
  assert.equal(state.me.history[13].state, 'done');

  // B joins with the lowercase code
  const b = await newUser('bob');
  const joined = await b.post('/api/group/join', { code: group.code.toLowerCase() });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  const bState = (await b.get('/api/state')).data;
  assert.equal(bState.group.name, 'The Quitters');
  assert.equal(bState.group.isOwner, false);
  assert.equal(bState.group.memberCount, 2);

  // B sets a goal and does not check in
  assert.equal((await setGoal(b, 'Read 5 pages')).status, 200);

  // A's leaderboard
  const aState = (await a.get('/api/state')).data;
  assert.equal(aState.leaderboard.length, 2);
  const [first, second] = aState.leaderboard;
  assert.equal(first.username, 'alice');
  assert.equal(first.points, 10);
  assert.equal(first.isMe, true);
  assert.equal(first.isOwner, true);
  assert.equal(first.todayDone, true);
  assert.equal(second.username, 'bob');
  assert.equal(second.points, 0);
  assert.equal(second.isMe, false);
  assert.equal(second.isOwner, false);
  assert.equal(second.todayDone, false);
  assert.equal(second.hasGoal, true);
  assert.equal(second.streak, 0);

  // B's view of the same leaderboard
  const bBoard = (await b.get('/api/state')).data.leaderboard;
  assert.equal(bBoard.length, 2);
  assert.equal(bBoard[0].username, 'alice');
  assert.equal(bBoard[0].isMe, false);
  assert.equal(bBoard[0].isOwner, true);
  assert.equal(bBoard[1].username, 'bob');
  assert.equal(bBoard[1].isMe, true);
  assert.equal(bBoard[1].isOwner, false);
});

test('double check-in, check-in without goal, goal validation', async () => {
  const c = await newUser('carol');

  // No goal yet
  const noGoal = await c.post('/api/checkin');
  assert.equal(noGoal.status, 400);
  assert.ok(noGoal.data.error);

  // Goal validation
  assert.equal((await setGoal(c, 'ab')).status, 400);
  assert.equal((await setGoal(c, '')).status, 400);
  assert.equal((await setGoal(c, '   ')).status, 400);
  assert.equal((await setGoal(c, 'x'.repeat(101))).status, 400);

  assert.equal((await setGoal(c, 'Drink 2 liters of water')).status, 200);
  assert.equal((await setGoal(c, 'x'.repeat(100))).status, 200);
  assert.equal((await setGoal(c, 'Drink 2 liters of water')).status, 200);

  assert.equal((await c.post('/api/checkin')).status, 200);
  const again = await c.post('/api/checkin');
  assert.equal(again.status, 400);
  assert.ok(again.data.error);

  const state = (await c.get('/api/state')).data;
  assert.equal(state.me.points, 10);
  assert.equal(state.me.streak, 1);
  assert.equal(state.me.todayDone, true);
});

test('group rules: owner-only edits, one league per user, unknown code', async () => {
  const erin = await newUser('erin');
  const group = await createLeague(erin, 'Erin League', 'Pizza');
  const frank = await newUser('frank');
  assert.equal((await frank.post('/api/group/join', { code: group.code })).status, 200);

  // Non-owner cannot edit
  const denied = await frank.patch('/api/group', { name: 'Hacked Name', stake: 'Nothing' });
  assert.equal(denied.status, 403);
  assert.ok(denied.data.error);
  let frankGroup = (await frank.get('/api/state')).data.group;
  assert.equal(frankGroup.name, 'Erin League');
  assert.equal(frankGroup.stake, 'Pizza');

  // Owner edits
  const edited = await erin.patch('/api/group', { name: 'Renamed League', stake: 'Loser buys lunch' });
  assert.equal(edited.status, 200);
  const erinGroup = (await erin.get('/api/state')).data.group;
  assert.equal(erinGroup.name, 'Renamed League');
  assert.equal(erinGroup.stake, 'Loser buys lunch');
  assert.equal(erinGroup.code, group.code);
  assert.equal(erinGroup.memberCount, 2);
  frankGroup = (await frank.get('/api/state')).data.group;
  assert.equal(frankGroup.name, 'Renamed League');

  // Owner can clear the stake
  assert.equal((await erin.patch('/api/group', { stake: '' })).status, 200);
  assert.equal((await erin.get('/api/state')).data.group.stake, '');
  assert.equal((await erin.get('/api/state')).data.group.name, 'Renamed League');

  // Owner cannot edit with an invalid name
  assert.equal((await erin.patch('/api/group', { name: 'x' })).status, 400);
  assert.equal((await erin.get('/api/state')).data.group.name, 'Renamed League');

  // Second create is rejected
  const second = await erin.post('/api/group/create', { name: 'Another League', stake: '' });
  assert.equal(second.status, 400);
  assert.ok(second.data.error);

  // Unknown join code
  const gina = await newUser('gina');
  const unknown = await gina.post('/api/group/join', { code: 'ZZZZZZ' });
  assert.equal(unknown.status, 404);
  assert.ok(unknown.data.error);
  assert.equal((await gina.get('/api/state')).data.group, null);

  // Leaving when not in a league
  const leave = await gina.post('/api/group/leave');
  assert.equal(leave.status, 400);
});

test('leave league, owner transfer, and empty league deletion', async () => {
  const henry = await newUser('henry');
  const group = await createLeague(henry, 'Transfer League', '');
  const ivy = await newUser('ivy');
  assert.equal((await ivy.post('/api/group/join', { code: group.code })).status, 200);

  // Owner leaves: league stays, ownership goes to the remaining member
  const left = await henry.post('/api/group/leave');
  assert.equal(left.status, 200);
  assert.equal((await henry.get('/api/state')).data.group, null);
  assert.equal((await henry.get('/api/state')).data.leaderboard.length, 0);

  const ivyState = (await ivy.get('/api/state')).data;
  assert.ok(ivyState.group);
  assert.equal(ivyState.group.name, 'Transfer League');
  assert.equal(ivyState.group.code, group.code);
  assert.equal(ivyState.group.isOwner, true);
  assert.equal(ivyState.group.memberCount, 1);
  assert.equal(ivyState.leaderboard.length, 1);
  assert.equal(ivyState.leaderboard[0].username, 'ivy');
  assert.equal(ivyState.leaderboard[0].isMe, true);
  assert.equal(ivyState.leaderboard[0].isOwner, true);

  // Last member leaves: the league is deleted
  assert.equal((await ivy.post('/api/group/leave')).status, 200);
  assert.equal((await ivy.get('/api/state')).data.group, null);
  assert.equal((await ivy.post('/api/group/leave')).status, 400);

  const henryAgain = await henry.post('/api/group/join', { code: group.code });
  assert.equal(henryAgain.status, 404, 'empty league must be gone');
});

test('password change keeps the current session and ends the others', async () => {
  const session1 = await newUser('jack', 'oldpass123');
  const session2 = new Client();
  const login2 = await session2.post('/api/login', { username: 'jack', password: 'oldpass123' });
  assert.equal(login2.status, 200);

  // Sanity: both sessions work
  assert.equal((await session1.get('/api/state')).status, 200);
  assert.equal((await session2.get('/api/state')).status, 200);

  // Wrong current password
  const wrong = await session1.post('/api/account/password', {
    currentPassword: 'not-the-password',
    newPassword: 'newpass456',
  });
  assert.equal(wrong.status, 400);
  assert.ok(wrong.data.error);

  // Weak new password
  const weak = await session1.post('/api/account/password', {
    currentPassword: 'oldpass123',
    newPassword: '123',
  });
  assert.equal(weak.status, 400);

  // Correct change
  const changed = await session1.post('/api/account/password', {
    currentPassword: 'oldpass123',
    newPassword: 'newpass456',
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.ok, true);

  // Session 1 stays valid, session 2 is signed out
  assert.equal((await session1.get('/api/state')).status, 200);
  assert.equal((await session2.get('/api/state')).status, 401);

  // Old password fails, new password works
  const oldLogin = new Client();
  assert.equal((await oldLogin.post('/api/login', { username: 'jack', password: 'oldpass123' })).status, 401);
  const newLogin = new Client();
  assert.equal((await newLogin.post('/api/login', { username: 'jack', password: 'newpass456' })).status, 200);
  assert.equal((await newLogin.get('/api/state')).status, 200);
});

test('delete account: wrong password rejected, member removed, solo owner deletes league', async () => {
  const mike = await newUser('mike');
  const group = await createLeague(mike, 'Delete League', '');
  const lily = await newUser('lily');
  assert.equal((await lily.post('/api/group/join', { code: group.code })).status, 200);

  // Wrong password: account stays intact
  const wrong = await lily.post('/api/account/delete', { password: 'wrong-password' });
  assert.ok(wrong.status === 400 || wrong.status === 401, `expected 400 or 401, got ${wrong.status}`);
  assert.equal((await lily.get('/api/state')).status, 200);

  // Correct password: account gone, cookie cleared
  const deleted = await lily.post('/api/account/delete', { password: 'secret123' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);
  const afterDelete = await lily.get('/api/state');
  assert.equal(afterDelete.status, 401);

  // The owner no longer sees lily
  const mikeState = (await mike.get('/api/state')).data;
  assert.equal(mikeState.group.memberCount, 1);
  assert.equal(mikeState.leaderboard.length, 1);
  assert.equal(mikeState.leaderboard[0].username, 'mike');
  assert.ok(mikeState.leaderboard.every((entry) => entry.username !== 'lily'));

  // A deleted username can be registered again
  const nina = await newUser('nina');

  // Solo owner deletes account: league is deleted too
  const mikeGone = await mike.post('/api/account/delete', { password: 'secret123' });
  assert.equal(mikeGone.status, 200);
  assert.equal((await mike.get('/api/state')).status, 401);
  const joinOld = await nina.post('/api/group/join', { code: group.code });
  assert.equal(joinOld.status, 404, 'league of a deleted solo owner must be gone');
});

test('X-Local-Date header sets the day boundary within one day and is ignored when far away', async () => {
  const owen = await newUser('owen');
  const baseToday = (await owen.get('/api/state')).data.today;
  assert.equal(baseToday, localToday());

  // A date 10 days away is ignored
  const far = addDays(utcToday(), 10);
  const farState = (await owen.get('/api/state', { localDate: far })).data;
  assert.notEqual(farState.today, far);
  assert.equal(farState.today, baseToday);

  // A date one day ahead of the server UTC date is accepted
  const next = addDays(utcToday(), 1);
  const nextState = (await owen.get('/api/state', { localDate: next })).data;
  assert.equal(nextState.today, next);

  const group = await createLeague(owen, 'Timezone League', '');
  assert.ok(group);

  // Goal and check-in use the same local day
  const goalRes = await setGoal(owen, 'Sleep before midnight', { localDate: next });
  assert.equal(goalRes.status, 200);
  const checkin = await owen.post('/api/checkin', {}, { localDate: next });
  assert.equal(checkin.status, 200);

  const state = (await owen.get('/api/state', { localDate: next })).data;
  assert.equal(state.today, next);
  assert.equal(state.me.todayDone, true);
  assert.equal(state.me.points, 10);
  assert.equal(state.me.streak, 1);
  assert.equal(state.leaderboard[0].username, 'owen');
  assert.equal(state.leaderboard[0].todayDone, true);
  assert.equal(state.leaderboard[0].points, 10);

  // The same day cannot be checked in twice
  assert.equal((await owen.post('/api/checkin', {}, { localDate: next })).status, 400);
});
