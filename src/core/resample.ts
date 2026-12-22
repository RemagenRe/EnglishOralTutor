export function to16k(samples: Float32Array, inputRate: number): Float32Array {
  const outRate = 16000;
  if (!Number.isFinite(inputRate) || inputRate <= 0) return samples;
  if (Math.round(inputRate) === outRate) return samples;
  const ratio = inputRate / outRate;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += samples[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

/** Peak absolute amplitude, for a simple "did we record anything" check. */
export function peak(samples: Float32Array): number {
  let max = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.abs(samples[i]);
    if (v > max) max = v;
  }
  return max;
}

/**
 * 音量归一化：很多内置/会议麦克风增益偏低，直接识别会掉字。
 * 只有峰值很小（< minPeak）时才放大，避免把正常录音推到削波。
 */
export function normalize(samples: Float32Array, target = 0.7, minPeak = 0.06, maxGain = 40): Float32Array {
  const p = peak(samples);
  if (!Number.isFinite(p) || p <= 0 || p >= minPeak) return samples;
  const gain = Math.min(maxGain, target / p);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
  }
  return out;
}
