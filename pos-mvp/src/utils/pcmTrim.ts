export interface TrimBounds {
  offsetSec: number;
  durationSec: number;
}

/**
 * Sample-accurate leading and trailing silence envelope detector.
 * Removes Edge-TTS ~150-300ms leading silence & ~1-1.8s dead tail in <0.1ms once decoded.
 */
export function computeTrimmedBoundsFromSamples(
  samples: Float32Array,
  sampleRate: number
): TrimBounds {
  const len = samples?.length || 0;
  if (!len || !sampleRate) {
    return { offsetSec: 0, durationSec: 0 };
  }
  const fullDur = len / sampleRate;
  let firstActive = -1;
  let lastActive = -1;

  for (let i = 0; i < len; i++) {
    if (Math.abs(samples[i]) > 0.008) {
      firstActive = i;
      break;
    }
  }
  if (firstActive === -1) {
    return { offsetSec: 0, durationSec: fullDur };
  }
  for (let i = len - 1; i >= firstActive; i--) {
    if (Math.abs(samples[i]) > 0.005) {
      lastActive = i;
      break;
    }
  }
  const startSec = Math.max(0, firstActive / sampleRate - 0.008);
  const endSec = Math.min(fullDur, (lastActive >= firstActive ? lastActive : len - 1) / sampleRate + 0.025);
  return {
    offsetSec: startSec,
    durationSec: Math.max(0.08, endSec - startSec)
  };
}
