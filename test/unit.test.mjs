// Backend tests for server.js. Each test starts its own server on a free port
// with a temporary data file, so the tests never touch ./data.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'server.js');

// ---------- dates relative to the real current date ----------

const U = new Date();
function utc(offset = 0) {
  return new Date(Date.UTC(U.getUTCFullYear(), U.getUTCMonth(), U.getUTCDate() + offset))
    .toISOString()
    .slice(0, 10);
}
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- server helpers ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startServer(port, dataFile, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, KEEPIT_PORT: String(port), KEEPIT_DATA: dataFile, HOST: '127.0.0.1', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server did not start in time. stdout=${out} stderr=${err}`));
    }, 8000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('running')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${err}`));
    });
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 2000).unref();
  });
}

async function withServer(fn, seed, extraEnv) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepit-test-'));
  const dataFile = path.join(dir, 'data.json');
  if (seed) fs.writeFileSync(dataFile, JSON.stringify(seed, null, 2));
  const child = await startServer(port, dataFile, extraEnv);
  try {
    await fn({ base: `http://127.0.0.1:${port}`, dataFile });
  } finally {
    await stopServer(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- tiny HTTP client with a cookie jar ----------

function client(base, { localDate } = {}) {
  let cookie = '';
  const call = async (method, urlPath, body, headers = {}) => {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookie) h.Cookie = cookie;
    if (localDate) h['X-Local-Date'] = localDate;
    const res = await fetch(base + urlPath, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const m = /^sid=([^;]*)/.exec(c);
      if (m) cookie = m[1] ? `sid=${m[1]}` : '';
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* empty or non-JSON body */
    }
    return { status: res.status, data };
  };
  return {
    call,
    getCookie: () => cookie,
    setCookie: (v) => {
      cookie = v;
    },
  };
}

// ---------- seeded data helpers ----------

function seedUser({ id, username, password, groupId = null, goal = '', goalStart = null, createdAt }) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id,
    username,
    salt,
    passwordHash: crypto.scryptSync(password, salt, 32).toString('hex'),
    groupId,
    goal,
    goalStart,
    createdAt,
  };
}

// ---------- tests ----------

