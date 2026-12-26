import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { store } from './store.js';
import { TokenBucket, generateId, parseCookieHeader, sanitizeText } from './security.js';

const ALLOWED_REACTIONS = new Set(['👍', '👏', '❤️', '🎉', '😂', '😮', '🔥', '🙌']);

// Per-connection message allowances. WebRTC setup legitimately sends a burst of
// ICE candidates to every peer; everything else is typed or clicked by a person.
const RATE_LIMITS = {
  signal: { capacity: 600, refillPerSec: 120 },
  chat: { capacity: 8, refillPerSec: 1 },
  reaction: { capacity: 10, refillPerSec: 2 },
  caption: { capacity: 20, refillPerSec: 6 },
  join: { capacity: 6, refillPerSec: 0.2 },
  other: { capacity: 40, refillPerSec: 10 },
};
const MAX_SDP_LENGTH = 200_000;
const SDP_TYPES = new Set(['offer', 'answer', 'pranswer', 'rollback']);
// How long a removed or declined person stays locked out of that meeting.
const BLOCK_TTL_MS = 12 * 60 * 60 * 1000;

// WebSocket close codes in the application range.
export const CLOSE_SESSION_ENDED = 4001;
export const CLOSE_REPLACED = 4002;

function rateCategory(type) {
  if (type === 'signal') return 'signal';
  if (type === 'chat') return 'chat';
  if (type === 'reaction') return 'reaction';
  if (type === 'caption') return 'caption';
  if (type === 'join-room') return 'join';
  return 'other';
}

/** Keeps only the fields a browser needs from a relayed WebRTC signal; null if malformed. */
function sanitizeSignal(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.description && typeof data.description === 'object') {
    const { type, sdp } = data.description;
    if (!SDP_TYPES.has(type)) return null;
    if (sdp !== undefined && (typeof sdp !== 'string' || sdp.length > MAX_SDP_LENGTH)) return null;
    return { description: { type, sdp: sdp ?? '' } };
  }
  if (data.candidate && typeof data.candidate === 'object') {
    const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = data.candidate;
    if (typeof candidate !== 'string' || candidate.length > 2000) return null;
    return {
      candidate: {
        candidate,
        sdpMid: typeof sdpMid === 'string' ? sdpMid.slice(0, 64) : null,
        sdpMLineIndex: Number.isInteger(sdpMLineIndex) ? sdpMLineIndex : null,
        usernameFragment:
          typeof usernameFragment === 'string' ? usernameFragment.slice(0, 256) : null,
      },
    };
  }
  return null;
}

/**
 * Removed and declined people are tracked by account when there is one, and
 * otherwise by their single-use invite link, since reopening that link issues a
 * new session. Someone on a shared multi-client link can only be tracked by
 * session: to keep them out, lock the meeting or cancel that link.
 */
