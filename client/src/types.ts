export type UserRole = 'host' | 'client';
export type AuthMethod = 'account' | 'one-time-code';

export interface SessionInfo {
  id: string;
  userId: string | null;
  role: UserRole;
  authMethod: AuthMethod;
  displayName: string;
  email: string | null;
  allowedRoomId: string | null;
  bypassWaitingRoom: boolean;
  expiresAt: number;
}

export interface RoomSummary {
  id: string;
  code: string;
  title: string;
  description?: string;
  hostId?: string;
  hostName: string;
  waitingRoomEnabled: boolean;
  locked: boolean;
  allowScreenShare?: boolean;
  allowChat?: boolean;
  createdAt?: number;
  participantCount?: number;
  waitingCount?: number;
  isLive?: boolean;
  activeCodeCount?: number;
}

export interface AccessCodeRecord {
  id: string;
  roomId: string;
  roomCode: string;
  codeHint: string;
  label: string;
  boundEmail: string | null;
  bypassWaitingRoom: boolean;
  reusable?: boolean;
  useCount?: number;
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
  redeemedByName: string | null;
  revokedAt: number | null;
  status: 'active' | 'redeemed' | 'expired' | 'revoked';
}

export interface AuditLogEntry {
  id: string;
  roomId: string | null;
  roomCode: string | null;
  event: string;
  actorName: string;
  actorRole: string;
  authMethod: string;
  detail: string;
  timestamp: number;
}

export interface Participant {
  peerId: string;
  name: string;
  email: string | null;
  role: UserRole;
  isHost: boolean;
  authMethod: AuthMethod;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  handRaised: boolean;
  joinedAt: number;
}

export interface WaitingGuest {
  peerId: string;
  name: string;
  email: string | null;
  role: UserRole;
  authMethod: AuthMethod;
  requestedAt: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  isImage: boolean;
  url: string;
}

export interface ChatMessage {
  id: string;
  senderPeerId: string;
  senderName: string;
  senderRole: UserRole;
  authMethod: AuthMethod;
  text: string;
  attachment?: ChatAttachment;
  isDirect: boolean;
  toPeerId: string | null;
  toName: string | null;
  timestamp: number;
}

export interface FloatingReaction {
  id: string;
  peerId: string;
  senderName: string;
  emoji: string;
  leftPercent: number;
}

export interface LiveCaptionLine {
  peerId: string;
  senderName: string;
  text: string;
  isFinal: boolean;
  updatedAt: number;
}

export interface MediaDevicesSnapshot {
  cameras: MediaDeviceInfo[];
  microphones: MediaDeviceInfo[];
  speakers: MediaDeviceInfo[];
}

export type VideoQualityPreset = 'auto' | 'high' | 'saver';

export interface NetworkQualitySnapshot {
  status: 'good' | 'fair' | 'poor' | 'idle';
  rttMs: number | null;
  packetLossPct: number;
  resolution: string | null;
  fps: number | null;
}

export interface PreJoinConfig {
  audioEnabled: boolean;
  videoEnabled: boolean;
  audioDeviceId: string;
  videoDeviceId: string;
  speakerDeviceId: string;
  mirrorVideo: boolean;
}
