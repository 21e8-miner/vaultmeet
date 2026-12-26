const FORMATS = [
  { mimeType: 'audio/webm;codecs=opus', extension: 'webm' },
  { mimeType: 'audio/webm', extension: 'webm' },
  { mimeType: 'audio/mp4', extension: 'm4a' }, // Safari
  { mimeType: 'audio/ogg;codecs=opus', extension: 'ogg' },
];

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

export function isCallAudioRecordingSupported(): boolean {
  return typeof MediaRecorder !== 'undefined' && getAudioContextCtor() !== null;
}

/**
 * Audio-only recording of a call, saved as a file on this computer when stopped.
 *
 * Mixes this participant's microphone with every remote participant's audio
 * into one track. No screen-share prompt and no upload: the file only ever
 * exists in this browser. People can join and leave while it runs; call
 * setSources() with the current streams whenever they change.
 */
export class CallAudioRecorder {
  private ctx: AudioContext | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private mixBus: DynamicsCompressorNode | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private sources = new Map<string, MediaStreamAudioSourceNode>(); // by track id
  private extension = 'webm';
  private mimeType = '';
  private onStopped: ((saved: boolean) => void) | null = null;

  async start(onStopped?: (saved: boolean) => void): Promise<void> {
    const AudioCtx = getAudioContextCtor();
    if (typeof MediaRecorder === 'undefined' || !AudioCtx) {
      throw new Error('Audio recording is not supported in this browser.');
    }
    if (this.recorder) return;

    this.onStopped = onStopped ?? null;
    this.ctx = new AudioCtx();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
    this.destination = this.ctx.createMediaStreamDestination();
    // Voices are summed into one track; a gentle limiter keeps several people
    // talking at once from clipping.
    this.mixBus = this.ctx.createDynamicsCompressor();
    this.mixBus.threshold.value = -8;
    this.mixBus.knee.value = 8;
    this.mixBus.ratio.value = 12;
    this.mixBus.attack.value = 0.003;
    this.mixBus.release.value = 0.25;
    this.mixBus.connect(this.destination);

    const format = FORMATS.find((f) => MediaRecorder.isTypeSupported(f.mimeType));
    this.mimeType = format?.mimeType ?? '';
    this.extension = format?.extension ?? 'webm';

    this.chunks = [];
    this.recorder = new MediaRecorder(
      this.destination.stream,
      this.mimeType ? { mimeType: this.mimeType, audioBitsPerSecond: 96_000 } : undefined
    );
    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.recorder.onstop = () => {
      const saved = this.download();
      this.cleanup();
      this.onStopped?.(saved);
    };
    this.recorder.onerror = () => {
      // Keep whatever was captured so far: stopping fires onstop, which saves it.
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    };
    this.recorder.start(1000);
  }

  /** Records exactly the live audio tracks of these streams; anything else is dropped from the mix. */
  setSources(streams: Array<MediaStream | null | undefined>) {
    if (!this.ctx || !this.mixBus) return;

    const wanted = new Map<string, MediaStreamTrack>();
    for (const stream of streams) {
      for (const track of stream?.getAudioTracks() ?? []) {
        if (track.readyState === 'live') wanted.set(track.id, track);
      }
    }

    for (const [trackId, node] of this.sources) {
      if (!wanted.has(trackId)) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
        this.sources.delete(trackId);
      }
    }

    for (const [trackId, track] of wanted) {
      if (this.sources.has(trackId)) continue;
      try {
        const node = this.ctx.createMediaStreamSource(new MediaStream([track]));
        node.connect(this.mixBus);
        this.sources.set(trackId, node);
      } catch {
        // A track that cannot be tapped is left out; the rest keeps recording.
      }
    }
  }

  get isRecording(): boolean {
    return Boolean(this.recorder && this.recorder.state !== 'inactive');
  }

  /** Stops and saves the file. Safe to call more than once. */
  stop() {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop(); // onstop saves and cleans up
    } else if (this.recorder || this.ctx) {
      this.cleanup();
      this.onStopped?.(false);
    }
  }

  private download(): boolean {
    if (this.chunks.length === 0) return false;
    const blob = new Blob(this.chunks, { type: this.mimeType || 'audio/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `VaultMeet-Audio-${stamp}.${this.extension}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return true;
  }

  private cleanup() {
    for (const node of this.sources.values()) {
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.sources.clear();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.mixBus = null;
    this.destination = null;
    this.recorder = null;
    this.chunks = [];
  }
}
