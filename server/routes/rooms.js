import express, { Router } from 'express';
import { store } from '../store.js';
import {
  generateOneTimeCode,
  normalizeRoomCode,
  resolvePublicUrl,
  sanitizeText,
  validateEmail,
} from '../security.js';
import { requireAuth, requireHost } from './auth.js';

const SAFE_INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function formatCodeStatus(codeRecord) {
  const now = Date.now();
  let status = 'active';
  if (codeRecord.revokedAt) status = 'revoked';
  else if (!codeRecord.reusable && codeRecord.redeemedAt) status = 'redeemed';
  else if (now >= codeRecord.expiresAt) status = 'expired';

  return {
    id: codeRecord.id,
    roomId: codeRecord.roomId,
    roomCode: codeRecord.roomCode,
    codeHint: codeRecord.codeHint,
    label: codeRecord.label,
    boundEmail: codeRecord.boundEmail,
    bypassWaitingRoom: codeRecord.bypassWaitingRoom,
    reusable: Boolean(codeRecord.reusable),
    useCount: codeRecord.useCount || 0,
    createdAt: codeRecord.createdAt,
    expiresAt: codeRecord.expiresAt,
    redeemedAt: codeRecord.redeemedAt,
    redeemedByName: codeRecord.redeemedByName,
    revokedAt: codeRecord.revokedAt,
    status,
  };
}

