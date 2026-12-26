import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';

// config.js reads the environment once at import time.
process.env.NODE_ENV = 'production';
process.env.TRUST_PROXY = '1';
process.env.ICE_SERVERS_JSON = JSON.stringify([
  { urls: 'stun:stun.example.test:3478' },
  { urls: 'turn:turn.example.test:3478', username: 'static-user', credential: 'static-secret' },
]);
process.env.TURN_URLS = 'turn:relay.example.test:3478,turns:relay.example.test:5349';
process.env.TURN_SHARED_SECRET = 'shared-secret-for-tests';

const { config, getIceServersFor } = await import('../server/config.js');
const security = await import('../server/security.js');

test('production defaults: demo login stays on, open sign-up is off', () => {
  assert.equal(config.demoMode, true);
  assert.equal(config.allowSignup, false);
  assert.equal(config.trustProxyHops, 1);
});

test('passwords hash and verify, and a missing account never verifies', async () => {
  const hash = await security.hashPassword('correct horse 9');
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await security.verifyPassword('correct horse 9', hash), true);
  assert.equal(await security.verifyPassword('wrong horse 9', hash), false);
  assert.equal(await security.verifyPassword('anything', undefined), false);
  assert.equal(await security.verifyPassword('anything', 'not-a-hash'), false);
  assert.equal(await security.verifyPassword('correct horse 9', security.hashPasswordSync('correct horse 9')), true);
});

test('access codes normalize from links, spacing and case', () => {
  assert.equal(security.normalizeAccessCode('vm-4k9p-7x2q'), 'VM-4K9P-7X2Q');
  assert.equal(security.normalizeAccessCode('4K9P 7X2Q'), 'VM-4K9P-7X2Q');
  assert.equal(security.normalizeAccessCode('VM-4K9P-7X2'), null);
  assert.equal(security.normalizeAccessCode('VM-4K9P-7X2O'), null, 'O is not in the code alphabet');
  assert.equal(security.normalizeAccessCode(12345678), null);
  const generated = security.generateOneTimeCode();
  assert.equal(security.normalizeAccessCode(generated), generated);
});

test('client address ignores X-Forwarded-For entries the caller could have invented', () => {
  const viaProxy = (xff) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '10.0.0.5' } });
  // One trusted proxy: the address it saw is the last entry, whatever came before.
  assert.equal(security.getClientIp(viaProxy('203.0.113.9')), '203.0.113.9');
  assert.equal(security.getClientIp(viaProxy('1.2.3.4, 203.0.113.9')), '203.0.113.9');
  assert.equal(security.getClientIp(viaProxy('9.9.9.9, 8.8.8.8, 203.0.113.9')), '203.0.113.9');
  assert.equal(security.getClientIp({ headers: {}, socket: { remoteAddress: '10.0.0.5' } }), '10.0.0.5');
  // Express has already resolved it when req.ip is present.
  assert.equal(security.getClientIp({ ip: '198.51.100.2', headers: { 'x-forwarded-for': '1.1.1.1' } }), '198.51.100.2');
});

test('sliding limiter blocks after the limit, forgives successes, and sweeps idle keys', () => {
  const limiter = new security.SlidingRateLimiter({ windowMs: 60_000, maxAttempts: 3 });
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('a').allowed, true);
  limiter.forgive('a');
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('a').allowed, true);
  const blocked = limiter.check('a');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60);
  assert.equal(limiter.check('b').allowed, true, 'other keys are unaffected');

  limiter.sweep(Date.now() + 61_000);
  assert.equal(limiter.buckets.size, 0, 'idle buckets are removed');
  clearInterval(limiter.sweepTimer);
});

test('token bucket allows a burst, then the sustained rate', () => {
  const bucket = new security.TokenBucket({ capacity: 3, refillPerSec: 2 });
  const t0 = bucket.updatedAt;
  assert.deepEqual([bucket.take(t0), bucket.take(t0), bucket.take(t0), bucket.take(t0)], [true, true, true, false]);
  assert.equal(bucket.take(t0 + 500), true, 'one token back after half a second at 2/s');
  assert.equal(bucket.take(t0 + 500), false);
  assert.equal(bucket.take(t0 + 60_000), true);
});

test('TURN credentials are only given to sessions, and per-session ones verify against the shared secret', () => {
  const anonymous = getIceServersFor(null);
  assert.deepEqual(anonymous, [{ urls: 'stun:stun.example.test:3478' }]);

  const now = Date.UTC(2026, 0, 1);
  const servers = getIceServersFor({ id: 'ses_abc' }, now);
  assert.ok(servers.some((s) => s.credential === 'static-secret'));
  const ephemeral = servers.find((s) => Array.isArray(s.urls));
  assert.deepEqual(ephemeral.urls, ['turn:relay.example.test:3478', 'turns:relay.example.test:5349']);
  const [expiry, sessionId] = ephemeral.username.split(':');
  assert.equal(sessionId, 'ses_abc');
  assert.equal(Number(expiry), Math.floor(now / 1000) + config.turnCredentialTtlSec);
  assert.ok(config.turnCredentialTtlSec * 1000 > config.accountSessionTtlMs, 'outlives the session it was issued to');
  const expected = crypto.createHmac('sha1', 'shared-secret-for-tests').update(ephemeral.username).digest('base64');
  assert.equal(ephemeral.credential, expected);
});

test('text is flattened and clipped', () => {
  assert.equal(security.sanitizeText('  hello\n\tworld\u0000  ', 50), 'hello world');
  assert.equal(security.sanitizeText('abcdef', 3), 'abc');
  assert.equal(security.sanitizeText({ not: 'text' }), '');
});
