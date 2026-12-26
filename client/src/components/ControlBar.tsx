import React, { useEffect, useRef, useState } from 'react';
import {
  Captions,
  CircleDot,
  Disc,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  MoreHorizontal,
  ShieldCheck,
  Smile,
  Square,
  UserPlus,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import type { MediaDevicesSnapshot, VideoQualityPreset } from '../types';

const REACTION_EMOJIS = ['👍', '👏', '❤️', '🎉', '😂', '😮'];

interface ControlBarProps {
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  canScreenShare: boolean;
  isRecording: boolean;
  isRecordingAudio: boolean;
  audioRecordingSupported: boolean;
  captionsEnabled: boolean;
  captionsSupported: boolean;
  handRaised: boolean;
  isHost: boolean;
  participantCount: number;
  waitingCount: number;
  unreadChatCount: number;
  sidePanel: 'participants' | 'chat' | null;
  devices: MediaDevicesSnapshot;
  selectedAudioId: string;
  selectedVideoId: string;
  mirrorVideo: boolean;
  videoQuality: VideoQualityPreset;
  onToggleAudio: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare: () => void;
  onToggleRecord: () => void;
  onToggleAudioRecord: () => void;
  onToggleCaptions: () => void;
  onToggleHand: () => void;
  onSendReaction: (emoji: string) => void;
  onToggleSidePanel: (panel: 'participants' | 'chat') => void;
  onToggleSecurity: () => void;
  onOpenInvite: () => void;
  onChangeAudioDevice: (deviceId: string) => void;
  onChangeVideoDevice: (deviceId: string) => void;
  onChangeVideoQuality: (preset: VideoQualityPreset) => void;
  onToggleMirror: () => void;
  onLeave: () => void;
  onEndForAll: () => void;
}

export const ControlBar = React.memo(function ControlBar({
  audioEnabled,
  videoEnabled,
  screenSharing,
  canScreenShare,
  isRecording,
  isRecordingAudio,
  audioRecordingSupported,
  captionsEnabled,
  captionsSupported,
  handRaised,
  isHost,
  participantCount,
  waitingCount,
  unreadChatCount,
  sidePanel,
  devices,
  selectedAudioId,
  selectedVideoId,
  mirrorVideo,
  videoQuality,
  onToggleAudio,
  onToggleVideo,
  onToggleScreenShare,
  onToggleRecord,
  onToggleAudioRecord,
  onToggleCaptions,
  onToggleHand,
  onSendReaction,
  onToggleSidePanel,
  onToggleSecurity,
  onOpenInvite,
  onChangeAudioDevice,
  onChangeVideoDevice,
  onChangeVideoQuality,
  onToggleMirror,
  onLeave,
  onEndForAll,
}: ControlBarProps) {
  const [openMenu, setOpenMenu] = useState<'reactions' | 'more' | 'end' | null>(null);
  const footerRef = useRef<HTMLElement | null>(null);

  const toggleMenu = (menu: 'reactions' | 'more' | 'end') => {
    setOpenMenu((prev) => (prev === menu ? null : menu));
  };

  // Outside-click & Escape light-dismiss for open toolbar menus
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (footerRef.current && !footerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  return (
    <footer
      ref={footerRef}
      className="relative h-[74px] px-4 sm:px-6 bg-[#141720] border-t border-white/[0.07] flex items-center justify-between gap-2 select-none z-30"
    >
      {/* Left: Classic Zoom Mute & Video */}
      <div className="flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          onClick={onToggleAudio}
          className={`flex flex-col items-center justify-center min-w-[60px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
            audioEnabled
              ? 'text-slate-200 hover:bg-white/[0.07]'
              : 'text-red-400 hover:bg-red-500/15'
          }`}
        >
          {audioEnabled ? (
            <Mic className="w-5 h-5" aria-hidden="true" />
          ) : (
            <MicOff className="w-5 h-5" aria-hidden="true" />
          )}
          <span className="text-[11px] mt-1">{audioEnabled ? 'Mute' : 'Unmute'}</span>
        </button>

        <button
          type="button"
          onClick={onToggleVideo}
          className={`flex flex-col items-center justify-center min-w-[64px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
            videoEnabled
              ? 'text-slate-200 hover:bg-white/[0.07]'
              : 'text-red-400 hover:bg-red-500/15'
          }`}
        >
          {videoEnabled ? (
            <Video className="w-5 h-5" aria-hidden="true" />
          ) : (
            <VideoOff className="w-5 h-5" aria-hidden="true" />
          )}
          <span className="text-[11px] mt-1">{videoEnabled ? 'Stop Video' : 'Start Video'}</span>
        </button>
      </div>

      {/* Center: Core Familiar Zoom Buttons */}
      <div className="flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          aria-pressed={sidePanel === 'participants'}
          onClick={() => onToggleSidePanel('participants')}
          className={`flex flex-col items-center justify-center min-w-[64px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
            sidePanel === 'participants'
              ? 'bg-white/10 text-white'
              : 'text-slate-200 hover:bg-white/[0.07]'
          }`}
        >
          <div className="relative">
            <Users className="w-5 h-5" aria-hidden="true" />
            <span className="absolute -top-1.5 -right-3 text-[10px] font-medium tabular-nums text-slate-300">
              {participantCount}
            </span>
            {isHost && waitingCount > 0 && (
              <span className="absolute -top-1.5 -left-2 w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
            )}
          </div>
          <span className="text-[11px] mt-1">Participants</span>
        </button>

        <button
          type="button"
          aria-pressed={sidePanel === 'chat'}
          onClick={() => onToggleSidePanel('chat')}
          className={`flex flex-col items-center justify-center min-w-[56px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
            sidePanel === 'chat'
              ? 'bg-white/10 text-white'
              : 'text-slate-200 hover:bg-white/[0.07]'
          }`}
        >
          <div className="relative">
            <MessageSquare className="w-5 h-5" aria-hidden="true" />
            {unreadChatCount > 0 && sidePanel !== 'chat' && (
              <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center">
                {unreadChatCount > 9 ? '9+' : unreadChatCount}
              </span>
            )}
          </div>
          <span className="text-[11px] mt-1">Chat</span>
        </button>

        <button
          type="button"
          disabled={!canScreenShare && !screenSharing}
          onClick={onToggleScreenShare}
          className={`flex flex-col items-center justify-center min-w-[70px] py-1.5 px-2.5 rounded-xl transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
            screenSharing
              ? 'bg-emerald-500/20 text-emerald-400'
              : 'text-emerald-400 hover:bg-white/[0.07]'
          }`}
        >
          {screenSharing ? (
            <MonitorOff className="w-5 h-5" aria-hidden="true" />
          ) : (
            <MonitorUp className="w-5 h-5" aria-hidden="true" />
          )}
          <span className="text-[11px] mt-1">{screenSharing ? 'Stop Share' : 'Share Screen'}</span>
        </button>

        {/* Reactions & Raise Hand */}
        <div className="relative">
          {openMenu === 'reactions' && (
            <div className="absolute bottom-16 left-1/2 -translate-x-1/2 p-2.5 rounded-2xl bg-[#1c202c] border border-white/10 shadow-2xl space-y-2 w-max z-40">
              <div className="flex items-center gap-1">
                {REACTION_EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={`Send ${emoji} reaction`}
                    onClick={() => {
                      onSendReaction(emoji);
                      setOpenMenu(null);
                    }}
                    className="w-9 h-9 rounded-xl hover:bg-white/10 text-xl flex items-center justify-center transition cursor-pointer"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => {
                  onToggleHand();
                  setOpenMenu(null);
                }}
                className={`w-full py-2 px-3 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  handRaised
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-white/[0.07] hover:bg-white/[0.12] text-slate-200'
                }`}
              >
                <Hand className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{handRaised ? 'Lower Hand' : 'Raise Hand'}</span>
              </button>
            </div>
          )}

          <button
            type="button"
            aria-expanded={openMenu === 'reactions'}
            onClick={() => toggleMenu('reactions')}
            className={`flex flex-col items-center justify-center min-w-[60px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
              handRaised
                ? 'bg-amber-500/20 text-amber-300'
                : 'text-slate-200 hover:bg-white/[0.07]'
            }`}
          >
            <Smile className="w-5 h-5" aria-hidden="true" />
            <span className="text-[11px] mt-1">Reactions</span>
          </button>
        </div>

        {/* More Menu (Invite, Captions, Record, Security, Devices) */}
        <div className="relative">
          {openMenu === 'more' && (
            <div className="absolute bottom-16 right-0 w-64 p-2 rounded-2xl bg-[#1c202c] border border-white/10 shadow-2xl space-y-1 z-40 text-xs">
              {isHost && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenInvite();
                    }}
                    className="w-full px-3 py-2.5 rounded-xl hover:bg-white/[0.07] text-white flex items-center gap-2.5 cursor-pointer"
                  >
                    <UserPlus className="w-4 h-4 text-[#2d8cff]" aria-hidden="true" />
                    <span>Invite Client</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onToggleSecurity();
                    }}
                    className="w-full px-3 py-2.5 rounded-xl hover:bg-white/[0.07] text-white flex items-center gap-2.5 cursor-pointer"
                  >
                    <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                    <span>Meeting Security</span>
                  </button>
                </>
              )}

              {captionsSupported && (
                <button
                  type="button"
                  onClick={() => {
                    onToggleCaptions();
                    setOpenMenu(null);
                  }}
                  className="w-full px-3 py-2.5 rounded-xl hover:bg-white/[0.07] text-white flex items-center justify-between gap-2.5 cursor-pointer"
                >
                  <span className="flex items-center gap-2.5">
                    <Captions
                      className={`w-4 h-4 ${captionsEnabled ? 'text-[#2d8cff]' : 'text-slate-300'}`}
                      aria-hidden="true"
                    />
                    <span>{captionsEnabled ? 'Hide Live Captions' : 'Live Captions'}</span>
                  </span>
                  <span className="text-[10px] text-slate-400" aria-hidden="true">
                    L
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setOpenMenu(null);
                  onToggleRecord();
                }}
                className="w-full px-3 py-2.5 rounded-xl hover:bg-white/[0.07] text-white flex items-center gap-2.5 cursor-pointer"
              >
                {isRecording ? (
                  <Square className="w-4 h-4 text-red-400 fill-red-400" aria-hidden="true" />
                ) : (
                  <CircleDot className="w-4 h-4 text-slate-300" aria-hidden="true" />
                )}
                <span>{isRecording ? 'Stop Recording' : 'Record to Computer'}</span>
              </button>

              {audioRecordingSupported && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    onToggleAudioRecord();
                  }}
                  className="w-full px-3 py-2.5 rounded-xl hover:bg-white/[0.07] text-white flex items-center gap-2.5 cursor-pointer"
                >
                  {isRecordingAudio ? (
                    <Square className="w-4 h-4 text-red-400 fill-red-400" aria-hidden="true" />
                  ) : (
                    <Disc className="w-4 h-4 text-slate-300" aria-hidden="true" />
                  )}
                  <span>{isRecordingAudio ? 'Stop Audio Recording' : 'Record Audio Only'}</span>
                </button>
              )}

              <details className="border-t border-white/[0.08] my-1 pt-1">
                <summary className="list-none w-full px-3 py-2 rounded-xl hover:bg-white/[0.07] text-slate-300 text-left cursor-pointer select-none">
                  Audio & Video Settings
                </summary>

                <div className="px-2.5 py-2 space-y-2">
                  <select
                    aria-label="Select microphone"
                    value={selectedAudioId}
                    onChange={(e) => onChangeAudioDevice(e.target.value)}
                    className="w-full px-2 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white text-xs"
                  >
                    <option value="">Default Microphone</option>
                    {devices.microphones.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Microphone ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Select camera"
                    value={selectedVideoId}
                    onChange={(e) => onChangeVideoDevice(e.target.value)}
                    className="w-full px-2 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white text-xs"
                  >
                    <option value="">Default Camera</option>
                    {devices.cameras.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Camera ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Select video quality"
                    value={videoQuality}
                    onChange={(e) => onChangeVideoQuality(e.target.value as VideoQualityPreset)}
                    className="w-full px-2 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white text-xs"
                  >
                    <option value="auto">Quality: Auto (720p HD)</option>
                    <option value="high">Quality: Full HD (1080p)</option>
                    <option value="saver">Quality: Data Saver (360p)</option>
                  </select>
                  <label className="flex items-center justify-between text-slate-300 pt-1 cursor-pointer">
                    <span>Mirror video</span>
                    <input
                      type="checkbox"
                      checked={mirrorVideo}
                      onChange={onToggleMirror}
                      className="accent-[#2d8cff]"
                    />
                  </label>
                </div>
              </details>
            </div>
          )}

          <button
            type="button"
            aria-expanded={openMenu === 'more'}
            onClick={() => toggleMenu('more')}
            className={`flex flex-col items-center justify-center min-w-[54px] py-1.5 px-2.5 rounded-xl transition cursor-pointer ${
              isRecording || isRecordingAudio
                ? 'text-red-400'
                : captionsEnabled
                  ? 'text-[#2d8cff]'
                  : 'text-slate-200 hover:bg-white/[0.07]'
            }`}
          >
            <MoreHorizontal className="w-5 h-5" aria-hidden="true" />
            <span className="text-[11px] mt-1">More</span>
          </button>
        </div>
      </div>

      {/* Right: Classic Red Leave / End Button */}
      <div className="relative">
        {isHost && openMenu === 'end' && (
          <div className="absolute bottom-14 right-0 w-48 p-2 rounded-2xl bg-[#1c202c] border border-white/10 shadow-2xl space-y-1.5 z-40">
            <button
              type="button"
              onClick={onEndForAll}
              className="w-full py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold transition cursor-pointer"
            >
              End Meeting for All
            </button>
            <button
              type="button"
              onClick={onLeave}
              className="w-full py-2 px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 text-xs font-medium transition cursor-pointer"
            >
              Leave Meeting
            </button>
          </div>
        )}

        <button
          type="button"
          aria-expanded={isHost ? openMenu === 'end' : undefined}
          onClick={() => (isHost ? toggleMenu('end') : onLeave())}
          className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs sm:text-sm font-semibold transition cursor-pointer"
        >
          {isHost ? 'End' : 'Leave'}
        </button>
      </div>
    </footer>
  );
});
