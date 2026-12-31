'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.KEEPIT_PORT) || 3456;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_FILE = process.env.KEEPIT_DATA || path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Scoring
const POINTS_DONE = 10; // check in for a day
const POINTS_MISS = -5; // miss a day after your start date

// Login rate limit
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
// Set to 1 behind a proxy that adds X-Forwarded-For (for example Railway).
const TRUST_PROXY = process.env.KEEPIT_TRUST_PROXY === '1';

let db = loadDb();

function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return { users: [], groups: [], checkins: {}, sessions: {} };
  }
}

function saveDb() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

// ---------- helpers ----------

function uid() {
  return crypto.randomBytes(8).toString('hex');
}

function dateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function todayStr() {
  return dateStr(new Date());
}

function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}

// True only for a real calendar date in YYYY-MM-DD form (e.g. rejects 2026-02-31).
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function utcDateStr(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

// "Today" for a request. Clients send their local date in X-Local-Date so a
// user in another time zone gets their own day boundary. The header is trusted
// only when it is a real date within 1 day of the server's UTC date.
function resolveToday(req) {
  const raw = req.headers['x-local-date'];
  const header = typeof raw === 'string' ? raw.trim() : '';
  if (isRealDate(header)) {
    const serverUtc = utcDateStr(new Date());
    const diffDays =
      (Date.parse(`${header}T00:00:00Z`) - Date.parse(`${serverUtc}T00:00:00Z`)) / 86400000;
    if (Math.abs(diffDays) <= 1) return header;
  }
  return todayStr();
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function passwordMatches(user, password) {
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.passwordHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10000) {
        reject(new Error('Request is too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Bad request'));
      }
    });
    req.on('error', reject);
  });
}

function getUser(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies.sid;
  if (!token) return null;
  const userId = db.sessions[token];
  if (!userId) return null;
  return db.users.find((u) => u.id === userId) || null;
}

// Behind a TLS proxy (for example Railway), mark the cookie Secure.
function cookieAttrs(req) {
  const proto = req.headers['x-forwarded-proto'];
  const https = typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
  return TRUST_PROXY && https ? '; Secure' : '';
}

function startSession(req, res, user) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = user.id;
  saveDb();
  res.setHeader(
    'Set-Cookie',
    `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}${cookieAttrs(req)}`
  );
}

function endSession(req, res) {
  const cookies = parseCookies(req.headers.cookie || '');
  if (cookies.sid) {
    delete db.sessions[cookies.sid];
    saveDb();
  }
  res.setHeader('Set-Cookie', `sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${cookieAttrs(req)}`);
}

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (db.groups.some((g) => g.code === code));
  return code;
}

// ---------- failed login limiter ----------

const failedLogins = new Map(); // ip -> [timestamps ms]

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      // The nearest proxy adds the last entry. A client can fake earlier entries.
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function isLoginLimited(ip) {
  const now = Date.now();
  const list = (failedLogins.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length) failedLogins.set(ip, list);
  else failedLogins.delete(ip);
  return list.length >= LOGIN_MAX_FAILS;
}

function recordLoginFail(ip) {
  // Guard against unbounded growth on a long-running server.
  if (failedLogins.size > 10000 && !failedLogins.has(ip)) failedLogins.clear();
  const list = failedLogins.get(ip) || [];
  list.push(Date.now());
  failedLogins.set(ip, list);
}

function clearLoginFails(ip) {
  failedLogins.delete(ip);
}

// ---------- groups ----------

// Remove a user from their league. An empty league is deleted. If the owner
// left and members remain, the earliest-created remaining member takes over.
function leaveGroup(user) {
  if (!user.groupId) return false;
  const group = db.groups.find((g) => g.id === user.groupId);
  user.groupId = null;
  if (!group) return true;

  const remaining = db.users.filter((u) => u.groupId === group.id);
  if (remaining.length === 0) {
    db.groups = db.groups.filter((g) => g.id !== group.id);
    return true;
  }
  if (group.ownerId === user.id) {
    let next = remaining[0];
    for (const u of remaining) {
      if (String(u.createdAt) < String(next.createdAt)) next = u;
    }
    group.ownerId = next.id;
  }
  return true;
}

