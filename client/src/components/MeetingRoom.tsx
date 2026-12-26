import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Captions,
  LayoutGrid,
  Lock,
  ShieldCheck,
  Signal,
  SignalHigh,
  SignalLow,
  SignalMedium,
  SquareUser,
  UserCheck,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { CallAudioRecorder, isCallAudioRecordingSupported } from '../lib/audioRecorder';
import { LiveCaptionTranscriber, isLiveCaptionsSupported } from '../lib/captions';
import {
  acquireScreenWakeLock,
  acquireUserMedia,
  applyVideoQualityConstraints,
  createAudioLevelMonitor,
  enumerateMediaDevices,
  mixMicAndDisplayAudio,
  playNotificationChime,
  stopMediaStream,
  subscribeDeviceChanges,
} from '../lib/media';
import { LocalMeetingRecorder, WebRTCMesh } from '../lib/webrtc';
import type {
  ChatMessage,
  FloatingReaction,
  LiveCaptionLine,
  MediaDevicesSnapshot,
  NetworkQualitySnapshot,
  Participant,
  PreJoinConfig,
  RoomSummary,
  VideoQualityPreset,
  WaitingGuest,
} from '../types';
import { ControlBar } from './ControlBar';
import { OneTimeCodeModal } from './OneTimeCodeModal';
import { SecurityPopover } from './SecurityPopover';
import { SidePanel } from './SidePanel';
import { VideoTile } from './VideoTile';
import { WaitingRoomView } from './WaitingRoomView';

interface MeetingRoomProps {
  initialRoom: RoomSummary;
  preJoin: PreJoinConfig;
  initialStream: MediaStream | null;
  onExit: (message?: string) => void;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

// Isolated timer component so 1Hz ticks never re-render VideoTiles or ControlBar
const MeetingTimer = React.memo(function MeetingTimer({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="text-xs font-mono tabular-nums text-slate-400 hidden sm:inline">
      {formatDuration(now - startedAt)}
    </span>
  );
});

const SignalIndicator = React.memo(function SignalIndicator({
  stats,
  reconnecting,
}: {
  stats: NetworkQualitySnapshot;
  reconnecting: boolean;
}) {
  if (reconnecting) {
    return (
      <span className="text-[11px] text-amber-300 flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/15">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
        Reconnecting…
      </span>
    );
  }

  const color =
    stats.status === 'poor'
      ? 'text-red-400'
      : stats.status === 'fair'
        ? 'text-amber-400'
        : 'text-emerald-400';

  const Icon =
    stats.status === 'poor'
      ? SignalLow
      : stats.status === 'fair'
        ? SignalMedium
        : stats.status === 'good'
          ? SignalHigh
          : Signal;

  const tooltip = [
    stats.resolution ? `${stats.resolution}${stats.fps ? ` @ ${stats.fps}fps` : ''}` : 'HD Ready',
    stats.rttMs !== null ? `${stats.rttMs}ms ping` : null,
    stats.packetLossPct > 0 ? `${stats.packetLossPct}% loss` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <span
      title={tooltip}
      className={`hidden md:inline-flex items-center gap-1 text-[11px] ${color} px-1.5 py-0.5 rounded bg-white/[0.04]`}
    >
      <Icon className="w-3.5 h-3.5" />
      {stats.rttMs !== null ? (
        <span className="font-mono tabular-nums text-slate-300">{stats.rttMs}ms</span>
      ) : (
        <span className="text-slate-400">HD</span>
      )}
    </span>
  );
});

/**
 * Plays one remote participant's audio. It lives outside the video tiles so
 * that changing layout, pinning, or the active speaker moving into the
 * spotlight never tears down and restarts anyone's sound.
 */
const RemoteAudio = React.memo(function RemoteAudio({
  stream,
  sinkId,
  unlockNonce,
  onBlocked,
}: {
  stream: MediaStream;
  sinkId?: string;
  unlockNonce: number;
  onBlocked: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const tracks = stream.getAudioTracks();
    const current = el.srcObject instanceof MediaStream ? el.srcObject : null;
    const unchanged =
      current !== null &&
      current.getAudioTracks().length === tracks.length &&
      tracks.every((t) => current.getTrackById(t.id));
    // The mesh hands over a new MediaStream wrapper whenever any track arrives;
    // only touch the element when the audio track itself is different.
    if (!unchanged) {
      el.srcObject = tracks.length > 0 ? new MediaStream(tracks) : null;
    }
    if (tracks.length > 0) {
      el.play().catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'NotAllowedError') onBlocked();
      });
    }
  }, [stream, unlockNonce, onBlocked]);

  useEffect(() => {
    const el = audioRef.current as
      | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
      | null;
    if (el && sinkId && typeof el.setSinkId === 'function') {
      el.setSinkId(sinkId).catch(() => {});
    }
  }, [sinkId]);

  return <audio ref={audioRef} autoPlay />;
});

