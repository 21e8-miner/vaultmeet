import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { store } from './store.js';
import { generateId, parseCookieHeader, sanitizeText } from './security.js';

const ALLOWED_REACTIONS = new Set(['👍', '👏', '❤️', '🎉', '😂', '😮', '🔥', '🙌']);

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function serializeParticipant(p) {
  return {
    peerId: p.peerId,
    name: p.name,
    email: p.email,
    role: p.role,
    isHost: p.isHost,
    authMethod: p.authMethod,
    audioEnabled: p.audioEnabled,
    videoEnabled: p.videoEnabled,
    screenSharing: p.screenSharing,
    handRaised: p.handRaised,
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
    this.rooms = new Map(); // roomId -> { participants: Map, waiting: Map, chatHistory: [], startedAt }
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
          const allowedHosts = new Set([host, 'localhost:5173', '127.0.0.1:5173']);
          if (!allowedHosts.has(originUrl.host)) {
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

  getOrCreateRoomState(roomId) {
    let state = this.rooms.get(roomId);
    if (!state) {
      state = {
        participants: new Map(),
        waiting: new Map(),
        chatHistory: [],
        files: new Map(),
        filesTotalBytes: 0,
        waitingMessage: null,
        startedAt: Date.now(),
      };
      this.rooms.set(roomId, state);
    }
    return state;
  }

  isHostPresent(state) {
    if (!state) return false;
    for (const p of state.participants.values()) {
      if (p.isHost) return true;
    }
    return false;
  }

  notifyWaitingRoomStatus(roomId) {
    const state = this.rooms.get(roomId);
    if (!state || state.waiting.size === 0) return;
    const payload = JSON.stringify({
      type: 'waiting-status',
      hostPresent: this.isHostPresent(state),
      waitingMessage: state.waitingMessage,
    });
    for (const waiter of state.waiting.values()) {
      if (waiter.ws && waiter.ws.readyState === 1) {
        waiter.ws.send(payload);
      }
    }
  }

  findAdmittedParticipantBySession(roomId, sessionId) {
    const state = this.rooms.get(roomId);
    if (!state) return null;
    for (const p of state.participants.values()) {
      if (p.sessionId === sessionId) return p;
    }
    return null;
  }

  shareEphemeralFile(roomId, sender, { name, mimeType, buffer, toPeerId }) {
    const state = this.rooms.get(roomId);
    if (!state) return null;

    const MAX_ROOM_FILE_BYTES = 50 * 1024 * 1024;
    while (
      state.files.size > 0 &&
      state.filesTotalBytes + buffer.length > MAX_ROOM_FILE_BYTES
    ) {
      const oldestKey = state.files.keys().next().value;
      const oldest = state.files.get(oldestKey);
      state.files.delete(oldestKey);
      state.filesTotalBytes = Math.max(0, state.filesTotalBytes - (oldest?.size || 0));
    }

    const fileId = generateId('file');
    const targetPeer = toPeerId ? state.participants.get(toPeerId) : null;
    const isImage = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType);

    const record = {
      id: fileId,
      name,
      mimeType,
      size: buffer.length,
      buffer,
      allowedPeerIds: targetPeer ? new Set([sender.peerId, targetPeer.peerId]) : null,
      createdAt: Date.now(),
    };
    state.files.set(fileId, record);
    state.filesTotalBytes += buffer.length;

    const attachment = {
      id: fileId,
      name,
      mimeType,
      size: buffer.length,
      isImage,
      url: `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(fileId)}`,
    };

    const messageObj = {
      id: generateId('msg'),
      senderPeerId: sender.peerId,
      senderName: sender.name,
      senderRole: sender.isHost ? 'host' : 'client',
      authMethod: sender.authMethod,
      text: `Shared ${name}`,
      attachment,
      isDirect: Boolean(targetPeer),
      toPeerId: targetPeer ? targetPeer.peerId : null,
      toName: targetPeer ? targetPeer.name : null,
      timestamp: Date.now(),
    };

    if (targetPeer) {
      safeSend(sender.ws, { type: 'chat-message', message: messageObj });
      if (targetPeer.peerId !== sender.peerId) {
        safeSend(targetPeer.ws, { type: 'chat-message', message: messageObj });
      }
    } else {
      state.chatHistory.push(messageObj);
      if (state.chatHistory.length > 100) state.chatHistory.shift();
      this.broadcastToRoom(roomId, { type: 'chat-message', message: messageObj });
    }

    return messageObj;
  }

  getEphemeralFile(roomId, fileId) {
    const state = this.rooms.get(roomId);
    if (!state) return null;
    return state.files.get(fileId) || null;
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
    for (const p of state.participants.values()) {
      safeSend(p.ws, { type: 'meeting-ended', reason });
      p.roomId = null;
    }
    for (const w of state.waiting.values()) {
      safeSend(w.ws, { type: 'meeting-ended', reason });
      w.roomId = null;
    }
    this.rooms.delete(roomId);
  }

  admitWaiter(room, state, waiter) {
    state.waiting.delete(waiter.peerId);
    const participant = {
      ws: waiter.ws,
      peerId: waiter.peerId,
      sessionId: waiter.sessionId,
      userId: waiter.userId,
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
    };

    safeSend(ws, { type: 'connected', peerId });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this.handleMessage(ws, msg);
    });

    ws.on('close', () => {
      this.cleanupSocket(ws);
    });

    ws.on('error', () => {
      this.cleanupSocket(ws);
    });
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
      if (removedParticipant.isHost) {
        this.notifyWaitingRoomStatus(roomId);
      }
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
      const room = store.getRoomById(msg.roomId);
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

      // If already in another room, clean up
      if (ws.meta.roomId) {
        this.cleanupSocket(ws);
      }

      const state = this.getOrCreateRoomState(room.id);

      // Evict any stale ghost socket from the same session (e.g. page refresh or Wi-Fi handoff)
      for (const [oldPeerId, oldParticipant] of state.participants.entries()) {
        if (oldParticipant.sessionId === session.id && oldPeerId !== peerId) {
          state.participants.delete(oldPeerId);
          this.broadcastToRoom(room.id, { type: 'peer-left', peerId: oldPeerId });
          try {
            oldParticipant.ws.meta.roomId = null;
            oldParticipant.ws.close();
          } catch {
            // ignore
          }
        }
      }
      for (const [oldPeerId, oldWaiter] of state.waiting.entries()) {
        if (oldWaiter.sessionId === session.id && oldPeerId !== peerId) {
          state.waiting.delete(oldPeerId);
          try {
            oldWaiter.ws.meta.roomId = null;
            oldWaiter.ws.close();
          } catch {
            // ignore
          }
        }
      }

      const audioEnabled = Boolean(msg.audioEnabled);
      const videoEnabled = Boolean(msg.videoEnabled);
      ws.meta.roomId = room.id;

      const mustWait = !isHost && room.waitingRoomEnabled && !session.bypassWaitingRoom;

      if (mustWait) {
        const waiter = {
          ws,
          peerId,
          sessionId: session.id,
          userId: session.userId,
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
          hostPresent: this.isHostPresent(state),
          waitingMessage: state.waitingMessage,
        });
        this.notifyHostsWaitingList(room.id);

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
      ws.meta.status = 'admitted';

      safeSend(ws, {
        type: 'joined',
        selfPeerId: peerId,
        isHost,
        room: serializeRoom(room),
        startedAt: state.startedAt,
        participants: [...existingPeers, serializeParticipant(participant)],
        waiting: isHost ? Array.from(state.waiting.values()).map(serializeWaiting) : [],
        waitingMessage: isHost ? state.waitingMessage : null,
        chatHistory: state.chatHistory.filter((m) => !m.isDirect),
      });

      if (isHost) {
        this.notifyWaitingRoomStatus(room.id);
      }

      this.broadcastToRoom(
        room.id,
        { type: 'peer-joined', participant: serializeParticipant(participant) },
        peerId
      );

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
      safeSend(target.ws, {
        type: 'signal',
        fromPeerId: peerId,
        data: msg.data,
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

    if (msg.type === 'admit-peer') {
      const waiter = state.waiting.get(msg.targetPeerId);
      if (waiter) this.admitWaiter(room, state, waiter);
      if (state.waiting.size === 0) state.waitingMessage = null;
      return;
    }

    if (msg.type === 'admit-all') {
      for (const waiter of Array.from(state.waiting.values())) {
        this.admitWaiter(room, state, waiter);
      }
      state.waitingMessage = null;
      return;
    }

    if (msg.type === 'host-waiting-message') {
      const note = sanitizeText(msg.text || '', 180);
      state.waitingMessage = note || null;
      this.notifyWaitingRoomStatus(roomId);
      safeSend(self.ws, {
        type: 'waiting-status',
        hostPresent: true,
        waitingMessage: state.waitingMessage,
      });
      return;
    }

    if (msg.type === 'deny-peer') {
      const waiter = state.waiting.get(msg.targetPeerId);
      if (!waiter) return;
      state.waiting.delete(waiter.peerId);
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