// ---------- scoring ----------

function computeScore(user, today) {
  const checks = new Set(db.checkins[user.id] || []);
  const hasGoal = Boolean(user.goal && user.goalStart);

  let points = 0;
  let streak = 0;
  let longest = 0;
  let missed = 0;
  let todayDone = false;

  if (hasGoal) {
    for (let d = user.goalStart; d < today; d = addDays(d, 1)) {
      if (checks.has(d)) {
        points += POINTS_DONE;
        streak += 1;
        if (streak > longest) longest = streak;
      } else {
        points += POINTS_MISS;
        missed += 1;
        streak = 0;
      }
    }
    todayDone = checks.has(today);
    if (todayDone) {
      points += POINTS_DONE;
      streak += 1;
      if (streak > longest) longest = streak;
    }
  }

  // Last 14 days for the dot chart
  const history = [];
  const first = addDays(today, -13);
  for (let i = 0; i < 14; i++) {
    const d = addDays(first, i);
    let state = 'none';
    if (hasGoal && d >= user.goalStart) {
      if (checks.has(d)) state = 'done';
      else if (d < today) state = 'missed';
      else state = 'pending';
    }
    history.push({ date: d, state });
  }

  return { points, streak, longest, todayDone, hasGoal, missed, history };
}

function buildState(user, today) {
  const group = user.groupId ? db.groups.find((g) => g.id === user.groupId) : null;
  const me = computeScore(user, today);

  const out = {
    today,
    user: { id: user.id, username: user.username },
    goal: user.goal || '',
    group: group
      ? {
          id: group.id,
          name: group.name,
          stake: group.stake || '',
          code: group.code,
          isOwner: group.ownerId === user.id,
          memberCount: db.users.filter((u) => u.groupId === group.id).length,
        }
      : null,
    me,
    leaderboard: [],
  };

  if (group) {
    out.leaderboard = db.users
      .filter((u) => u.groupId === group.id)
      .map((u) => {
        const score = computeScore(u, today);
        return {
          id: u.id,
          username: u.username,
          goal: u.goal || '',
          isMe: u.id === user.id,
          isOwner: group.ownerId === u.id,
          points: score.points,
          streak: score.streak,
          longest: score.longest,
          todayDone: score.todayDone,
          hasGoal: score.hasGoal,
          missed: score.missed,
        };
      })
      .sort((a, b) => b.points - a.points || b.streak - a.streak || a.username.localeCompare(b.username));
  }

  return out;
}

// ---------- API ----------

