import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Lock,
  Mic,
  MicOff,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import {
  acquireUserMedia,
  createAudioLevelMonitor,
  enumerateMediaDevices,
  playSpeakerTestTone,
  stopMediaStream,
  subscribeDeviceChanges,
} from '../lib/media';
import type { MediaDevicesSnapshot, PreJoinConfig, RoomSummary } from '../types';

interface ClientInviteJoinProps {
  inviteCode: string;
  onJoined: (room: RoomSummary, preJoin: PreJoinConfig, stream: MediaStream | null) => void;
  onCancel: () => void;
}

function getInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return 'G';
  return cleaned
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

export function ClientInviteJoin({ inviteCode, onJoined, onCancel }: ClientInviteJoinProps) {
  const { redeemCode, setIceServers } = useAuth();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const meterBarRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const handedOffRef = useRef(false);

  const [checking, setChecking] = useState(true);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomSummary | null>(null);
  const [bypassWaitingRoom, setBypassWaitingRoom] = useState(false);

  const [displayName, setDisplayName] = useState(() => {
    try {
      return localStorage.getItem('vm_client_name') || '';
    } catch {
      return '';
    }
  });
  const [joining, setJoining] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioDeviceId, setAudioDeviceId] = useState('');
  const [videoDeviceId, setVideoDeviceId] = useState('');
  const [speakerDeviceId, setSpeakerDeviceId] = useState('');
  const [showDevices, setShowDevices] = useState(false);
  const [devices, setDevices] = useState<MediaDevicesSnapshot>({
    cameras: [],
    microphones: [],
    speakers: [],
  });
  const [mediaWarning, setMediaWarning] = useState<string | null>(null);
  const [loadingMedia, setLoadingMedia] = useState(true);
  const [hasCameraTrack, setHasCameraTrack] = useState(false);
  const [testingSpeaker, setTestingSpeaker] = useState(false);

  // 1. Verify invite link + prefetch MeetingRoom chunk in parallel
  useEffect(() => {
    let active = true;
    setChecking(true);
    setLinkError(null);

    // Warm MeetingRoom JS chunk in the background so clicking "Join Meeting" is instant
    const prefetchTimer = window.setTimeout(() => {
      import('./MeetingRoom').catch(() => {});
    }, 150);

    api
      .previewInvite(inviteCode)
      .then((res) => {
        if (!active) return;
        if (res.iceServers?.length) setIceServers(res.iceServers);
        setRoom(res.room);
        setBypassWaitingRoom(res.bypassWaitingRoom);
        if (res.suggestedName) setDisplayName(res.suggestedName);
      })
      .catch((err) => {
        if (!active) return;
        // Stop early-started media if the invite link turned out invalid
        stopMediaStream(streamRef.current);
        streamRef.current = null;
        setLinkError(
          err instanceof Error
            ? err.message
            : 'This meeting link is no longer active. Please ask your host for a new link.'
        );
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      window.clearTimeout(prefetchTimer);
    };
  }, [inviteCode, setIceServers]);

  // 2. Start camera/mic capture in parallel with invite check (saves 300-800ms)
  useEffect(() => {
    if (linkError) return;
    let active = true;
    let stopMeter = () => {};

    async function initMedia() {
      setLoadingMedia(true);
      stopMediaStream(streamRef.current);
      streamRef.current = null;

      const result = await acquireUserMedia({
        audio: true,
        video: true,
        audioDeviceId: audioDeviceId || undefined,
        videoDeviceId: videoDeviceId || undefined,
      });

      if (!active) {
        stopMediaStream(result.stream);
        return;
      }

      streamRef.current = result.stream;
      setMediaWarning(result.warning);
      setHasCameraTrack(result.hasVideo);

      result.stream?.getAudioTracks().forEach((t) => {
        t.enabled = audioEnabled;
      });
      result.stream?.getVideoTracks().forEach((t) => {
        t.enabled = videoEnabled;
      });

      if (videoRef.current) {
        videoRef.current.srcObject = result.hasVideo ? result.stream : null;
      }

      stopMeter = createAudioLevelMonitor(
        result.stream,
        (lvl) => {
          if (meterBarRef.current) {
            meterBarRef.current.style.width = `${lvl}%`;
          }
        },
        { intervalMs: 65 }
      );

      const snapshot = await enumerateMediaDevices();
      if (active) {
        setDevices(snapshot);
        setLoadingMedia(false);
      }
    }

    initMedia();

    return () => {
      active = false;
      stopMeter();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkError, audioDeviceId, videoDeviceId]);

  // Attach already-warmed stream as soon as the preview <video> mounts after invite check completes
  useEffect(() => {
    if (!checking && room && videoRef.current && streamRef.current && hasCameraTrack) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [checking, room, hasCameraTrack]);

  useEffect(() => {
    return subscribeDeviceChanges(setDevices);
  }, []);

  useEffect(() => {
    return () => {
      if (!handedOffRef.current) {
        stopMediaStream(streamRef.current);
      }
    };
  }, []);

  // Instant <1ms mic & camera toggles (no hardware re-init)
  const handleToggleMic = () => {
    const next = !audioEnabled;
    setAudioEnabled(next);
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = next;
    });
    if (!next && meterBarRef.current) {
      meterBarRef.current.style.width = '0%';
    }
  };

  const handleToggleCamera = () => {
    const next = !videoEnabled;
    setVideoEnabled(next);
    streamRef.current?.getVideoTracks().forEach((t) => {
      t.enabled = next;
    });
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!room) return;
    const trimmed = displayName.trim();
    if (trimmed.length < 2) {
      setSubmitError('Please enter your name so the host knows who is joining.');
      return;
    }

    setSubmitError(null);
    setJoining(true);
    try {
      try {
        localStorage.setItem('vm_client_name', trimmed);
      } catch {
        // ignore private mode storage limits
      }
      const { room: joinedRoom } = await redeemCode({
        code: inviteCode,
        displayName: trimmed,
      });
      handedOffRef.current = true;
      onJoined(
        joinedRoom,
        {
          audioEnabled: audioEnabled && Boolean(streamRef.current?.getAudioTracks().length),
          videoEnabled: videoEnabled && Boolean(streamRef.current?.getVideoTracks().length),
          audioDeviceId,
          videoDeviceId,
          speakerDeviceId,
          mirrorVideo: true,
        },
        streamRef.current
      );
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Unable to join meeting.');
      setJoining(false);
    }
  };

  if (checking) {
    return (
      <div className="min-h-screen bg-[#0f1117] flex flex-col items-center justify-center gap-3 text-slate-400">
        <div className="w-8 h-8 rounded-full border-2 border-[#2d8cff] border-t-transparent animate-spin" />
        <span className="text-sm">Opening meeting…</span>
      </div>
    );
  }

  if (linkError || !room) {
    return (
      <div className="min-h-screen bg-[#0f1117] flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl bg-[#181b24] border border-white/[0.08] p-8 text-center space-y-5 shadow-2xl">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-red-500/15 flex items-center justify-center">
            <Lock className="w-5 h-5 text-red-400" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-semibold text-white">Meeting link unavailable</h1>
            <p className="text-sm text-slate-400 leading-relaxed">
              {linkError || 'This invite link is no longer active.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="px-5 py-2.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] text-white text-xs font-medium transition cursor-pointer"
          >
            Go to Home
          </button>
        </div>
      </div>
    );
  }

  const showLiveVideo = hasCameraTrack && videoEnabled;

  return (
    <div className="min-h-screen bg-[#0f1117] flex flex-col">
      <header className="h-14 px-6 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-[#2d8cff] flex items-center justify-center">
            <Video className="w-4 h-4 text-white" />
          </div>
          <span className="font-semibold text-base text-white">VaultMeet</span>
        </div>
        <div className="text-xs text-slate-400 flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-emerald-400" />
          <span>Private link · No account needed</span>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 pb-10">
        <div className="w-full max-w-4xl grid md:grid-cols-12 gap-8 items-center">
          {/* Left: Camera Preview */}
          <div className="md:col-span-7 space-y-2.5">
            <div className="relative aspect-video rounded-2xl bg-[#181b24] border border-white/[0.08] overflow-hidden shadow-2xl flex items-center justify-center">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-cover transition-opacity duration-150 ${
                  showLiveVideo ? 'opacity-100' : 'opacity-0'
                } -scale-x-100`}
              />

              {!showLiveVideo && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5">
                  <div className="w-20 h-20 rounded-full bg-[#2d8cff] flex items-center justify-center text-2xl font-semibold text-white">
                    {getInitials(displayName || 'Guest')}
                  </div>
                  <span className="text-xs text-slate-400">
                    {loadingMedia ? 'Checking camera…' : 'Camera is off'}
                  </span>
                </div>
              )}

              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleToggleMic}
                  aria-label={audioEnabled ? 'Mute microphone' : 'Unmute microphone'}
                  className={`w-12 h-12 rounded-full flex items-center justify-center transition cursor-pointer shadow-lg ${
                    audioEnabled
                      ? 'bg-[#232735]/90 hover:bg-[#2d3244] text-white border border-white/15'
                      : 'bg-red-600 hover:bg-red-500 text-white'
                  }`}
                >
                  {audioEnabled ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
                </button>

                <button
                  type="button"
                  onClick={handleToggleCamera}
                  aria-label={videoEnabled ? 'Turn off camera' : 'Turn on camera'}
                  className={`w-12 h-12 rounded-full flex items-center justify-center transition cursor-pointer shadow-lg ${
                    videoEnabled
                      ? 'bg-[#232735]/90 hover:bg-[#2d3244] text-white border border-white/15'
                      : 'bg-red-600 hover:bg-red-500 text-white'
                  }`}
                >
                  {videoEnabled ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
                </button>
              </div>
            </div>

            <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden mx-2">
              <div
                ref={meterBarRef}
                className="h-full bg-emerald-400 transition-[width] duration-75 rounded-full"
                style={{ width: '0%' }}
              />
            </div>

            {mediaWarning && (
              <p className="text-xs text-amber-300/90 text-center px-2">{mediaWarning}</p>
            )}
          </div>

          {/* Right: Name + Join Button */}
          <form onSubmit={handleJoin} className="md:col-span-5 space-y-4">
            <div className="space-y-1">
              <h1 className="text-2xl font-semibold text-white">{room.title}</h1>
              <p className="text-sm text-slate-400">Hosted by {room.hostName}</p>
            </div>

            {submitError && (
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-300 text-xs">
                {submitError}
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="client-join-name" className="block text-xs font-medium text-slate-300">
                Your Name
              </label>
              <input
                id="client-join-name"
                type="text"
                autoComplete="name"
                autoFocus
                required
                minLength={2}
                maxLength={60}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Enter your name"
                className="w-full px-4 py-3 rounded-xl bg-[#181b24] border border-white/12 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
              />
            </div>

            <button
              type="submit"
              disabled={joining}
              className="w-full py-3 px-6 rounded-full bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-50 text-white text-sm font-semibold transition cursor-pointer shadow-lg shadow-[#2d8cff]/25"
            >
              {joining ? 'Joining…' : 'Join Meeting'}
            </button>

            <p className="text-xs text-slate-500 text-center">
              {room.waitingRoomEnabled && !bypassWaitingRoom
                ? `${room.hostName} will let you in from the waiting room.`
                : 'Runs right in your browser — nothing to download.'}
            </p>

            <div className="pt-1 text-center md:text-left">
              <button
                type="button"
                onClick={() => setShowDevices((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition cursor-pointer"
              >
                {showDevices ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
                <span>Change camera or microphone</span>
              </button>

              {showDevices && (
                <div className="mt-3 p-3.5 rounded-xl bg-[#181b24] border border-white/[0.08] space-y-2.5 text-left text-xs">
                  <div>
                    <label className="block text-slate-400 mb-1">Camera</label>
                    <select
                      value={videoDeviceId}
                      onChange={(e) => setVideoDeviceId(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white"
                    >
                      <option value="">Default Camera</option>
                      {devices.cameras.map((d, idx) => (
                        <option key={d.deviceId || idx} value={d.deviceId}>
                          {d.label || `Camera ${idx + 1}`}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">Microphone</label>
                    <select
                      value={audioDeviceId}
                      onChange={(e) => setAudioDeviceId(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white"
                    >
                      <option value="">Default Microphone</option>
                      {devices.microphones.map((d, idx) => (
                        <option key={d.deviceId || idx} value={d.deviceId}>
                          {d.label || `Microphone ${idx + 1}`}
                        </option>
                      ))}
                    </select>
                  </div>
                  {devices.speakers.length > 0 && (
                    <div>
                      <label className="block text-slate-400 mb-1">Speaker</label>
                      <select
                        value={speakerDeviceId}
                        onChange={(e) => setSpeakerDeviceId(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#0f1117] border border-white/10 text-white"
                      >
                        <option value="">Default Speaker</option>
                        {devices.speakers.map((d, idx) => (
                          <option key={d.deviceId || idx} value={d.deviceId}>
                            {d.label || `Speaker ${idx + 1}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={testingSpeaker}
                    onClick={async () => {
                      setTestingSpeaker(true);
                      await playSpeakerTestTone(speakerDeviceId || undefined);
                      window.setTimeout(() => setTestingSpeaker(false), 600);
                    }}
                    className="w-full py-1.5 px-3 rounded-lg bg-white/[0.07] hover:bg-white/[0.13] text-slate-200 flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <Volume2 className="w-3.5 h-3.5 text-[#2d8cff]" aria-hidden="true" />
                    <span>{testingSpeaker ? 'Playing test chime…' : 'Test speaker'}</span>
                  </button>
                </div>
              )}
            </div>
          </form>
        </div>
      </main>
    </div>
  );
}
