import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { DEMO_HOST, hostWithRoom, startServer } from './helpers.js';

describe('development server (demo mode, sign-up open)', () => {
  let server;
  before(async () => {
    server = await startServer();
  });
  after(() => server.stop());

  test('state-changing API calls need the X-Requested-With header', async () => {
    const res = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(DEMO_HOST),
    });
    assert.equal(res.status, 403);
  });

  test('API errors are JSON: unknown route, malformed body', async () => {
    const c = server.client();
    const missing = await c.get('/api/does-not-exist');
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.json, { error: 'Not found.' });

    const malformed = await c.post('/api/auth/login', '{not json');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.error, 'Request body is not valid JSON.');
  });

  test('sign-in sets an HttpOnly session and /me reflects it; sign-out ends it', async () => {
    const c = server.client();
    assert.equal((await c.get('/api/auth/me')).json.authenticated, false);

    const bad = await c.post('/api/auth/login', { email: DEMO_HOST.email, password: 'wrong-password-1' });
    assert.equal(bad.status, 401);

    const login = await c.post('/api/auth/login', DEMO_HOST);
    assert.equal(login.status, 200);
    assert.match(login.headers.getSetCookie().join(';'), /vm_session=.+HttpOnly/i);
    assert.equal(login.json.session.role, 'host');
    assert.ok(!('passwordHash' in login.json.session));

    const me = await c.get('/api/auth/me');
    assert.equal(me.json.authenticated, true);
    assert.equal(me.json.session.email, DEMO_HOST.email);

    await c.post('/api/auth/logout');
    assert.equal((await c.get('/api/auth/me')).json.authenticated, false);
    assert.equal((await c.get('/api/rooms')).status, 401);
  });

  test('registration validates input and refuses duplicate emails', async () => {
    const c = server.client();
    const weak = await c.post('/api/auth/register', { name: 'Weak Pw', email: 'weak@example.test', password: 'short', role: 'host' });
    assert.equal(weak.status, 400);
    const ok = await c.post('/api/auth/register', { name: 'New Host', email: 'New.Host@Example.test', password: 'Sturdy-pass-1', role: 'host' });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.session.email, 'new.host@example.test');
    const dup = await server.client().post('/api/auth/register', { name: 'Again', email: 'new.host@example.test', password: 'Sturdy-pass-1', role: 'host' });
    assert.equal(dup.status, 409);
  });

  test('a host only sees their own rooms and their own account activity', async () => {
    const { host: hostA, room } = await hostWithRoom(server, { title: 'Host A Private Review' });

    const hostB = server.client();
    const reg = await hostB.post('/api/auth/register', { name: 'Host B', email: 'host-b@example.test', password: 'Sturdy-pass-1', role: 'host' });
    assert.equal(reg.status, 201);

    const listB = await hostB.get('/api/rooms');
    assert.deepEqual(listB.json.rooms, []);
    assert.ok(listB.json.auditLogs.every((l) => !/host@vaultmeet\.local|Host A Private Review/.test(l.detail)));
    assert.ok(listB.json.auditLogs.some((l) => l.event === 'auth.registered'), 'own account events are shown');

    const listA = await hostA.get('/api/rooms');
    assert.ok(listA.json.rooms.some((r) => r.id === room.id));
    assert.ok(
      listA.json.auditLogs.every((l) => !/host-b@example\.test/.test(l.detail)),
      "another host's email must not appear in this host's activity log"
    );

    // Host B cannot manage host A's room.
    assert.equal((await hostB.patch(`/api/rooms/${room.id}`, { locked: true })).status, 403);
    assert.equal((await hostB.post(`/api/rooms/${room.id}/codes`, {})).status, 403);
    assert.equal((await hostB.get(`/api/rooms/${room.id}/audit`)).status, 403);
    assert.equal((await hostB.delete(`/api/rooms/${room.id}`)).status, 403);
  });

  test('a client account is not shown a directory of rooms', async () => {
    await hostWithRoom(server, { title: 'Confidential Session' });
    const c = server.client();
    const reg = await c.post('/api/auth/register', { name: 'Client Account', email: 'client-acct@example.test', password: 'Sturdy-pass-1', role: 'client' });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.session.role, 'client');
    assert.deepEqual((await c.get('/api/rooms')).json, { rooms: [], auditLogs: [] });
    assert.equal((await c.post('/api/rooms', { title: 'Not Allowed' })).status, 403);
  });

  test('a single-use invite: previews do not consume it, one person redeems it, others are refused', async () => {
    const { host, room } = await hostWithRoom(server);
    const issued = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60, label: 'Dana Client' });
    const code = issued.json.rawCode;
    assert.match(code, /^VM-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(!JSON.stringify(issued.json.code).includes(code), 'only a masked hint is stored and listed');

    // A link unfurler (or the invitee) can look as often as it likes.
    for (let i = 0; i < 3; i++) {
      const preview = await server.client().get(`/api/auth/invite/${code}`);
      assert.equal(preview.status, 200);
      assert.equal(preview.json.suggestedName, 'Dana Client');
      assert.equal(preview.json.room.id, room.id);
    }

    const guest = server.client();
    const redeemed = await guest.post('/api/auth/redeem-code', { code: code.toLowerCase(), displayName: 'Dana' });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.json.session.authMethod, 'one-time-code');
    assert.equal(redeemed.json.session.allowedRoomId, room.id);

    const stranger = server.client();
    assert.equal((await stranger.get(`/api/auth/invite/${code}`)).status, 410);
    assert.equal((await stranger.post('/api/auth/redeem-code', { code, displayName: 'Mallory' })).status, 401);

    // The same browser can reopen its own link (page refresh).
    assert.equal((await guest.get(`/api/auth/invite/${code}`)).status, 200);
    assert.equal((await guest.post('/api/auth/redeem-code', { code, displayName: 'Dana' })).status, 200);

    // An invite session is scoped to its one room and has no host powers.
    const other = await host.post('/api/rooms', { title: 'Other Room' });
    assert.equal((await guest.get(`/api/rooms/lookup/${other.json.room.code}`)).status, 403);
    assert.equal((await guest.post('/api/rooms', { title: 'Nope' })).status, 403);
    assert.equal((await guest.post(`/api/rooms/${room.id}/codes`, {})).status, 403);
  });

  test('canceled links stop working; reusable links admit several people', async () => {
    const { host, room } = await hostWithRoom(server);
    const single = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60 });
    const revoked = await host.delete(`/api/rooms/${room.id}/codes/${single.json.code.id}`);
    assert.equal(revoked.json.code.status, 'revoked');
    assert.equal((await server.client().post('/api/auth/redeem-code', { code: single.json.rawCode, displayName: 'Late' })).status, 401);

    const shared = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60, reusable: true });
    for (const name of ['First Guest', 'Second Guest']) {
      const r = await server.client().post('/api/auth/redeem-code', { code: shared.json.rawCode, displayName: name });
      assert.equal(r.status, 200);
    }
    const listed = await host.get(`/api/rooms/${room.id}/codes`);
    const sharedRow = listed.json.codes.find((c) => c.id === shared.json.code.id);
    assert.equal(sharedRow.useCount, 2);
    assert.equal(sharedRow.status, 'active');
    const mine = (await host.get('/api/rooms')).json.rooms.find((r) => r.id === room.id);
    assert.equal(mine.activeCodeCount, 1, 'a reusable link that has been used still counts as active');
  });

  test('a locked meeting refuses new invite redemptions', async () => {
    const { host, room } = await hostWithRoom(server);
    const issued = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60 });
    await host.patch(`/api/rooms/${room.id}`, { locked: true });
    assert.equal((await server.client().post('/api/auth/redeem-code', { code: issued.json.rawCode, displayName: 'Locked Out' })).status, 423);
  });

  test('a missing build asset is a 404, not the app shell', async (t) => {
    const index = await fetch(`${server.baseUrl}/`);
    if (!(index.headers.get('content-type') || '').includes('text/html')) {
      t.skip('client is not built');
      return;
    }
    const res = await fetch(`${server.baseUrl}/assets/removed-by-a-deploy.js`);
    assert.equal(res.status, 404);
    assert.ok(!(res.headers.get('content-type') || '').includes('text/html'));
    const csp = index.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/, 'no inline scripts allowed');
    assert.ok(!/connect-src[^;]*\swss?:(\s|;|$)/.test(csp), 'connect-src is not open to every WebSocket host');
  });
});

