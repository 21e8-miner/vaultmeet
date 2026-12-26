import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { config } from './config.js';
import {
  generateId,
  generateRoomCode,
  generateSessionToken,
  hashPassword,
  hashPasswordSync,
  maskAccessCode,
  sha256,
  validateEmail,
  validatePasswordStrength,
} from './security.js';

// The accounts seeded in demo mode. Their passwords are published in the README.
export const DEMO_ACCOUNT_EMAILS = new Set(['host@vaultmeet.local', 'client@vaultmeet.local']);

// Finished invite links (used, canceled or expired) are dropped after this long.
const SPENT_CODE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const EMPTY_DB = {
  users: [],
  sessions: [],
  rooms: [],
  accessCodes: [],
  auditLogs: [],
};

class Store {
  constructor() {
    this.data = structuredClone(EMPTY_DB);
    // O(1) in-memory lookup indexes
    this.usersById = new Map();
    this.usersByEmail = new Map();
    this.sessionsByTokenHash = new Map();
    this.sessionsById = new Map();
    this.roomsById = new Map();
    this.roomsByCode = new Map();
    this.codesByHash = new Map();
    this.codesById = new Map();

    this.saveTimer = null;
    this.saveInFlight = Promise.resolve();
    this.dirty = false;
    this.sessionEndListeners = new Set();

    this.load();
    this.rebuildIndexes();
    this.seedDemoIfNeeded();
    this.lockDemoAccountsIfNeeded();
    this.bootstrapHostIfConfigured();
    this.purgeExpired();
    setInterval(() => this.purgeExpired(), 5 * 60 * 1000).unref();
  }

