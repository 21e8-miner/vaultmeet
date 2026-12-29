import crypto from 'node:crypto';
import { config } from './config.js';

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

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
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
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  if (req.headers['cf-visitor'] && String(req.headers['cf-visitor']).includes('"https"')) {
    return true;
  }
  return false;
}

export function resolvePublicUrl(req = null) {
  if (process.env.PUBLIC_URL) {
    return process.env.PUBLIC_URL.replace(/\/+$/, '');
  }
  if (req?.headers?.host) {
    const host = String(req.headers.host);
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) {
      const proto = isHttpsRequest(req) ? 'https' : 'http';
      return `${proto}://${host}`;
    }
  }
  return null;
}

export function setSessionCookie(res, req, token, maxAgeMs) {
  res.cookie(config.sessionCookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd ? isHttpsRequest(req) : false,
    path: '/',
    maxAge: maxAgeMs,
  });
}

export function clearSessionCookie(res, req) {
  res.clearCookie(config.sessionCookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd ? isHttpsRequest(req) : false,
    path: '/',
  });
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

  reset(key) {
    this.buckets.delete(key);
  }
}

export function getClientIp(req) {
  const remote = req.socket?.remoteAddress || '';
  const isLoopback =
    remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  // Trust cf-connecting-ip when request arrives via local cloudflared loopback daemon
  if ((isLoopback || config.trustProxy) && typeof req.headers['cf-connecting-ip'] === 'string') {
    return req.headers['cf-connecting-ip'].trim();
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (config.trustProxy && typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return remote || 'unknown';
}
