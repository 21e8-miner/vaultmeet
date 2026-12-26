import type { NetworkQualitySnapshot, VideoQualityPreset } from '../types';
import { VIDEO_QUALITY_PROFILES } from './media';

export interface SignalPayload {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

interface PeerEntry {
  pc: RTCPeerConnection;
  // Null on the answering side until the first offer arrives (see ensurePeer).
  audioTransceiver: RTCRtpTransceiver | null;
  videoTransceiver: RTCRtpTransceiver | null;
  offerFallbackTimer: number | null;
  remoteStream: MediaStream;
  pendingCandidates: RTCIceCandidateInit[];
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  polite: boolean;
}

function pickPreferredVideoCodecs(): RTCRtpCodec[] | null {
  try {
    const caps = RTCRtpReceiver.getCapabilities?.('video');
    if (!caps?.codecs?.length) return null;
    const priority = ['video/vp9', 'video/h264', 'video/av1', 'video/vp8'];
    return [...caps.codecs].sort((a, b) => {
      const ia = priority.indexOf(a.mimeType.toLowerCase());
      const ib = priority.indexOf(b.mimeType.toLowerCase());
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  } catch {
    return null;
  }
}

// How long the answering side waits for the first offer before offering itself.
const OFFER_FALLBACK_MS = 4000;

/**
 * High-performance Perfect-Negotiation WebRTC mesh:
 * - One audio and one video m-line per peer pair, negotiated in a single offer/answer
 * - Pre-gathered ICE pool + max-bundle + early ICE candidate buffering
 * - Preferred VP9/H264/AV1 video codecs
 * - Adaptive HD bitrates with automatic congestion step-down & recovery
 * - 96 kbps studio voice audio bitrate & 3.5 Mbps detail screen sharing
 * - Live WebRTC getStats() telemetry
 */
export class WebRTCMesh {
  private selfPeerId: string;
  private iceServers: RTCIceServer[];
  private sendSignal: (targetPeerId: string, data: SignalPayload) => void;
  private onRemoteStream: (peerId: string, stream: MediaStream) => void;
  private onConnectionState?: (peerId: string, state: RTCPeerConnectionState) => void;

  private peers = new Map<string, PeerEntry>();
  private currentAudioTrack: MediaStreamTrack | null = null;
  private currentVideoTrack: MediaStreamTrack | null = null;
  private qualityPreset: VideoQualityPreset = 'auto';
  private isScreenSharing = false;
  private preferredCodecs: RTCRtpCodec[] | null;
  // Audio and video are sent under one stream id so the receiving browser
  // keeps them in the same sync group (lip sync), whichever tracks are swapped in.
  private syncStream = new MediaStream();

  // Automatic congestion adaptation state (when qualityPreset === 'auto')
  private congestionScale = 1.0;
  private poorTicks = 0;
  private goodTicks = 0;

  constructor(opts: {
    selfPeerId: string;
    iceServers: RTCIceServer[];
    sendSignal: (targetPeerId: string, data: SignalPayload) => void;
    onRemoteStream: (peerId: string, stream: MediaStream) => void;
    onConnectionState?: (peerId: string, state: RTCPeerConnectionState) => void;
  }) {
    this.selfPeerId = opts.selfPeerId;
    this.iceServers = opts.iceServers;
    this.sendSignal = opts.sendSignal;
    this.onRemoteStream = opts.onRemoteStream;
    this.onConnectionState = opts.onConnectionState;
    this.preferredCodecs = pickPreferredVideoCodecs();
  }

  setLocalTracks(audioTrack: MediaStreamTrack | null, videoTrack: MediaStreamTrack | null) {
    this.currentAudioTrack = audioTrack;
    this.currentVideoTrack = videoTrack;
  }

  async setQualityPreset(preset: VideoQualityPreset) {
    this.qualityPreset = preset;
    this.congestionScale = 1.0;
    this.poorTicks = 0;
    this.goodTicks = 0;
    await this.tuneAllSenders();
  }

  async setScreenSharingMode(active: boolean) {
    this.isScreenSharing = active;
    await this.tuneAllSenders();
  }

  private getTargetVideoBitrate(): number {
    const scale = this.qualityPreset === 'auto' ? this.congestionScale : 1.0;
    if (this.isScreenSharing) {
      const base = this.qualityPreset === 'saver' ? 1_400_000 : 3_500_000;
      return Math.max(800_000, Math.round(base * scale));
    }
    const base = VIDEO_QUALITY_PROFILES[this.qualityPreset].maxBitrate;
    const count = Math.max(1, this.peers.size);
    const roomFactor = count === 1 ? 1.0 : count <= 3 ? 0.68 : 0.42;
    return Math.max(350_000, Math.round(base * roomFactor * scale));
  }

  private async tunePeerSenders(entry: PeerEntry) {
    try {
      const aSender = entry.audioTransceiver?.sender;
      if (aSender?.track) {
        const params = aSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = 96_000;
        await aSender.setParameters(params);
      }
    } catch {
      // ignore before negotiation settles
    }

    try {
      const vSender = entry.videoTransceiver?.sender;
      if (vSender?.track) {
        const params = vSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = this.getTargetVideoBitrate();
        const baseFps = this.isScreenSharing
          ? 30
          : VIDEO_QUALITY_PROFILES[this.qualityPreset].frameRate;
        params.encodings[0].maxFramerate =
          this.congestionScale < 0.5 && !this.isScreenSharing ? Math.min(20, baseFps) : baseFps;
        params.degradationPreference = this.isScreenSharing
          ? 'maintain-resolution'
          : 'maintain-framerate';
        await vSender.setParameters(params);
      }
    } catch {
      // safe fallback
    }
  }

  private async tuneAllSenders() {
    await Promise.all(Array.from(this.peers.values()).map((e) => this.tunePeerSenders(e)));
  }

  private applyVideoCodecPreferences(transceiver: RTCRtpTransceiver) {
    if (this.preferredCodecs && typeof transceiver.setCodecPreferences === 'function') {
      try {
        transceiver.setCodecPreferences(this.preferredCodecs);
      } catch {
        // ignore
      }
    }
  }

  /** Adds this side's own audio + video transceivers, which makes it the one that offers. */
  private createLocalTransceivers(entry: PeerEntry) {
    if (entry.offerFallbackTimer !== null) {
      window.clearTimeout(entry.offerFallbackTimer);
      entry.offerFallbackTimer = null;
    }
    const { pc } = entry;
    const streams = [this.syncStream];
    if (!entry.audioTransceiver) {
      entry.audioTransceiver = this.currentAudioTrack
        ? pc.addTransceiver(this.currentAudioTrack, { direction: 'sendrecv', streams })
        : pc.addTransceiver('audio', { direction: 'recvonly', streams });
    }
    if (!entry.videoTransceiver) {
      entry.videoTransceiver = this.currentVideoTrack
        ? pc.addTransceiver(this.currentVideoTrack, { direction: 'sendrecv', streams })
        : pc.addTransceiver('video', { direction: 'recvonly', streams });
      this.applyVideoCodecPreferences(entry.videoTransceiver);
    }
  }

  /**
   * Answering side: send on the transceivers the remote offer just created,
   * instead of adding a second pair. (Transceivers made with addTransceiver()
   * are never matched to an incoming offer's m-lines, so adding our own up
   * front would double the m-lines and need a second negotiation round.)
   */
  private async adoptOfferedTransceivers(entry: PeerEntry) {
    if (entry.audioTransceiver && entry.videoTransceiver) return;
    if (entry.offerFallbackTimer !== null) {
      window.clearTimeout(entry.offerFallbackTimer);
      entry.offerFallbackTimer = null;
    }

    const attach = async (transceiver: RTCRtpTransceiver, track: MediaStreamTrack | null) => {
      transceiver.direction = track ? 'sendrecv' : 'recvonly';
      try {
        transceiver.sender.setStreams?.(this.syncStream);
      } catch {
        // older browsers: audio and video still flow, just without a shared stream id
      }
      await transceiver.sender.replaceTrack(track);
    };

    const pending: Promise<void>[] = [];
    for (const transceiver of entry.pc.getTransceivers()) {
      if (transceiver.currentDirection === 'stopped') continue;
      const kind = transceiver.receiver.track.kind;
      if (kind === 'audio' && !entry.audioTransceiver) {
        entry.audioTransceiver = transceiver;
        pending.push(attach(transceiver, this.currentAudioTrack));
      } else if (kind === 'video' && !entry.videoTransceiver) {
        entry.videoTransceiver = transceiver;
        this.applyVideoCodecPreferences(transceiver);
        pending.push(attach(transceiver, this.currentVideoTrack));
      }
    }
    await Promise.all(pending);

    // The offer did not carry one of the two kinds: add it ourselves (renegotiates).
    if (!entry.audioTransceiver || !entry.videoTransceiver) {
      this.createLocalTransceivers(entry);
    }
  }

  private ensurePeer(remotePeerId: string): PeerEntry {
    const existing = this.peers.get(remotePeerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 6,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    const remoteStream = new MediaStream();
    const polite = this.selfPeerId < remotePeerId;

    const entry: PeerEntry = {
      pc,
      audioTransceiver: null,
      videoTransceiver: null,
      offerFallbackTimer: null,
      remoteStream,
      pendingCandidates: [],
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      polite,
    };
    this.peers.set(remotePeerId, entry);

    // Exactly one side makes the first offer (the "impolite" one, decided by
    // peer id on both ends), so the pair connects in one round with no glare.
    // The other side answers on the offered transceivers. If no offer shows up
    // (a lost message, an older client), it stops waiting and offers itself.
    if (!polite) {
      this.createLocalTransceivers(entry);
    } else {
      entry.offerFallbackTimer = window.setTimeout(() => {
        entry.offerFallbackTimer = null;
        if (this.peers.get(remotePeerId) === entry && pc.signalingState !== 'closed') {
          this.createLocalTransceivers(entry);
        }
      }, OFFER_FALLBACK_MS);
    }

    pc.ontrack = (event) => {
      const track = event.track;
      for (const old of remoteStream.getTracks()) {
        if (old.kind === track.kind && old.id !== track.id) {
          remoteStream.removeTrack(old);
        }
      }
      if (!remoteStream.getTrackById(track.id)) {
        remoteStream.addTrack(track);
      }
      this.onRemoteStream(remotePeerId, new MediaStream(remoteStream.getTracks()));
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.sendSignal(remotePeerId, { candidate: candidate.toJSON() });
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.sendSignal(remotePeerId, { description: pc.localDescription.toJSON() });
        }
      } catch (err) {
        console.warn('[WebRTC] negotiationneeded error:', err);
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        pc.restartIce();
      }
    };

    pc.onconnectionstatechange = () => {
      this.onConnectionState?.(remotePeerId, pc.connectionState);
      if (pc.connectionState === 'connected') {
        this.tuneAllSenders();
      }
    };

    return entry;
  }

  connectToPeer(remotePeerId: string) {
    if (remotePeerId === this.selfPeerId) return;
    this.ensurePeer(remotePeerId);
  }

  private async flushPendingCandidates(entry: PeerEntry) {
    if (!entry.pc.remoteDescription || entry.pendingCandidates.length === 0) return;
    const queued = entry.pendingCandidates.splice(0, entry.pendingCandidates.length);
    for (const candidate of queued) {
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        // ignore stale candidate
      }
    }
  }

  async handleSignal(fromPeerId: string, data: SignalPayload) {
    if (fromPeerId === this.selfPeerId) return;
    const entry = this.ensurePeer(fromPeerId);
    const { pc } = entry;

    try {
      if (data.description) {
        const description = data.description;
        const readyForOffer =
          !entry.makingOffer &&
          (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
        const offerCollision = description.type === 'offer' && !readyForOffer;

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) return;

        entry.isSettingRemoteAnswerPending = description.type === 'answer';
        await pc.setRemoteDescription(description);
        entry.isSettingRemoteAnswerPending = false;

        // Flush any ICE candidates that arrived before remoteDescription was ready
        await this.flushPendingCandidates(entry);

        if (description.type === 'offer') {
          await this.adoptOfferedTransceivers(entry);
          await pc.setLocalDescription();
          if (pc.localDescription) {
            this.sendSignal(fromPeerId, { description: pc.localDescription.toJSON() });
          }
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          entry.pendingCandidates.push(data.candidate);
          return;
        }
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (err) {
          if (!entry.ignoreOffer) {
            console.warn('[WebRTC] addIceCandidate error:', err);
          }
        }
      }
    } catch (err) {
      console.warn('[WebRTC] handleSignal error:', err);
    }
  }

  async replaceAudioTrack(track: MediaStreamTrack | null) {
    this.currentAudioTrack = track;
    for (const entry of this.peers.values()) {
      const transceiver = entry.audioTransceiver;
      if (!transceiver) continue; // not negotiated yet; picked up from currentAudioTrack when it is
      try {
        await transceiver.sender.replaceTrack(track);
        const nextDir: RTCRtpTransceiverDirection = track ? 'sendrecv' : 'recvonly';
        if (transceiver.direction !== nextDir) {
          transceiver.direction = nextDir;
        }
        await this.tunePeerSenders(entry);
      } catch (err) {
        console.warn('[WebRTC] replaceAudioTrack error:', err);
      }
    }
  }

  async replaceVideoTrack(track: MediaStreamTrack | null, screenSharing = false) {
    this.currentVideoTrack = track;
    this.isScreenSharing = screenSharing;
    if (track && 'contentHint' in track) {
      try {
        track.contentHint = screenSharing ? 'detail' : 'motion';
      } catch {
        // ignore
      }
    }
    for (const entry of this.peers.values()) {
      const transceiver = entry.videoTransceiver;
      if (!transceiver) continue; // not negotiated yet; picked up from currentVideoTrack when it is
      try {
        await transceiver.sender.replaceTrack(track);
        const nextDir: RTCRtpTransceiverDirection = track ? 'sendrecv' : 'recvonly';
        if (transceiver.direction !== nextDir) {
          transceiver.direction = nextDir;
        }
        await this.tunePeerSenders(entry);
      } catch (err) {
        console.warn('[WebRTC] replaceVideoTrack error:', err);
      }
    }
  }

  async collectStats(): Promise<NetworkQualitySnapshot> {
    if (this.peers.size === 0) {
      const vTrack = this.currentVideoTrack;
      const settings = vTrack?.getSettings?.();
      return {
        status: 'idle',
        rttMs: null,
        packetLossPct: 0,
        resolution:
          settings?.width && settings?.height ? `${settings.width}×${settings.height}` : null,
        fps: settings?.frameRate ? Math.round(settings.frameRate) : null,
      };
    }

    let rttSum = 0;
    let rttCount = 0;
    let packetsLost = 0;
    let packetsTotal = 0;
    let bestWidth = 0;
    let bestHeight = 0;
    let bestFps = 0;

    for (const entry of this.peers.values()) {
      try {
        const stats = await entry.pc.getStats();
        stats.forEach((report) => {
          if (
            report.type === 'candidate-pair' &&
            report.state === 'succeeded' &&
            typeof report.currentRoundTripTime === 'number'
          ) {
            rttSum += report.currentRoundTripTime * 1000;
            rttCount += 1;
          }
          if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.kind === 'audio')) {
            const lost = Number(report.packetsLost || 0);
            const recv = Number(report.packetsReceived || 0);
            packetsLost += Math.max(0, lost);
            packetsTotal += Math.max(0, lost) + Math.max(0, recv);
          }
          if (
            (report.type === 'outbound-rtp' || report.type === 'inbound-rtp') &&
            report.kind === 'video' &&
            report.frameWidth &&
            report.frameHeight
          ) {
            if (report.frameWidth * report.frameHeight >= bestWidth * bestHeight) {
              bestWidth = report.frameWidth;
              bestHeight = report.frameHeight;
              bestFps = Math.round(report.framesPerSecond || bestFps);
            }
          }
        });
      } catch {
        // ignore closed pc
      }
    }