test('scoring: points, streak, longest and missed from a seeded history', async () => {
  // 7 days ago: kept x3, missed x2, kept x2. Bob is the same, plus today.
  const kept = [utc(-7), utc(-6), utc(-5), utc(-2), utc(-1)];
  const seed = {
    users: [
      seedUser({
        id: 'ua',
        username: 'alice',
        password: 'secret1',
        groupId: 'g1',
        goal: 'Walk daily',
        goalStart: utc(-7),
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
      seedUser({
        id: 'ub',
        username: 'bob',
        password: 'secret2',
        groupId: 'g1',
        goal: 'Read daily',
        goalStart: utc(-7),
        createdAt: '2026-01-02T00:00:00.000Z',
      }),
    ],
    groups: [
      {
        id: 'g1',
        name: 'The Quitters',
        stake: 'Coffee',
        code: 'ABC234',
        ownerId: 'ua',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    checkins: { ua: kept, ub: [...kept, utc(0)] },
    sessions: { tokenA: 'ua', tokenB: 'ub' },
  };

  await withServer(async ({ base }) => {
    const alice = client(base, { localDate: utc(0) });
    alice.setCookie('sid=tokenA');
    const bob = client(base, { localDate: utc(0) });
    bob.setCookie('sid=tokenB');

    const a = await alice.call('GET', '/api/state');
    assert.equal(a.status, 200);
    assert.equal(a.data.today, utc(0));
    assert.equal(a.data.goal, 'Walk daily');

    // Alice: 3 kept, 2 missed, 2 kept, today not done yet.
    assert.equal(a.data.me.points, 3 * 10 - 2 * 5 + 2 * 10); // 40
    assert.equal(a.data.me.streak, 2);
    assert.equal(a.data.me.longest, 3);
    assert.equal(a.data.me.missed, 2);
    assert.equal(a.data.me.todayDone, false);
    assert.equal(a.data.me.hasGoal, true);

    // History: 14 entries; today is pending, the 2 missed days and kept days line up.
    const hist = a.data.me.history;
    assert.equal(hist.length, 14);
    assert.equal(hist[13].date, utc(0));
    assert.equal(hist[13].state, 'pending');
    const byDate = Object.fromEntries(hist.map((h) => [h.date, h.state]));
    assert.equal(byDate[utc(-7)], 'done');
    assert.equal(byDate[utc(-4)], 'missed');
    assert.equal(byDate[utc(-3)], 'missed');
    assert.equal(byDate[utc(-1)], 'done');
    assert.equal(byDate[utc(-13)], 'none'); // before the goal started
    assert.equal(byDate[utc(0)], 'pending');

    // Group shape
    assert.equal(a.data.group.isOwner, true);
    assert.equal(a.data.group.memberCount, 2);
    assert.equal(a.data.group.code, 'ABC234');

    // Leaderboard: Bob leads because today's check-in counts.
    const lb = a.data.leaderboard;
    assert.equal(lb.length, 2);
    assert.equal(lb[0].username, 'bob');
    assert.equal(lb[0].points, 50);
    assert.equal(lb[0].streak, 3);
    assert.equal(lb[0].longest, 3);
    assert.equal(lb[0].missed, 2);
    assert.equal(lb[0].todayDone, true);
    assert.equal(lb[0].isMe, false);
    assert.equal(lb[0].isOwner, false);
    assert.equal('history' in lb[0], false); // omitted from leaderboard entries

    assert.equal(lb[1].username, 'alice');
    assert.equal(lb[1].points, 40);
    assert.equal(lb[1].isMe, true);
    assert.equal(lb[1].isOwner, true);

    // Bob's own view
    const b = await bob.call('GET', '/api/state');
    assert.equal(b.status, 200);
    assert.equal(b.data.me.points, 50);
    assert.equal(b.data.me.streak, 3);
    assert.equal(b.data.me.longest, 3);
    assert.equal(b.data.me.todayDone, true);
    assert.equal(b.data.me.history[13].state, 'done');
  }, seed);
});

test('API flow: accounts, leagues, goals, check-ins, ownership and deletion', async () => {
  await withServer(async ({ base }) => {
    const alice = client(base, { localDate: utc(0) });

    // Health needs no login
    const health = await fetch(base + '/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    // Unauthenticated state
    assert.equal((await alice.call('GET', '/api/state')).status, 401);

    // Register validation
    assert.equal((await alice.call('POST', '/api/register', { username: 'a', password: 'secret1' })).status, 400);
    assert.equal((await alice.call('POST', '/api/register', { username: 'al ice', password: 'secret1' })).status, 400);
    assert.equal((await alice.call('POST', '/api/register', { username: 'alice', password: '12345' })).status, 400);
    assert.equal(
      (await alice.call('POST', '/api/register', { username: 'alice', password: 'x'.repeat(73) })).status,
      400
    );
    assert.equal((await alice.call('POST', '/api/register', { username: 'alice', password: 'secret1' })).status, 200);
    const stranger = client(base, { localDate: utc(0) });
    assert.equal((await stranger.call('POST', '/api/register', { username: 'ALICE', password: 'secret1' })).status, 409);

    // Login validation
    assert.equal((await stranger.call('POST', '/api/login', { username: 'alice', password: 'wrong-pw' })).status, 401);
    assert.equal((await stranger.call('POST', '/api/login', { username: 'nobody', password: 'secret1' })).status, 401);

    // Fresh state
    let s = await alice.call('GET', '/api/state');
    assert.equal(s.status, 200);
    assert.equal(s.data.group, null);
    assert.equal(s.data.goal, '');
    assert.equal(s.data.me.hasGoal, false);
    assert.equal(s.data.me.points, 0);
    assert.equal(s.data.me.missed, 0);
    assert.deepEqual(s.data.leaderboard, []);

    // Goal validation and first goal
    assert.equal((await alice.call('PUT', '/api/goal', { goal: 'ab' })).status, 400);
    assert.equal((await alice.call('POST', '/api/checkin')).status, 400); // no goal yet
    assert.equal((await alice.call('PUT', '/api/goal', { goal: '  Walk 10 minutes after lunch  ' })).status, 200);
    s = await alice.call('GET', '/api/state');
    assert.equal(s.data.goal, 'Walk 10 minutes after lunch');
    assert.equal(s.data.me.hasGoal, true);
    assert.equal(s.data.me.points, 0);
    assert.equal(s.data.me.missed, 0);
    assert.equal(s.data.me.history[13].state, 'pending');

    // Check in, then refuse a second one
    assert.equal((await alice.call('POST', '/api/checkin')).status, 200);
    assert.equal((await alice.call('POST', '/api/checkin')).status, 400);
    s = await alice.call('GET', '/api/state');
    assert.equal(s.data.me.points, 10);
    assert.equal(s.data.me.streak, 1);
    assert.equal(s.data.me.todayDone, true);

    // League creation validation
    assert.equal((await alice.call('POST', '/api/group/create', { name: 'A' })).status, 400);
    assert.equal((await alice.call('POST', '/api/group/create', { name: 'The Quitters', stake: 'x'.repeat(61) })).status, 400);
    assert.equal((await alice.call('POST', '/api/group/create', { name: 'The Quitters', stake: 'Coffee' })).status, 200);
    assert.equal((await alice.call('POST', '/api/group/create', { name: 'Another' })).status, 400); // already in a league

    s = await alice.call('GET', '/api/state');
    assert.equal(s.data.group.isOwner, true);
    assert.equal(s.data.group.memberCount, 1);
    assert.match(s.data.group.code, /^[A-Z2-9]{6}$/);
    const code = s.data.group.code;

    // Bob joins with a lower-case code
    const bob = client(base, { localDate: utc(0) });
    assert.equal((await bob.call('POST', '/api/register', { username: 'bob', password: 'secret2' })).status, 200);
    assert.equal((await bob.call('POST', '/api/group/join', { code: '' })).status, 404);
    assert.equal((await bob.call('POST', '/api/group/join', { code: 'NOPE23' })).status, 404);
    assert.equal((await bob.call('POST', '/api/group/join', { code: code.toLowerCase() })).status, 200);
    assert.equal((await bob.call('POST', '/api/group/join', { code })).status, 400); // already joined
    assert.equal((await bob.call('POST', '/api/group/create', { name: 'Bob League' })).status, 400);

    // Bob cannot check in before setting a goal
    assert.equal((await bob.call('POST', '/api/checkin')).status, 400);
    assert.equal((await bob.call('PUT', '/api/goal', { goal: 'Read 5 pages' })).status, 200);
    assert.equal((await bob.call('POST', '/api/checkin')).status, 200);

    // Tie on points and streak: sorted by username ascending
    s = await bob.call('GET', '/api/state');
    assert.equal(s.data.group.isOwner, false);
    assert.equal(s.data.group.memberCount, 2);
    assert.deepEqual(
      s.data.leaderboard.map((e) => e.username),
      ['alice', 'bob']
    );
    assert.equal(s.data.leaderboard.find((e) => e.isMe).username, 'bob');
    assert.equal(s.data.leaderboard.find((e) => e.isOwner).username, 'alice');

    // League settings: only the owner
    assert.equal((await bob.call('PATCH', '/api/group', { name: 'Hijack' })).status, 403);
    assert.equal((await alice.call('PATCH', '/api/group', { name: 'X' })).status, 400);
    assert.equal((await alice.call('PATCH', '/api/group', { stake: 'y'.repeat(61) })).status, 400);
    assert.equal((await alice.call('PATCH', '/api/group', { name: 'New Name' })).status, 200);
    s = await bob.call('GET', '/api/state');
    assert.equal(s.data.group.name, 'New Name');
    assert.equal(s.data.group.stake, 'Coffee');
    assert.equal((await alice.call('PATCH', '/api/group', { stake: '' })).status, 200);
    s = await bob.call('GET', '/api/state');
    assert.equal(s.data.group.stake, '');

    // Wrong password on change is rejected
    assert.equal(
      (await alice.call('POST', '/api/account/password', { currentPassword: 'nope', newPassword: 'newpass1' })).status,
      400
    );
    assert.equal(
      (await alice.call('POST', '/api/account/password', { currentPassword: 'secret1', newPassword: '123' })).status,
      400
    );

    // Alice gets a second session, then changes her password
    const alicePhone = client(base, { localDate: utc(0) });
    assert.equal((await alicePhone.call('POST', '/api/login', { username: 'alice', password: 'secret1' })).status, 200);
    assert.equal((await alicePhone.call('GET', '/api/state')).status, 200);

    assert.equal(
      (await alice.call('POST', '/api/account/password', { currentPassword: 'secret1', newPassword: 'newpass1' }))
        .status,
      200
    );
    assert.equal((await alice.call('GET', '/api/state')).status, 200); // current session kept
    assert.equal((await alicePhone.call('GET', '/api/state')).status, 401); // other session signed out
    const fresh = client(base, { localDate: utc(0) });
    assert.equal((await fresh.call('POST', '/api/login', { username: 'alice', password: 'secret1' })).status, 401);
    assert.equal((await fresh.call('POST', '/api/login', { username: 'alice', password: 'newpass1' })).status, 200);

    // Logout ends the session
    assert.equal((await fresh.call('POST', '/api/logout')).status, 200);
    assert.equal((await fresh.call('GET', '/api/state')).status, 401);

    // Alice leaves: Bob becomes owner, Alice has no league
    assert.equal((await alice.call('POST', '/api/group/leave')).status, 200);
    assert.equal((await alice.call('POST', '/api/group/leave')).status, 400);
    s = await alice.call('GET', '/api/state');
    assert.equal(s.data.group, null);
    s = await bob.call('GET', '/api/state');
    assert.equal(s.data.group.isOwner, true);
    assert.equal(s.data.group.memberCount, 1);
    assert.equal((await bob.call('PATCH', '/api/group', { name: 'Bob League' })).status, 200);

    // Bob deletes his account: wrong password rejected, then deleted
    assert.equal((await bob.call('POST', '/api/account/delete', { password: 'wrong-pw' })).status, 400);
    assert.equal((await bob.call('POST', '/api/account/delete', { password: 'secret2' })).status, 200);
    assert.equal((await bob.call('GET', '/api/state')).status, 401);
    assert.equal((await bob.call('POST', '/api/login', { username: 'bob', password: 'secret2' })).status, 401);

    // The league had no members left, so its code is gone
    assert.equal((await alice.call('POST', '/api/group/join', { code })).status, 404);
  });
});

test('X-Local-Date: a near date is used, far or invalid dates are ignored', async () => {
  await withServer(async ({ base }) => {
    const near = client(base, { localDate: utc(0) });
    assert.equal((await near.call('POST', '/api/register', { username: 'carol', password: 'secret3' })).status, 200);

    // Accepted: matches the server UTC date
    let s = await near.call('GET', '/api/state');
    assert.equal(s.data.today, utc(0));

    // Accepted: one day ahead (e.g. user is east of UTC)
    const ahead = client(base, { localDate: utc(1) });
    ahead.setCookie(near.getCookie());
    s = await ahead.call('GET', '/api/state');
    assert.equal(s.data.today, utc(1));

    // Rejected: 5 days away -> server local date
    const far = client(base, { localDate: utc(5) });
    far.setCookie(near.getCookie());
    s = await far.call('GET', '/api/state');
    assert.equal(s.data.today, localToday());

    // Rejected: not a real calendar date
    const bad = client(base, { localDate: '2026-02-31' });
    bad.setCookie(near.getCookie());
    s = await bad.call('GET', '/api/state');
    assert.equal(s.data.today, localToday());

    // The accepted date is the one used for goal start and check-in
    const user = client(base, { localDate: utc(1) });
    user.setCookie(near.getCookie());
    assert.equal((await user.call('PUT', '/api/goal', { goal: 'Stretch every morning' })).status, 200);
    assert.equal((await user.call('POST', '/api/checkin')).status, 200);
    s = await user.call('GET', '/api/state');
    assert.equal(s.data.today, utc(1));
    assert.equal(s.data.me.todayDone, true);
    assert.equal(s.data.me.points, 10);
    assert.equal(s.data.me.streak, 1);
    assert.equal(s.data.me.history[13].date, utc(1));
    assert.equal(s.data.me.history[13].state, 'done');

    // The same check-in is not double-counted on the server's next day view
    const same = client(base, { localDate: utc(1) });
    same.setCookie(near.getCookie());
    assert.equal((await same.call('POST', '/api/checkin')).status, 400);
  });
});

test('rate limit: failed logins are blocked after 10 tries in the window', async () => {
  await withServer(async ({ base }) => {
    const c = client(base);
    assert.equal((await c.call('POST', '/api/register', { username: 'dave', password: 'secret4' })).status, 200);

    // 9 failures do not block, and a success resets the counter
    for (let i = 0; i < 9; i++) {
      const r = await c.call('POST', '/api/login', { username: 'dave', password: 'wrong-pw' });
      assert.equal(r.status, 401);
      assert.equal(r.data.error, 'Wrong username or password.');
    }
    assert.equal((await c.call('POST', '/api/login', { username: 'dave', password: 'secret4' })).status, 200);

    // 10 more failures (unknown users count too), then everything is blocked
    for (let i = 0; i < 10; i++) {
      const r = await c.call('POST', '/api/login', { username: i % 2 ? 'ghost' : 'dave', password: 'wrong-pw' });
      assert.equal(r.status, 401);
    }
    const blocked = await c.call('POST', '/api/login', { username: 'dave', password: 'secret4' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.error, 'Too many tries. Wait a few minutes.');
  });
});

test('trusted proxy: limiter uses the last X-Forwarded-For entry and HTTPS cookies are Secure', async () => {
  await withServer(
    async ({ base }) => {
      // Register through a TLS proxy: the session cookie must be Secure.
      const reg = await fetch(base + '/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ username: 'pete', password: 'secret5' }),
      });
      assert.equal(reg.status, 200);
      assert.match(reg.headers.getSetCookie().join(';'), /;\s*Secure/i);

      // Ten wrong tries behind one client address (the last XFF entry) block that address.
      const c = client(base);
      const viaProxy = (ip, spoof) => ({ 'X-Forwarded-For': `${spoof}, ${ip}` });
      for (let i = 0; i < 10; i++) {
        const r = await c.call('POST', '/api/login', { username: 'pete', password: 'wrong-pw' }, viaProxy('198.51.100.7', '10.0.0.' + i));
        assert.equal(r.status, 401);
      }
      const blocked = await c.call('POST', '/api/login', { username: 'pete', password: 'secret5' }, viaProxy('198.51.100.7', '10.0.0.99'));
      assert.equal(blocked.status, 429);

      // Another client address is not blocked, even with a faked first XFF entry.
      const other = await c.call('POST', '/api/login', { username: 'pete', password: 'secret5' }, viaProxy('198.51.100.8', '198.51.100.7'));
      assert.equal(other.status, 200);
    },
    undefined,
    { KEEPIT_TRUST_PROXY: '1' }
  );
});
