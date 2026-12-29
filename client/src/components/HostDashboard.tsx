import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Globe,
  Link2,
  Lock,
  LogOut,
  Plus,
  Settings2,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import type { AuditLogEntry, RoomSummary } from '../types';
import { ModalDialog } from './ModalDialog';
import { OneTimeCodeModal } from './OneTimeCodeModal';

interface HostDashboardProps {
  onEnterRoom: (room: RoomSummary, isHost: boolean) => void;
  bannerMessage?: string | null;
  onDismissBanner?: () => void;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function HostDashboard({
  onEnterRoom,
  bannerMessage,
  onDismissBanner,
}: HostDashboardProps) {
  const { session, logout, publicUrl } = useAuth();
  const isHostUser = session?.role === 'host' && session.authMethod === 'account';

  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showNewModal, setShowNewModal] = useState(false);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [inviteRoom, setInviteRoom] = useState<RoomSummary | null>(null);

  const [copiedRoomId, setCopiedRoomId] = useState<string | null>(null);
  const [lastCopiedLink, setLastCopiedLink] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState('');
  const [newWaitingRoom, setNewWaitingRoom] = useState(true);
  const [creating, setCreating] = useState(false);

  const [joinCode, setJoinCode] = useState('');
  const [joining, setJoining] = useState(false);