    const rttMs = rttCount > 0 ? Math.round(rttSum / rttCount) : null;
    const packetLossPct =
      packetsTotal > 0 ? Math.round((packetsLost / packetsTotal) * 1000) / 10 : 0;

    let status: NetworkQualitySnapshot['status'] = 'good';
    if ((rttMs !== null && rttMs > 280) || packetLossPct > 4) status = 'poor';
    else if ((rttMs !== null && rttMs > 135) || packetLossPct > 1.5) status = 'fair';

    // Automatic congestion adaptation when in Auto mode
    if (this.qualityPreset === 'auto') {
      if (status === 'poor') {
        this.poorTicks += 1;
        this.goodTicks = 0;
        if (this.poorTicks >= 2 && this.congestionScale > 0.35) {
          this.congestionScale = this.congestionScale > 0.65 ? 0.65 : 0.35;
          this.poorTicks = 0;
          this.tuneAllSenders();
        }
      } else if (status === 'good') {
        this.goodTicks += 1;
        this.poorTicks = 0;
        if (this.goodTicks >= 3 && this.congestionScale < 1.0) {
          this.congestionScale = this.congestionScale < 0.65 ? 0.65 : 1.0;
          this.goodTicks = 0;
          this.tuneAllSenders();
        }
      }
    }

