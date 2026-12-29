import React, { useEffect, useRef, useState } from 'react';
import { Check, Link2, Lock, Settings2, ShieldCheck, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import type { AuthMethod, RoomSummary } from '../types';

interface SecurityPopoverProps {
  room: RoomSummary;
  isHost: boolean;
  authMethod: AuthMethod;
  onClose: () => void;
  onUpdateSettings: (updates: Partial<RoomSummary>) => void;
  onOpenAccessCodes: () => void;
}

export function SecurityPopover({
  room,
  isHost,
  onClose,
  onUpdateSettings,
  onOpenAccessCodes,
}: SecurityPopoverProps) {
  const { publicUrl } = useAuth();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Outside-click light-dismiss
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const el = containerRef.current;
      if (!el || el.contains(e.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose]);

  const copyFreshClientLink = async () => {
    setCreating(true);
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
      setCopiedLink(url);
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        // Fallback displayed below
      }
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      ref={containerRef}
      className="w-80 rounded-2xl bg-[#1c202c] border border-white/10 shadow-2xl overflow-hidden text-left"
    >
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-semibold text-white">
          <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
          <span>Meeting Info</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close meeting info"
          className="text-slate-400 hover:text-white cursor-pointer"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="p-4 space-y-4 text-xs">
        <div className="space-y-1.5">
          <div className="text-sm font-semibold text-white">{room.title}</div>
          <div className="text-slate-400">
            Meeting ID: <span className="font-mono text-slate-200">{room.code}</span>
          </div>
          <div className="text-slate-400">
            Host: <span className="text-slate-200">{room.hostName}</span>
          </div>
          <div className="flex items-center gap-1.5 text-emerald-400 pt-1">
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Encrypted browser connection</span>
          </div>
        </div>

        {isHost && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <button
                type="button"
                disabled={creating}
                onClick={copyFreshClientLink}
                className="flex-1 py-2 px-3 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white font-medium flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {copiedLink ? (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {copiedLink ? 'Client Link Copied' : creating ? 'Creating…' : 'Copy Client Link'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenAccessCodes();
                }}
                aria-label="Manage client links"
                title="Manage client links"
                className="p-2 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 cursor-pointer"
              >
                <Settings2 className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            {copiedLink && (
              <div className="px-2.5 py-2 rounded-lg bg-[#0f1117] font-mono text-[10px] text-emerald-300 break-all select-all">
                {copiedLink}
              </div>
            )}
          </div>
        )}

        {isHost && (
          <div className="pt-3 border-t border-white/[0.08] space-y-2.5">
            {[
              { key: 'locked' as const, label: 'Lock Meeting', checked: room.locked },
              {
                key: 'waitingRoomEnabled' as const,
                label: 'Enable Waiting Room',
                checked: room.waitingRoomEnabled,
              },
              {
                key: 'allowScreenShare' as const,
                label: 'Allow Screen Sharing',
                checked: room.allowScreenShare !== false,
              },
              {
                key: 'allowChat' as const,
                label: 'Allow Chat',
                checked: room.allowChat !== false,
              },
            ].map((item) => (
              <label
                key={item.key}
                className="flex items-center justify-between text-slate-200 cursor-pointer"
              >
                <span>{item.label}</span>
                <input
                  type="checkbox"
                  checked={item.checked}
                  onChange={() => onUpdateSettings({ [item.key]: !item.checked })}
                  className="accent-[#2d8cff] w-4 h-4"
                />
              </label>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
