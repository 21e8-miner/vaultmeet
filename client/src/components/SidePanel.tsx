import React, { useEffect, useRef, useState } from 'react';
import {
  Hand,
  Mic,
  MicOff,
  Send,
  UserPlus,
  UserX,
  Video,
  VideoOff,
  VolumeX,
  X,
} from 'lucide-react';
import type { ChatMessage, Participant, RoomSummary, WaitingGuest } from '../types';

interface SidePanelProps {
  activeTab: 'participants' | 'chat';
  onChangeTab: (tab: 'participants' | 'chat') => void;
  onClose: () => void;
  room: RoomSummary;
  selfPeerId: string;
  isHost: boolean;
  participants: Participant[];
  waiting: WaitingGuest[];
  messages: ChatMessage[];
  onAdmitPeer: (peerId: string) => void;
  onAdmitAll: () => void;
  onDenyPeer: (peerId: string) => void;
  onMutePeer: (peerId: string) => void;
  onMuteAll: () => void;
  onRemovePeer: (peerId: string) => void;
  onSendChat: (text: string, toPeerId: string | null) => void;
  onOpenAccessCodes: () => void;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export const SidePanel = React.memo(function SidePanel({
  activeTab,
  onClose,
  room,
  selfPeerId,
  isHost,
  participants,
  waiting,
  messages,
  onAdmitPeer,
  onAdmitAll,
  onDenyPeer,
  onMutePeer,
  onMuteAll,
  onRemovePeer,
  onSendChat,
  onOpenAccessCodes,
}: SidePanelProps) {
  const [chatText, setChatText] = useState('');
  const [recipientPeerId, setRecipientPeerId] = useState<string>('');
  const chatBottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (activeTab === 'chat') {
      chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, activeTab]);

  useEffect(() => {
    if (recipientPeerId && !participants.some((p) => p.peerId === recipientPeerId)) {
      setRecipientPeerId('');
    }
  }, [participants, recipientPeerId]);

  const canChat = isHost || room.allowChat !== false;

  const handleSubmitChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatText.trim() || !canChat) return;
    onSendChat(chatText.trim(), recipientPeerId || null);
    setChatText('');
  };

  return (
    <aside className="w-80 shrink-0 h-full bg-[#181b24] border-l border-white/[0.07] flex flex-col">
      {/* Simple Zoom Panel Header */}
      <div className="px-4 h-12 border-b border-white/[0.07] flex items-center justify-between">
        <h2 className="text-sm font-semibold text-white">
          {activeTab === 'participants' ? `Participants (${participants.length})` : 'Chat'}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* PARTICIPANTS */}
      {activeTab === 'participants' && (
        <div className="flex-1 flex flex-col min-h-0">
          {isHost && waiting.length > 0 && (
            <div className="p-3 bg-amber-500/10 border-b border-amber-500/20 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-amber-300">
                  Waiting Room ({waiting.length})
                </span>
                <button
                  type="button"
                  onClick={onAdmitAll}
                  className="text-emerald-400 hover:underline font-medium cursor-pointer"
                >
                  Admit all
                </button>
              </div>
              {waiting.map((guest) => (
                <div
                  key={guest.peerId}
                  className="p-2.5 rounded-xl bg-[#0f1117] flex items-center justify-between gap-2 text-xs"
                >
                  <span className="text-white font-medium truncate">{guest.name}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onAdmitPeer(guest.peerId)}
                      className="px-2.5 py-1 rounded-lg bg-[#2d8cff] hover:bg-[#1a78f2] text-white font-medium cursor-pointer"
                    >
                      Admit
                    </button>
                    <button
                      type="button"
                      onClick={() => onDenyPeer(guest.peerId)}
                      className="px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-red-500/20 text-slate-300 hover:text-red-300 cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3 space-y-1">
            {participants.map((p) => {
              const isSelf = p.peerId === selfPeerId;
              return (
                <div
                  key={p.peerId}
                  className="px-2.5 py-2 rounded-xl hover:bg-white/[0.04] flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-full bg-[#262b3b] flex items-center justify-center text-[11px] font-semibold text-slate-200 shrink-0">
                      {p.name.slice(0, 2).toUpperCase()}
                    </div>
                    <span className="text-white truncate">
                      {p.name}
                      {isSelf ? ' (You)' : ''}
                      {p.isHost ? ' · Host' : ''}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {p.handRaised && <Hand className="w-3.5 h-3.5 text-amber-400" />}
                    {p.audioEnabled ? (
                      <Mic className="w-3.5 h-3.5 text-slate-400" />
                    ) : (
                      <MicOff className="w-3.5 h-3.5 text-red-400" />
                    )}
                    {p.videoEnabled ? (
                      <Video className="w-3.5 h-3.5 text-slate-400" />
                    ) : (
                      <VideoOff className="w-3.5 h-3.5 text-slate-500" />
                    )}

                    {isHost && !isSelf && !p.isHost && (
                      <>
                        {p.audioEnabled && (
                          <button
                            type="button"
                            onClick={() => onMutePeer(p.peerId)}
                            title="Mute"
                            className="p-1 text-slate-400 hover:text-amber-300 cursor-pointer"
                          >
                            <VolumeX className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onRemovePeer(p.peerId)}
                          title="Remove"
                          className="p-1 text-slate-400 hover:text-red-400 cursor-pointer"
                        >
                          <UserX className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {isHost && (
            <div className="p-3 border-t border-white/[0.07] flex items-center gap-2">
              <button
                type="button"
                onClick={onOpenAccessCodes}
                className="flex-1 py-2 px-3 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Invite</span>
              </button>
              <button
                type="button"
                onClick={onMuteAll}
                className="flex-1 py-2 px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 text-xs font-medium cursor-pointer"
              >
                Mute All
              </button>
            </div>
          )}
        </div>
      )}

      {/* CHAT */}
      {activeTab === 'chat' && (
        <div className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
            {messages.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500 text-center px-6">
                Messages sent here are visible to people in this meeting.
              </div>
            ) : (
              messages.map((m) => {
                const isMine = m.senderPeerId === selfPeerId;
                return (
                  <div
                    key={m.id}
                    className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                  >
                    <div className="text-[10px] text-slate-400 mb-1 px-1">
                      <span className="font-medium text-slate-300">
                        {isMine ? 'You' : m.senderName}
                      </span>
                      {m.isDirect && (
                        <span className="text-purple-300 ml-1">
                          (Private{isMine ? ` to ${m.toName}` : ''})
                        </span>
                      )}{' '}
                      · {formatTime(m.timestamp)}
                    </div>
                    <div
                      className={`max-w-[85%] px-3 py-2 rounded-2xl text-xs leading-relaxed break-words ${
                        m.isDirect
                          ? 'bg-purple-500/20 text-purple-100'
                          : isMine
                            ? 'bg-[#2d8cff] text-white'
                            : 'bg-[#242938] text-slate-100'
                      }`}
                    >
                      {m.text}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={chatBottomRef} />
          </div>

          <form
            onSubmit={handleSubmitChat}
            className="p-3 border-t border-white/[0.07] space-y-2"
          >
            {participants.length > 1 && (
              <select
                value={recipientPeerId}
                onChange={(e) => setRecipientPeerId(e.target.value)}
                disabled={!canChat}
                className="w-full px-2.5 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-xs text-slate-300"
              >
                <option value="">To: Everyone</option>
                {participants
                  .filter((p) => p.peerId !== selfPeerId)
                  .map((p) => (
                    <option key={p.peerId} value={p.peerId}>
                      To: {p.name} (Private)
                    </option>
                  ))}
              </select>
            )}

            {canChat ? (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={chatText}
                  onChange={(e) => setChatText(e.target.value)}
                  placeholder="Type message here…"
                  className="flex-1 px-3 py-2 rounded-xl bg-[#0f1117] border border-white/10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                />
                <button
                  type="submit"
                  disabled={!chatText.trim()}
                  className="p-2 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-40 text-white cursor-pointer"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="text-xs text-slate-500 text-center py-1">
                Chat is turned off by the host.
              </div>
            )}
          </form>
        </div>
      )}
    </aside>
  );
});
