import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function generateId(prefix = '') {
  const raw = crypto.randomBytes(12).toString('hex');
  return prefix ? `${prefix}_${raw}` : raw;
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function parseStoredHash(storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return null;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return null;
  const expected = Buffer.from(parts[2], 'hex');
  if (expected.length === 0) return null;
  return { salt: parts[1], expected };
}

/** Synchronous hashing, for startup seeding only. Request handlers use hashPassword(). */
export function hashPasswordSync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

/**
 * scrypt runs on the libuv thread pool here, so a sign-in never stalls the
 * event loop that is also relaying live call signaling.
 */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

// Verified against when the account does not exist, so a miss costs the same
// time as a wrong password and response timing does not reveal which emails
// have accounts.
const DUMMY_HASH = hashPasswordSync(crypto.randomBytes(18).toString('base64'));

export async function verifyPassword(password, storedHash) {
  const parsed = parseStoredHash(storedHash) || parseStoredHash(DUMMY_HASH);
  const isRealHash = Boolean(parseStoredHash(storedHash));
  const actual = await scryptAsync(String(password), parsed.salt, parsed.expected.length, SCRYPT_PARAMS);
  const matches = crypto.timingSafeEqual(actual, parsed.expected);
  return isRealHash && matches;
}

export function validatePasswordStrength(password) {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 128) return 'Password must be 128 characters or fewer.';
  if (!/[A-Za-z]/.test(password) || !/[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password)) {
    return 'Password must include letters and at least one number or symbol.';
  }
  return null;
}

export function validateEmail(email) {
  if (typeof email !== 'string') return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length < 5 || normalized.length > 160) return null;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(normalized) ? normalized : null;
}

export function sanitizeText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function generateOneTimeCode() {
  const bytes = crypto.randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `VM-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizeAccessCode(input) {
  if (typeof input !== 'string') return null;
  const stripped = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = stripped.startsWith('VM') ? stripped.slice(2) : stripped;
  if (body.length !== 8) return null;
  for (const ch of body) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return `VM-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

export function maskAccessCode(canonicalCode) {
  // VM-4K9P-7X2Q -> VM-4K••-••2Q
  if (!canonicalCode || canonicalCode.length < 12) return 'VM-••••-••••';
  return `${canonicalCode.slice(0, 5)}••-••${canonicalCode.slice(-2)}`;
}

export function generateRoomCode() {
  const num = crypto.randomInt(1000000000, 9999999999).toString();
  return `${num.slice(0, 3)}-${num.slice(3, 7)}-${num.slice(7, 10)}`;
}

export function normalizeRoomCode(input) {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/\D/g, '');
  if (digits.length !== 10) return null;
  return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7, 10)}`;
}

export function isHttpsRequest(req) {
  // With `trust proxy` configured, Express derives req.secure from X-Forwarded-Proto.
  return Boolean(req.secure);
}

function sessionCookieOptions(req) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
  };
}

export function setSessionCookie(res, req, token, maxAgeMs) {
  res.cookie(config.sessionCookieName, token, { ...sessionCookieOptions(req), maxAge: maxAgeMs });
}

export function clearSessionCookie(res, req) {
  res.clearCookie(config.sessionCookieName, sessionCookieOptions(req));
}

export function parseCookieHeader(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function requireCsrfHeader(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }
  if (req.get('x-requested-with') !== 'VaultMeet') {
    return res.status(403).json({
      error: 'Missing security header. Please use the VaultMeet interface.',
    });
  }
  return next();
}

export class SlidingRateLimiter {
  constructor({ windowMs, maxAttempts }) {
    this.windowMs = windowMs;
    this.maxAttempts = maxAttempts;
    this.buckets = new Map();
    // Keys can be attacker-chosen (IP + email), so idle buckets are swept out
    // instead of being kept forever.
    this.sweepTimer = setInterval(() => this.sweep(), Math.min(windowMs, 60_000));
    this.sweepTimer.unref?.();
  }

  check(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const entries = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (entries.length >= this.maxAttempts) {
      const oldest = entries[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.buckets.set(key, entries);
      return { allowed: false, retryAfterSec };
    }
    entries.push(now);
    this.buckets.set(key, entries);
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Takes back the attempt that check() just recorded, so successes are not counted. */
  forgive(key) {
    const entries = this.buckets.get(key);
    if (!entries) return;
    entries.pop();
    if (entries.length === 0) this.buckets.delete(key);
  }

  reset(key) {
    this.buckets.delete(key);
  }

  sweep(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, entries] of this.buckets) {
      if (entries.length === 0 || entries[entries.length - 1] <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}

/** Per-connection allowance for WebSocket messages: `capacity` in a burst, `refillPerSec` sustained. */
export class TokenBucket {
  constructor({ capacity, refillPerSec }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.updatedAt = Date.now();
  }

  take(now = Date.now()) {
    const elapsedSec = Math.max(0, now - this.updatedAt) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.updatedAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * The address of the real client. X-Forwarded-For is only read through the
 * configured number of trusted proxy hops, counted from the right: everything
 * to the left of that is whatever the caller chose to send, and using it would
 * let anyone pick a fresh rate-limit key for every request.
 */
export function getClientIp(req) {
  if (typeof req.ip === 'string' && req.ip) return req.ip; // Express applies `trust proxy`
  const remote = req.socket?.remoteAddress || 'unknown';
  if (!config.trustProxyHops) return remote;
  const chain = String(req.headers?.['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  chain.push(remote);
  return chain[Math.max(0, chain.length - 1 - config.trustProxyHops)];
}
