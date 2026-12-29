import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Mic,
  MicOff,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  acquireUserMedia,
  createAudioLevelMonitor,
  enumerateMediaDevices,
  playSpeakerTestTone,
  stopMediaStream,
  subscribeDeviceChanges,
} from '../lib/media';
import type { MediaDevicesSnapshot, PreJoinConfig, RoomSummary } from '../types';

interface GreenRoomProps {
  room: RoomSummary;
  isHost: boolean;
  onBack: () => void;
  onJoin: (config: PreJoinConfig, stream: MediaStream | null) => void;
}

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

export function GreenRoom({ room, isHost, onBack, onJoin }: GreenRoomProps) {
  const { session } = useAuth();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const meterBarRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const handedOffRef = useRef(false);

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
  const [warning, setWarning] = useState<string | null>(null);
  const [loadingMedia, setLoadingMedia] = useState(true);
  const [hasCameraTrack, setHasCameraTrack] = useState(false);
  const [testingSpeaker, setTestingSpeaker] = useState(false);

  // Prefetch MeetingRoom chunk while host previews camera so Start Meeting is instant
  useEffect(() => {
    const id = window.setTimeout(() => {
      import('./MeetingRoom').catch(() => {});
    }, 150);
    return () => window.clearTimeout(id);
  }, []);

  // Acquire hardware media ONCE per device selection — toggling mic/cam never restarts camera
  useEffect(() => {
    let active = true;
    let stopMeter = () => {};

    async function init() {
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
      setWarning(result.warning);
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

    init();

    return () => {
      active = false;
      stopMeter();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioDeviceId, videoDeviceId]);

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

  const handleJoinClick = () => {
    handedOffRef.current = true;
    onJoin(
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
  };

  const showLiveVideo = hasCameraTrack && videoEnabled;

  return (
    <div className="min-h-screen bg-[#0f1117] flex flex-col">
      <header className="h-14 px-6 flex items-center justify-between">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-sm text-slate-400 hover:text-white transition cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back</span>
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 pb-10">
        <div className="w-full max-w-4xl grid md:grid-cols-12 gap-8 items-center">
          {/* Camera Preview */}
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
                    {getInitials(session?.displayName || 'Guest')}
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

            {warning && (
              <p className="text-xs text-amber-300/90 text-center px-2">{warning}</p>
            )}
          </div>

          {/* Right Join Column */}
          <div className="md:col-span-5 text-center md:text-left space-y-5">
            <div className="space-y-1.5">
              <h1 className="text-2xl font-semibold text-white">{room.title}</h1>
              <p className="text-sm text-slate-400">
                {!isHost && room.waitingRoomEnabled && !session?.bypassWaitingRoom
                  ? `${room.hostName} will let you in once you join.`
                  : `Hosted by ${room.hostName}`}
              </p>
            </div>

            <button
              type="button"
              onClick={handleJoinClick}
              className="w-full py-3 px-6 rounded-full bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-sm font-semibold transition cursor-pointer shadow-lg shadow-[#2d8cff]/25"
            >
              {isHost ? 'Start Meeting' : 'Join Now'}
            </button>

            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowDevices((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition cursor-pointer"
              >
                {showDevices ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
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
          </div>
        </div>
      </main>
    </div>
  );
}
