import {
  DICTATION_CHUNK_SAMPLES,
  DICTATION_SAMPLE_RATE,
  computeRmsLevel,
  concatInt16,
  int16ToBase64,
  resampleFloat32ToPcm16,
  splitPcm16Chunks,
} from "./pcm";

export type AudioCaptureErrorCode =
  | "insecure_context"
  | "permission_denied"
  | "no_microphone"
  | "unsupported"
  | "capture_failed";

export class AudioCaptureError extends Error {
  readonly code: AudioCaptureErrorCode;

  constructor(code: AudioCaptureErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export type AudioCaptureCallbacks = {
  onPcmSegment: (base64Pcm: string) => void;
  onVolume: (level: number) => void;
  onError?: (error: Error) => void;
};

export type BrowserAudioCapture = {
  start: (shouldAbort?: () => boolean) => Promise<void>;
  stop: (options?: { flush?: boolean }) => Promise<void>;
};

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* ignore track stop failure */
    }
  }
}

function safeDisconnect(node: AudioNode | null): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    /* ignore disconnect failure */
  }
}

async function decodeAudioBuffer(context: AudioContext, buffer: ArrayBuffer): Promise<AudioBuffer> {
  const maybePromise = context.decodeAudioData(buffer.slice(0));
  if (maybePromise && typeof maybePromise.then === "function") {
    return maybePromise;
  }
  return new Promise<AudioBuffer>((resolve, reject) => {
    context.decodeAudioData(buffer.slice(0), resolve, reject);
  });
}

async function requestMicStream(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        noiseSuppression: true,
        echoCancellation: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      throw new AudioCaptureError("permission_denied");
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
      throw new AudioCaptureError("no_microphone");
    }
    if (name === "NotSupportedError") {
      throw new AudioCaptureError("unsupported");
    }
    throw new AudioCaptureError("capture_failed", error instanceof Error ? error.message : String(error));
  }
}

