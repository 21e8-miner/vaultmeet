import React from 'react';
import { Lock, MessageSquare } from 'lucide-react';
import type { RoomSummary } from '../types';

interface WaitingRoomViewProps {
  room: RoomSummary;
  localStream: MediaStream | null;
  videoEnabled: boolean;
  mirrorVideo: boolean;
  hostPresent?: boolean;
  waitingMessage?: string | null;
  onLeave: () => void;
}

export function WaitingRoomView({
  room,
  hostPresent = false,
  waitingMessage = null,
  onLeave,
}: WaitingRoomViewProps) {
  return (
    <div className="min-h-screen bg-[#0f1117] flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl bg-[#181b24] border border-white/[0.08] p-8 text-center space-y-5 shadow-2xl">
        <div className="mx-auto w-12 h-12 rounded-full bg-[#2d8cff]/15 flex items-center justify-center">
          <Lock className="w-5 h-5 text-[#2d8cff]" aria-hidden="true" />
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-semibold text-white">
            Please wait, the meeting host will let you in soon.
          </h1>
          <p className="text-sm text-slate-400">{room.title}</p>
        </div>

        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-center gap-2 text-xs text-slate-300"
        >
          <span
            className={`w-2 h-2 rounded-full animate-pulse ${
              hostPresent ? 'bg-emerald-400' : 'bg-amber-400'
            }`}
          />
          <span>
            {hostPresent
              ? `${room.hostName} is in the meeting and has been notified`
              : `Waiting for ${room.hostName} to start the meeting`}
          </span>
        </div>

        {waitingMessage && (
          <div
            role="status"
            aria-live="polite"
            className="p-3.5 rounded-xl bg-[#2d8cff]/12 border border-[#2d8cff]/30 text-left space-y-1"
          >
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#7ab8ff]">
              <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Note from {room.hostName}</span>
            </div>
            <p className="text-xs text-white leading-relaxed">{waitingMessage}</p>
          </div>
        )}

        <div className="pt-2">
          <button
            type="button"
            onClick={onLeave}
            className="px-5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-slate-300 hover:text-white text-xs font-medium transition cursor-pointer"
          >
            Leave
          </button>
        </div>
      </div>
    </div>
  );
}