  /**
   * Writes anything still pending. Called by the server on shutdown. Waits for
   * a background write already under way first, so the two never overlap and
   * the final file is always the newest state.
   */
  async close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveInFlight;
    if (this.dirty) {
      this.saveSync();
    }
  }

  /** Subscribe to sessions ending (sign-out, replacement, expiry). Returns an unsubscribe function. */
  onSessionEnded(listener) {
    this.sessionEndListeners.add(listener);
    return () => this.sessionEndListeners.delete(listener);
  }

  emitSessionEnded(session) {
    for (const listener of this.sessionEndListeners) {
      try {
        listener(session);
      } catch (err) {
        console.error('[VaultMeet] Session-end listener failed:', err.message);
      }
    }
  }

  load() {
    try {
      if (fs.existsSync(config.dataFile)) {
        const raw = fs.readFileSync(config.dataFile, 'utf8');
        const parsed = JSON.parse(raw);
        this.data = {
          users: Array.isArray(parsed.users) ? parsed.users : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
          accessCodes: Array.isArray(parsed.accessCodes) ? parsed.accessCodes : [],
          auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
        };
      }
    } catch (err) {
      // Keep the unreadable file: the next save would otherwise overwrite it
      // and take every account, room and invite link with it.
      let keptAs = null;
      try {
        keptAs = `${config.dataFile}.corrupt-${Date.now()}`;
        fs.renameSync(config.dataFile, keptAs);
      } catch {
        keptAs = null;
      }
      console.error(
        `[VaultMeet] Could not read the database file (${err.message}). Starting with an empty one.` +
          (keptAs ? ` The unreadable file was kept as ${keptAs}.` : '')
      );
      this.data = structuredClone(EMPTY_DB);
    }
  }

  rebuildIndexes() {
    this.usersById.clear();
    this.usersByEmail.clear();
    for (const u of this.data.users) {
      this.usersById.set(u.id, u);
      this.usersByEmail.set(u.email, u);
    }

    this.sessionsByTokenHash.clear();
    this.sessionsById.clear();
    for (const s of this.data.sessions) {
      this.sessionsByTokenHash.set(s.tokenHash, s);
      this.sessionsById.set(s.id, s);
    }

    this.roomsById.clear();
    this.roomsByCode.clear();
    for (const r of this.data.rooms) {
      this.roomsById.set(r.id, r);
      this.roomsByCode.set(r.code, r);
    }

    this.codesByHash.clear();
    this.codesById.clear();
    for (const c of this.data.accessCodes) {
      this.codesByHash.set(c.codeHash, c);
      this.codesById.set(c.id, c);
    }
  }

  saveSync() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirty = false;
    fs.mkdirSync(config.dataDir, { recursive: true });
    // A different temp name from the async writer's, so they can never share a file.
    const tmpFile = `${config.dataFile}.${process.pid}.sync.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(this.data), 'utf8');
    fs.renameSync(tmpFile, config.dataFile);
  }

  // Non-blocking coalesced async disk persistence so the event loop never stalls
  save() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.dirty) return;
      this.dirty = false;
      const snapshot = JSON.stringify(this.data);
      this.saveInFlight = this.saveInFlight
        .then(async () => {
          await fsp.mkdir(config.dataDir, { recursive: true });
          const tmpFile = `${config.dataFile}.${process.pid}.tmp`;
          await fsp.writeFile(tmpFile, snapshot, 'utf8');
          await fsp.rename(tmpFile, config.dataFile);
        })
        .catch((err) => {
          console.error('[VaultMeet] Async store save failed:', err.message);
        });
    }, 60);
    this.saveTimer.unref?.();
  }

  seedDemoIfNeeded() {
    if (!config.demoMode || this.data.users.length > 0) return;

    const now = Date.now();
    const hostUser = {
      id: generateId('usr'),
      email: 'host@vaultmeet.local',
      name: 'Alex Rivera',
      role: 'host',
      passwordHash: hashPasswordSync('HostSecure!2026'),
      createdAt: now,
    };
    const clientUser = {
      id: generateId('usr'),
      email: 'client@vaultmeet.local',
      name: 'Jordan Taylor',
      role: 'client',
      passwordHash: hashPasswordSync('ClientSecure!2026'),
      createdAt: now,
    };

    const sampleRoom = {
      id: generateId('rm'),
      code: '842-9104-372',
      title: 'Executive Client Briefing',
      description: 'Quarterly strategy sync & live portfolio review',
      hostId: hostUser.id,
      hostName: hostUser.name,
      waitingRoomEnabled: true,
      locked: false,
      allowScreenShare: true,
      allowChat: true,
      createdAt: now,
    };

    this.data.users.push(hostUser, clientUser);
    this.data.rooms.push(sampleRoom);
    this.rebuildIndexes();
    this.addAudit({
      roomId: sampleRoom.id,
      roomCode: sampleRoom.code,
      event: 'room.created',
      actorUserId: hostUser.id,
      actorName: hostUser.name,
      actorRole: 'host',
      authMethod: 'account',
      detail: 'Provisioned default secure meeting room',
    });
    this.saveSync();
  }

  /**
   * A database that was ever started in demo mode still holds the demo
   * accounts. With demo mode off they cannot sign in (see the login route), and
   * any sessions they left behind are ended here.
   */
  lockDemoAccountsIfNeeded() {
    if (config.demoMode) return;
    const demoUsers = this.data.users.filter((u) => DEMO_ACCOUNT_EMAILS.has(u.email));
    if (demoUsers.length === 0) return;
    const demoIds = new Set(demoUsers.map((u) => u.id));
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => !demoIds.has(s.userId));
    if (this.data.sessions.length !== before) {
      this.rebuildIndexes();
      this.saveSync();
    }
    console.warn(
      `[VaultMeet] This database contains demo accounts (${demoUsers.map((u) => u.email).join(', ')}). ` +
        'Demo mode is off, so they cannot sign in. Their rooms are kept.'
    );
  }

  /**
   * Creates the first host account from BOOTSTRAP_HOST_EMAIL / BOOTSTRAP_HOST_PASSWORD,
   * for deployments where self-service sign-up is closed. An existing account
   * with that email is left untouched.
   */
  bootstrapHostIfConfigured() {
    const { email: rawEmail, password, name } = config.bootstrapHost;
    if (!rawEmail && !password) return;
    const email = validateEmail(rawEmail);
    if (!email) {
      throw new Error('BOOTSTRAP_HOST_EMAIL is not a valid email address.');
    }
    if (this.usersByEmail.has(email)) return;
    const pwdError = validatePasswordStrength(password);
    if (pwdError) {
      throw new Error(`BOOTSTRAP_HOST_PASSWORD was rejected: ${pwdError}`);
    }
    const user = {
      id: generateId('usr'),
      email,
      name: (name || '').trim() || email.split('@')[0],
      role: 'host',
      passwordHash: hashPasswordSync(password),
      createdAt: Date.now(),
    };
    this.data.users.push(user);
    this.usersById.set(user.id, user);
    this.usersByEmail.set(user.email, user);
    this.addAudit({
      event: 'auth.registered',
      actorUserId: user.id,
      actorName: user.name,
      actorRole: 'host',
      authMethod: 'account',
      detail: 'Host account created from server configuration',
    });
    this.saveSync();
    console.log(`[VaultMeet] Created host account for ${email} from BOOTSTRAP_HOST_* settings.`);
  }

  // ---- Users (O(1)) ----
  findUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    return this.usersByEmail.get(normalized) || null;
  }

  findUserById(id) {
    return this.usersById.get(id) || null;
  }

  async createUser({ email, name, role, password }) {
    const normalizedEmail = email.trim().toLowerCase();
    const passwordHash = await hashPassword(password);
    // Hashing is asynchronous, so two sign-ups for one address can overlap.
    if (this.usersByEmail.has(normalizedEmail)) return null;
    const user = {
      id: generateId('usr'),
      email: normalizedEmail,
      name,
      role: role === 'host' ? 'host' : 'client',
      passwordHash,
      createdAt: Date.now(),
    };
    this.data.users.push(user);
    this.usersById.set(user.id, user);
    this.usersByEmail.set(user.email, user);
    this.save();
    return user;
  }

  // ---- Sessions (O(1)) ----
  createSession({
    userId = null,
    role,
    authMethod,
    displayName,
    email = null,
    allowedRoomId = null,
    bypassWaitingRoom = false,
    inviteCodeId = null,
    ttlMs = config.accountSessionTtlMs,
  }) {
    const rawToken = generateSessionToken();
    const now = Date.now();
    const session = {
      id: generateId('ses'),
      tokenHash: sha256(rawToken),
      userId,
      role,
      authMethod,
      displayName,
      email,
      allowedRoomId,
      bypassWaitingRoom: Boolean(bypassWaitingRoom),
      inviteCodeId,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
    this.data.sessions.push(session);
    this.sessionsByTokenHash.set(session.tokenHash, session);
    this.sessionsById.set(session.id, session);
    this.save();
    return { rawToken, session };
  }

  getSessionByRawToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const tokenHash = sha256(rawToken);
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.deleteSessionById(session.id);
      return null;
    }
    return session;
  }

  /** True while the session exists and has not expired. */
  isSessionActive(sessionId) {
    const session = this.sessionsById.get(sessionId);
    return Boolean(session && session.expiresAt > Date.now());
  }

  deleteSessionById(sessionId) {
    const session = this.sessionsById.get(sessionId);
    if (!session) return;
    this.sessionsById.delete(sessionId);
    this.sessionsByTokenHash.delete(session.tokenHash);
    this.data.sessions = this.data.sessions.filter((s) => s.id !== sessionId);
    this.save();
    this.emitSessionEnded(session);
  }

  purgeExpired() {
    const now = Date.now();
    let removed = false;
    const ended = [];
    this.data.sessions = this.data.sessions.filter((s) => {
      if (s.expiresAt <= now) {
        this.sessionsById.delete(s.id);
        this.sessionsByTokenHash.delete(s.tokenHash);
        ended.push(s);
        removed = true;
        return false;
      }
      return true;
    });

    // Every "Copy Client Link" click adds a record; drop the ones that have
    // been unusable for a month so the database does not grow without bound.
    const cutoff = now - SPENT_CODE_RETENTION_MS;
    this.data.accessCodes = this.data.accessCodes.filter((c) => {
      const finishedAt =
        c.revokedAt || (!c.reusable && c.redeemedAt) || (c.expiresAt <= now ? c.expiresAt : null);
      if (finishedAt && finishedAt < cutoff) {
        this.codesByHash.delete(c.codeHash);
        this.codesById.delete(c.id);
        removed = true;
        return false;
      }
      return true;
    });

    if (removed) this.save();
    for (const session of ended) this.emitSessionEnded(session);
  }

  // ---- Rooms (O(1) lookups) ----
  createRoom({
    host,
    title,
    description = '',
    waitingRoomEnabled = true,
    allowScreenShare = true,
    allowChat = true,
  }) {
    let code = generateRoomCode();
    while (this.roomsByCode.has(code)) {
      code = generateRoomCode();
    }
    const room = {
      id: generateId('rm'),
      code,
      title,
      description,
      hostId: host.id,
      hostName: host.name,
      waitingRoomEnabled: Boolean(waitingRoomEnabled),
      locked: false,
      allowScreenShare: Boolean(allowScreenShare),
      allowChat: Boolean(allowChat),
      createdAt: Date.now(),
    };
    this.data.rooms.unshift(room);
    this.roomsById.set(room.id, room);
    this.roomsByCode.set(room.code, room);
    this.addAudit({
      roomId: room.id,
      roomCode: room.code,
      event: 'room.created',
      actorUserId: host.id,
      actorName: host.name,
      actorRole: 'host',
      authMethod: 'account',
      detail: `Created room "${room.title}"`,
    });
    this.save();
    return room;
  }

  getRoomById(id) {
    return this.roomsById.get(id) || null;
  }

  getRoomByCode(code) {
    return this.roomsByCode.get(code) || null;
  }

  getRoomsByHost(hostId) {
    return this.data.rooms.filter((r) => r.hostId === hostId);
  }

  updateRoom(roomId, updates) {
    const room = this.roomsById.get(roomId);
    if (!room) return null;
    if (typeof updates.title === 'string' && updates.title.trim()) {
      room.title = updates.title.trim();
    }
    if (typeof updates.description === 'string') {
      room.description = updates.description.trim();
    }
    if (typeof updates.waitingRoomEnabled === 'boolean') {
      room.waitingRoomEnabled = updates.waitingRoomEnabled;
    }
    if (typeof updates.locked === 'boolean') {
      room.locked = updates.locked;
    }
    if (typeof updates.allowScreenShare === 'boolean') {
      room.allowScreenShare = updates.allowScreenShare;
    }
    if (typeof updates.allowChat === 'boolean') {
      room.allowChat = updates.allowChat;
    }
    this.save();
    return room;
  }

  deleteRoom(roomId) {
    const room = this.roomsById.get(roomId);
    if (!room) return false;
    this.roomsById.delete(roomId);
    this.roomsByCode.delete(room.code);
    this.data.rooms = this.data.rooms.filter((r) => r.id !== roomId);
    this.data.accessCodes = this.data.accessCodes.filter((c) => {
      if (c.roomId === roomId) {
        this.codesByHash.delete(c.codeHash);
        this.codesById.delete(c.id);
        return false;
      }
      return true;
    });
    this.save();
    return true;
  }

  // ---- Client Invite Links (O(1) hash lookup) ----
  createAccessCode({
    room,
    rawCode,
    label = '',
    boundEmail = null,
    bypassWaitingRoom = false,
    reusable = false,
    ttlMinutes = 1440,
    createdBy,
  }) {
    const now = Date.now();
    const record = {
      id: generateId('otc'),
      roomId: room.id,
      roomCode: room.code,
      codeHash: sha256(rawCode),
      codeHint: maskAccessCode(rawCode),
      label: label || 'Client Invite',
      hasCustomLabel: Boolean(label && label.trim()),
      boundEmail: boundEmail ? boundEmail.trim().toLowerCase() : null,
      bypassWaitingRoom: Boolean(bypassWaitingRoom),
      reusable: Boolean(reusable),
      useCount: 0,
      createdBy,
      createdAt: now,
      expiresAt: now + ttlMinutes * 60 * 1000,
      redeemedAt: null,
      redeemedByName: null,
      redeemedBySessionId: null,
      revokedAt: null,
    };
    this.data.accessCodes.unshift(record);
    this.codesByHash.set(record.codeHash, record);
    this.codesById.set(record.id, record);
    this.addAudit({
      roomId: room.id,
      roomCode: room.code,
      event: 'invite.created',
      actorName: createdBy,
      actorRole: 'host',
      authMethod: 'account',
      detail: `Created ${record.reusable ? 'reusable' : 'one-time'} client link ${record.codeHint}${record.hasCustomLabel ? ` for ${record.label}` : ''}`,
    });
    this.save();
    return record;
  }

  getAccessCodesByRoom(roomId) {
    return this.data.accessCodes.filter((c) => c.roomId === roomId);
  }

  findAccessCodeByRawCode(canonicalCode) {
    return this.codesByHash.get(sha256(canonicalCode)) || null;
  }

  markAccessCodeRedeemed(codeId, displayName, sessionId = null) {
    const record = this.codesById.get(codeId);
    if (!record) return null;
    record.useCount = (record.useCount || 0) + 1;
    if (!record.reusable) {
      record.redeemedAt = Date.now();
      if (sessionId) record.redeemedBySessionId = sessionId;
    }
    record.redeemedByName = displayName;
    this.addAudit({
      roomId: record.roomId,
      roomCode: record.roomCode,
      event: 'invite.joined',
      actorName: displayName,
      actorRole: 'client',
      authMethod: 'one-time-code',
      detail: record.reusable
        ? `Joined via client invite link ${record.codeHint}`
        : `Joined via one-time link ${record.codeHint} (link now consumed)`,
    });
    this.save();
    return record;
  }

  revokeAccessCode(roomId, codeId, actorName) {
    const record = this.codesById.get(codeId);
    if (!record || record.roomId !== roomId || record.redeemedAt || record.revokedAt) return null;
    record.revokedAt = Date.now();
    this.addAudit({
      roomId: record.roomId,
      roomCode: record.roomCode,
      event: 'code.revoked',
      actorName,
      actorRole: 'host',
      authMethod: 'account',
      detail: `Canceled unused client link ${record.codeHint}`,
    });
    this.save();
    return record;
  }

  // ---- Audit Logs ----
  addAudit({
    roomId = null,
    roomCode = null,
    event,
    actorUserId = null,
    actorName,
    actorRole,
    authMethod,
    detail,
  }) {
    this.data.auditLogs.unshift({
      id: generateId('aud'),
      roomId,
      roomCode,
      event,
      actorUserId,
      actorName,
      actorRole,
      authMethod,
      detail,
      timestamp: Date.now(),
    });
    if (this.data.auditLogs.length > 500) {
      this.data.auditLogs.length = 500;
    }
    this.save();
  }

  getAuditLogs({ roomId = null, hostId = null, limit = 40 } = {}) {
    let logs = this.data.auditLogs;
    if (roomId) {
      logs = logs.filter((l) => l.roomId === roomId);
    } else if (hostId) {
      // A host sees activity in their own rooms plus their own account events,
      // never another account's sign-ins or email address.
      const hostRoomIds = new Set(this.getRoomsByHost(hostId).map((r) => r.id));
      logs = logs.filter((l) =>
        l.roomId ? hostRoomIds.has(l.roomId) : Boolean(l.actorUserId) && l.actorUserId === hostId
      );
    }
    return logs.slice(0, limit);
  }
}

export const store = new Store();