export function createBrowserAudioCapture(callbacks: AudioCaptureCallbacks): BrowserAudioCapture {
  let active = false;
  let mode: "pcm" | "recorder" = "pcm";
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let gain: GainNode | null = null;
  let pending: Int16Array = new Int16Array(0);
  let recorder: MediaRecorder | null = null;
  let recorderChunks: Blob[] = [];
  let recorderStopPromise: Promise<Blob> | null = null;

  const emitChunked = (pcm: Int16Array) => {
    for (const piece of splitPcm16Chunks(pcm, DICTATION_CHUNK_SAMPLES)) {
      if (piece.length > 0) callbacks.onPcmSegment(int16ToBase64(piece));
    }
  };

  async function releaseAll(): Promise<void> {
    active = false;
    callbacks.onVolume(0);
    if (processor) {
      try {
        processor.onaudioprocess = null;
      } catch {
        /* ignore */
      }
      safeDisconnect(processor);
      processor = null;
    }
    safeDisconnect(source);
    source = null;
    safeDisconnect(gain);
    gain = null;
    stopStreamTracks(stream);
    stream = null;
    const ctx = context;
    context = null;
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        /* ignore */
      }
    }
    recorder = null;
    recorderChunks = [];
    recorderStopPromise = null;
    pending = new Int16Array(0);
  }

  return {
    async start(shouldAbort?: () => boolean): Promise<void> {
      if (typeof window === "undefined" || !window.isSecureContext) {
        throw new AudioCaptureError("insecure_context");
      }
      const AudioContextCtor = getAudioContextCtor();
      if (!navigator.mediaDevices?.getUserMedia || !AudioContextCtor) {
        throw new AudioCaptureError("unsupported");
      }

      const nextStream = await requestMicStream();
      if (shouldAbort?.()) {
        stopStreamTracks(nextStream);
        return;
      }

      let nextContext: AudioContext;
      try {
        nextContext = new AudioContextCtor();
        if (nextContext.state === "suspended" && typeof nextContext.resume === "function") {
          await nextContext.resume().catch(() => undefined);
        }
      } catch (error) {
        stopStreamTracks(nextStream);
        throw new AudioCaptureError("unsupported", error instanceof Error ? error.message : String(error));
      }

      if (shouldAbort?.()) {
        stopStreamTracks(nextStream);
        await nextContext.close().catch(() => undefined);
        return;
      }

      stream = nextStream;
      context = nextContext;
      pending = new Int16Array(0);

      try {
        const nextSource = nextContext.createMediaStreamSource(nextStream);
        const nextProcessor = nextContext.createScriptProcessor(4096, 1, 1);
        const nextGain = nextContext.createGain();
        nextGain.gain.value = 0;

        mode = "pcm";
        active = true;
        source = nextSource;
        processor = nextProcessor;
        gain = nextGain;

        nextProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
          if (!active) return;
          const input = event.inputBuffer.getChannelData(0);
          callbacks.onVolume(computeRmsLevel(input));
          const resampled = resampleFloat32ToPcm16(input, nextContext.sampleRate, DICTATION_SAMPLE_RATE);
          pending = concatInt16(pending, resampled);
          while (pending.length >= DICTATION_CHUNK_SAMPLES) {
            const chunk = pending.slice(0, DICTATION_CHUNK_SAMPLES);
            pending = pending.slice(DICTATION_CHUNK_SAMPLES);
            callbacks.onPcmSegment(int16ToBase64(chunk));
          }
        };

        nextSource.connect(nextProcessor);
        nextProcessor.connect(nextGain);
        nextGain.connect(nextContext.destination);
        return;
      } catch {
        safeDisconnect(processor);
        safeDisconnect(source);
        safeDisconnect(gain);
        processor = null;
        source = null;
        gain = null;
      }

      const RecorderCtor = (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
      if (!RecorderCtor) {
        await releaseAll();
        throw new AudioCaptureError("unsupported");
      }

      try {
        const options = typeof RecorderCtor.isTypeSupported === "function"
          && RecorderCtor.isTypeSupported("audio/webm;codecs=opus")
          ? { mimeType: "audio/webm;codecs=opus" }
          : undefined;
        const nextRecorder = options ? new RecorderCtor(nextStream, options) : new RecorderCtor(nextStream);
        recorder = nextRecorder;
        recorderChunks = [];
        recorderStopPromise = new Promise<Blob>((resolve, reject) => {
          nextRecorder.ondataavailable = (event: BlobEvent) => {
            if (event.data && event.data.size > 0) recorderChunks.push(event.data);
          };
          nextRecorder.addEventListener("error", (event) => reject(event));
          nextRecorder.addEventListener("stop", () => {
            resolve(new Blob(recorderChunks, { type: nextRecorder.mimeType || "audio/webm" }));
          });
        });
        mode = "recorder";
        active = true;
        nextRecorder.start();
      } catch (error) {
        await releaseAll();
        throw new AudioCaptureError("capture_failed", error instanceof Error ? error.message : String(error));
      }
    },

    async stop(options?: { flush?: boolean }): Promise<void> {
      const flush = options?.flush === true;
      const wasMode = mode;
      const trailingPending = pending;
      const activeRecorder = recorder;
      const stopPromise = recorderStopPromise;
      const activeContext = context;

      active = false;
      pending = new Int16Array(0);
      callbacks.onVolume(0);

      if (processor) {
        try {
          processor.onaudioprocess = null;
        } catch {
          /* ignore */
        }
        safeDisconnect(processor);
        processor = null;
      }
      safeDisconnect(source);
      source = null;
      safeDisconnect(gain);
      gain = null;

      if (wasMode === "recorder" && activeRecorder) {
        try {
          if (activeRecorder.state === "recording") activeRecorder.stop();
        } catch {
          /* ignore */
        }
      }

      stopStreamTracks(stream);
      stream = null;

      if (flush && wasMode === "recorder" && stopPromise && activeContext) {
        try {
          const blob = await stopPromise;
          const arrayBuffer = await blob.arrayBuffer();
          if (arrayBuffer.byteLength > 0) {
            const decoded = await decodeAudioBuffer(activeContext, arrayBuffer);
            const pcm = resampleFloat32ToPcm16(decoded.getChannelData(0), decoded.sampleRate, DICTATION_SAMPLE_RATE);
            emitChunked(pcm);
          }
        } catch (error) {
          callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      } else if (flush && trailingPending.length > 0) {
        emitChunked(trailingPending);
      }

      context = null;
      recorder = null;
      recorderChunks = [];
      recorderStopPromise = null;
      if (activeContext) {
        try {
          await activeContext.close();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
