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
 * Acquires camera + studio voice microphone gracefully.
 * If video fails, falls back to audio-only. If both fail, joins in listen/view-only mode.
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
    ? {
        deviceId: opts.audioDeviceId ? { exact: opts.audioDeviceId } : undefined,
        sampleRate: { ideal: 48000 },
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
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
    // Some webcams ignore specific constraints cleanly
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

// Single shared AudioContext across the app to avoid exhausting browser audio hardware contexts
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
 * Throttled audio level & speaking detector (uses shared AudioContext + speaking hold hysteresis
 * so React state never churns at 60fps).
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