describe('production server with default settings', () => {
  let server;
  before(async () => {
    server = await startServer({ NODE_ENV: 'production' });
  });
  after(() => server.stop());

  test('the demo host can sign in and run a meeting', async () => {
    const me = await server.client().get('/api/auth/me');
    assert.equal(me.json.demoMode, true, 'the sign-in page shows the demo button');
    assert.equal(me.json.allowSignup, false);

    const host = server.client({ 'X-Forwarded-For': '203.0.113.10' });
    const login = await host.post('/api/auth/login', DEMO_HOST);
    assert.equal(login.status, 200);
    assert.equal(login.json.session.role, 'host');
    const created = await host.post('/api/rooms', { title: 'Demo In Production' });
    assert.equal(created.status, 201);
    const invite = await host.post(`/api/rooms/${created.json.room.id}/codes`, { ttlMinutes: 60 });
    assert.equal(invite.status, 201);
    assert.match(server.output(), /demo host password is public/);
  });
});

describe('production server with DEMO_MODE=false', () => {
  let server;
  const bootstrap = { email: 'owner@example.test', password: 'Owner-pass-2026', name: 'Site Owner' };
  before(async () => {
    server = await startServer({
      NODE_ENV: 'production',
      DEMO_MODE: 'false',
      BOOTSTRAP_HOST_EMAIL: bootstrap.email,
      BOOTSTRAP_HOST_PASSWORD: bootstrap.password,
      BOOTSTRAP_HOST_NAME: bootstrap.name,
      ICE_SERVERS_JSON: JSON.stringify([
        { urls: 'stun:stun.example.test:3478' },
        { urls: 'turn:turn.example.test:3478', username: 'static-user', credential: 'static-secret' },
      ]),
      TURN_URLS: 'turn:relay.example.test:3478',
      TURN_SHARED_SECRET: 'integration-secret',
    });
  });
  after(() => server.stop());

  test('the published demo password does not work once demo mode is turned off', async () => {
    const res = await server.client().post('/api/auth/login', DEMO_HOST);
    assert.equal(res.status, 401);
    const me = await server.client().get('/api/auth/me');
    assert.equal(me.json.demoMode, false);
    assert.equal(me.json.allowSignup, false);
  });

  test('strangers cannot create accounts', async () => {
    for (const role of ['host', 'client']) {
      const res = await server.client().post('/api/auth/register', { name: 'Stranger', email: `stranger-${role}@example.test`, password: 'Sturdy-pass-1', role });
      assert.equal(res.status, 403);
    }
  });

  test('the configured host account exists and can sign in', async () => {
    const c = server.client();
    const res = await c.post('/api/auth/login', { email: bootstrap.email, password: bootstrap.password });
    assert.equal(res.status, 200);
    assert.equal(res.json.session.role, 'host');
    assert.equal(res.json.session.displayName, bootstrap.name);
    assert.equal((await c.post('/api/rooms', { title: 'Client Review' })).status, 201);
    const db = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'vaultmeet-db.json'), 'utf8'));
    assert.ok(!JSON.stringify(db).includes(bootstrap.password), 'the password is stored only as a hash');
    assert.equal(db.users.length, 1, 'no demo accounts were seeded');
  });

  test('TURN credentials are withheld until there is a session', async () => {
    const hasSecret = (servers) => servers.some((s) => s.credential || s.username);
    const anon = server.client();
    assert.equal(hasSecret((await anon.get('/api/config')).json.iceServers), false);
    assert.equal(hasSecret((await anon.get('/api/auth/me')).json.iceServers), false);

    const host = server.client();
    const login = await host.post('/api/auth/login', { email: bootstrap.email, password: bootstrap.password });
    const servers = login.json.iceServers;
    assert.ok(servers.some((s) => s.credential === 'static-secret'));
    const ephemeral = servers.find((s) => Array.isArray(s.urls));
    assert.equal(ephemeral.username.split(':')[1], login.json.session.id);
    assert.equal(
      ephemeral.credential,
      crypto.createHmac('sha1', 'integration-secret').update(ephemeral.username).digest('base64')
    );
    assert.equal(hasSecret((await host.get('/api/config')).json.iceServers), true);

    // An invite preview is public (anyone holding the link); redeeming it yields the credentials.
    const room = (await host.post('/api/rooms', { title: 'TURN Check' })).json.room;
    const code = (await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60 })).json.rawCode;
    const guest = server.client();
    assert.equal(hasSecret((await guest.get(`/api/auth/invite/${code}`)).json.iceServers), false);
    const redeemed = await guest.post('/api/auth/redeem-code', { code, displayName: 'Guest' });
    assert.equal(hasSecret(redeemed.json.iceServers), true);
  });

  test('rotating a forged X-Forwarded-For does not dodge the sign-in limit', async () => {
    // Behind one trusted proxy the header arrives as "<whatever the caller sent>, <address the proxy saw>".
    const statuses = [];
    for (let i = 0; i < 16; i++) {
      const c = server.client({ 'X-Forwarded-For': `10.77.${i}.1, 203.0.113.50` });
      statuses.push((await c.post('/api/auth/login', { email: bootstrap.email, password: `guess-${i}-x` })).status);
    }
    assert.deepEqual(statuses.slice(0, 12), Array(12).fill(401));
    assert.ok(statuses.slice(12).every((s) => s === 429), `expected lockout after 12 attempts, got ${statuses}`);

    // A different real client is not locked out by it.
    const elsewhere = server.client({ 'X-Forwarded-For': '203.0.113.99' });
    assert.equal((await elsewhere.post('/api/auth/login', { email: bootstrap.email, password: bootstrap.password })).status, 200);
  });

  test('wrong invite codes are rate limited, and a working link does not reset the count', async () => {
    const host = server.client({ 'X-Forwarded-For': '203.0.113.130' });
    await host.post('/api/auth/login', { email: bootstrap.email, password: bootstrap.password });
    const room = (await host.post('/api/rooms', { title: 'Limiter Check' })).json.room;
    const good = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60, reusable: true });
    const attacker = server.client({ 'X-Forwarded-For': '203.0.113.131' });
    const statuses = [];
    for (let i = 0; i < 20; i++) {
      // Redeem the known-good link in between guesses, as someone probing for other links might.
      if (i === 7) await attacker.post('/api/auth/redeem-code', { code: good.json.rawCode, displayName: 'Probe' });
      statuses.push((await attacker.post('/api/auth/redeem-code', { code: 'VM-AAAA-AAAA', displayName: 'Probe' })).status);
    }
    assert.equal(statuses.filter((s) => s === 401).length, 15, 'exactly the 15 allowed wrong guesses get through');
    assert.ok(statuses.slice(15).every((s) => s === 429));
  });

  test('session cookie is marked Secure when the proxy reports HTTPS', async () => {
    const c = server.client({ 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.120' });
    const res = await c.post('/api/auth/login', { email: bootstrap.email, password: bootstrap.password });
    assert.match(res.headers.getSetCookie().join(';'), /;\s*Secure/i);
  });
});

