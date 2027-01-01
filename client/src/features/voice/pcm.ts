export const DICTATION_SAMPLE_RATE = 16000;
export const DICTATION_CHUNK_SAMPLES = DICTATION_SAMPLE_RATE; // 1s = 32,000 bytes (well below 128 KiB limit)

export function clampSample(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  if (sample >= 1) return 1;
  if (sample <= -1) return -1;
  return sample;
}

export function floatToInt16Sample(sample: number): number {
  const clamped = clampSample(sample);
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/** Linear-interpolation down/up-sampling from Float32 mono input to 16-bit signed PCM. */
export function resampleFloat32ToPcm16(
  input: Float32Array,
  inputRate: number,
  outputRate: number = DICTATION_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0 || !Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) {
    return new Int16Array(0);
  }
  if (inputRate === outputRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = floatToInt16Sample(input[i] ?? 0);
    }
    return out;
  }
  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const low = Math.floor(pos);
    const high = Math.min(input.length - 1, low + 1);
    const frac = pos - low;
    const s0 = input[low] ?? 0;
    const s1 = input[high] ?? s0;
    out[i] = floatToInt16Sample(s0 + (s1 - s0) * frac);
  }
  return out;
}

export function concatInt16(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function splitPcm16Chunks(pcm: Int16Array, maxSamples: number = DICTATION_CHUNK_SAMPLES): Int16Array[] {
  if (pcm.length === 0) return [];
  const step = Math.max(1, Math.floor(maxSamples));
  const chunks: Int16Array[] = [];
  for (let offset = 0; offset < pcm.length; offset += step) {
    chunks.push(pcm.slice(offset, Math.min(pcm.length, offset + step)));
  }
  return chunks;
}

export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const blockSize = 0x8000;
  for (let i = 0; i < bytes.length; i += blockSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + blockSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function computeRmsLevel(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < input.length; i += 1) {
    const s = input[i] ?? 0;
    sum += s * s;
  }
  const rms = Math.sqrt(sum / input.length);
  return Math.min(1, Math.max(0, rms * 2.4));
}