async function handleApi(req, res, pathname) {
  const method = req.method;

  if (method === 'GET' && pathname === '/api/health') {
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/register') {
    const body = await readBody(req);
    const name = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!/^[A-Za-z0-9_]{2,20}$/.test(name)) {
      return send(res, 400, { error: 'Username must be 2-20 letters, numbers or _.' });
    }
    if (password.length < 6 || password.length > 72) {
      return send(res, 400, { error: 'Password must be 6-72 characters.' });
    }
    if (db.users.some((u) => u.username.toLowerCase() === name.toLowerCase())) {
      return send(res, 409, { error: 'That username is taken.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: uid(),
      username: name,
      salt,
      passwordHash: hashPassword(password, salt),
      groupId: null,
      goal: '',
      goalStart: null,
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    clearLoginFails(clientIp(req));
    startSession(req, res, user);
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/login') {
    const ip = clientIp(req);
    if (isLoginLimited(ip)) {
      return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    }
    const body = await readBody(req);
    const name = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = db.users.find((u) => u.username.toLowerCase() === name);
    if (!user || !passwordMatches(user, password)) {
      recordLoginFail(ip);
      return send(res, 401, { error: 'Wrong username or password.' });
    }
    clearLoginFails(ip);
    startSession(req, res, user);
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/logout') {
    endSession(req, res);
    return send(res, 200, { ok: true });
  }

  const user = getUser(req);
  if (!user) {
    return send(res, 401, { error: 'Not logged in.' });
  }

  const today = resolveToday(req);

  if (method === 'GET' && pathname === '/api/state') {
    return send(res, 200, buildState(user, today));
  }

  if (method === 'POST' && pathname === '/api/group/create') {
    if (user.groupId) {
      return send(res, 400, { error: 'You are already in a league.' });
    }
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const stake = String(body.stake || '').trim();
    if (name.length < 2 || name.length > 30) {
      return send(res, 400, { error: 'League name must be 2-30 characters.' });
    }
    if (stake.length > 60) {
      return send(res, 400, { error: 'Stake must be 60 characters or fewer.' });
    }
    const group = {
      id: uid(),
      name,
      stake,
      code: makeCode(),
      ownerId: user.id,
      createdAt: new Date().toISOString(),
    };
    db.groups.push(group);
    user.groupId = group.id;
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/group/join') {
    if (user.groupId) {
      return send(res, 400, { error: 'You are already in a league.' });
    }
    const body = await readBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    const group = db.groups.find((g) => g.code === code);
    if (!group) {
      return send(res, 404, { error: 'No league with that code.' });
    }
    user.groupId = group.id;
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'PATCH' && pathname === '/api/group') {
    const group = user.groupId ? db.groups.find((g) => g.id === user.groupId) : null;
    if (!group) {
      return send(res, 400, { error: 'You are not in a league.' });
    }
    if (group.ownerId !== user.id) {
      return send(res, 403, { error: 'Only the league owner can change it.' });
    }
    const body = await readBody(req);
    const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
    const hasStake = Object.prototype.hasOwnProperty.call(body, 'stake');
    if (hasName) {
      const name = String(body.name || '').trim();
      if (name.length < 2 || name.length > 30) {
        return send(res, 400, { error: 'League name must be 2-30 characters.' });
      }
      group.name = name;
    }
    if (hasStake) {
      const stake = String(body.stake || '').trim();
      if (stake.length > 60) {
        return send(res, 400, { error: 'Stake must be 60 characters or fewer.' });
      }
      group.stake = stake;
    }
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/group/leave') {
    if (!user.groupId) {
      return send(res, 400, { error: 'You are not in a league.' });
    }
    leaveGroup(user);
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'PUT' && pathname === '/api/goal') {
    const body = await readBody(req);
    const goal = String(body.goal || '').trim();
    if (goal.length < 3 || goal.length > 100) {
      return send(res, 400, { error: 'Write a goal of 3-100 characters.' });
    }
    user.goal = goal;
    if (!user.goalStart) user.goalStart = today;
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/checkin') {
    if (!user.goal || !user.goalStart) {
      return send(res, 400, { error: 'Set your resolution first.' });
    }
    const list = db.checkins[user.id] || (db.checkins[user.id] = []);
    if (list.includes(today)) {
      return send(res, 400, { error: 'You already checked in today.' });
    }
    list.push(today);
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/account/password') {
    const body = await readBody(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');
    if (!passwordMatches(user, currentPassword)) {
      return send(res, 400, { error: 'Current password is wrong.' });
    }
    if (newPassword.length < 6 || newPassword.length > 72) {
      return send(res, 400, { error: 'New password must be 6-72 characters.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    user.salt = salt;
    user.passwordHash = hashPassword(newPassword, salt);
    // Keep the current session; sign out every other device.
    const currentToken = parseCookies(req.headers.cookie || '').sid;
    for (const [token, userId] of Object.entries(db.sessions)) {
      if (userId === user.id && token !== currentToken) delete db.sessions[token];
    }
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/account/delete') {
    const body = await readBody(req);
    const password = String(body.password || '');
    if (!passwordMatches(user, password)) {
      return send(res, 400, { error: 'Password is wrong.' });
    }
    leaveGroup(user);
    delete db.checkins[user.id];
    for (const [token, userId] of Object.entries(db.sessions)) {
      if (userId === user.id) delete db.sessions[token];
    }
    db.users = db.users.filter((u) => u.id !== user.id);
    saveDb();
    res.setHeader('Set-Cookie', `sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${cookieAttrs(req)}`);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Not found.' });
}

// ---------- static files ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url.pathname);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: 'Server error.' });
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set KEEPIT_PORT to a free port.`);
  } else {
    console.error(`Server failed to start: ${err.message}`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  console.log(`Keep It is running at http://${shown}:${PORT}`);
});
