import React, { useCallback, useEffect, useId, useState } from 'react';
import { Check, ChevronDown, Link2, Mail, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import type { AccessCodeRecord, RoomSummary } from '../types';
import { ModalDialog } from './ModalDialog';

interface OneTimeCodeModalProps {
  room: RoomSummary;
  onClose: () => void;
  onCodeCreated?: () => void;
}

export function OneTimeCodeModal({ room, onClose, onCodeCreated }: OneTimeCodeModalProps) {
  const { publicUrl } = useAuth();
  const titleId = useId();
  const [codes, setCodes] = useState<AccessCodeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [label, setLabel] = useState('');
  const [ttlMinutes, setTtlMinutes] = useState(1440);
  const [reusable, setReusable] = useState(false);
  const [bypassWaitingRoom, setBypassWaitingRoom] = useState(false);

  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [freshLink, setFreshLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadCodes = useCallback(async () => {
    try {
      const res = await api.listAccessCodes(room.id);
      setCodes(res.codes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load invite links.');
    } finally {
      setLoading(false);
    }
  }, [room.id]);

  useEffect(() => {
    loadCodes();
  }, [loadCodes]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await api.createAccessCode(room.id, {
        label: label.trim() || undefined,
        ttlMinutes,
        bypassWaitingRoom,
        reusable,
      });
      const base =
        res.publicUrl ||
        (publicUrl && /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(window.location.origin)
          ? publicUrl
          : window.location.origin);
      const url = res.inviteUrl || `${base}/join/${encodeURIComponent(res.rawCode)}`;
      setFreshLink(url);
      setLabel('');
      try {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
      } catch {
        // ignore clipboard denial in headless contexts
      }
      await loadCodes();
      onCodeCreated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create client link.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (codeId: string) => {
    try {
      await api.revokeAccessCode(room.id, codeId);
      await loadCodes();
      onCodeCreated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel link.');
    }
  };

  const copyLink = async () => {
    if (!freshLink) return;
    try {
      await navigator.clipboard.writeText(freshLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <ModalDialog titleId={titleId} onClose={onClose} maxWidthClass="max-w-md">
      <div className="max-h-[88vh] flex flex-col">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <div>
            <h1 id={titleId} className="text-base font-semibold text-white">
              Send Client Link
            </h1>
            <p className="text-xs text-slate-400">{room.title}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close invite dialog"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-300 text-xs">
              {error}
            </div>
          )}

          {freshLink && (
            <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-3">
              <div className="text-xs font-medium text-emerald-300">
                Client link ready — no email or password needed
              </div>
              <div className="px-3 py-2.5 rounded-xl bg-[#0f1117] font-mono text-xs text-white break-all select-all">
                {freshLink}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={copyLink}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  {copied ? (
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{copied ? 'Copied!' : 'Copy Link'}</span>
                </button>
                <a
                  href={`mailto:?subject=${encodeURIComponent(
                    `Join our meeting: ${room.title}`
                  )}&body=${encodeURIComponent(
                    `Hi,\n\nClick this private link to join our browser video meeting (no download or account required):\n${freshLink}\n`
                  )}`}
                  className="py-2.5 px-3 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium flex items-center justify-center gap-1.5 transition"
                >
                  <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Email</span>
                </a>
              </div>
            </div>
          )}

          <form onSubmit={handleGenerate} className="space-y-3">
            <button
              type="submit"
              disabled={creating}
              className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer"
            >
              <Link2 className="w-4 h-4" aria-hidden="true" />
              <span>{creating ? 'Creating Link…' : 'Create & Copy Private Link'}</span>
            </button>

            <details className="group">
              <summary className="list-none text-xs text-slate-400 hover:text-slate-200 inline-flex items-center gap-1 cursor-pointer select-none">
                <ChevronDown
                  className="w-3.5 h-3.5 transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
                <span>Link options</span>
              </summary>

              <div className="mt-2.5 p-3.5 rounded-xl bg-[#0f1117] border border-white/[0.07] space-y-3 text-xs">
                <div>
                  <label htmlFor="invite-client-label" className="block text-slate-400 mb-1">
                    Client name (optional)
                  </label>
                  <input
                    id="invite-client-label"
                    type="text"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="e.g. Sarah Chen"
                    className="w-full px-3 py-2 rounded-lg bg-[#181b24] border border-white/10 text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="invite-ttl" className="text-slate-400">
                    Expires after
                  </label>
                  <select
                    id="invite-ttl"
                    value={ttlMinutes}
                    onChange={(e) => setTtlMinutes(Number(e.target.value))}
                    className="px-2.5 py-1.5 rounded-lg bg-[#181b24] border border-white/10 text-white"
                  >
                    <option value={60}>1 hour</option>
                    <option value={240}>4 hours</option>
                    <option value={1440}>24 hours</option>
                    <option value={10080}>7 days</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reusable}
                    onChange={(e) => setReusable(e.target.checked)}
                    className="accent-[#2d8cff]"
                  />
                  <span>Allow multiple clients to join with this link</span>
                </label>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bypassWaitingRoom}
                    onChange={(e) => setBypassWaitingRoom(e.target.checked)}
                    className="accent-[#2d8cff]"
                  />
                  <span>Skip waiting room (join directly)</span>
                </label>
              </div>
            </details>
          </form>

          {!loading && codes.length > 0 && (
            <div className="pt-2 border-t border-white/[0.08] space-y-2">
              <div className="text-xs font-medium text-slate-400">Sent Links</div>
              <div className="space-y-1.5">
                {codes.slice(0, 8).map((c) => (
                  <div
                    key={c.id}
                    className="px-3 py-2 rounded-xl bg-[#0f1117] flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="text-white font-medium truncate">
                        {c.label}
                        {c.reusable && (
                          <span className="ml-1.5 text-[10px] text-slate-400 font-normal">
                            (Group link)
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono">{c.codeHint}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`text-[11px] font-medium capitalize ${
                          c.status === 'active'
                            ? 'text-emerald-400'
                            : c.status === 'redeemed'
                              ? 'text-blue-400'
                              : 'text-slate-500'
                        }`}
                      >
                        {c.status === 'redeemed' ? 'Used' : c.status}
                      </span>
                      {c.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => handleRevoke(c.id)}
                          className="text-[11px] text-red-400 hover:underline cursor-pointer"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
