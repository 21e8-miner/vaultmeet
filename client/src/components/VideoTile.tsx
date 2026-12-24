import React, { useEffect, useRef } from 'react';
import {
  Hand,
  Maximize2,
  MicOff,
  MonitorUp,
  PictureInPicture2,
  Pin,
  PinOff,
  UserX,
  VolumeX,
} from 'lucide-react';
import type { Participant } from '../types';

interface VideoTileProps {
  participant: Participant;
  stream: MediaStream | null;
  isSelf: boolean;
  isSpeaking: boolean;
  isPinned: boolean;
  mirrorSelf?: boolean;
  speakerDeviceId?: string;
  viewerIsHost: boolean;
  compact?: boolean;
  onTogglePin: (peerId: string) => void;
  onHostMute?: (peerId: string) => void;
  onHostRemove?: (peerId: string) => void;
}

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

const AVATAR_COLORS = [
  'bg-[#2d8cff]',
  'bg-emerald-600',
  'bg-violet-600',
  'bg-amber-600',
  'bg-cyan-600',
  'bg-rose-600',
];

function avatarBg(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

export const VideoTile = React.memo(function VideoTile({
  participant,
  stream,
  isSelf,
  isSpeaking,
  isPinned,
  mirrorSelf = true,
  speakerDeviceId,
  viewerIsHost,
  compact = false,
  onTogglePin,
  onHostMute,
  onHostRemove,
}: VideoTileProps) {
  const tileRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hasLiveVideoTrack = Boolean(
    stream && stream.getVideoTracks().some((t) => t.readyState === 'live')
  );
  const showVideo = hasLiveVideoTrack && (participant.videoEnabled || participant.screenSharing);
  const canPiP =
    showVideo &&
    typeof document !== 'undefined' &&
    Boolean(document.pictureInPictureEnabled);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.srcObject = stream || null;

    if (!isSelf && speakerDeviceId && 'setSinkId' in el) {
      const mediaEl = el as HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> };
      mediaEl.setSinkId?.(speakerDeviceId).catch(() => {});
    }
  }, [stream, isSelf, speakerDeviceId]);

  const shouldMirror = isSelf && mirrorSelf && !participant.screenSharing;

  const handleToggleFullscreen = () => {
    const container = tileRef.current;
    if (!container) return;
    if (document.fullscreenElement === container) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      container.requestFullscreen?.().catch(() => {});
    }
  };

  const handleTogglePiP = async () => {
    const el = videoRef.current;
    if (!el || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement === el) {
        await document.exitPictureInPicture();
      } else {
        await el.requestPictureInPicture();
      }
    } catch {
      // ignore if stream metadata isn't ready yet
    }
  };

  return (
    <div
      ref={tileRef}
      onDoubleClick={handleToggleFullscreen}
      className={`group relative w-full h-full rounded-xl bg-[#181b24] overflow-hidden border-2 transition-colors select-none ${
        isSpeaking && participant.audioEnabled
          ? 'border-emerald-400'
          : isPinned
            ? 'border-[#2d8cff]/70'
            : 'border-transparent'
      }`}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={isSelf}
        className={`w-full h-full transform-gpu ${
          participant.screenSharing ? 'object-contain bg-black' : 'object-cover'
        } ${shouldMirror ? '-scale-x-100' : ''} ${showVideo ? 'opacity-100' : 'opacity-0'}`}
      />

      {!showVideo && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#181b24]">
          <div
            className={`${
              compact ? 'w-12 h-12 text-sm' : 'w-20 h-20 text-2xl'
            } rounded-full ${avatarBg(participant.name)} flex items-center justify-center font-semibold text-white`}
          >
            {getInitials(participant.name)}
          </div>
        </div>
      )}

      {participant.screenSharing && (
        <div className="absolute top-3 left-3 px-2.5 py-1 rounded-lg bg-emerald-600/90 text-[11px] font-medium text-white flex items-center gap-1.5">
          <MonitorUp className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Sharing screen</span>
        </div>
      )}

      {/* Top-right Hand Raise & Hover Controls */}
      <div className="absolute top-3 right-3 flex items-center gap-1.5">
        {participant.handRaised && (
          <div className="p-1.5 rounded-lg bg-amber-400 text-slate-950" aria-label="Hand raised">
            <Hand className="w-3.5 h-3.5" aria-hidden="true" />
          </div>
        )}

        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {canPiP && !compact && (
            <button
              type="button"
              onClick={handleTogglePiP}
              aria-label={`Pop out ${participant.name} in Picture-in-Picture`}
              title="Picture-in-Picture"
              className="p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white cursor-pointer"
            >
              <PictureInPicture2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}

          {!compact && (
            <button
              type="button"
              onClick={handleToggleFullscreen}
              aria-label={`Fullscreen ${participant.name}`}
              title="Fullscreen (or double-click)"
              className="p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={() => onTogglePin(participant.peerId)}
            aria-label={isPinned ? `Unpin ${participant.name}` : `Pin ${participant.name}`}
            title={isPinned ? 'Unpin' : 'Pin'}
            className="p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white cursor-pointer"
          >
            {isPinned ? (
              <PinOff className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Pin className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>

          {viewerIsHost && !isSelf && !participant.isHost && (
            <>
              {participant.audioEnabled && onHostMute && (
                <button
                  type="button"
                  onClick={() => onHostMute(participant.peerId)}
                  aria-label={`Mute ${participant.name}`}
                  title="Mute"
                  className="p-1.5 rounded-lg bg-black/60 hover:bg-amber-600 text-white cursor-pointer"
                >
                  <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
              {onHostRemove && (
                <button
                  type="button"
                  onClick={() => onHostRemove(participant.peerId)}
                  aria-label={`Remove ${participant.name}`}
                  title="Remove"
                  className="p-1.5 rounded-lg bg-black/60 hover:bg-red-600 text-white cursor-pointer"
                >
                  <UserX className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Simple Zoom Name Label */}
      <div className="absolute bottom-2.5 left-2.5 max-w-[calc(100%-20px)] flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-black/60 text-xs text-white">
        {!participant.audioEnabled && (
          <MicOff className="w-3.5 h-3.5 text-red-400 shrink-0" aria-label="Muted" />
        )}
        <span className="truncate">
          {participant.name}
          {isSelf ? ' (You)' : ''}
        </span>
      </div>
    </div>
  );
});