    return {
      status,
      rttMs,
      packetLossPct,
      resolution: bestWidth && bestHeight ? `${bestWidth}×${bestHeight}` : null,
      fps: bestFps || null,
    };
  }

  removePeer(remotePeerId: string) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    if (entry.offerFallbackTimer !== null) {
      window.clearTimeout(entry.offerFallbackTimer);
      entry.offerFallbackTimer = null;
    }
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    this.peers.delete(remotePeerId);
    this.tuneAllSenders();
  }

  closeAll() {
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
  }
}

/**
 * Local browser-based WebM meeting recorder (high-bitrate VP9/Opus).
 */
export class LocalMeetingRecorder {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private captureStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;

  async start(localAudioStream: MediaStream | null, onEnded?: () => void): Promise<void> {
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Browser recording is not supported in this browser.');
    }

    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30 } },
      audio: true,
    });
    this.captureStream = displayStream;

    const tracks: MediaStreamTrack[] = [...displayStream.getVideoTracks()];
    const hasDisplayAudio = displayStream.getAudioTracks().length > 0;
    const hasLocalAudio = Boolean(localAudioStream && localAudioStream.getAudioTracks().length > 0);

    if (hasDisplayAudio && hasLocalAudio && localAudioStream) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtx();
      const dest = this.audioCtx.createMediaStreamDestination();
      this.audioCtx.createMediaStreamSource(displayStream).connect(dest);
      this.audioCtx.createMediaStreamSource(localAudioStream).connect(dest);
      tracks.push(...dest.stream.getAudioTracks());
    } else if (hasDisplayAudio) {
      tracks.push(...displayStream.getAudioTracks());
    } else if (hasLocalAudio && localAudioStream) {
      tracks.push(...localAudioStream.getAudioTracks());
    }

    const combined = new MediaStream(tracks);
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : MediaRecorder.isTypeSupported('video/webm')
        ? 'video/webm'
        : '';

    this.chunks = [];
    this.recorder = mimeType
      ? new MediaRecorder(combined, { mimeType, videoBitsPerSecond: 3_500_000 })
      : new MediaRecorder(combined);

    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
    };

    this.recorder.onstop = () => {
      this.downloadRecording();
      this.cleanup();
      onEnded?.();
    };

    displayStream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.stop();
      }
    });

    this.recorder.start(1000);
  }

  stop() {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    } else {
      this.cleanup();
    }
  }

  private downloadRecording() {
    if (this.chunks.length === 0) return;
    const blob = new Blob(this.chunks, { type: 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `VaultMeet-Recording-${stamp}.webm`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  private cleanup() {
    if (this.captureStream) {
      for (const t of this.captureStream.getTracks()) t.stop();
      this.captureStream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.recorder = null;
  }
}
