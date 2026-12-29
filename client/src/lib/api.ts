import type {
  AccessCodeRecord,
  AuditLogEntry,
  ChatAttachment,
  RoomSummary,
  SessionInfo,
} from '../types';

export class ApiError extends Error {
  status: number;
  requiresEmail?: boolean;

  constructor(message: string, status: number, requiresEmail?: boolean) {
    super(message);
    this.status = status;
    this.requiresEmail = requiresEmail;
  }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'VaultMeet');
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      data?.error || `Request failed (${res.status})`,
      res.status,
      Boolean(data?.requiresEmail)
    );
  }
  return data as T;
}

export const api = {
  getConfig: () =>
    request<{ iceServers: RTCIceServer[]; demoMode: boolean; encryption: string }>('/api/config'),

  getMe: () =>
    request<{
      authenticated: boolean;
      session: SessionInfo | null;
      allowedRoom?: RoomSummary | null;
      demoMode: boolean;
      iceServers?: RTCIceServer[];
      publicUrl?: string | null;
    }>('/api/auth/me'),

  login: (email: string, password: string) =>
    request<{ authenticated: boolean; session: SessionInfo; publicUrl?: string | null }>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }
    ),

  register: (payload: { name: string; email: string; password: string; role: 'host' | 'client' }) =>
    request<{ authenticated: boolean; session: SessionInfo; publicUrl?: string | null }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  previewInvite: (code: string) =>
    request<{
      valid: boolean;
      code: string;
      suggestedName: string;
      bypassWaitingRoom: boolean;
      iceServers?: RTCIceServer[];
      room: RoomSummary;
    }>(`/api/auth/invite/${encodeURIComponent(code)}`),

  redeemCode: (payload: { code: string; displayName: string; email?: string }) =>
    request<{ authenticated: boolean; session: SessionInfo; room: RoomSummary }>(
      '/api/auth/redeem-code',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  logout: () =>
    request<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),

  listRooms: () =>
    request<{ rooms: RoomSummary[]; auditLogs: AuditLogEntry[] }>('/api/rooms'),

  createRoom: (payload: {
    title: string;
    description?: string;
    waitingRoomEnabled: boolean;
    allowScreenShare: boolean;
    allowChat: boolean;
  }) =>
    request<{ room: RoomSummary }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  lookupRoom: (identifier: string) =>
    request<{ room: RoomSummary; isHost: boolean }>(
      `/api/rooms/lookup/${encodeURIComponent(identifier)}`
    ),

  updateRoom: (
    roomId: string,
    payload: Partial<{
      title: string;
      description: string;
      waitingRoomEnabled: boolean;
      locked: boolean;
      allowScreenShare: boolean;
      allowChat: boolean;
    }>
  ) =>
    request<{ room: RoomSummary }>(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteRoom: (roomId: string) =>
    request<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
    }),

  listAccessCodes: (roomId: string) =>
    request<{ codes: AccessCodeRecord[] }>(`/api/rooms/${encodeURIComponent(roomId)}/codes`),

  createAccessCode: (
    roomId: string,
    payload: {
      label?: string;
      ttlMinutes: number;
      bypassWaitingRoom: boolean;
      reusable?: boolean;
    }
  ) =>
    request<{
      rawCode: string;
      publicUrl?: string | null;
      inviteUrl?: string | null;
      code: AccessCodeRecord;
    }>(
      `/api/rooms/${encodeURIComponent(roomId)}/codes`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  revokeAccessCode: (roomId: string, codeId: string) =>
    request<{ code: AccessCodeRecord }>(
      `/api/rooms/${encodeURIComponent(roomId)}/codes/${encodeURIComponent(codeId)}`,
      { method: 'DELETE' }
    ),

  uploadRoomFile: async (
    roomId: string,
    file: File,
    toPeerId?: string | null
  ): Promise<{ ok: boolean; attachment: ChatAttachment }> => {
    const headers = new Headers({
      'X-Requested-With': 'VaultMeet',
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
      'X-File-Type': file.type || 'application/octet-stream',
    });
    if (toPeerId) {
      headers.set('X-To-Peer-Id', toPeerId);
    }
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/files`, {
      method: 'POST',
      headers,
      body: file,
      credentials: 'include',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(data?.error || `Upload failed (${res.status})`, res.status);
    }
    return data as { ok: boolean; attachment: ChatAttachment };
  },
};