function blockKey(member) {
  if (member.userId) return `user:${member.userId}`;
  if (member.inviteCodeId) return `invite:${member.inviteCodeId}`;
  return `session:${member.sessionId}`;
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function serializeParticipant(p) {
  return {
    peerId: p.peerId,
    name: p.name,
    role: p.role,
    isHost: p.isHost,
    authMethod: p.authMethod,
    audioEnabled: p.audioEnabled,
    videoEnabled: p.videoEnabled,
    screenSharing: p.screenSharing,
    handRaised: p.handRaised,
    recording: Boolean(p.recording),
    joinedAt: p.joinedAt,
  };
}

function serializeWaiting(w) {
  return {
    peerId: w.peerId,
    name: w.name,
    email: w.email,
    role: w.role,
    authMethod: w.authMethod,
    requestedAt: w.requestedAt,
  };
}

function serializeRoom(room) {
  return {
    id: room.id,
    code: room.code,
    title: room.title,
    description: room.description,
    hostId: room.hostId,
    hostName: room.hostName,
    waitingRoomEnabled: room.waitingRoomEnabled,
    locked: room.locked,
    allowScreenShare: room.allowScreenShare,
    allowChat: room.allowChat,
  };
}

export class SignalingHub {
  constructor(httpServer) {
    // roomId -> { participants: Map, waiting: Map, admitted: Set, chatHistory: [], startedAt }
    this.rooms = new Map();
    // roomId -> Map(blockKey -> expiresAt). Kept apart from room state so that a
    // removal still holds after the room empties out and is started again.
    this.blocked = new Map();
    this.socketsBySession = new Map(); // sessionId -> Set<ws>

    // Signing out (or a session expiring or being replaced) ends its live connections too.
    store.onSessionEnded((session) => this.closeSessionSockets(session.id));

    // Disable perMessageDeflate for sub-millisecond SDP/ICE signaling latency
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 256 * 1024,
      perMessageDeflate: false,
    });

    httpServer.on('upgrade', (req, socket, head) => {
      // Disable Nagle's algorithm so signaling packets send immediately
      socket.setNoDelay?.(true);
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }

      // Origin verification against Cross-Site WebSocket Hijacking
      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin && host) {
        try {
          const originUrl = new URL(origin);
          const allowedHosts = new Set([host]);
          // The Vite dev server proxies /ws from another port; only relevant outside production.
          if (!config.isProd) {
            allowedHosts.add('localhost:5173');
            allowedHosts.add('127.0.0.1:5173');
          }
          const allowedOrigins = new Set(config.allowedOrigins);
          if (!allowedHosts.has(originUrl.host) && !allowedOrigins.has(originUrl.origin)) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      const cookies = parseCookieHeader(req.headers.cookie);
      const token = cookies[config.sessionCookieName];
      const session = token ? store.getSessionByRawToken(token) : null;

      if (!session) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleConnection(ws, session);
      });
    });

    // Heartbeat keep-alive
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }, 25000);
    this.heartbeat.unref();
  }

  /** Closes every connection (server shutdown). Clients see a normal drop and try to reconnect. */
  close() {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) {
      try {
        ws.close(1001, 'server shutting down');
      } catch {
        // ignore
      }
    }
    this.wss.close();
  }

  getOrCreateRoomState(roomId) {
    let state = this.rooms.get(roomId);
    if (!state) {
      state = {
        participants: new Map(),
        waiting: new Map(),
        // Sessions let in during this meeting; they skip the waiting room when
        // their connection drops and comes back.
        admitted: new Set(),
        chatHistory: [],
        startedAt: Date.now(),
      };
      this.rooms.set(roomId, state);
    }
    return state;
  }

  getRoomStats(roomId) {
    const state = this.rooms.get(roomId);
    if (!state) return { participantCount: 0, waitingCount: 0 };
    return {
      participantCount: state.participants.size,
      waitingCount: state.waiting.size,
    };
  }

  broadcastToRoom(roomId, payload, excludePeerId = null) {
    const state = this.rooms.get(roomId);
    if (!state) return;
    // Serialize JSON once per broadcast instead of once per recipient
    const encoded = JSON.stringify(payload);
    for (const [peerId, participant] of state.participants.entries()) {
      if (peerId !== excludePeerId && participant.ws && participant.ws.readyState === 1) {
        participant.ws.send(encoded);
      }
    }
  }

  notifyHostsWaitingList(roomId) {
    const state = this.rooms.get(roomId);
    if (!state) return;
    const waitingList = Array.from(state.waiting.values()).map(serializeWaiting);
    for (const participant of state.participants.values()) {
      if (participant.isHost) {
        safeSend(participant.ws, { type: 'waiting-updated', waiting: waitingList });
      }
    }
  }

  broadcastRoomSettings(room) {
    const state = this.rooms.get(room.id);
    if (!state) return;
    const serialized = serializeRoom(room);
    this.broadcastToRoom(room.id, { type: 'room-settings-updated', room: serialized });
    for (const waiter of state.waiting.values()) {
      safeSend(waiter.ws, { type: 'room-settings-updated', room: serialized });
    }
  }

  endMeeting(roomId, reason = 'The host has ended this meeting.') {
    const state = this.rooms.get(roomId);
    if (!state) return;
    for (const member of [...state.participants.values(), ...state.waiting.values()]) {
      safeSend(member.ws, { type: 'meeting-ended', reason });
      if (member.ws.meta) {
        member.ws.meta.roomId = null;
        member.ws.meta.status = 'connected';
      }
    }
    this.rooms.delete(roomId);
  }

  closeSessionSockets(sessionId) {
    const sockets = this.socketsBySession.get(sessionId);
    if (!sockets) return;
    for (const ws of Array.from(sockets)) {
      safeSend(ws, {
        type: 'session-ended',
        reason: 'Your session ended. If you opened this meeting in another tab, continue there.',
      });
      this.cleanupSocket(ws);
      try {
        ws.close(CLOSE_SESSION_ENDED, 'session ended');
      } catch {
        // ignore
      }
    }
  }

  isBlocked(roomId, sessionLike) {
    const entries = this.blocked.get(roomId);
    if (!entries) return false;
    const key = blockKey(sessionLike);
    const expiresAt = entries.get(key);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      entries.delete(key);
      if (entries.size === 0) this.blocked.delete(roomId);
      return false;
    }
    return true;
  }

  block(roomId, sessionLike) {
    let entries = this.blocked.get(roomId);
    if (!entries) {
      entries = new Map();
      this.blocked.set(roomId, entries);
    }
    const now = Date.now();
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(key);
    }
    entries.set(blockKey(sessionLike), now + BLOCK_TTL_MS);
  }

  /** Disconnects an older connection of the same session without letting it auto-reconnect. */
  replaceSocket(oldWs) {
    safeSend(oldWs, {
      type: 'replaced',
      reason: 'You joined this meeting from another tab or device.',
    });
    try {
      if (oldWs.meta) {
        oldWs.meta.roomId = null;
        oldWs.meta.status = 'connected';
      }
      oldWs.close(CLOSE_REPLACED, 'replaced');
    } catch {
      // ignore
    }
  }

  admitWaiter(room, state, waiter) {
    state.waiting.delete(waiter.peerId);
    const participant = {
      ws: waiter.ws,
      peerId: waiter.peerId,
      sessionId: waiter.sessionId,
      userId: waiter.userId,
      inviteCodeId: waiter.inviteCodeId,
      name: waiter.name,
      email: waiter.email,
      role: waiter.role,
      isHost: false,
      authMethod: waiter.authMethod,
      audioEnabled: waiter.initialAudio,
      videoEnabled: waiter.initialVideo,
      screenSharing: false,
      handRaised: false,
      joinedAt: Date.now(),
    };

    if (state.participants.size === 0) {
      state.startedAt = Date.now();
    }

    const existingPeers = Array.from(state.participants.values()).map(serializeParticipant);
    state.participants.set(participant.peerId, participant);
    state.admitted.add(participant.sessionId);
    waiter.ws.meta.status = 'admitted';

    safeSend(participant.ws, {
      type: 'joined',
      selfPeerId: participant.peerId,
      isHost: false,
      room: serializeRoom(room),
      startedAt: state.startedAt,
      participants: [...existingPeers, serializeParticipant(participant)],
      waiting: [],
      chatHistory: state.chatHistory.filter((m) => !m.isDirect),
    });

    this.broadcastToRoom(
      room.id,
      { type: 'peer-joined', participant: serializeParticipant(participant) },
      participant.peerId
    );
    this.notifyHostsWaitingList(room.id);

    store.addAudit({
      roomId: room.id,
      roomCode: room.code,
      event: 'meeting.admitted',
      actorName: participant.name,
      actorRole: participant.role,
      authMethod: participant.authMethod,
      detail: `Admitted from Waiting Room into "${room.title}"`,
    });
  }

  handleConnection(ws, session) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const peerId = generateId('peer');
    ws.meta = {
      peerId,
      session,
      roomId: null,
      status: 'connected', // connected | waiting | admitted
      buckets: new Map(),
    };

    let sockets = this.socketsBySession.get(session.id);
    if (!sockets) {
      sockets = new Set();
      this.socketsBySession.set(session.id, sockets);
    }
    sockets.add(ws);

    safeSend(ws, { type: 'connected', peerId });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (!this.allowMessage(ws, msg.type)) return;
      try {
        this.handleMessage(ws, msg);
      } catch (err) {
        console.error('[VaultMeet] Signaling message failed:', err.message);
      }
    });

    const onGone = () => {
      this.cleanupSocket(ws);
      const set = this.socketsBySession.get(session.id);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.socketsBySession.delete(session.id);
      }
    };
    ws.on('close', onGone);
    ws.on('error', onGone);
  }

  allowMessage(ws, type) {
    const category = rateCategory(type);
    let bucket = ws.meta.buckets.get(category);
    if (!bucket) {
      bucket = new TokenBucket(RATE_LIMITS[category]);
      ws.meta.buckets.set(category, bucket);
    }
    if (bucket.take()) return true;
    if (category === 'chat') {
      const now = Date.now();
      // Tell the sender once per pause, not once per dropped message.
      if (now - (ws.meta.lastRateNoticeAt || 0) > 3000) {
        ws.meta.lastRateNoticeAt = now;
        safeSend(ws, {
          type: 'rate-limited',
          scope: 'chat',
          reason: 'You are sending messages too quickly. Wait a moment and try again.',
        });
      }
    }
    return false;
  }

  cleanupSocket(ws) {
    const { roomId, peerId } = ws.meta || {};
    if (!roomId) return;

    const state = this.rooms.get(roomId);
    if (!state) return;

    const removedParticipant = state.participants.get(peerId);
    if (removedParticipant) {
      state.participants.delete(peerId);
      this.broadcastToRoom(roomId, { type: 'peer-left', peerId });
    }

    const removedWaiter = state.waiting.get(peerId);
    if (removedWaiter) {
      state.waiting.delete(peerId);
      this.notifyHostsWaitingList(roomId);
    }

    if (state.participants.size === 0 && state.waiting.size === 0) {
      this.rooms.delete(roomId);
    }
    ws.meta.roomId = null;
    ws.meta.status = 'disconnected';
  }

  handleMessage(ws, msg) {
    const { peerId, session } = ws.meta;

    // 1. JOIN ROOM
    if (msg.type === 'join-room') {
      if (!store.isSessionActive(session.id)) {
        safeSend(ws, { type: 'session-ended', reason: 'Your session has expired. Please sign in again.' });
        ws.close(CLOSE_SESSION_ENDED, 'session ended');
        return;
      }
      const room = typeof msg.roomId === 'string' ? store.getRoomById(msg.roomId) : null;
      if (!room) {
        safeSend(ws, { type: 'join-rejected', reason: 'Meeting room not found.' });
        return;
      }
      if (session.authMethod === 'one-time-code' && session.allowedRoomId !== room.id) {
        safeSend(ws, {
          type: 'join-rejected',
          reason: 'Your one-time access code is not valid for this meeting room.',
        });
        return;
      }

      const isHost = session.role === 'host' && session.userId === room.hostId;
      if (room.locked && !isHost) {
        safeSend(ws, {
          type: 'join-rejected',
          reason: 'This meeting has been locked by the host.',
        });
        return;
      }

      const blockIdentity = {
        userId: session.userId,
        inviteCodeId: session.inviteCodeId || null,
        sessionId: session.id,
      };
      if (!isHost && this.isBlocked(room.id, blockIdentity)) {
        safeSend(ws, {
          type: 'join-rejected',
          reason: 'The host removed you from this meeting. Ask the host for a new invite link to rejoin.',
        });
        return;
      }

      // If already in a room (this one included), leave it first
      if (ws.meta.roomId) {
        this.cleanupSocket(ws);
        ws.meta.status = 'connected';
      }

      const state = this.getOrCreateRoomState(room.id);

      // Evict any stale ghost socket from the same session (e.g. page refresh or Wi-Fi handoff)
      for (const [oldPeerId, oldParticipant] of state.participants.entries()) {
        if (oldParticipant.sessionId === session.id && oldPeerId !== peerId) {
          state.participants.delete(oldPeerId);
          this.broadcastToRoom(room.id, { type: 'peer-left', peerId: oldPeerId });
          this.replaceSocket(oldParticipant.ws);
        }
      }
      let wasWaiting = false;
      for (const [oldPeerId, oldWaiter] of state.waiting.entries()) {
        if (oldWaiter.sessionId === session.id && oldPeerId !== peerId) {
          state.waiting.delete(oldPeerId);
          wasWaiting = true;
          this.replaceSocket(oldWaiter.ws);
        }
      }

      const audioEnabled = Boolean(msg.audioEnabled);
      const videoEnabled = Boolean(msg.videoEnabled);

      const alreadyAdmitted = state.admitted.has(session.id);
      const mustWait =
        !isHost && room.waitingRoomEnabled && !session.bypassWaitingRoom && !alreadyAdmitted;

      const isFull = mustWait
        ? state.waiting.size >= config.maxWaitingPerRoom
        : state.participants.size >= config.maxParticipantsPerRoom;
      if (isFull && !isHost) {
        if (state.participants.size === 0 && state.waiting.size === 0) this.rooms.delete(room.id);
        safeSend(ws, {
          type: 'join-rejected',
          reason: 'This meeting is full. Please let the host know.',
        });
        return;
      }

      ws.meta.roomId = room.id;

      if (mustWait) {
        const waiter = {
          ws,
          peerId,
          sessionId: session.id,
          userId: session.userId,
          inviteCodeId: session.inviteCodeId || null,
          name: session.displayName,
          email: session.email,
          role: session.role,
          authMethod: session.authMethod,
          initialAudio: audioEnabled,
          initialVideo: videoEnabled,
          requestedAt: Date.now(),
        };
        state.waiting.set(peerId, waiter);
        ws.meta.status = 'waiting';

        safeSend(ws, {
          type: 'waiting-room',
          selfPeerId: peerId,
          room: serializeRoom(room),
        });
        this.notifyHostsWaitingList(room.id);

        // A reconnect while still waiting is the same request, not a new log entry.
        if (wasWaiting) return;
        store.addAudit({
          roomId: room.id,
          roomCode: room.code,
          event: 'meeting.waiting',
          actorName: waiter.name,
          actorRole: waiter.role,
          authMethod: waiter.authMethod,
          detail: `Entered Waiting Room for "${room.title}"`,
        });
        return;
      }

      if (state.participants.size === 0) {
        state.startedAt = Date.now();
      }

      const participant = {
        ws,
        peerId,
        sessionId: session.id,
        userId: session.userId,
        inviteCodeId: session.inviteCodeId || null,
        name: session.displayName,
        email: session.email,
        role: session.role,
        isHost,
        authMethod: session.authMethod,
        audioEnabled,
        videoEnabled,
        screenSharing: false,
        handRaised: false,
        joinedAt: Date.now(),
      };

      const existingPeers = Array.from(state.participants.values()).map(serializeParticipant);
      state.participants.set(peerId, participant);
      state.admitted.add(session.id);
      ws.meta.status = 'admitted';

      safeSend(ws, {
        type: 'joined',
        selfPeerId: peerId,
        isHost,
        room: serializeRoom(room),
        startedAt: state.startedAt,
        participants: [...existingPeers, serializeParticipant(participant)],
        waiting: isHost ? Array.from(state.waiting.values()).map(serializeWaiting) : [],
        chatHistory: state.chatHistory.filter((m) => !m.isDirect),
      });

      this.broadcastToRoom(
        room.id,
        { type: 'peer-joined', participant: serializeParticipant(participant), rejoined: alreadyAdmitted },
        peerId
      );

      // A dropped connection coming back is not a new arrival.
      if (alreadyAdmitted) return;
      store.addAudit({
        roomId: room.id,
        roomCode: room.code,
        event: 'meeting.joined',
        actorName: participant.name,
        actorRole: participant.role,
        authMethod: participant.authMethod,
        detail: isHost
          ? `Host started/joined "${room.title}"`
          : `Joined "${room.title}" directly${session.bypassWaitingRoom ? ' (VIP pre-approved code)' : ''}`,
      });
      return;
    }

    // 1.5 LEAVE (deliberate, as opposed to a dropped connection)
    if (msg.type === 'leave') {
      // Someone who chooses to leave goes through the waiting room again if
      // they come back; only an interrupted connection is let straight back in.
      this.rooms.get(ws.meta.roomId)?.admitted.delete(session.id);
      this.cleanupSocket(ws);
      ws.meta.status = 'connected';
      return;
    }

    // All subsequent actions require being admitted in a room
    const roomId = ws.meta.roomId;
    if (!roomId || ws.meta.status !== 'admitted') return;
    const state = this.rooms.get(roomId);
    const room = store.getRoomById(roomId);
    if (!state || !room) return;
    const self = state.participants.get(peerId);
    if (!self) return;

    // 2. WEBRTC SIGNAL RELAY
    if (msg.type === 'signal') {
      const target = state.participants.get(msg.targetPeerId);
      if (!target || target.peerId === peerId) return;
      const data = sanitizeSignal(msg.data);
      if (!data) return;
      safeSend(target.ws, {
        type: 'signal',
        fromPeerId: peerId,
        data,
      });
      return;
    }

    // 3. MEDIA STATE UPDATE
    if (msg.type === 'media-state') {
      if (typeof msg.audioEnabled === 'boolean') self.audioEnabled = msg.audioEnabled;
      if (typeof msg.videoEnabled === 'boolean') self.videoEnabled = msg.videoEnabled;
      if (typeof msg.screenSharing === 'boolean') {
        self.screenSharing = msg.screenSharing && (room.allowScreenShare || self.isHost);
      }
      this.broadcastToRoom(roomId, {
        type: 'peer-media-updated',
        peerId,
        audioEnabled: self.audioEnabled,
        videoEnabled: self.videoEnabled,
        screenSharing: self.screenSharing,
      });
      return;
    }

    // 4. RAISE HAND
    if (msg.type === 'raise-hand') {
      self.handRaised = Boolean(msg.raised);
      this.broadcastToRoom(roomId, {
        type: 'peer-hand-updated',
        peerId,
        handRaised: self.handRaised,
      });
      return;
    }

    // 4.5 RECORDING NOTICE
    // Recording happens in the recorder's own browser; this only makes sure
    // everyone in the meeting (and anyone who joins later) can see it.
    if (msg.type === 'recording-state') {
      const active = Boolean(msg.active);
      if (Boolean(self.recording) === active) return;
      self.recording = active;
      this.broadcastToRoom(roomId, {
        type: 'peer-recording-updated',
        peerId,
        name: self.name,
        recording: active,
      });
      store.addAudit({
        roomId: room.id,
        roomCode: room.code,
        event: active ? 'meeting.recording-started' : 'meeting.recording-stopped',
        actorUserId: self.userId,
        actorName: self.name,
        actorRole: self.isHost ? 'host' : 'client',
        authMethod: self.authMethod,
        detail: active ? 'Started an audio recording' : 'Stopped the audio recording',
      });
      return;
    }

    // 5. FLOATING REACTION
    if (msg.type === 'reaction') {
      if (!ALLOWED_REACTIONS.has(msg.emoji)) return;
      this.broadcastToRoom(roomId, {
        type: 'reaction',
        id: generateId('rxn'),
        peerId,
        senderName: self.name,
        emoji: msg.emoji,
        timestamp: Date.now(),
      });
      return;
    }

    // 5.5 LIVE CLOSED CAPTIONS RELAY
    if (msg.type === 'caption') {
      const text = sanitizeText(msg.text, 280);
      if (!text) return;
      this.broadcastToRoom(roomId, {
        type: 'caption',
        peerId,
        senderName: self.name,
        text,
        isFinal: Boolean(msg.isFinal),
        timestamp: Date.now(),
      });
      return;
    }

    // 6. IN-MEETING CHAT (Everyone or Direct Message)
    if (msg.type === 'chat') {
      if (!room.allowChat && !self.isHost) return;
      const text = sanitizeText(msg.text, 1500);
      if (!text) return;

      const targetPeer = msg.toPeerId ? state.participants.get(msg.toPeerId) : null;
      const messageObj = {
        id: generateId('msg'),
        senderPeerId: peerId,
        senderName: self.name,
        senderRole: self.isHost ? 'host' : 'client',
        authMethod: self.authMethod,
        text,
        isDirect: Boolean(targetPeer),
        toPeerId: targetPeer ? targetPeer.peerId : null,
        toName: targetPeer ? targetPeer.name : null,
        timestamp: Date.now(),
      };

      if (targetPeer) {
        safeSend(self.ws, { type: 'chat-message', message: messageObj });
        if (targetPeer.peerId !== peerId) {
          safeSend(targetPeer.ws, { type: 'chat-message', message: messageObj });
        }
      } else {
        state.chatHistory.push(messageObj);
        if (state.chatHistory.length > 100) state.chatHistory.shift();
        this.broadcastToRoom(roomId, { type: 'chat-message', message: messageObj });
      }
      return;
    }

    // 7. HOST MODERATION CONTROLS
    if (!self.isHost) return;

    if (msg.type === 'admit-peer' || msg.type === 'admit-all') {
      const waiters =
        msg.type === 'admit-all'
          ? Array.from(state.waiting.values())
          : [state.waiting.get(msg.targetPeerId)].filter(Boolean);
      for (const waiter of waiters) {
        if (state.participants.size >= config.maxParticipantsPerRoom) {
          safeSend(ws, {
            type: 'notice',
            text: `This meeting is full (${config.maxParticipantsPerRoom} participants). Nobody else can be admitted until someone leaves.`,
          });
          break;
        }
        this.admitWaiter(room, state, waiter);
      }
      return;
    }

    if (msg.type === 'deny-peer') {
      const waiter = state.waiting.get(msg.targetPeerId);
      if (!waiter) return;
      state.waiting.delete(waiter.peerId);
      this.block(roomId, waiter);
      waiter.ws.meta.roomId = null;
      waiter.ws.meta.status = 'connected';
      safeSend(waiter.ws, {
        type: 'denied',
        reason: 'The host declined your request to enter this meeting.',
      });
      this.notifyHostsWaitingList(roomId);
      store.addAudit({
        roomId: room.id,
        roomCode: room.code,
        event: 'meeting.denied',
        actorName: self.name,
        actorRole: 'host',
        authMethod: 'account',
        detail: `Declined entry for ${waiter.name}`,
      });
      return;
    }

    if (msg.type === 'host-mute-peer') {
      const target = state.participants.get(msg.targetPeerId);
      if (!target || target.isHost) return;
      target.audioEnabled = false;
      safeSend(target.ws, { type: 'force-mute', byName: self.name });
      this.broadcastToRoom(roomId, {
        type: 'peer-media-updated',
        peerId: target.peerId,
        audioEnabled: false,
        videoEnabled: target.videoEnabled,
        screenSharing: target.screenSharing,
      });
      return;
    }

    if (msg.type === 'host-mute-all') {
      for (const target of state.participants.values()) {
        if (target.isHost) continue;
        target.audioEnabled = false;
        safeSend(target.ws, { type: 'force-mute', byName: self.name });
        this.broadcastToRoom(roomId, {
          type: 'peer-media-updated',
          peerId: target.peerId,
          audioEnabled: false,
          videoEnabled: target.videoEnabled,
          screenSharing: target.screenSharing,
        });
      }
      return;
    }

    if (msg.type === 'host-remove-peer') {
      const target = state.participants.get(msg.targetPeerId);
      if (!target || target.isHost) return;
      state.participants.delete(target.peerId);
      state.admitted.delete(target.sessionId);
      this.block(roomId, target);
      target.ws.meta.roomId = null;
      target.ws.meta.status = 'connected';
      safeSend(target.ws, {
        type: 'removed',
        reason: 'You were removed from the meeting by the host.',
      });
      this.broadcastToRoom(roomId, { type: 'peer-left', peerId: target.peerId });
      store.addAudit({
        roomId: room.id,
        roomCode: room.code,
        event: 'meeting.removed',
        actorName: self.name,
        actorRole: 'host',
        authMethod: 'account',
        detail: `Removed ${target.name} from the meeting`,
      });
      return;
    }

    if (msg.type === 'host-update-settings') {
      const updated = store.updateRoom(room.id, {
        locked: typeof msg.locked === 'boolean' ? msg.locked : undefined,
        waitingRoomEnabled:
          typeof msg.waitingRoomEnabled === 'boolean' ? msg.waitingRoomEnabled : undefined,
        allowScreenShare:
          typeof msg.allowScreenShare === 'boolean' ? msg.allowScreenShare : undefined,
        allowChat: typeof msg.allowChat === 'boolean' ? msg.allowChat : undefined,
      });
      if (updated) {
        this.broadcastRoomSettings(updated);
        store.addAudit({
          roomId: room.id,
          roomCode: room.code,
          event: 'room.settings',
          actorName: self.name,
          actorRole: 'host',
          authMethod: 'account',
          detail: `Updated room security (Locked: ${updated.locked}, Waiting Room: ${updated.waitingRoomEnabled})`,
        });
      }
      return;
    }

    if (msg.type === 'host-end-meeting') {
      store.addAudit({
        roomId: room.id,
        roomCode: room.code,
        event: 'meeting.ended',
        actorName: self.name,
        actorRole: 'host',
        authMethod: 'account',
        detail: `Ended meeting "${room.title}" for all participants`,
      });
      this.endMeeting(roomId, `${self.name} ended the meeting for all participants.`);
    }
  }
}
