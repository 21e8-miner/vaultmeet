interface SpeechRecognitionResultItem {
  transcript: string;
}

interface SpeechRecognitionResultEntry {
  isFinal: boolean;
  0: SpeechRecognitionResultItem;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultEntry>;
}

interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

function getSpeechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function isLiveCaptionsSupported(): boolean {
  return Boolean(getSpeechCtor());
}

/**
 * Browser-native live caption transcriber (zero external API keys).
 * Automatically pauses whenever the user mutes their microphone so muted speech is never sent.
 */
export class LiveCaptionTranscriber {
  private recognition: SpeechRecognitionInstance | null = null;
  private active = false;
  private muted = false;
  private lastInterimSentAt = 0;
  private restartTimer = 0;
  private onCaption: (text: string, isFinal: boolean) => void;

  constructor(onCaption: (text: string, isFinal: boolean) => void) {
    this.onCaption = onCaption;
  }

  start(initiallyMuted: boolean) {
    const Ctor = getSpeechCtor();
    if (!Ctor || this.active) return;
    this.active = true;
    this.muted = initiallyMuted;
    if (!this.muted) {
      this.bootInstance(Ctor);
    }
  }

  setMuted(muted: boolean) {
    if (this.muted === muted) return;
    this.muted = muted;
    if (!this.active) return;
    if (muted) {
      this.teardownInstance();
    } else {
      const Ctor = getSpeechCtor();
      if (Ctor) this.bootInstance(Ctor);
    }
  }

  stop() {
    this.active = false;
    if (this.restartTimer) {
      window.clearTimeout(this.restartTimer);
      this.restartTimer = 0;
    }
    this.teardownInstance();
  }

  private bootInstance(Ctor: SpeechRecognitionCtor) {
    this.teardownInstance();
    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || 'en-US';

      rec.onresult = (event) => {
        if (!this.active || this.muted) return;
        let interim = '';
        let finalChunk = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const entry = event.results[i];
          const transcript = entry?.[0]?.transcript?.trim() || '';
          if (!transcript) continue;
          if (entry.isFinal) {
            finalChunk += (finalChunk ? ' ' : '') + transcript;
          } else {
            interim += (interim ? ' ' : '') + transcript;
          }
        }

        if (finalChunk) {
          this.onCaption(finalChunk, true);
          this.lastInterimSentAt = Date.now();
        } else if (interim && Date.now() - this.lastInterimSentAt > 260) {
          this.lastInterimSentAt = Date.now();
          this.onCaption(interim, false);
        }
      };

      rec.onerror = (ev) => {
        // Stop auto-restarting if user explicitly denied speech/mic permission
        if (ev?.error === 'not-allowed' || ev?.error === 'service-not-allowed') {
          this.active = false;
        }
      };

      rec.onend = () => {
        if (this.active && !this.muted) {
          this.restartTimer = window.setTimeout(() => {
            if (this.active && !this.muted) {
              const NextCtor = getSpeechCtor();
              if (NextCtor) this.bootInstance(NextCtor);
            }
          }, 300);
        }
      };

      this.recognition = rec;
      rec.start();
    } catch {
      // Browser declined recognition start
    }
  }

  private teardownInstance() {
    if (!this.recognition) return;
    const current = this.recognition;
    this.recognition = null;
    current.onresult = null;
    current.onerror = null;
    current.onend = null;
    try {
      current.stop();
    } catch {
      // ignore
    }
  }
}
