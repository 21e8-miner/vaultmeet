import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { RoomSummary, SessionInfo } from '../types';

interface AuthContextValue {
  loading: boolean;
  session: SessionInfo | null;
  allowedRoom: RoomSummary | null;
  demoMode: boolean;
  publicUrl: string | null;
  iceServers: RTCIceServer[];
  setIceServers: (servers: RTCIceServer[]) => void;
  refresh: () => Promise<void>;
  login: (email: string, password: string) => Promise<SessionInfo>;
  register: (payload: {
    name: string;
    email: string;
    password: string;
    role: 'host' | 'client';
  }) => Promise<SessionInfo>;
  redeemCode: (payload: {
    code: string;
    displayName: string;
    email?: string;
  }) => Promise<{ session: SessionInfo; room: RoomSummary }>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [allowedRoom, setAllowedRoom] = useState<RoomSummary | null>(null);
  const [demoMode, setDemoMode] = useState(true);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [iceServers, setIceServers] = useState<RTCIceServer[]>([
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ]);

  // Single startup request (/api/auth/me includes iceServers & demoMode)
  const refresh = useCallback(async () => {
    try {
      const me = await api.getMe();
      setSession(me.authenticated ? me.session : null);
      setAllowedRoom(me.allowedRoom || null);
      setDemoMode(me.demoMode);
      setPublicUrl(me.publicUrl || null);
      if (me.iceServers?.length) setIceServers(me.iceServers);
    } catch {
      setSession(null);
      setAllowedRoom(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Skip /api/auth/me on direct /join/:code pages so invite links open with 1 fewer request
    const isDirectInvite =
      /^\/join\/[^/]+/i.test(window.location.pathname) ||
      new URLSearchParams(window.location.search).has('code') ||
      new URLSearchParams(window.location.search).has('invite');
    if (isDirectInvite) {
      setLoading(false);
      return;
    }
    refresh();
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    setSession(res.session);
    if (res.publicUrl) setPublicUrl(res.publicUrl);
    setAllowedRoom(null);
    return res.session;
  }, []);

  const register = useCallback(
    async (payload: { name: string; email: string; password: string; role: 'host' | 'client' }) => {
      const res = await api.register(payload);
      setSession(res.session);
      if (res.publicUrl) setPublicUrl(res.publicUrl);
      setAllowedRoom(null);
      return res.session;
    },
    []
  );

  // If the host opened localhost before cloudflared finished warming up (~3s), re-check gently
  useEffect(() => {
    if (session?.role !== 'host' || publicUrl) return;
    const isLocal = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(
      window.location.origin
    );
    if (!isLocal) return;
    const t1 = window.setTimeout(refresh, 2500);
    const t2 = window.setTimeout(refresh, 6500);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [session?.role, publicUrl, refresh]);

  const redeemCode = useCallback(
    async (payload: { code: string; displayName: string; email?: string }) => {
      const res = await api.redeemCode(payload);
      setSession(res.session);
      setAllowedRoom(res.room);
      return { session: res.session, room: res.room };
    },
    []
  );

  const logout = useCallback(async () => {
    await api.logout();
    setSession(null);
    setAllowedRoom(null);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        loading,
        session,
        allowedRoom,
        demoMode,
        publicUrl,
        iceServers,
        setIceServers,
        refresh,
        login,
        register,
        redeemCode,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
