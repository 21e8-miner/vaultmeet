import type { MediaDevicesSnapshot, VideoQualityPreset } from '../types';

export const VIDEO_QUALITY_PROFILES: Record<
  VideoQualityPreset,
  { width: number; height: number; frameRate: number; maxBitrate: number; label: string }
> = {
  auto: { width: 1280, height: 720, frameRate: 30, maxBitrate: 2_200_000, label: 'Auto (720p HD)' },
  high: { width: 1920, height: 1080, frameRate: 30, maxBitrate: 3_200_000, label: 'Full HD (1080p)' },
  saver: { width: 640, height: 360, frameRate: 24, maxBitrate: 550_000, label: 'Data Saver (360p)' },
};

export async function enumerateMediaDevices(): Promise<MediaDevicesSnapshot> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return { cameras: [], microphones: [], speakers: [] };
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      cameras: devices.filter((d) => d.kind === 'videoinput'),
      microphones: devices.filter((d) => d.kind === 'audioinput'),
      speakers: devices.filter((d) => d.kind === 'audiooutput'),
    };
  } catch {
    return { cameras: [], microphones: [], speakers: [] };
  }
}

/**
 * Listens for USB / Bluetooth headset & camera hot-plugging and pushes updated device snapshots.
 */
export function subscribeDeviceChanges(
  onChange: (snapshot: MediaDevicesSnapshot) => void
): () => void {
  if (!navigator.mediaDevices?.addEventListener) return () => {};
  const handler = () => {
    enumerateMediaDevices().then(onChange);
  };
  navigator.mediaDevices.addEventListener('devicechange', handler);
  return () => {
    navigator.mediaDevices.removeEventListener('devicechange', handler);
  };
}

/**
 * Keeps laptop, tablet, and phone screens awake during an active video call,
 * automatically re-acquiring the lock whenever the tab returns to foreground.
 */
export function acquireScreenWakeLock(): () => void {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
    return () => {};
  }
  let sentinel: WakeLockSentinel | null = null;
  let disposed = false;

  const requestLock = async () => {
    if (disposed || document.visibilityState !== 'visible') return;
    try {
      sentinel = await navigator.wakeLock.request('screen');
    } catch {
      // Battery saver or browser policy declined wake lock
    }
  };

  const onVisibility = () => {
    if (!disposed && document.visibilityState === 'visible') {
      requestLock();
    }
  };

  requestLock();
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    disposed = true;
    document.removeEventListener('visibilitychange', onVisibility);
    sentinel?.release().catch(() => {});
    sentinel = null;
  };
}

export interface AcquireMediaResult {
  stream: MediaStream | null;
  hasAudio: boolean;
  hasVideo: boolean;
  warning: string | null;
}

function tagTrackHints(stream: MediaStream) {
  for (const track of stream.getAudioTracks()) {
    if ('contentHint' in track) {
      try {
        track.contentHint = 'speech';
      } catch {
        // ignore
      }
    }
  }
  for (const track of stream.getVideoTracks()) {
    if ('contentHint' in track) {
      try {
        track.contentHint = 'motion';
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Acquires camera + studio voice microphone (with modern browser voiceIsolation).
 * Falls back cleanly to audio-only or listen/view-only if hardware is missing or blocked.
 */
export async function acquireUserMedia(opts: {
  audio: boolean;
  video: boolean;
  audioDeviceId?: string;
  videoDeviceId?: string;
  quality?: VideoQualityPreset;
}): Promise<AcquireMediaResult> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return {
      stream: null,
      hasAudio: false,
      hasVideo: false,
      warning:
        'Camera and microphone require HTTPS (or localhost). You can still join to watch and chat.',
    };
  }

  if (!opts.audio && !opts.video) {
    return { stream: new MediaStream(), hasAudio: false, hasVideo: false, warning: null };
  }

  const profile = VIDEO_QUALITY_PROFILES[opts.quality || 'auto'];

  const audioConstraint: boolean | MediaTrackConstraints = opts.audio
    ? ({
        deviceId: opts.audioDeviceId ? { exact: opts.audioDeviceId } : undefined,
        sampleRate: { ideal: 48000 },
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        voiceIsolation: true,
      } as MediaTrackConstraints)
    : false;

  const videoConstraint: boolean | MediaTrackConstraints = opts.video
    ? {
        deviceId: opts.videoDeviceId ? { exact: opts.videoDeviceId } : undefined,
        width: { ideal: profile.width, max: 1920 },
        height: { ideal: profile.height, max: 1080 },
        frameRate: { ideal: profile.frameRate, max: 30 },
      }
    : false;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraint,
      video: videoConstraint,
    });
    tagTrackHints(stream);
    return {
      stream,
      hasAudio: stream.getAudioTracks().length > 0,
      hasVideo: stream.getVideoTracks().length > 0,
      warning: null,
    };
  } catch (err) {
    if (opts.audio && opts.video) {
      try {
        const audioOnly = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: false,
        });
        tagTrackHints(audioOnly);
        return {
          stream: audioOnly,
          hasAudio: true,
          hasVideo: false,
          warning: 'Camera unavailable — joined with microphone only.',
        };
      } catch {
        // Fall through to no-media mode
      }
    }

    const msg =
      err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Camera/microphone permission was denied. You can still join to watch and chat.'
        : 'No camera or microphone detected. You can still join to watch, share screen, and chat.';

    return {
      stream: new MediaStream(),
      hasAudio: false,
      hasVideo: false,
      warning: msg,
    };
  }
}