describe('startup safety', () => {
  test('an unreadable database file is set aside, not overwritten', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultmeet-corrupt-'));
    fs.writeFileSync(path.join(dataDir, 'vaultmeet-db.json'), '{"users": [ {"email": "real-user@example.test"', 'utf8');
    const server = await startServer({ DATA_DIR: dataDir });
    try {
      const files = fs.readdirSync(dataDir);
      const kept = files.find((f) => f.includes('.corrupt-'));
      assert.ok(kept, `expected the damaged file to be kept, found: ${files}`);
      assert.match(fs.readFileSync(path.join(dataDir, kept), 'utf8'), /real-user@example\.test/);
      assert.match(server.output(), /Could not read the database file/);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('changes made right before shutdown are still there after a restart', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultmeet-restart-'));
    try {
      const first = await startServer({ DATA_DIR: dataDir });
      const host = first.client();
      await host.post('/api/auth/login', DEMO_HOST);
      const created = await host.post('/api/rooms', { title: 'Saved At Shutdown' });
      assert.equal(created.status, 201);
      await first.stop(); // SIGTERM straight after the write was queued

      const second = await startServer({ DATA_DIR: dataDir });
      try {
        // The session cookie from before the restart still works, and the room is there.
        const again = second.client();
        again.cookie = host.cookie;
        const rooms = (await again.get('/api/rooms')).json.rooms;
        assert.ok(rooms.some((r) => r.title === 'Saved At Shutdown'));
        assert.deepEqual(
          fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')),
          [],
          'no half-written temp files are left behind'
        );
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('demo accounts left in a database are locked once demo mode is off', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultmeet-demo-'));
    try {
      const dev = await startServer({ DATA_DIR: dataDir }); // seeds the demo accounts
      const demoHost = dev.client();
      assert.equal((await demoHost.post('/api/auth/login', DEMO_HOST)).status, 200);
      await dev.stop();

      const prod = await startServer({ DATA_DIR: dataDir, NODE_ENV: 'production', DEMO_MODE: 'false' });
      try {
        assert.equal((await prod.client().post('/api/auth/login', DEMO_HOST)).status, 401);
        const stale = prod.client();
        stale.cookie = demoHost.cookie;
        assert.equal((await stale.get('/api/auth/me')).json.authenticated, false, 'old demo sessions are ended');
        assert.match(prod.output(), /contains demo accounts/);
      } finally {
        await prod.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a weak bootstrap password stops the server from starting', async () => {
    await assert.rejects(
      startServer({ NODE_ENV: 'production', BOOTSTRAP_HOST_EMAIL: 'owner@example.test', BOOTSTRAP_HOST_PASSWORD: 'short' }),
      /BOOTSTRAP_HOST_PASSWORD was rejected/
    );
  });
});
