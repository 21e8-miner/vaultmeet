import { Router } from 'express';
import { config, getIceServersFor } from '../config.js';
import { DEMO_ACCOUNT_EMAILS, store } from '../store.js';
import {
  SlidingRateLimiter,
  clearSessionCookie,
  getClientIp,
  normalizeAccessCode,
  sanitizeText,
  setSessionCookie,
  validateEmail,
  validatePasswordStrength,
  verifyPassword,
} from '../security.js';

// Failed sign-ins are limited per account-and-address, and per address overall
// so one client cannot work through a list of emails.
const loginLimiter = new SlidingRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 12 });
const loginIpLimiter = new SlidingRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 40 });
const registerLimiter = new SlidingRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
const otcLimiter = new SlidingRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 15 });
const previewLimiter = new SlidingRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 30 });

// Express 4 does not catch rejections from async handlers on its own.
const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

export function attachSession(req, _res, next) {
  const token = req.cookies?.[config.sessionCookieName];
  req.session = token ? store.getSessionByRawToken(token) : null;
  next();
}

export function requireAuth(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  return next();
}

export function requireHost(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.session.role !== 'host' || req.session.authMethod !== 'account') {
    return res.status(403).json({ error: 'Host account privileges required.' });
  }
  return next();
}

export function serializeSession(session) {
  if (!session) return null;
  return {
    id: session.id,
    userId: session.userId,
    role: session.role,
    authMethod: session.authMethod,
    displayName: session.displayName,
    email: session.email,
    allowedRoomId: session.allowedRoomId,
    bypassWaitingRoom: session.bypassWaitingRoom,
    expiresAt: session.expiresAt,
  };
}