export function MeetingRoom({ initialRoom, preJoin, initialStream, onExit }: MeetingRoomProps) {
  const { session, iceServers, refresh: refreshAuth } = useAuth();

  const [phase, setPhase] = useState<'connecting' | 'waiting' | 'in-call'>('connecting');
  const [reconnecting, setReconnecting] = useState(false);
  const [room, setRoom] = useState<RoomSummary>(initialRoom);
  const [selfPeerId, setSelfPeerId] = useState<string>('');
  const [isHost, setIsHost] = useState<boolean>(false);
  const [startedAt, setStartedAt] = useState<number>(Date.now());

  const [participants, setParticipants] = useState<Participant[]>([]);
  const [waiting, setWaiting] = useState<WaitingGuest[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [unreadChat, setUnreadChat] = useState(0);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [toast, setToast] = useState<{ text: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const [networkStats, setNetworkStats] = useState<NetworkQualitySnapshot>({
    status: 'idle',
    rttMs: null,
    packetLossPct: 0,
    resolution: null,
    fps: null,
  });

  const [localStream, setLocalStream] = useState<MediaStream | null>(initialStream);
  const [displayStream, setDisplayStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [speakingPeers, setSpeakingPeers] = useState<Record<string, boolean>>({});
  const [audioEnabled, setAudioEnabled] = useState(preJoin.audioEnabled);
  const [videoEnabled, setVideoEnabled] = useState(preJoin.videoEnabled);
  const [videoQuality, setVideoQuality] = useState<VideoQualityPreset>('auto');
  const [screenSharing, setScreenSharing] = useState(false);
  const [handRaised, setHandRaised] = useState(false);
  const [mirrorVideo, setMirrorVideo] = useState(preJoin.mirrorVideo);
  const [selectedAudioId, setSelectedAudioId] = useState(preJoin.audioDeviceId);
  const [selectedVideoId, setSelectedVideoId] = useState(preJoin.videoDeviceId);
  const [devices, setDevices] = useState<MediaDevicesSnapshot>({
    cameras: [],
    microphones: [],
    speakers: [],
  });

  const [viewMode, setViewMode] = useState<'gallery' | 'speaker'>('gallery');
  const [pinnedPeerId, setPinnedPeerId] = useState<string | null>(null);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [audioUnlockNonce, setAudioUnlockNonce] = useState(0);
  const [sidePanel, setSidePanel] = useState<'participants' | 'chat' | null>(null);
  const [showSecurity, setShowSecurity] = useState(false);
  const [showCodeModal, setShowCodeModal] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isRecordingAudio, setIsRecordingAudio] = useState(false);
  const audioRecordingSupported = useMemo(() => isCallAudioRecordingSupported(), []);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [captions, setCaptions] = useState<LiveCaptionLine[]>([]);
  const [pushToTalkActive, setPushToTalkActive] = useState(false);
  const captionsSupported = useMemo(() => isLiveCaptionsSupported(), []);

  const wsRef = useRef<WebSocket | null>(null);
  const meshRef = useRef<WebRTCMesh | null>(null);
  const recorderRef = useRef<LocalMeetingRecorder | null>(null);
  const audioRecorderRef = useRef<CallAudioRecorder | null>(null);
  const transcriberRef = useRef<LiveCaptionTranscriber | null>(null);
  const localStreamRef = useRef<MediaStream | null>(initialStream);
  const displayStreamRef = useRef<MediaStream | null>(null);
  const screenAudioCleanupRef = useRef<(() => void) | null>(null);
  const sidePanelRef = useRef(sidePanel);
  const selfPeerIdRef = useRef(selfPeerId);
  const audioEnabledRef = useRef(audioEnabled);
  const videoEnabledRef = useRef(videoEnabled);
  const videoQualityRef = useRef(videoQuality);
  const intentionalCloseRef = useRef(false);
  const pttHeldRef = useRef(false);
  const iceServersRef = useRef(iceServers);
  const refreshAuthRef = useRef(refreshAuth);
  const onExitRef = useRef(onExit);
  const toastTimerRef = useRef<number | null>(null);

  sidePanelRef.current = sidePanel;
  selfPeerIdRef.current = selfPeerId;
  audioEnabledRef.current = audioEnabled;
  videoEnabledRef.current = videoEnabled;
  videoQualityRef.current = videoQuality;
  onExitRef.current = onExit;
  iceServersRef.current = iceServers;
  refreshAuthRef.current = refreshAuth;

  const handleAudioBlocked = useCallback(() => setAudioBlocked(true), []);
  const handleUnlockAudio = useCallback(() => {
    setAudioBlocked(false);
    setAudioUnlockNonce((n) => n + 1);
  }, []);

  const showToast = useCallback(
    (text: string, opts?: { actionLabel?: string; onAction?: () => void }) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      setToast({ text, ...opts });
      toastTimerRef.current = window.setTimeout(() => setToast(null), 5000);
    },
    []
  );

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  useEffect(() => {
    enumerateMediaDevices().then(setDevices);
    return subscribeDeviceChanges(setDevices);
  }, []);

  // Keep laptop/tablet/phone screen awake while in an active video meeting
  useEffect(() => {
    if (phase !== 'in-call') return;
    return acquireScreenWakeLock();
  }, [phase]);

  // Recover automatically if an active USB / Bluetooth mic or camera disconnects mid-call
  useEffect(() => {
    if (!localStream || phase !== 'in-call') return;
    const audioTrack = localStream.getAudioTracks()[0];
    const videoTrack = localStream.getVideoTracks()[0];

    const onMicEnded = async () => {
      if (intentionalCloseRef.current) return;
      setSelectedAudioId('');
      const res = await acquireUserMedia({ audio: true, video: false });
      const fallback = res.stream?.getAudioTracks()[0];
      if (!fallback) return;
      fallback.enabled = audioEnabledRef.current;
      const current = localStreamRef.current || new MediaStream();
      current.getAudioTracks().forEach((t) => current.removeTrack(t));
      current.addTrack(fallback);
      const next = new MediaStream(current.getTracks());
      localStreamRef.current = next;
      setLocalStream(next);
      await meshRef.current?.replaceAudioTrack(fallback);
      showToast('Microphone disconnected — switched to default mic');
    };

    const onCamEnded = async () => {
      if (intentionalCloseRef.current) return;
      setSelectedVideoId('');
      const res = await acquireUserMedia({
        audio: false,
        video: true,
        quality: videoQualityRef.current,
      });
      const fallback = res.stream?.getVideoTracks()[0];
      if (!fallback) return;
      fallback.enabled = videoEnabledRef.current;
      const current = localStreamRef.current || new MediaStream();
      current.getVideoTracks().forEach((t) => current.removeTrack(t));
      current.addTrack(fallback);
      const next = new MediaStream(current.getTracks());
      localStreamRef.current = next;
      setLocalStream(next);
      if (!displayStreamRef.current) {
        await meshRef.current?.replaceVideoTrack(fallback, false);
      }
      showToast('Camera disconnected — switched to default camera');
    };

    audioTrack?.addEventListener('ended', onMicEnded);
    videoTrack?.addEventListener('ended', onCamEnded);
    return () => {
      audioTrack?.removeEventListener('ended', onMicEnded);
      videoTrack?.removeEventListener('ended', onCamEnded);
    };
  }, [localStream, phase, showToast]);

  // Manage local browser SpeechRecognition when Live Captions are enabled
  useEffect(() => {
    if (!captionsEnabled || phase !== 'in-call') {
      transcriberRef.current?.stop();
      transcriberRef.current = null;
      return;
    }

    const pushCaptionLine = (peerId: string, senderName: string, text: string, isFinal: boolean) => {
      const now = Date.now();
      setCaptions((prev) => {
        const filtered = prev.filter((c) => c.peerId !== peerId && now - c.updatedAt < 5500);
        return [...filtered.slice(-2), { peerId, senderName, text, isFinal, updatedAt: now }];
      });
    };

    const transcriber = new LiveCaptionTranscriber((text, isFinal) => {
      const myName = session?.displayName || 'You';
      const myId = selfPeerIdRef.current || 'self';
      pushCaptionLine(myId, myName, text, isFinal);
      sendWs({ type: 'caption', text, isFinal });
    });
    transcriberRef.current = transcriber;
    transcriber.start(!audioEnabledRef.current);

    const expiryTimer = window.setInterval(() => {
      const cutoff = Date.now() - 5500;
      setCaptions((prev) => (prev.some((c) => c.updatedAt < cutoff) ? prev.filter((c) => c.updatedAt >= cutoff) : prev));
    }, 1500);

    return () => {
      window.clearInterval(expiryTimer);
      transcriber.stop();
      transcriberRef.current = null;
    };
  }, [captionsEnabled, phase, sendWs, session?.displayName]);

  // Sync mute state into LiveCaptionTranscriber so muted speech is never transcribed
  useEffect(() => {
    transcriberRef.current?.setMuted(!audioEnabled);
  }, [audioEnabled]);

  // Poll lightweight WebRTC network telemetry every 4 seconds
  useEffect(() => {
    if (phase !== 'in-call') return;
    let active = true;
    const poll = async () => {
      if (!active || !meshRef.current) return;
      const snap = await meshRef.current.collectStats();
      if (active) setNetworkStats(snap);
    };
    poll();
    const id = window.setInterval(poll, 4000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [phase]);

  // Monitor local speaking indicator (throttled + shared AudioContext)
  useEffect(() => {
    if (!selfPeerId || !localStream) return;
    return createAudioLevelMonitor(
      localStream,
      (_lvl, speaking) => {
        setSpeakingPeers((prev) =>
          prev[selfPeerId] === speaking ? prev : { ...prev, [selfPeerId]: speaking }
        );
      },
      { intervalMs: 120, holdMs: 450 }
    );
  }, [selfPeerId, localStream]);

  // Monitor remote speaking indicators
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const [peerId, stream] of Object.entries(remoteStreams)) {
      if (stream.getAudioTracks().length > 0) {
        cleanups.push(
          createAudioLevelMonitor(
            stream,
            (_lvl, speaking) => {
              setSpeakingPeers((prev) =>
                prev[peerId] === speaking ? prev : { ...prev, [peerId]: speaking }
              );
            },
            { intervalMs: 120, holdMs: 450 }
          )
        );
      }
    }
    return () => cleanups.forEach((fn) => fn());
  }, [remoteStreams]);

  // WebSocket signaling with automatic exponential-backoff reconnect on network blips
  useEffect(() => {
    intentionalCloseRef.current = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (intentionalCloseRef.current) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttempt = 0;
        setReconnecting(false);
        ws.send(
          JSON.stringify({
            type: 'join-room',
            roomId: initialRoom.id,
            audioEnabled: audioEnabledRef.current,
            videoEnabled: videoEnabledRef.current,
          })
        );
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'waiting-room') {
          setSelfPeerId(msg.selfPeerId);
          setRoom(msg.room);
          setPhase('waiting');
          return;
        }

        if (msg.type === 'joined') {
          setSelfPeerId(msg.selfPeerId);
          selfPeerIdRef.current = msg.selfPeerId;
          setIsHost(Boolean(msg.isHost));
          setRoom(msg.room);
          setStartedAt(msg.startedAt || Date.now());
          setParticipants(msg.participants || []);
          setWaiting(msg.waiting || []);
          // After a reconnect the server only replays room-wide chat; keep the
          // direct messages this tab already has.
          setMessages((prev) => {
            const history: ChatMessage[] = msg.chatHistory || [];
            const known = new Set(history.map((m) => m.id));
            const directOnly = prev.filter((m) => m.isDirect && !known.has(m.id));
            return [...history, ...directOnly].sort((a, b) => a.timestamp - b.timestamp);
          });
          setPhase('in-call');

          // A reconnect starts this participant afresh on the server; if an audio
          // recording is still running here, say so again.
          if (audioRecorderRef.current?.isRecording) {
            ws.send(JSON.stringify({ type: 'recording-state', active: true }));
          }

          // Every peer connection is rebuilt below, so drop streams from the old ones.
          setRemoteStreams({});
          setSpeakingPeers({});

          meshRef.current?.closeAll();
          const mesh = new WebRTCMesh({
            selfPeerId: msg.selfPeerId,
            iceServers: iceServersRef.current,
            sendSignal: (targetPeerId, data) => {
              sendWs({ type: 'signal', targetPeerId, data });
            },
            onRemoteStream: (peerId, stream) => {
              setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
            },
          });

          const currentStream = localStreamRef.current;
          const audioTrack = currentStream?.getAudioTracks()[0] || null;
          const videoTrack =
            displayStreamRef.current?.getVideoTracks()[0] ||
            currentStream?.getVideoTracks()[0] ||
            null;
          mesh.setLocalTracks(audioTrack, videoTrack);
          mesh.setQualityPreset(videoQualityRef.current);
          meshRef.current = mesh;

          for (const p of (msg.participants || []) as Participant[]) {
            if (p.peerId !== msg.selfPeerId) {
              mesh.connectToPeer(p.peerId);
            }
          }
          return;
        }

        if (msg.type === 'peer-joined') {
          const joined: Participant = msg.participant;
          setParticipants((prev) =>
            prev.some((p) => p.peerId === joined.peerId) ? prev : [...prev, joined]
          );
          meshRef.current?.connectToPeer(joined.peerId);
          // Someone coming back from a network blip is not announced again.
          if (!msg.rejoined) {
            playNotificationChime('joined');
            showToast(`${joined.name} joined`);
          }
          return;
        }

        if (msg.type === 'peer-left') {
          setParticipants((prev) => prev.filter((p) => p.peerId !== msg.peerId));
          setRemoteStreams((prev) => {
            const copy = { ...prev };
            delete copy[msg.peerId];
            return copy;
          });
          setPinnedPeerId((prev) => (prev === msg.peerId ? null : prev));
          setActiveSpeakerId((prev) => (prev === msg.peerId ? null : prev));
          setSpeakingPeers((prev) => {
            if (!(msg.peerId in prev)) return prev;
            const copy = { ...prev };
            delete copy[msg.peerId];
            return copy;
          });
          meshRef.current?.removePeer(msg.peerId);
          return;
        }

        if (msg.type === 'signal') {
          meshRef.current?.handleSignal(msg.fromPeerId, msg.data);
          return;
        }

        if (msg.type === 'peer-media-updated') {
          setParticipants((prev) =>
            prev.map((p) =>
              p.peerId === msg.peerId
                ? {
                    ...p,
                    audioEnabled: msg.audioEnabled,
                    videoEnabled: msg.videoEnabled,
                    screenSharing: msg.screenSharing,
                  }
                : p
            )
          );
          if (msg.screenSharing) {
            setViewMode('speaker');
            setPinnedPeerId(msg.peerId);
          }
          return;
        }

        if (msg.type === 'peer-recording-updated') {
          setParticipants((prev) =>
            prev.map((p) => (p.peerId === msg.peerId ? { ...p, recording: Boolean(msg.recording) } : p))
          );
          if (msg.peerId !== selfPeerIdRef.current) {
            showToast(
              msg.recording
                ? `${msg.name} started recording this meeting's audio`
                : `${msg.name} stopped recording`
            );
          }
          return;
        }

        if (msg.type === 'peer-hand-updated') {
          setParticipants((prev) =>
            prev.map((p) => (p.peerId === msg.peerId ? { ...p, handRaised: msg.handRaised } : p))
          );
          return;
        }

        if (msg.type === 'reaction') {
          const item: FloatingReaction = {
            id: msg.id,
            peerId: msg.peerId,
            senderName: msg.senderName,
            emoji: msg.emoji,
            leftPercent: 20 + Math.random() * 60,
          };
          setReactions((prev) => [...prev, item]);
          window.setTimeout(() => {
            setReactions((prev) => prev.filter((r) => r.id !== item.id));
          }, 2900);
          return;
        }

        if (msg.type === 'caption') {
          const now = Date.now();
          setCaptions((prev) => {
            const filtered = prev.filter(
              (c) => c.peerId !== msg.peerId && now - c.updatedAt < 5500
            );
            return [
              ...filtered.slice(-2),
              {
                peerId: msg.peerId,
                senderName: msg.senderName,
                text: msg.text,
                isFinal: Boolean(msg.isFinal),
                updatedAt: now,
              },
            ];
          });
          return;
        }

        if (msg.type === 'chat-message') {
          const incoming: ChatMessage = msg.message;
          setMessages((prev) => [...prev, incoming]);
          if (sidePanelRef.current !== 'chat' && incoming.senderPeerId !== selfPeerIdRef.current) {
            setUnreadChat((c) => c + 1);
            const snippet =
              incoming.text.length > 48 ? `${incoming.text.slice(0, 48)}…` : incoming.text;
            showToast(`${incoming.senderName}: ${snippet}`, {
              actionLabel: 'Open Chat',
              onAction: () => {
                setSidePanel('chat');
                setUnreadChat(0);
              },
            });
          }
          return;
        }

        if (msg.type === 'waiting-updated') {
          const nextWaiting: WaitingGuest[] = msg.waiting || [];
          setWaiting((prev) => {
            if (nextWaiting.length > prev.length) {
              const newest = nextWaiting[nextWaiting.length - 1];
              if (newest) {
                playNotificationChime('waiting');
                showToast(`${newest.name} is waiting to join`, {
                  actionLabel: 'Admit',
                  onAction: () => sendWs({ type: 'admit-peer', targetPeerId: newest.peerId }),
                });
              }
            }
            return nextWaiting;
          });
          return;
        }

        if (msg.type === 'room-settings-updated') {
          setRoom(msg.room);
          return;
        }

        if (msg.type === 'force-mute') {
          const stream = localStreamRef.current;
          if (stream) {
            stream.getAudioTracks().forEach((t) => {
              t.enabled = false;
            });
          }
          setAudioEnabled(false);
          showToast('The host muted your microphone');
          return;
        }

        if (msg.type === 'rate-limited' || msg.type === 'notice') {
          showToast(msg.reason || msg.text || 'Please slow down.');
          return;
        }

        if (
          msg.type === 'join-rejected' ||
          msg.type === 'denied' ||
          msg.type === 'removed' ||
          msg.type === 'meeting-ended' ||
          msg.type === 'replaced' ||
          msg.type === 'session-ended'
        ) {
          // These are final: do not auto-reconnect (two tabs of one session
          // would otherwise keep knocking each other out).
          intentionalCloseRef.current = true;
          onExitRef.current(msg.reason || 'Meeting ended.');
          if (msg.type === 'session-ended') {
            refreshAuthRef.current().catch(() => {});
          }
        }
      };

      ws.onclose = (event) => {
        if (intentionalCloseRef.current) return;
        // 4001 = session ended, 4002 = replaced by a newer connection of this session.
        if (event.code === 4001 || event.code === 4002) {
          intentionalCloseRef.current = true;
          onExitRef.current(
            event.code === 4002
              ? 'You joined this meeting from another tab or device.'
              : 'Your session ended. Please sign in or open your link again.'
          );
          if (event.code === 4001) refreshAuthRef.current().catch(() => {});
          return;
        }
        if (reconnectAttempt < 5) {
          reconnectAttempt += 1;
          setReconnecting(true);
          const delayMs = Math.min(8000, 800 * Math.pow(1.8, reconnectAttempt - 1));
          reconnectTimer = window.setTimeout(connect, delayMs);
        } else {
          onExitRef.current('Connection lost. Please rejoin the meeting.');
        }
      };
    };

    connect();

    return () => {
      intentionalCloseRef.current = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
      meshRef.current?.closeAll();
      recorderRef.current?.stop();
      audioRecorderRef.current?.stop(); // saves what was recorded when the call ends
      transcriberRef.current?.stop();
      screenAudioCleanupRef.current?.();
      stopMediaStream(localStreamRef.current);
      stopMediaStream(displayStreamRef.current);
    };
    // iceServers is read through a ref on purpose: this effect owns the call's
    // camera, microphone and connections, and must not restart when an
    // unrelated settings refresh hands over a new array.
  }, [initialRoom.id, sendWs, showToast]);

  const handleToggleAudio = useCallback(async () => {
    let stream = localStreamRef.current;
    const existingTrack = stream?.getAudioTracks()[0];

    if (existingTrack && existingTrack.readyState === 'live') {
      const next = !audioEnabledRef.current;
      existingTrack.enabled = next;
      // An explicit mute/unmute takes over from a push-to-talk hold in progress.
      pttHeldRef.current = false;
      setPushToTalkActive(false);
      setAudioEnabled(next);
      sendWs({ type: 'media-state', audioEnabled: next });
      return;
    }

    if (!audioEnabledRef.current) {
      const res = await acquireUserMedia({
        audio: true,
        video: false,
        audioDeviceId: selectedAudioId || undefined,
      });
      const newTrack = res.stream?.getAudioTracks()[0];
      if (!newTrack) {
        showToast(res.warning || 'Microphone not available.');
        return;
      }
      stream = stream ? new MediaStream([...stream.getTracks(), newTrack]) : new MediaStream([newTrack]);
      localStreamRef.current = stream;
      setLocalStream(stream);
      await meshRef.current?.replaceAudioTrack(newTrack);
      setAudioEnabled(true);
      sendWs({ type: 'media-state', audioEnabled: true });
    }
  }, [selectedAudioId, sendWs, showToast]);

  const handleToggleVideo = useCallback(async () => {
    let stream = localStreamRef.current;
    const existingTrack = stream?.getVideoTracks()[0];

    if (existingTrack && existingTrack.readyState === 'live') {
      const next = !videoEnabledRef.current;
      existingTrack.enabled = next;
      setVideoEnabled(next);
      sendWs({ type: 'media-state', videoEnabled: next });
      return;
    }

    if (!videoEnabledRef.current) {
      const res = await acquireUserMedia({
        audio: false,
        video: true,
        videoDeviceId: selectedVideoId || undefined,
        quality: videoQualityRef.current,
      });
      const newTrack = res.stream?.getVideoTracks()[0];
      if (!newTrack) {
        showToast(res.warning || 'Camera not available.');
        return;
      }
      stream = stream ? new MediaStream([...stream.getTracks(), newTrack]) : new MediaStream([newTrack]);
      localStreamRef.current = stream;
      setLocalStream(stream);
      if (!screenSharing) {
        await meshRef.current?.replaceVideoTrack(newTrack, false);
      }
      setVideoEnabled(true);
      sendWs({ type: 'media-state', videoEnabled: true });
    }
  }, [selectedVideoId, screenSharing, sendWs, showToast]);

  const handleChangeVideoQuality = useCallback(async (preset: VideoQualityPreset) => {
    setVideoQuality(preset);
    const camTrack = localStreamRef.current?.getVideoTracks()[0];
    await applyVideoQualityConstraints(camTrack, preset);
    await meshRef.current?.setQualityPreset(preset);
  }, []);

  const stopScreenShare = useCallback(async () => {
    screenAudioCleanupRef.current?.();
    screenAudioCleanupRef.current = null;
    stopMediaStream(displayStreamRef.current);
    displayStreamRef.current = null;
    setDisplayStream(null);
    setScreenSharing(false);

    const camTrack = localStreamRef.current?.getVideoTracks()[0] || null;
    const micTrack = localStreamRef.current?.getAudioTracks()[0] || null;
    await meshRef.current?.replaceVideoTrack(camTrack, false);
    await meshRef.current?.replaceAudioTrack(micTrack);
    sendWs({ type: 'media-state', screenSharing: false, videoEnabled: Boolean(camTrack?.enabled) });
  }, [sendWs]);

  const handleToggleScreenShare = useCallback(async () => {
    if (screenSharing) {
      await stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showToast('Screen sharing is not supported in this browser.');
      return;
    }
    try {
      const screen = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 },
        },
        audio: true,
      });
      const screenTrack = screen.getVideoTracks()[0];
      if (!screenTrack) return;

      displayStreamRef.current = screen;
      setDisplayStream(screen);
      setScreenSharing(true);
      setViewMode('speaker');
      setPinnedPeerId(selfPeerIdRef.current);

      // Mix shared browser tab audio with presenter's mic if tab audio was included
      const mixed = mixMicAndDisplayAudio(localStreamRef.current, screen);
      if (mixed) {
        screenAudioCleanupRef.current = mixed.cleanup;
        await meshRef.current?.replaceAudioTrack(mixed.track);
      }

      await meshRef.current?.replaceVideoTrack(screenTrack, true);
      sendWs({ type: 'media-state', screenSharing: true });
      screenTrack.onended = () => {
        stopScreenShare();
      };
    } catch {
      // Canceled
    }
  }, [screenSharing, stopScreenShare, sendWs, showToast]);

  const handleChangeAudioDevice = useCallback(async (deviceId: string) => {
    setSelectedAudioId(deviceId);
    const res = await acquireUserMedia({
      audio: true,
      video: false,
      audioDeviceId: deviceId || undefined,
    });
    const newTrack = res.stream?.getAudioTracks()[0];
    if (!newTrack) return;
    newTrack.enabled = audioEnabledRef.current;
    const current = localStreamRef.current || new MediaStream();
    current.getAudioTracks().forEach((t) => {
      t.stop();
      current.removeTrack(t);
    });
    current.addTrack(newTrack);
    const nextStream = new MediaStream(current.getTracks());
    localStreamRef.current = nextStream;
    setLocalStream(nextStream);
    await meshRef.current?.replaceAudioTrack(newTrack);
  }, []);

  const handleChangeVideoDevice = useCallback(
    async (deviceId: string) => {
      setSelectedVideoId(deviceId);
      const res = await acquireUserMedia({
        audio: false,
        video: true,
        videoDeviceId: deviceId || undefined,
        quality: videoQualityRef.current,
      });
      const newTrack = res.stream?.getVideoTracks()[0];
      if (!newTrack) return;
      newTrack.enabled = videoEnabledRef.current;
      const current = localStreamRef.current || new MediaStream();
      current.getVideoTracks().forEach((t) => {
        t.stop();
        current.removeTrack(t);
      });
      current.addTrack(newTrack);
      const nextStream = new MediaStream(current.getTracks());
      localStreamRef.current = nextStream;
      setLocalStream(nextStream);
      if (!screenSharing) {
        await meshRef.current?.replaceVideoTrack(newTrack, false);
      }
    },
    [screenSharing]
  );

  const handleToggleRecord = useCallback(async () => {
    if (isRecording) {
      recorderRef.current?.stop();
      setIsRecording(false);
      showToast('Recording saved to your downloads.');
      return;
    }
    try {
      const rec = new LocalMeetingRecorder();
      recorderRef.current = rec;
      await rec.start(localStreamRef.current, () => setIsRecording(false));
      setIsRecording(true);
      showToast('Recording started.');
    } catch {
      // Canceled
    }
  }, [isRecording, showToast]);

  // Audio-only recording: mixes everyone's audio in this browser and saves a file here.
  const handleToggleAudioRecord = useCallback(async () => {
    if (audioRecorderRef.current) {
      audioRecorderRef.current.stop();
      return;
    }
    try {
      const rec = new CallAudioRecorder();
      await rec.start((saved) => {
        if (audioRecorderRef.current === rec) audioRecorderRef.current = null;
        setIsRecordingAudio(false);
        sendWs({ type: 'recording-state', active: false });
        if (!intentionalCloseRef.current) {
          showToast(
            saved ? 'Audio recording saved to your downloads.' : 'Nothing was recorded.'
          );
        }
      });
      audioRecorderRef.current = rec;
      setIsRecordingAudio(true);
      sendWs({ type: 'recording-state', active: true });
      showToast('Recording audio. Everyone in the meeting can see that you are recording.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not start the audio recording.');
    }
  }, [sendWs, showToast]);

  // Keep the recording's mix in step with who is in the call and which mic is in use.
  useEffect(() => {
    if (!isRecordingAudio) return;
    audioRecorderRef.current?.setSources([localStream, ...Object.values(remoteStreams)]);
  }, [isRecordingAudio, localStream, remoteStreams]);

  const handleToggleSidePanel = useCallback((panel: 'participants' | 'chat') => {
    setSidePanel((prev) => {
      const next = prev === panel ? null : panel;
      if (next === 'chat') setUnreadChat(0);
      return next;
    });
  }, []);

  const handleTogglePin = useCallback((id: string) => {
    setPinnedPeerId((prev) => (prev === id ? null : id));
    setViewMode('speaker');
  }, []);

  const handleHostMute = useCallback(
    (id: string) => sendWs({ type: 'host-mute-peer', targetPeerId: id }),
    [sendWs]
  );

  const handleHostRemove = useCallback(
    (id: string) => sendWs({ type: 'host-remove-peer', targetPeerId: id }),
    [sendWs]
  );

  const handleToggleHand = useCallback(() => {
    setHandRaised((prev) => {
      const next = !prev;
      sendWs({ type: 'raise-hand', raised: next });
      return next;
    });
  }, [sendWs]);

  const handleToggleCaptions = useCallback(() => {
    setCaptionsEnabled((prev) => {
      const next = !prev;
      showToast(next ? 'Live captions turned on' : 'Live captions turned off');
      return next;
    });
  }, [showToast]);

  // Push-to-talk release. Also runs when the window loses focus: the keyup never
  // arrives if the user switches apps with Space held, and the microphone must
  // not stay open behind their back.
  const releasePushToTalk = useCallback(() => {
    if (!pttHeldRef.current) return;
    pttHeldRef.current = false;
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];
    if (audioTrack) audioTrack.enabled = false;
    setAudioEnabled(false);
    setPushToTalkActive(false);
    sendWs({ type: 'media-state', audioEnabled: false });
  }, [sendWs]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden') releasePushToTalk();
    };
    window.addEventListener('blur', releasePushToTalk);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', releasePushToTalk);
      document.removeEventListener('visibilitychange', onHidden);
      releasePushToTalk();
    };
  }, [releasePushToTalk]);

  // Familiar Zoom keyboard shortcuts (M: mute, V: video, H: hand, C: chat, P: participants, L: captions, Hold Space: Push-to-Talk)
  useEffect(() => {
    if (phase !== 'in-call') return;

    const isEditableTarget = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;

      if (e.code === 'Space') {
        if (pttHeldRef.current) {
          // Key auto-repeat while holding: keep it from scrolling or clicking a focused button.
          e.preventDefault();
          return;
        }
        if (!e.repeat && !audioEnabledRef.current) {
          const audioTrack = localStreamRef.current?.getAudioTracks()[0];
          if (audioTrack && audioTrack.readyState === 'live') {
            e.preventDefault();
            pttHeldRef.current = true;
            audioTrack.enabled = true;
            setAudioEnabled(true);
            setPushToTalkActive(true);
            sendWs({ type: 'media-state', audioEnabled: true });
          }
        }
        return;
      }

      if (e.repeat) return;
      const key = e.key.toLowerCase();
      if (key === 'm') handleToggleAudio();
      else if (key === 'v') handleToggleVideo();
      else if (key === 'h') handleToggleHand();
      else if (key === 'c') handleToggleSidePanel('chat');
      else if (key === 'p') handleToggleSidePanel('participants');
      else if (key === 'l' && captionsSupported) handleToggleCaptions();
      else if (e.key === 'Escape') {
        setShowSecurity(false);
        setShowCodeModal(false);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space' && pttHeldRef.current) {
        // Releasing Space on a focused button would otherwise also "click" it.
        e.preventDefault();
        releasePushToTalk();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    phase,
    captionsSupported,
    handleToggleAudio,
    handleToggleVideo,
    handleToggleHand,
    handleToggleSidePanel,
    handleToggleCaptions,
    releasePushToTalk,
    sendWs,
  ]);

  const handleSendReaction = useCallback(
    (emoji: string) => sendWs({ type: 'reaction', emoji }),
    [sendWs]
  );

  const handleToggleSecurity = useCallback(() => setShowSecurity((v) => !v), []);
  const handleOpenInvite = useCallback(() => setShowCodeModal(true), []);
  const handleToggleMirror = useCallback(() => setMirrorVideo((m) => !m), []);

  const handleLeave = useCallback(() => {
    intentionalCloseRef.current = true;
    // Tell the server this is a deliberate exit, not a dropped connection.
    sendWs({ type: 'leave' });
    onExit('You left the meeting.');
  }, [sendWs, onExit]);

  const handleEndForAll = useCallback(() => {
    intentionalCloseRef.current = true;
    sendWs({ type: 'host-end-meeting' });
    onExit('Meeting ended for all participants.');
  }, [sendWs, onExit]);

  const getStreamForPeer = useCallback(
    (peerId: string): MediaStream | null => {
      if (peerId === selfPeerId) {
        return screenSharing && displayStream ? displayStream : localStream;
      }
      return remoteStreams[peerId] || null;
    },
    [selfPeerId, screenSharing, displayStream, localStream, remoteStreams]
  );

  // Remember who spoke last. The spotlight stays on them through pauses and
  // only moves when someone else actually starts talking.
  useEffect(() => {
    setActiveSpeakerId((prev) => {
      const isTalking = (p: Participant) =>
        p.peerId !== selfPeerId && p.audioEnabled && Boolean(speakingPeers[p.peerId]);
      const current = prev ? participants.find((p) => p.peerId === prev) : undefined;
      if (current && isTalking(current)) return prev;
      const next = participants.find(isTalking);
      if (next) return next.peerId;
      return current ? prev : null;
    });
  }, [participants, speakingPeers, selfPeerId]);

  const spotlightPeer = useMemo(() => {
    if (participants.length === 0) return null;
    if (pinnedPeerId) {
      const pinned = participants.find((p) => p.peerId === pinnedPeerId);
      if (pinned) return pinned;
    }
    const sharer = participants.find((p) => p.screenSharing);
    if (sharer) return sharer;
    const speaker = activeSpeakerId
      ? participants.find((p) => p.peerId === activeSpeakerId)
      : undefined;
    if (speaker) return speaker;
    return participants.find((p) => p.peerId !== selfPeerId) || participants[0];
  }, [participants, pinnedPeerId, activeSpeakerId, selfPeerId]);

  const recordingByOthers = useMemo(
    () => participants.filter((p) => p.recording && p.peerId !== selfPeerId),
    [participants, selfPeerId]
  );

  const gridClass = useMemo(() => {
    const n = participants.length;
    if (n <= 1) return 'grid-cols-1 max-w-4xl mx-auto';
    if (n === 2) return 'grid-cols-1 md:grid-cols-2 max-w-6xl mx-auto';
    if (n <= 4) return 'grid-cols-1 sm:grid-cols-2 max-w-6xl mx-auto';
    if (n <= 6) return 'grid-cols-2 lg:grid-cols-3';
    return 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4';
  }, [participants.length]);

  if (phase === 'connecting') {
    return (
      <div className="min-h-screen bg-[#0f1117] flex flex-col items-center justify-center gap-3 text-slate-400">
        <div className="w-8 h-8 rounded-full border-2 border-[#2d8cff] border-t-transparent animate-spin" />
        <p className="text-sm">Joining meeting…</p>
      </div>
    );
  }

  if (phase === 'waiting') {
    return (
      <WaitingRoomView
        room={room}
        localStream={localStream}
        videoEnabled={videoEnabled}
        mirrorVideo={mirrorVideo}
        onLeave={() => {
          intentionalCloseRef.current = true;
          sendWs({ type: 'leave' });
          onExit('You left the waiting room.');
        }}
      />
    );
  }

  return (
    <div className="h-screen w-screen bg-[#0f1117] flex flex-col overflow-hidden relative">
      {/* Minimal Classic Zoom Top Bar */}
      <header className="h-12 px-4 flex items-center justify-between gap-3 z-30 shrink-0">
        <div className="relative flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={handleToggleSecurity}
            title="Meeting Info & Security"
            className="w-7 h-7 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 flex items-center justify-center text-emerald-400 transition cursor-pointer shrink-0"
          >
            <ShieldCheck className="w-4 h-4" />
          </button>

          <span className="text-sm font-medium text-white truncate">{room.title}</span>
          <MeetingTimer startedAt={startedAt} />
          <SignalIndicator stats={networkStats} reconnecting={reconnecting} />

          {room.locked && <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
          {captionsEnabled && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#2d8cff]/20 text-[#7ab8ff] text-[10px] font-semibold">
              <Captions className="w-3 h-3" aria-hidden="true" />
              CC
            </span>
          )}
          {isRecording && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 text-[10px] font-semibold">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              REC
            </span>
          )}
          {isRecordingAudio && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 text-[10px] font-semibold whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              REC AUDIO
            </span>
          )}
          {recordingByOthers.length > 0 && (
            <span
              role="status"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 text-[10px] font-semibold whitespace-nowrap"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              {recordingByOthers.map((p) => p.name).join(', ')}{' '}
              {recordingByOthers.length === 1 ? 'is' : 'are'} recording audio
            </span>
          )}

          {showSecurity && (
            <div className="absolute top-10 left-0 z-50">
              <SecurityPopover
                room={room}
                isHost={isHost}
                authMethod={session?.authMethod || 'account'}
                onClose={() => setShowSecurity(false)}
                onUpdateSettings={(updates) => sendWs({ type: 'host-update-settings', ...updates })}
                onOpenAccessCodes={handleOpenInvite}
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isHost && waiting.length > 0 && (
            <button
              type="button"
              onClick={() => setSidePanel('participants')}
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-300 text-xs font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <UserCheck className="w-3.5 h-3.5" />
              <span>{waiting.length} waiting</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setViewMode((v) => (v === 'gallery' ? 'speaker' : 'gallery'))}
            className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-xs text-slate-200 flex items-center gap-1.5 transition cursor-pointer"
          >
            {viewMode === 'gallery' ? (
              <>
                <SquareUser className="w-3.5 h-3.5" />
                <span>Speaker View</span>
              </>
            ) : (
              <>
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>Gallery View</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Main Video Stage + Side Panel */}
      <div className="flex-1 flex min-h-0 relative">
        <main className="flex-1 min-w-0 px-3 pb-3 flex flex-col relative overflow-hidden">
          {viewMode === 'gallery' && (
            <div className={`flex-1 w-full grid gap-3 auto-rows-fr ${gridClass}`}>
              {participants.map((p) => (
                <div key={p.peerId} className="min-h-[180px]">
                  <VideoTile
                    participant={p}
                    stream={getStreamForPeer(p.peerId)}
                    isSelf={p.peerId === selfPeerId}
                    isSpeaking={Boolean(speakingPeers[p.peerId])}
                    isPinned={pinnedPeerId === p.peerId}
                    mirrorSelf={mirrorVideo}
                    viewerIsHost={isHost}
                    onTogglePin={handleTogglePin}
                    onHostMute={handleHostMute}
                    onHostRemove={handleHostRemove}
                  />
                </div>
              ))}
            </div>
          )}

          {viewMode === 'speaker' && spotlightPeer && (
            <div className="flex-1 flex flex-col lg:flex-row gap-3 min-h-0">
              <div className="flex-1 min-h-0">
                <VideoTile
                  participant={spotlightPeer}
                  stream={getStreamForPeer(spotlightPeer.peerId)}
                  isSelf={spotlightPeer.peerId === selfPeerId}
                  isSpeaking={Boolean(speakingPeers[spotlightPeer.peerId])}
                  isPinned={pinnedPeerId === spotlightPeer.peerId}
                  mirrorSelf={mirrorVideo}
                  viewerIsHost={isHost}
                  onTogglePin={handleTogglePin}
                  onHostMute={handleHostMute}
                  onHostRemove={handleHostRemove}
                />
              </div>

              {participants.length > 1 && (
                <div className="flex lg:flex-col gap-2.5 lg:w-52 overflow-x-auto lg:overflow-y-auto shrink-0">
                  {participants
                    .filter((p) => p.peerId !== spotlightPeer.peerId)
                    .map((p) => (
                      <div key={p.peerId} className="w-40 lg:w-full aspect-video shrink-0">
                        <VideoTile
                          participant={p}
                          stream={getStreamForPeer(p.peerId)}
                          isSelf={p.peerId === selfPeerId}
                          isSpeaking={Boolean(speakingPeers[p.peerId])}
                          isPinned={pinnedPeerId === p.peerId}
                          mirrorSelf={mirrorVideo}
                          viewerIsHost={isHost}
                          compact
                          onTogglePin={handleTogglePin}
                          onHostMute={handleHostMute}
                          onHostRemove={handleHostRemove}
                        />
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {/* Floating Reactions */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden z-20">
            {reactions.map((r) => (
              <div
                key={r.id}
                style={{ left: `${r.leftPercent}%` }}
                className="absolute bottom-6 flex flex-col items-center animate-float-reaction"
              >
                <span className="text-4xl">{r.emoji}</span>
                <span className="mt-1 px-2 py-0.5 rounded-full bg-black/70 text-[10px] text-white whitespace-nowrap">
                  {r.senderName}
                </span>
              </div>
            ))}
          </div>

          {/* Live Closed Captions Overlay */}
          {captionsEnabled && captions.length > 0 && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 z-25 w-full max-w-2xl px-4 flex flex-col items-center gap-1.5"
            >
              {captions.map((line) => (
                <div
                  key={line.peerId}
                  className="px-3.5 py-1.5 rounded-xl bg-black/80 backdrop-blur-md border border-white/10 text-xs sm:text-sm text-white shadow-lg text-center max-w-full"
                >
                  <span className="font-semibold text-[#7ab8ff] mr-1.5">{line.senderName}:</span>
                  <span className={line.isFinal ? 'text-white' : 'text-slate-200'}>
                    {line.text}
                  </span>
                </div>
              ))}
            </div>
          )}

          {pushToTalkActive && (
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 px-3.5 py-1.5 rounded-full bg-emerald-600/95 text-white text-xs font-medium shadow-lg">
              Temporarily unmuted (Space)
            </div>
          )}

          {toast && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-xl bg-[#1c202c] border border-white/10 shadow-xl flex items-center gap-3 text-xs text-white">
              <span>{toast.text}</span>
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  onClick={() => {
                    toast.onAction?.();
                    setToast(null);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[#2d8cff] hover:bg-[#1a78f2] text-white font-medium cursor-pointer"
                >
                  {toast.actionLabel}
                </button>
              )}
            </div>
          )}
        </main>

        {sidePanel && (
          <SidePanel
            activeTab={sidePanel}
            onChangeTab={(tab) => {
              setSidePanel(tab);
              if (tab === 'chat') setUnreadChat(0);
            }}
            onClose={() => setSidePanel(null)}
            room={room}
            selfPeerId={selfPeerId}
            isHost={isHost}
            participants={participants}
            waiting={waiting}
            messages={messages}
            onAdmitPeer={(id) => sendWs({ type: 'admit-peer', targetPeerId: id })}
            onAdmitAll={() => sendWs({ type: 'admit-all' })}
            onDenyPeer={(id) => sendWs({ type: 'deny-peer', targetPeerId: id })}
            onMutePeer={handleHostMute}
            onMuteAll={() => sendWs({ type: 'host-mute-all' })}
            onRemovePeer={handleHostRemove}
            onSendChat={(text, toPeerId) => sendWs({ type: 'chat', text, toPeerId })}
            onOpenAccessCodes={handleOpenInvite}
          />
        )}
      </div>

      <ControlBar
        audioEnabled={audioEnabled}
        videoEnabled={videoEnabled}
        screenSharing={screenSharing}
        canScreenShare={isHost || room.allowScreenShare !== false}
        isRecording={isRecording}
        isRecordingAudio={isRecordingAudio}
        audioRecordingSupported={audioRecordingSupported}
        captionsEnabled={captionsEnabled}
        captionsSupported={captionsSupported}
        handRaised={handRaised}
        isHost={isHost}
        participantCount={participants.length}
        waitingCount={waiting.length}
        unreadChatCount={unreadChat}
        sidePanel={sidePanel}
        devices={devices}
        selectedAudioId={selectedAudioId}
        selectedVideoId={selectedVideoId}
        mirrorVideo={mirrorVideo}
        videoQuality={videoQuality}
        onToggleAudio={handleToggleAudio}
        onToggleVideo={handleToggleVideo}
        onToggleScreenShare={handleToggleScreenShare}
        onToggleRecord={handleToggleRecord}
        onToggleAudioRecord={handleToggleAudioRecord}
        onToggleCaptions={handleToggleCaptions}
        onToggleHand={handleToggleHand}
        onSendReaction={handleSendReaction}
        onToggleSidePanel={handleToggleSidePanel}
        onToggleSecurity={handleToggleSecurity}
        onOpenInvite={handleOpenInvite}
        onChangeAudioDevice={handleChangeAudioDevice}
        onChangeVideoDevice={handleChangeVideoDevice}
        onChangeVideoQuality={handleChangeVideoQuality}
        onToggleMirror={handleToggleMirror}
        onLeave={handleLeave}
        onEndForAll={handleEndForAll}
      />

      {showCodeModal && isHost && (
        <OneTimeCodeModal room={room} onClose={() => setShowCodeModal(false)} />
      )}

      {/* One always-mounted audio element per remote participant */}
      {participants.map((p) => {
        const stream = p.peerId === selfPeerId ? null : remoteStreams[p.peerId];
        return stream ? (
          <RemoteAudio
            key={p.peerId}
            stream={stream}
            sinkId={preJoin.speakerDeviceId}
            unlockNonce={audioUnlockNonce}
            onBlocked={handleAudioBlocked}
          />
        ) : null;
      })}

      {audioBlocked && (
        <div className="absolute inset-x-0 top-14 z-40 flex justify-center px-4">
          <button
            type="button"
            onClick={handleUnlockAudio}
            className="px-4 py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] text-white text-sm font-semibold shadow-xl cursor-pointer"
          >
            Your browser paused meeting audio — click here to hear everyone
          </button>
        </div>
      )}
    </div>
  );
}