export function createRoomsRouter(signalingHub) {
  const router = Router();

  router.use(requireAuth);

  // List rooms relevant to current user
  router.get('/', (req, res) => {
    const { session } = req;

    if (session.role === 'host' && session.authMethod === 'account') {
      const rooms = store.getRoomsByHost(session.userId).map((room) => {
        const stats = signalingHub.getRoomStats(room.id);
        const codes = store.getAccessCodesByRoom(room.id);
        const now = Date.now();
        const activeCodes = codes.filter(
          (c) => !c.revokedAt && !c.redeemedAt && now < c.expiresAt
        ).length;
        return {
          ...room,
          participantCount: stats.participantCount,
          waitingCount: stats.waitingCount,
          isLive: stats.participantCount > 0,
          activeCodeCount: activeCodes,
        };
      });
      const auditLogs = store.getAuditLogs({ hostId: session.userId, limit: 30 });
      return res.json({ rooms, auditLogs });
    }

    if (session.authMethod === 'one-time-code' && session.allowedRoomId) {
      const room = store.getRoomById(session.allowedRoomId);
      if (!room) return res.json({ rooms: [], auditLogs: [] });
      const stats = signalingHub.getRoomStats(room.id);
      return res.json({
        rooms: [
          {
            id: room.id,
            code: room.code,
            title: room.title,
            description: room.description,
            hostName: room.hostName,
            waitingRoomEnabled: room.waitingRoomEnabled,
            locked: room.locked,
            allowScreenShare: room.allowScreenShare,
            allowChat: room.allowChat,
            participantCount: stats.participantCount,
            isLive: stats.participantCount > 0,
          },
        ],
        auditLogs: [],
      });
    }

    // Authenticated client account: show available rooms directory summary (if demo) or allow joining by ID
    const rooms = store.getAllRoomsPublicSummary().map((room) => {
      const stats = signalingHub.getRoomStats(room.id);
      return {
        ...room,
        participantCount: stats.participantCount,
        isLive: stats.participantCount > 0,
      };
    });
    return res.json({ rooms, auditLogs: [] });
  });

  // Create a new room (host only)
  router.post('/', requireHost, (req, res) => {
    const title = sanitizeText(req.body?.title, 80);
    const description = sanitizeText(req.body?.description || '', 200);
    if (title.length < 2) {
      return res.status(400).json({ error: 'Meeting title must be at least 2 characters.' });
    }
    const host = store.findUserById(req.session.userId);
    if (!host) {
      return res.status(401).json({ error: 'Host account not found.' });
    }

    const room = store.createRoom({
      host,
      title,
      description,
      waitingRoomEnabled: req.body?.waitingRoomEnabled !== false,
      allowScreenShare: req.body?.allowScreenShare !== false,
      allowChat: req.body?.allowChat !== false,
    });

    return res.status(201).json({
      room: {
        ...room,
        participantCount: 0,
        waitingCount: 0,
        isLive: false,
        activeCodeCount: 0,
      },
    });
  });

  // Lookup room by code (XXX-XXXX-XXX) or room ID
  router.get('/lookup/:identifier', (req, res) => {
    const raw = req.params.identifier;
    const normalizedCode = normalizeRoomCode(raw);
    const room =
      (normalizedCode ? store.getRoomByCode(normalizedCode) : null) || store.getRoomById(raw);

    if (!room) {
      return res.status(404).json({ error: 'Meeting room not found. Check the Meeting ID and try again.' });
    }

    if (req.session.authMethod === 'one-time-code' && req.session.allowedRoomId !== room.id) {
      return res.status(403).json({
        error: 'Your one-time access code is scoped to a different meeting room.',
      });
    }

    const isHost = req.session.role === 'host' && req.session.userId === room.hostId;
    const stats = signalingHub.getRoomStats(room.id);

    return res.json({
      room: {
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
        participantCount: stats.participantCount,
        isLive: stats.participantCount > 0,
      },
      isHost,
    });
  });

  // Update room settings (host owner only)
  router.patch('/:roomId', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Only the room host can update settings.' });
    }

    const updated = store.updateRoom(room.id, {
      title: typeof req.body?.title === 'string' ? sanitizeText(req.body.title, 80) : undefined,
      description:
        typeof req.body?.description === 'string'
          ? sanitizeText(req.body.description, 200)
          : undefined,
      waitingRoomEnabled:
        typeof req.body?.waitingRoomEnabled === 'boolean' ? req.body.waitingRoomEnabled : undefined,
      locked: typeof req.body?.locked === 'boolean' ? req.body.locked : undefined,
      allowScreenShare:
        typeof req.body?.allowScreenShare === 'boolean' ? req.body.allowScreenShare : undefined,
      allowChat: typeof req.body?.allowChat === 'boolean' ? req.body.allowChat : undefined,
    });

    signalingHub.broadcastRoomSettings(updated);
    return res.json({ room: updated });
  });

  // Delete room (host owner only)
  router.delete('/:roomId', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Only the room host can delete this room.' });
    }

    signalingHub.endMeeting(room.id, 'The host closed and removed this meeting room.');
    store.deleteRoom(room.id);
    return res.json({ ok: true });
  });

  // List one-time access codes for a room
  router.get('/:roomId/codes', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const codes = store.getAccessCodesByRoom(room.id).map(formatCodeStatus);
    return res.json({ codes });
  });

  // Issue a new single-use expiring access code
  router.post('/:roomId/codes', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Only the room host can issue access codes.' });
    }

    const label = sanitizeText(req.body?.label || '', 60);
    const allowedTtls = [15, 30, 60, 240, 1440, 10080];
    const requestedTtl = Number(req.body?.ttlMinutes || 1440);
    const ttlMinutes = allowedTtls.includes(requestedTtl) ? requestedTtl : 1440;
    const bypassWaitingRoom = Boolean(req.body?.bypassWaitingRoom);
    const reusable = Boolean(req.body?.reusable);

    const rawCode = generateOneTimeCode();
    const record = store.createAccessCode({
      room,
      rawCode,
      label,
      boundEmail: null,
      bypassWaitingRoom,
      reusable,
      ttlMinutes,
      createdBy: req.session.displayName,
    });

    const publicUrl = resolvePublicUrl(req);
    return res.status(201).json({
      rawCode,
      publicUrl,
      inviteUrl: publicUrl ? `${publicUrl}/join/${encodeURIComponent(rawCode)}` : null,
      code: formatCodeStatus(record),
    });
  });

  // Revoke an unused access code
  router.delete('/:roomId/codes/:codeId', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const revoked = store.revokeAccessCode(room.id, req.params.codeId, req.session.displayName);
    if (!revoked) {
      return res.status(400).json({ error: 'Code cannot be revoked (already used, revoked, or missing).' });
    }
    return res.json({ code: formatCodeStatus(revoked) });
  });

  // Audit log for a specific room
  router.get('/:roomId/audit', requireHost, (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (room.hostId !== req.session.userId) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    return res.json({ auditLogs: store.getAuditLogs({ roomId: room.id, limit: 60 }) });
  });

  // Ephemeral in-memory file upload for active meeting chat (wiped automatically when meeting ends)
  router.post(
    '/:roomId/files',
    express.raw({ type: '*/*', limit: '10mb' }),
    (req, res) => {
      const room = store.getRoomById(req.params.roomId);
      if (!room) return res.status(404).json({ error: 'Meeting not found.' });

      const isHost = req.session.role === 'host' && req.session.userId === room.hostId;
      if (!room.allowChat && !isHost) {
        return res.status(403).json({ error: 'Chat & file sharing are disabled by the host.' });
      }

      const participant = signalingHub.findAdmittedParticipantBySession(room.id, req.session.id);
      if (!participant) {
        return res.status(403).json({ error: 'Join the meeting before sharing files.' });
      }

      const buffer = Buffer.isBuffer(req.body) ? req.body : null;
      if (!buffer || buffer.length === 0) {
        return res.status(400).json({ error: 'Empty file upload.' });
      }
      if (buffer.length > 10 * 1024 * 1024) {
        return res.status(413).json({ error: 'Files must be 10 MB or smaller.' });
      }

      let rawName = 'Shared-File';
      try {
        rawName = decodeURIComponent(req.get('x-file-name') || 'Shared-File');
      } catch {
        rawName = req.get('x-file-name') || 'Shared-File';
      }
      const safeName = sanitizeText(rawName, 120).replace(/[/\\?%*:|"<>]/g, '_') || 'Shared-File';
      const mimeType = sanitizeText(req.get('x-file-type') || 'application/octet-stream', 80).toLowerCase();
      const toPeerId = sanitizeText(req.get('x-to-peer-id') || '', 64) || null;

      const message = signalingHub.shareEphemeralFile(room.id, participant, {
        name: safeName,
        mimeType,
        buffer,
        toPeerId,
      });

      if (!message) {
        return res.status(400).json({ error: 'Unable to share file in this room.' });
      }

      return res.status(201).json({ ok: true, attachment: message.attachment });
    }
  );

  // Download or preview an ephemeral meeting file (strictly scoped to authenticated room members)
  router.get('/:roomId/files/:fileId', (req, res) => {
    const room = store.getRoomById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Meeting not found.' });

    const isHost = req.session.role === 'host' && req.session.userId === room.hostId;
    const admittedPeer = signalingHub.findAdmittedParticipantBySession(room.id, req.session.id);
    const isAdmitted = Boolean(admittedPeer);
    const hasRoomToken =
      req.session.authMethod === 'one-time-code' && req.session.allowedRoomId === room.id;

    if (!isHost && !isAdmitted && !hasRoomToken) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const file = signalingHub.getEphemeralFile(room.id, req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: 'File expired or meeting ended.' });
    }
    if (file.allowedPeerIds && (!admittedPeer || !file.allowedPeerIds.has(admittedPeer.peerId))) {
      return res.status(403).json({ error: 'This private file was shared with another participant.' });
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const isSafeInlineImage =
      SAFE_INLINE_IMAGES.has(file.mimeType) && req.query.download !== '1';

    if (isSafeInlineImage) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.name)}"`);
    } else {
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${file.name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`
      );
    }
    res.setHeader('Content-Length', file.size);
    return res.end(file.buffer);
  });

  return router;
}