export function createAuthRouter() {
  const router = Router();

  router.get('/me', (req, res) => {
    if (!req.session) {
      return res.json({
        authenticated: false,
        session: null,
        demoMode: config.demoMode,
        allowSignup: config.allowSignup,
        iceServers: getIceServersFor(null),
      });
    }
    let allowedRoom = null;
    if (req.session.allowedRoomId) {
      const room = store.getRoomById(req.session.allowedRoomId);
      if (room) {
        allowedRoom = {
          id: room.id,
          code: room.code,
          title: room.title,
          hostName: room.hostName,
          locked: room.locked,
          waitingRoomEnabled: room.waitingRoomEnabled,
        };
      }
    }
    return res.json({
      authenticated: true,
      session: serializeSession(req.session),
      allowedRoom,
      demoMode: config.demoMode,
      allowSignup: config.allowSignup,
      iceServers: getIceServersFor(req.session),
    });
  });

  router.post(
    '/register',
    asyncRoute(async (req, res) => {
      if (!config.allowSignup) {
        return res.status(403).json({
          error: 'Account sign-up is turned off on this server. Ask the administrator for a host account.',
        });
      }

      const ip = getClientIp(req);
      const rate = registerLimiter.check(ip);
      if (!rate.allowed) {
        return res
          .status(429)
          .json({ error: `Too many registration attempts. Try again in ${rate.retryAfterSec}s.` });
      }

      const email = validateEmail(req.body?.email);
      const name = sanitizeText(req.body?.name, 60);
      const password = req.body?.password;
      const role = req.body?.role === 'host' ? 'host' : 'client';

      if (!email) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (name.length < 2) {
        return res
          .status(400)
          .json({ error: 'Please enter your full name (at least 2 characters).' });
      }
      const pwdError = validatePasswordStrength(password);
      if (pwdError) {
        return res.status(400).json({ error: pwdError });
      }
      if (store.findUserByEmail(email)) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      const user = await store.createUser({ email, name, role, password });
      if (!user) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      if (req.session) {
        store.deleteSessionById(req.session.id);
      }
      const { rawToken, session } = store.createSession({
        userId: user.id,
        role: user.role,
        authMethod: 'account',
        displayName: user.name,
        email: user.email,
        ttlMs: config.accountSessionTtlMs,
      });

      store.addAudit({
        event: 'auth.registered',
        actorUserId: user.id,
        actorName: user.name,
        actorRole: user.role,
        authMethod: 'account',
        detail: `Created ${user.role} account (${user.email})`,
      });

      setSessionCookie(res, req, rawToken, config.accountSessionTtlMs);
      return res.status(201).json({
        authenticated: true,
        session: serializeSession(session),
        iceServers: getIceServersFor(session),
      });
    })
  );

  router.post(
    '/login',
    asyncRoute(async (req, res) => {
      const ip = getClientIp(req);
      const email = validateEmail(req.body?.email);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const rateKey = `${ip}:${email || 'unknown'}`;
      const ipRate = loginIpLimiter.check(ip);
      const rate = ipRate.allowed ? loginLimiter.check(rateKey) : ipRate;
      if (!rate.allowed) {
        return res
          .status(429)
          .json({ error: `Too many sign-in attempts. Try again in ${rate.retryAfterSec}s.` });
      }

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      const user = store.findUserByEmail(email);
      // Always run the hash, even for an unknown email (see verifyPassword).
      const passwordOk = await verifyPassword(password, user?.passwordHash);
      // Demo accounts have published passwords; outside demo mode they are locked.
      const lockedDemoAccount = !config.demoMode && DEMO_ACCOUNT_EMAILS.has(email);
      if (!user || !passwordOk || lockedDemoAccount) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      loginLimiter.reset(rateKey);
      loginIpLimiter.forgive(ip);

      if (req.session) {
        store.deleteSessionById(req.session.id);
      }

      const { rawToken, session } = store.createSession({
        userId: user.id,
        role: user.role,
        authMethod: 'account',
        displayName: user.name,
        email: user.email,
        ttlMs: config.accountSessionTtlMs,
      });

      store.addAudit({
        event: 'auth.login',
        actorUserId: user.id,
        actorName: user.name,
        actorRole: user.role,
        authMethod: 'account',
        detail: `Signed in via account credentials`,
      });

      setSessionCookie(res, req, rawToken, config.accountSessionTtlMs);
      return res.json({
        authenticated: true,
        session: serializeSession(session),
        iceServers: getIceServersFor(session),
      });
    })
  );

  // Read-only invite preview (safe for link previews — does NOT burn the token)
  router.get('/invite/:code', (req, res) => {
    const ip = getClientIp(req);
    const rate = previewLimiter.check(ip);
    if (!rate.allowed) {
      return res
        .status(429)
        .json({ valid: false, error: `Too many requests. Try again in ${rate.retryAfterSec}s.` });
    }

    const canonicalCode = normalizeAccessCode(req.params.code);
    if (!canonicalCode) {
      return res.status(404).json({ valid: false, error: 'This meeting link is invalid.' });
    }

    const codeRecord = store.findAccessCodeByRawCode(canonicalCode);
    if (!codeRecord) {
      return res.status(404).json({ valid: false, error: 'This meeting link was not found.' });
    }
    if (codeRecord.revokedAt) {
      return res
        .status(410)
        .json({ valid: false, error: 'This meeting link was canceled by the host.' });
    }
    const isSameRedeemerSession = Boolean(
      req.session &&
        codeRecord.redeemedBySessionId &&
        req.session.id === codeRecord.redeemedBySessionId &&
        req.session.allowedRoomId === codeRecord.roomId
    );
    if (!codeRecord.reusable && codeRecord.redeemedAt && !isSameRedeemerSession) {
      return res.status(410).json({
        valid: false,
        error: 'This private meeting link has already been used. Ask your host for a new link.',
      });
    }
    if (Date.now() >= codeRecord.expiresAt) {
      return res.status(410).json({
        valid: false,
        error: 'This meeting link has expired. Ask your host for a fresh link.',
      });
    }

    const room = store.getRoomById(codeRecord.roomId);
    if (!room) {
      return res.status(404).json({ valid: false, error: 'This meeting no longer exists.' });
    }
    if (room.locked) {
      return res.status(423).json({
        valid: false,
        error: 'This meeting is currently locked by the host. Please try again in a moment.',
      });
    }

    return res.json({
      valid: true,
      code: canonicalCode,
      suggestedName: isSameRedeemerSession
        ? req.session.displayName
        : codeRecord.hasCustomLabel
          ? codeRecord.label
          : '',
      bypassWaitingRoom: Boolean(codeRecord.bypassWaitingRoom),
      // STUN only until the link is redeemed; TURN credentials come with the session.
      iceServers: getIceServersFor(req.session && isSameRedeemerSession ? req.session : null),
      room: {
        id: room.id,
        code: room.code,
        title: room.title,
        hostName: room.hostName,
        waitingRoomEnabled: room.waitingRoomEnabled,
        locked: room.locked,
        allowScreenShare: room.allowScreenShare,
        allowChat: room.allowChat,
      },
    });
  });

  router.post('/redeem-code', (req, res) => {
    const ip = getClientIp(req);
    const rate = otcLimiter.check(ip);
    if (!rate.allowed) {
      return res
        .status(429)
        .json({ error: `Too many attempts. Try again in ${rate.retryAfterSec}s.` });
    }

    const canonicalCode = normalizeAccessCode(req.body?.code);
    const requestedName = sanitizeText(req.body?.displayName, 60);

    if (!canonicalCode) {
      return res.status(400).json({
        error: 'Please enter a valid meeting link or code.',
      });
    }

    const codeRecord = store.findAccessCodeByRawCode(canonicalCode);
    if (!codeRecord) {
      return res.status(401).json({ error: 'This meeting link or code is invalid.' });
    }
    if (codeRecord.revokedAt) {
      return res.status(401).json({ error: 'This meeting link was canceled by the host.' });
    }
    const isSameRedeemerSession = Boolean(
      req.session &&
        codeRecord.redeemedBySessionId &&
        req.session.id === codeRecord.redeemedBySessionId &&
        req.session.allowedRoomId === codeRecord.roomId
    );
    if (!codeRecord.reusable && codeRecord.redeemedAt && !isSameRedeemerSession) {
      return res.status(401).json({
        error: 'This private meeting link has already been used. Ask your host for a new link.',
      });
    }
    if (Date.now() >= codeRecord.expiresAt) {
      return res.status(401).json({
        error: 'This meeting link has expired. Ask your host for a new link.',
      });
    }

    const room = store.getRoomById(codeRecord.roomId);
    if (!room) {
      return res.status(404).json({ error: 'This meeting no longer exists.' });
    }
    if (room.locked) {
      return res.status(423).json({
        error: 'This meeting is currently locked by the host. Try again once unlocked.',
      });
    }

    const displayName =
      requestedName.length >= 2
        ? requestedName
        : codeRecord.hasCustomLabel
          ? codeRecord.label
          : 'Guest';

    if (req.session) {
      store.deleteSessionById(req.session.id);
    }

    const { rawToken, session } = store.createSession({
      userId: null,
      role: 'client',
      authMethod: 'one-time-code',
      displayName,
      email: null,
      allowedRoomId: room.id,
      bypassWaitingRoom: codeRecord.bypassWaitingRoom,
      // Single-use links identify one person; a shared link does not.
      inviteCodeId: codeRecord.reusable ? null : codeRecord.id,
      ttlMs: config.otcSessionTtlMs,
    });

    if (!isSameRedeemerSession) {
      store.markAccessCodeRedeemed(codeRecord.id, displayName, session.id);
    } else {
      codeRecord.redeemedBySessionId = session.id;
      store.save();
    }

    // A successful join is not counted against the limit. The limit is not
    // reset either: one working link must not buy unlimited guesses at others.
    otcLimiter.forgive(ip);
    setSessionCookie(res, req, rawToken, config.otcSessionTtlMs);

    return res.json({
      authenticated: true,
      session: serializeSession(session),
      iceServers: getIceServersFor(session),
      room: {
        id: room.id,
        code: room.code,
        title: room.title,
        description: room.description,
        hostName: room.hostName,
        waitingRoomEnabled: room.waitingRoomEnabled,
        locked: room.locked,
        allowScreenShare: room.allowScreenShare,
        allowChat: room.allowChat,
      },
    });
  });

  router.post('/logout', (req, res) => {
    if (req.session) {
      store.deleteSessionById(req.session.id);
    }
    clearSessionCookie(res, req);
    return res.json({ ok: true });
  });

  return router;
}
