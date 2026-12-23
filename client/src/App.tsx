import React, { Suspense, lazy, useEffect, useState } from 'react';
import { AuthPortal } from './components/AuthPortal';
import { useAuth } from './context/AuthContext';
import { stopMediaStream } from './lib/media';
import type { PreJoinConfig, RoomSummary } from './types';

// Code-split routes so client invite links only download what they need
const ClientInviteJoin = lazy(() =>
  import('./components/ClientInviteJoin').then((m) => ({ default: m.ClientInviteJoin }))
);
const HostDashboard = lazy(() =>
  import('./components/HostDashboard').then((m) => ({ default: m.HostDashboard }))
);
const GreenRoom = lazy(() =>
  import('./components/GreenRoom').then((m) => ({ default: m.GreenRoom }))
);
const MeetingRoom = lazy(() =>
  import('./components/MeetingRoom').then((m) => ({ default: m.MeetingRoom }))
);

type ViewState =
  | { kind: 'dashboard' }
  | { kind: 'green-room'; room: RoomSummary; isHost: boolean }
  | { kind: 'meeting'; room: RoomSummary; preJoin: PreJoinConfig; stream: MediaStream | null };

function getInitialInviteFromUrl(): string | null {
  const pathMatch = window.location.pathname.match(/^\/join\/([^/]+)\/?$/i);
  if (pathMatch?.[1]) {
    try {
      return decodeURIComponent(pathMatch[1]).trim();
    } catch {
      return pathMatch[1].trim();
    }
  }
  const params = new URLSearchParams(window.location.search);
  const queryCode = params.get('code')?.trim() || params.get('invite')?.trim();
  return queryCode || null;
}

function PageLoader({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="min-h-screen bg-[#0f1117] flex flex-col items-center justify-center gap-3 text-slate-400">
      <div className="w-8 h-8 rounded-full border-2 border-[#2d8cff] border-t-transparent animate-spin" />
      <span className="text-xs">{label}</span>
    </div>
  );
}

export default function App() {
  const { loading, session } = useAuth();
  const [inviteCode, setInviteCode] = useState<string | null>(() => getInitialInviteFromUrl());
  const [view, setView] = useState<ViewState>({ kind: 'dashboard' });
  const [banner, setBanner] = useState<string | null>(null);

  useEffect(() => {
    if (!session && view.kind !== 'dashboard') {
      if (view.kind === 'meeting') stopMediaStream(view.stream);
      setView({ kind: 'dashboard' });
    }
  }, [session, view]);

  if (inviteCode) {
    return (
      <Suspense fallback={<PageLoader label="Opening meeting…" />}>
        <ClientInviteJoin
          inviteCode={inviteCode}
          onJoined={(room, preJoin, stream) => {
            setInviteCode(null);
            window.history.replaceState({}, '', '/');
            setBanner(null);
            setView({ kind: 'meeting', room, preJoin, stream });
          }}
          onCancel={() => {
            setInviteCode(null);
            window.history.replaceState({}, '', '/');
          }}
        />
      </Suspense>
    );
  }

  if (loading) {
    return <PageLoader label="Loading VaultMeet…" />;
  }

  if (!session) {
    return (
      <AuthPortal
        onAuthenticatedRoom={(room) => {
          setBanner(null);
          setView({ kind: 'green-room', room, isHost: false });
        }}
      />
    );
  }

  if (view.kind === 'green-room') {
    return (
      <Suspense fallback={<PageLoader label="Preparing camera…" />}>
        <GreenRoom
          room={view.room}
          isHost={view.isHost}
          onBack={() => setView({ kind: 'dashboard' })}
          onJoin={(preJoin, stream) => {
            setView({ kind: 'meeting', room: view.room, preJoin, stream });
          }}
        />
      </Suspense>
    );
  }

  if (view.kind === 'meeting') {
    return (
      <Suspense fallback={<PageLoader label="Connecting…" />}>
        <MeetingRoom
          initialRoom={view.room}
          preJoin={view.preJoin}
          initialStream={view.stream}
          onExit={(message) => {
            if (message) setBanner(message);
            setView({ kind: 'dashboard' });
          }}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<PageLoader />}>
      <HostDashboard
        bannerMessage={banner}
        onDismissBanner={() => setBanner(null)}
        onEnterRoom={(room, isHost) => {
          setBanner(null);
          setView({ kind: 'green-room', room, isHost });
        }}
      />
    </Suspense>
  );
}
