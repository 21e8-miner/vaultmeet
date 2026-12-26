import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { RoomSummary, SessionInfo } from '../types';

interface AuthContextValue {
  loading: boolean;
  session: SessionInfo | null;
  allowedRoom: RoomSummary | null;
  demoMode: boolean;
  allowSignup: boolean;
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
  // Both stay off until the server says otherwise, so a production site never
  // flashes a demo sign-in or a sign-up form it would refuse.
  const [demoMode, setDemoMode] = useState(false);
  const [allowSignup, setAllowSignup] = useState(false);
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
      setAllowSignup(Boolean(me.allowSignup));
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
      // Still learn the site's settings in the background (for the sign-in page
      // shown if the visitor backs out), without touching session or ICE state
      // that the invite flow is about to set.
      let active = true;
      api
        .getConfig()
        .then((cfg) => {
          if (!active) return;
          setDemoMode(cfg.demoMode);
          setAllowSignup(Boolean(cfg.allowSignup));
        })
        .catch(() => {});
      return () => {
        active = false;
      };
    }
    refresh();
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    if (res.iceServers?.length) setIceServers(res.iceServers);
    setSession(res.session);
    setAllowedRoom(null);
    return res.session;
  }, []);

  const register = useCallback(
    async (payload: { name: string; email: string; password: string; role: 'host' | 'client' }) => {
      const res = await api.register(payload);
      if (res.iceServers?.length) setIceServers(res.iceServers);
      setSession(res.session);
      setAllowedRoom(null);
      return res.session;
    },
    []
  );

  const redeemCode = useCallback(
    async (payload: { code: string; displayName: string; email?: string }) => {
      const res = await api.redeemCode(payload);
      if (res.iceServers?.length) setIceServers(res.iceServers);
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
        allowSignup,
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