export async function applyVideoQualityConstraints(
  track: MediaStreamTrack | null | undefined,
  preset: VideoQualityPreset
) {
  if (!track || track.readyState !== 'live' || !track.applyConstraints) return;
  const profile = VIDEO_QUALITY_PROFILES[preset];
  try {
    await track.applyConstraints({
      width: { ideal: profile.width, max: 1920 },
      height: { ideal: profile.height, max: 1080 },
      frameRate: { ideal: profile.frameRate, max: 30 },
    });
  } catch {
    // ignore unsupported webcam constraint
  }
}

export function stopMediaStream(stream: MediaStream | null | undefined) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

// Single shared AudioContext across the app
let sharedAudioCtx: AudioContext | null = null;
function getSharedAudioContext(): AudioContext | null {
  try {
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

/**
 * Mixes microphone audio with shared browser tab audio so presentations with video/sound
 * work seamlessly without muting the presenter's voice.
 */
export function mixMicAndDisplayAudio(
  micStream: MediaStream | null,
  displayStream: MediaStream
): { track: MediaStreamTrack; cleanup: () => void } | null {
  const displayAudio = displayStream.getAudioTracks()[0];
  if (!displayAudio) return null;

  const micAudio = micStream?.getAudioTracks()[0];
  if (!micAudio) {
    return { track: displayAudio, cleanup: () => {} };
  }

  const ctx = getSharedAudioContext();
  if (!ctx) return { track: displayAudio, cleanup: () => {} };

  try {
    const dest = ctx.createMediaStreamDestination();
    const micSrc = ctx.createMediaStreamSource(new MediaStream([micAudio]));
    const tabSrc = ctx.createMediaStreamSource(new MediaStream([displayAudio]));
    const tabGain = ctx.createGain();
    tabGain.gain.value = 0.85;
    micSrc.connect(dest);
    tabSrc.connect(tabGain);
    tabGain.connect(dest);
    const mixedTrack = dest.stream.getAudioTracks()[0];
    return {
      track: mixedTrack,
      cleanup: () => {
        try {
          micSrc.disconnect();
          tabSrc.disconnect();
          tabGain.disconnect();
          mixedTrack.stop();
        } catch {
          // ignore
        }
      },
    };
  } catch {
    return { track: displayAudio, cleanup: () => {} };
  }
}

/**
 * Plays a short, pleasant two-note test chime routed to a specific speaker output device
 * (via setSinkId where supported) so clients can verify their headphones/speakers before joining.
 */
export async function playSpeakerTestTone(speakerDeviceId?: string): Promise<void> {
  const sampleRate = 24000;
  const durationSec = 0.55;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const freq = t < 0.24 ? 523.25 : 659.25;
    const localT = t < 0.24 ? t : t - 0.24;
    const env = Math.min(1, localT / 0.015) * Math.exp(-localT * 9);
    const sample = Math.sin(2 * Math.PI * freq * t) * env * 0.28;
    view.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, Math.round(sample * 32767))), true);
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  try {
    const audio = new Audio(url);
    if (speakerDeviceId && 'setSinkId' in audio) {
      const sinkAudio = audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
      await sinkAudio.setSinkId?.(speakerDeviceId).catch(() => {});
    }
    await audio.play();
    audio.onended = () => URL.revokeObjectURL(url);
  } catch {
    URL.revokeObjectURL(url);
  }
}

/**
 * Gentle synthesized Zoom-style chime (zero external audio files).
 */
export function playNotificationChime(kind: 'waiting' | 'joined') {
  const ctx = getSharedAudioContext();
  if (!ctx || ctx.state !== 'running') return;

  try {
    const now = ctx.currentTime;
    const notes = kind === 'waiting' ? [587.33, 880] : [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.0001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.06, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.26);
    });
  } catch {
    // ignore autoplay restriction
  }
}

/**
 * Throttled audio level & speaking detector (shared AudioContext + speaking hold hysteresis).
 */
export function createAudioLevelMonitor(
  stream: MediaStream | null,
  onLevel: (level: number, isSpeaking: boolean) => void,
  opts: { intervalMs?: number; holdMs?: number } = {}
): () => void {
  if (!stream || stream.getAudioTracks().length === 0) {
    onLevel(0, false);
    return () => {};
  }

  const intervalMs = opts.intervalMs ?? 110;
  const holdMs = opts.holdMs ?? 450;
  const ctx = getSharedAudioContext();
  if (!ctx) {
    onLevel(0, false);
    return () => {};
  }

  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let timerId = 0;
  let lastSpokeAt = 0;

  try {
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);

    const data = new Uint8Array(analyser.frequencyBinCount);
    timerId = window.setInterval(() => {
      const track = stream.getAudioTracks()[0];
      if (!track || !track.enabled || track.readyState !== 'live' || !analyser) {
        onLevel(0, false);
        return;
      }
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(100, Math.round(rms * 380));
      const now = Date.now();
      if (level > 13) {
        lastSpokeAt = now;
      }
      const isSpeaking = now - lastSpokeAt < holdMs;
      onLevel(level, isSpeaking);
    }, intervalMs);
  } catch {
    onLevel(0, false);
  }

  return () => {
    if (timerId) window.clearInterval(timerId);
    try {
      source?.disconnect();
      analyser?.disconnect();
    } catch {
      // ignore
    }
  };
}
