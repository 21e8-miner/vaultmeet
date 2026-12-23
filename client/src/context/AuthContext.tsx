import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { RoomSummary, SessionInfo } from '../types';

interface AuthContextValue {
  loading: boolean;
  session: SessionInfo | null;
  allowedRoom: RoomSummary | null;
  demoMode: boolean;
  iceServers: RTCIceServer[];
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
  const [iceServers, setIceServers] = useState<RTCIceServer[]>([
    { urls: 'stun:stun.l.google.com:19302' },
  ]);

  const refresh = useCallback(async () => {
    try {
      const [me, cfg] = await Promise.all([api.getMe(), api.getConfig()]);
      setSession(me.authenticated ? me.session : null);
      setAllowedRoom(me.allowedRoom || null);
      setDemoMode(me.demoMode);
      if (cfg.iceServers?.length) setIceServers(cfg.iceServers);
    } catch {
      setSession(null);
      setAllowedRoom(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    setSession(res.session);
    setAllowedRoom(null);
    return res.session;
  }, []);

  const register = useCallback(
    async (payload: { name: string; email: string; password: string; role: 'host' | 'client' }) => {
      const res = await api.register(payload);
      setSession(res.session);
      setAllowedRoom(null);
      return res.session;
    },
    []
  );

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
        iceServers,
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