  const loadRooms = useCallback(async () => {
    try {
      const res = await api.listRooms();
      setRooms(res.rooms);
      setAuditLogs(res.auditLogs || []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load meetings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRooms();
    const timer = setInterval(loadRooms, 15000);
    return () => clearInterval(timer);
  }, [loadRooms]);

  // 1-Click: generates a fresh private client link (no email/password) & copies it immediately
  const handleQuickCopyClientLink = async (room: RoomSummary) => {
    setError(null);
    try {
      const res = await api.createAccessCode(room.id, {
        ttlMinutes: 1440,
        bypassWaitingRoom: false,
        reusable: false,
      });
      const base =
        res.publicUrl ||
        (publicUrl && /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(window.location.origin)
          ? publicUrl
          : window.location.origin);
      const url = res.inviteUrl || `${base}/join/${encodeURIComponent(res.rawCode)}`;
      setLastCopiedLink(url);
      setCopiedRoomId(room.id);
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        // Fallback shown in banner below
      }
      setTimeout(() => setCopiedRoomId((prev) => (prev === room.id ? null : prev)), 2500);
      loadRooms();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create client link.');
    }
  };

  const handleCreateAndStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await api.createRoom({
        title: newTitle.trim() || `${session?.displayName}'s Meeting`,
        waitingRoomEnabled: newWaitingRoom,
        allowScreenShare: true,
        allowChat: true,
      });
      setNewTitle('');
      setShowNewModal(false);
      onEnterRoom(res.room, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create meeting.');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinById = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinCode.trim()) return;
    setJoining(true);
    setError(null);
    try {
      const res = await api.lookupRoom(joinCode.trim());
      setShowJoinModal(false);
      onEnterRoom(res.room, res.isHost);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Meeting not found.');
    } finally {
      setJoining(false);
    }
  };

  const handleDeleteRoom = async (roomId: string) => {
    try {
      await api.deleteRoom(roomId);
      await loadRooms();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete meeting.');
    }
  };

  return (
    <div className="min-h-screen bg-[#0f1117] flex flex-col">
      {/* Minimal Zoom-style Top Bar */}
      <header className="h-14 px-6 border-b border-white/[0.07] bg-[#141720] flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-[#2d8cff] flex items-center justify-center">
            <Video className="w-4 h-4 text-white" />
          </div>
          <span className="font-semibold text-base text-white">VaultMeet</span>
        </div>

        <div className="flex items-center gap-3 sm:gap-4">
          {isHostUser && publicUrl && (
            <span
              title={`External clients connect via ${publicUrl}`}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/12 border border-emerald-500/25 text-[11px] font-medium text-emerald-300"
            >
              <Globe className="w-3 h-3" aria-hidden="true" />
              <span>Public HTTPS Ready</span>
            </span>
          )}
          <span className="text-xs text-slate-300 hidden sm:inline">{session?.displayName}</span>
          <button
            type="button"
            onClick={logout}
            className="text-xs text-slate-400 hover:text-white flex items-center gap-1.5 transition cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign out</span>
          </button>
        </div>
      </header>

      <main className="flex-1 w-full max-w-3xl mx-auto px-6 py-10 space-y-6">
        {bannerMessage && (
          <div className="px-4 py-3 rounded-xl bg-white/[0.05] border border-white/10 text-slate-200 text-sm flex items-center justify-between gap-3">
            <span>{bannerMessage}</span>
            {onDismissBanner && (
              <button
                type="button"
                onClick={onDismissBanner}
                className="text-xs text-slate-400 hover:text-white cursor-pointer"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        {/* Copied Private Client Link Toast Banner */}
        {lastCopiedLink && (
          <div className="px-4 py-3 rounded-xl bg-emerald-500/10 border border-emerald-500/25 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="space-y-0.5 min-w-0">
              <div className="text-emerald-300 font-medium">
                Client link copied — send it directly (no email or password needed)
              </div>
              <div className="font-mono text-white truncate select-all">{lastCopiedLink}</div>
            </div>
            <button
              type="button"
              onClick={() => setLastCopiedLink(null)}
              className="text-emerald-300/70 hover:text-emerald-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {error && (
          <div className="px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-300 text-sm">
            {error}
          </div>
        )}

        {isHostUser ? (
          <>
            {/* Classic Zoom 2-Button Hero */}
            <div className="flex items-center justify-center gap-8 sm:gap-12 py-4">
              <button
                type="button"
                onClick={() => setShowNewModal(true)}
                className="group flex flex-col items-center gap-2.5 cursor-pointer"
              >
                <div className="w-20 h-20 rounded-2xl bg-[#ff742e] group-hover:bg-[#f2651f] flex items-center justify-center shadow-lg shadow-[#ff742e]/20 transition transform group-hover:scale-105">
                  <Video className="w-9 h-9 text-white" />
                </div>
                <span className="text-sm font-medium text-slate-200">New Meeting</span>
              </button>

              <button
                type="button"
                onClick={() => setShowJoinModal(true)}
                className="group flex flex-col items-center gap-2.5 cursor-pointer"
              >
                <div className="w-20 h-20 rounded-2xl bg-[#2d8cff] group-hover:bg-[#1a78f2] flex items-center justify-center shadow-lg shadow-[#2d8cff]/20 transition transform group-hover:scale-105">
                  <Plus className="w-9 h-9 text-white" />
                </div>
                <span className="text-sm font-medium text-slate-200">Join</span>
              </button>
            </div>

            {/* Clean Meetings Card */}
            <section className="rounded-2xl bg-[#181b24] border border-white/[0.08] overflow-hidden">
              <div className="px-5 py-3.5 border-b border-white/[0.07] flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Your Meetings</h2>
                <button
                  type="button"
                  onClick={() => setShowActivity((v) => !v)}
                  className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>{showActivity ? 'Hide activity' : 'Activity log'}</span>
                </button>
              </div>

              {loading ? (
                <div className="p-8 text-center text-sm text-slate-400">Loading…</div>
              ) : rooms.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-400">
                  No meetings yet. Click <strong>New Meeting</strong> to start one.
                </div>
              ) : (
                <div className="divide-y divide-white/[0.06]">
                  {rooms.map((room) => (
                    <div
                      key={room.id}
                      className="px-5 py-4 flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.02] transition"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-white truncate">
                            {room.title}
                          </span>
                          {room.isLive && (
                            <span className="text-[11px] font-medium text-emerald-400 flex items-center gap-1">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                              Live
                            </span>
                          )}
                          {room.locked && <Lock className="w-3.5 h-3.5 text-amber-400" />}
                        </div>
                        <div className="text-xs text-slate-400 font-mono">ID: {room.code}</div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onEnterRoom(room, true)}
                          className="px-4 py-2 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-xs font-semibold transition cursor-pointer"
                        >
                          Start
                        </button>
                        <button
                          type="button"
                          onClick={() => handleQuickCopyClientLink(room)}
                          className="px-3.5 py-2 rounded-xl bg-white/[0.07] hover:bg-white/[0.13] text-white text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
                        >
                          {copiedRoomId === room.id ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                              <span className="text-emerald-300">Link Copied</span>
                            </>
                          ) : (
                            <>
                              <Link2 className="w-3.5 h-3.5" />
                              <span>Copy Client Link</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setInviteRoom(room)}
                          title="Manage client links"
                          className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/[0.06] transition cursor-pointer"
                        >
                          <Settings2 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteRoom(room.id)}
                          title="Delete meeting"
                          className="p-2 rounded-xl text-slate-500 hover:text-red-400 hover:bg-white/[0.05] transition cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {showActivity && (
              <section className="rounded-2xl bg-[#181b24] border border-white/[0.08] overflow-hidden">
                <div className="px-5 py-3 border-b border-white/[0.07] text-xs font-semibold text-slate-300">
                  Recent Activity
                </div>
                <div className="divide-y divide-white/[0.05] max-h-60 overflow-y-auto">
                  {auditLogs.slice(0, 15).map((entry) => (
                    <div
                      key={entry.id}
                      className="px-5 py-2.5 flex items-center justify-between gap-4 text-xs"
                    >
                      <span className="text-slate-300 truncate">
                        <strong className="text-white font-medium">{entry.actorName}</strong> —{' '}
                        {entry.detail}
                      </span>
                      <span className="text-slate-500 shrink-0 tabular-nums">
                        {formatTime(entry.timestamp)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        ) : (
          /* Client Post-Call / Active Session Rejoin Screen */
          <div className="max-w-md mx-auto pt-8 space-y-4">
            {rooms.length > 0 ? (
              rooms.map((room) => (
                <div
                  key={room.id}
                  className="rounded-2xl bg-[#181b24] border border-white/[0.08] p-6 text-center space-y-4"
                >
                  <div className="space-y-1">
                    <h1 className="text-xl font-semibold text-white">{room.title}</h1>
                    <p className="text-xs text-slate-400">Hosted by {room.hostName}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onEnterRoom(room, false)}
                    className="w-full py-2.5 rounded-full bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-sm font-semibold transition cursor-pointer"
                  >
                    Rejoin Meeting
                  </button>
                </div>
              ))
            ) : (
              <div className="rounded-2xl bg-[#181b24] border border-white/[0.08] p-6 text-center text-sm text-slate-400">
                Your meeting session has ended. Ask your host for a new link to join another call.
              </div>
            )}
          </div>
        )}
      </main>

      {/* New Meeting Modal */}
      {showNewModal && (
        <ModalDialog
          titleId="new-meeting-title"
          onClose={() => setShowNewModal(false)}
          maxWidthClass="max-w-sm"
        >
          <div className="px-5 py-4 border-b border-white/[0.07] flex items-center justify-between">
            <h1 id="new-meeting-title" className="text-sm font-semibold text-white">
              New Meeting
            </h1>
            <button
              type="button"
              onClick={() => setShowNewModal(false)}
              aria-label="Close new meeting dialog"
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
          <form onSubmit={handleCreateAndStart} className="p-5 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="new-meeting-name" className="block text-xs font-medium text-slate-300">
                Meeting Name
              </label>
              <input
                id="new-meeting-name"
                type="text"
                autoFocus
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="e.g. Client Check-in"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
              />
            </div>

            <label className="flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={newWaitingRoom}
                onChange={(e) => setNewWaitingRoom(e.target.checked)}
                className="accent-[#2d8cff]"
              />
              <span>Use Waiting Room (admit clients one by one)</span>
            </label>

            <button
              type="submit"
              disabled={creating}
              className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-sm font-semibold transition cursor-pointer"
            >
              {creating ? 'Starting…' : 'Start Meeting'}
            </button>
          </form>
        </ModalDialog>
      )}

      {/* Join by ID Modal */}
      {showJoinModal && (
        <ModalDialog
          titleId="join-meeting-title"
          onClose={() => setShowJoinModal(false)}
          maxWidthClass="max-w-sm"
        >
          <div className="px-5 py-4 border-b border-white/[0.07] flex items-center justify-between">
            <h1 id="join-meeting-title" className="text-sm font-semibold text-white">
              Join Meeting
            </h1>
            <button
              type="button"
              onClick={() => setShowJoinModal(false)}
              aria-label="Close join meeting dialog"
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
          <form onSubmit={handleJoinById} className="p-5 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="join-meeting-id" className="block text-xs font-medium text-slate-300">
                Meeting ID
              </label>
              <input
                id="join-meeting-id"
                type="text"
                autoFocus
                required
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                placeholder="842-9104-372"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 font-mono text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
              />
            </div>
            <button
              type="submit"
              disabled={joining}
              className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-sm font-semibold transition cursor-pointer"
            >
              {joining ? 'Joining…' : 'Join'}
            </button>
          </form>
        </ModalDialog>
      )}

      {/* Manage Client Links Modal */}
      {inviteRoom && (
        <OneTimeCodeModal
          room={inviteRoom}
          onClose={() => setInviteRoom(null)}
          onCodeCreated={loadRooms}
        />
      )}
    </div>
  );
}
