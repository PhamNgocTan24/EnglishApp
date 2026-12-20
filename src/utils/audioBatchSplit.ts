export interface SilenceValley {
  startSample: number;
  endSample: number;
  midSample: number;
  durationMs: number;
  minRms: number;
  avgRms: number;
}

/**
 * Estimates relative spoken duration weight for a sentence so batch turn boundaries
 * stay accurately aligned even when sentences contain commas or varied lengths.
 */
export function estimateSpeechWeight(text: string): number {
  const clean = text.trim();
  if (!clean) return 1;
  const words = clean.split(/\s+/).filter(Boolean);
  const alphaChars = clean.replace(/[^a-zA-Z0-9]/g, '').length;
  const minorPunct = (clean.match(/[,;:]/g) || []).length;
  const majorPunct = (clean.match(/[.!?]/g) || []).length;
  return Math.max(
    1,
    alphaChars * 0.55 + words.length * 2.4 + minorPunct * 2.2 + majorPunct * 3.2,
  );
}

/**
 * Computes RMS energy per 20ms frame over mono 16-bit little-endian PCM.
 */
function computeFrameRms(
  pcmBytes: Uint8Array,
  frameSamples: number,
): Float32Array {
  const totalSamples = Math.floor(pcmBytes.byteLength / 2);
  const frameCount = Math.floor(totalSamples / frameSamples);
  const rms = new Float32Array(frameCount);
  if (frameCount === 0) return rms;

  const view = new DataView(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    totalSamples * 2,
  );

  for (let f = 0; f < frameCount; f++) {
    let sumSq = 0;
    const baseSample = f * frameSamples;
    for (let s = 0; s < frameSamples; s++) {
      const sample = view.getInt16((baseSample + s) * 2, true);
      sumSq += sample * sample;
    }
    rms[f] = Math.sqrt(sumSq / frameSamples);
  }
  return rms;
}

/**
 * Detects contiguous quiet/silence intervals in mono 16-bit LE PCM audio.
 */
export function detectSilenceValleys(
  pcmBytes: Uint8Array,
  sampleRate = 24000,
  minValleyMs = 120,
): SilenceValley[] {
  const frameMs = 20;
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const rms = computeFrameRms(pcmBytes, frameSamples);
  if (rms.length === 0) return [];

  // Adaptive quiet threshold based on the quietest 15th percentile and peak speech RMS
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const p15 = sorted[Math.floor(sorted.length * 0.15)] || 0;
  const p90 = sorted[Math.floor(sorted.length * 0.9)] || 2000;
  const threshold = Math.min(
    Math.max(380, p15 * 2.4, p90 * 0.085),
    1200,
  );

  const minFrames = Math.max(2, Math.round(minValleyMs / frameMs));
  const valleys: SilenceValley[] = [];

  let runStart = -1;
  for (let i = 0; i <= rms.length; i++) {
    const isQuiet = i < rms.length && rms[i] <= threshold;
    if (isQuiet && runStart === -1) {
      runStart = i;
    } else if (!isQuiet && runStart !== -1) {
      const runLen = i - runStart;
      if (runLen >= minFrames) {
        let minRms = Infinity;
        let sumRms = 0;
        let quietestFrame = runStart + Math.floor(runLen / 2);
        for (let k = runStart; k < i; k++) {
          sumRms += rms[k];
          if (rms[k] < minRms) {
            minRms = rms[k];
            quietestFrame = k;
          }
        }
        // Prefer center of valley weighted slightly toward quietest frame
        const centerFrame = runStart + Math.floor(runLen / 2);
        const splitFrame = Math.round(centerFrame * 0.65 + quietestFrame * 0.35);
        valleys.push({
          startSample: runStart * frameSamples,
          endSample: i * frameSamples,
          midSample: splitFrame * frameSamples,
          durationMs: runLen * frameMs,
          minRms,
          avgRms: sumRms / runLen,
        });
      }
      runStart = -1;
    }
  }

  return valleys;
}

/**
 * Applies gentle linear fade-in / fade-out (default 10ms) to mono 16-bit LE PCM
 * so spliced turn boundaries never produce audible pops or clicks.
 */
export function applyMicroFades(
  pcmBytes: Uint8Array,
  sampleRate = 24000,
  fadeMs = 10,
): Uint8Array {
  const out = new Uint8Array(pcmBytes.byteLength);
  out.set(pcmBytes);
  const totalSamples = Math.floor(out.byteLength / 2);
  if (totalSamples < 4) return out;

  const fadeSamples = Math.min(
    Math.floor(totalSamples / 4),
    Math.round((sampleRate * fadeMs) / 1000),
  );
  if (fadeSamples <= 1) return out;

  const view = new DataView(out.buffer, out.byteOffset, totalSamples * 2);
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    const startVal = view.getInt16(i * 2, true);
    view.setInt16(i * 2, Math.round(startVal * gain), true);

    const endIdx = totalSamples - 1 - i;
    const endVal = view.getInt16(endIdx * 2, true);
    view.setInt16(endIdx * 2, Math.round(endVal * gain), true);
  }
  return out;
}

export interface LineSampleRange {
  startSample: number;
  endSample: number;
}

/**
 * Computes exact [startSample, endSample] PCM sample ranges for each line inside a
 * multi-line mono 16-bit LE PCM buffer using RMS silence-valley DP guided by speech weights.
 */
export function computeBatchLineSampleRanges(
  pcmBytes: Uint8Array,
  lineTexts: string[],
  sampleRate = 24000,
): LineSampleRange[] {
  const lineCount = lineTexts.length;
  const totalSamples = Math.floor(pcmBytes.byteLength / 2);
  if (lineCount === 0 || totalSamples === 0) return [];
  if (lineCount === 1) {
    return [{ startSample: 0, endSample: totalSamples }];
  }

  const frameMs = 20;
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const rms = computeFrameRms(pcmBytes, frameSamples);
  const sortedRms = Array.from(rms).sort((a, b) => a - b);
  const speechThreshold = Math.max(420, (sortedRms[Math.floor(sortedRms.length * 0.85)] || 2000) * 0.1);

  // Locate active speech start and end so leading/trailing silence does not skew ratios
  let firstActiveFrame = 0;
  let lastActiveFrame = Math.max(0, rms.length - 1);
  for (let i = 0; i < rms.length; i++) {
    if (rms[i] > speechThreshold) {
      firstActiveFrame = i;
      break;
    }
  }
  for (let i = rms.length - 1; i >= firstActiveFrame; i--) {
    if (rms[i] > speechThreshold) {
      lastActiveFrame = i;
      break;
    }
  }

  const activeStartSample = firstActiveFrame * frameSamples;
  const activeEndSample = Math.min(totalSamples, (lastActiveFrame + 1) * frameSamples);
  const activeSpan = Math.max(1, activeEndSample - activeStartSample);

  // Compute proportional expected boundary positions based on spoken text weights
  const weights = lineTexts.map(estimateSpeechWeight);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const expectedBoundaries: number[] = [];
  let cumWeight = 0;
  for (let k = 0; k < lineCount - 1; k++) {
    cumWeight += weights[k];
    expectedBoundaries.push(
      Math.round(activeStartSample + (cumWeight / totalWeight) * activeSpan),
    );
  }

  // Detect internal silence valleys strictly inside the active span
  const allValleys = detectSilenceValleys(pcmBytes, sampleRate, 110).filter(
    (v) =>
      v.midSample > activeStartSample + sampleRate * 0.25 &&
      v.midSample < activeEndSample - sampleRate * 0.25,
  );

  // Choose K = lineCount - 1 ordered boundaries via DP if enough valleys exist,
  // otherwise match each boundary to the best available valley or local RMS minimum.
  const kCount = lineCount - 1;
  const chosenBoundaries: number[] = new Array(kCount).fill(0);

  const findLocalQuietestSample = (targetSample: number, minSample: number, maxSample: number): number => {
    const windowSamples = Math.round(sampleRate * 0.85);
    const lo = Math.max(minSample, targetSample - windowSamples);
    const hi = Math.min(maxSample, targetSample + windowSamples);
    const loFrame = Math.max(0, Math.floor(lo / frameSamples));
    const hiFrame = Math.min(rms.length - 1, Math.floor(hi / frameSamples));
    let bestFrame = Math.min(rms.length - 1, Math.max(0, Math.round(targetSample / frameSamples)));
    let bestCost = Infinity;
    for (let f = loFrame; f <= hiFrame; f++) {
      const distPenalty = Math.abs(f * frameSamples - targetSample) / activeSpan;
      const cost = (rms[f] / Math.max(1, speechThreshold)) + distPenalty * 3.5;
      if (cost < bestCost) {
        bestCost = cost;
        bestFrame = f;
      }
    }
    return bestFrame * frameSamples;
  };

  if (allValleys.length >= kCount) {
    // Score(k, vIdx): higher is better
    const V = allValleys.length;
    const dp: number[][] = Array.from({ length: kCount }, () => new Array(V).fill(-Infinity));
    const parent: number[][] = Array.from({ length: kCount }, () => new Array(V).fill(-1));

    const scoreValleyForBoundary = (k: number, v: SilenceValley): number => {
      const expected = expectedBoundaries[k];
      const normDist = Math.abs(v.midSample - expected) / activeSpan;
      // Strongly prefer valleys within +/- 22% of expected proportional position
      const distPenalty = normDist * normDist * 28 + normDist * 4.5;
      // Longer, quieter silences strongly signify speaker turn pauses
      const durationBonus = Math.min(v.durationMs, 950) / 140;
      const quietBonus = Math.max(0, 1 - v.minRms / 900) * 1.6;
      return durationBonus + quietBonus - distPenalty;
    };

    for (let j = 0; j < V; j++) {
      dp[0][j] = scoreValleyForBoundary(0, allValleys[j]);
    }

    const minTurnSamples = Math.round(sampleRate * 0.35);
    for (let k = 1; k < kCount; k++) {
      for (let j = k; j < V; j++) {
        const curScore = scoreValleyForBoundary(k, allValleys[j]);
        for (let p = k - 1; p < j; p++) {
          if (allValleys[j].midSample - allValleys[p].midSample < minTurnSamples) continue;
          const candidate = dp[k - 1][p] + curScore;
          if (candidate > dp[k][j]) {
            dp[k][j] = candidate;
            parent[k][j] = p;
          }
        }
      }
    }

    let bestLast = -1;
    let bestTotal = -Infinity;
    for (let j = kCount - 1; j < V; j++) {
      if (dp[kCount - 1][j] > bestTotal) {
        bestTotal = dp[kCount - 1][j];
        bestLast = j;
      }
    }

    if (bestLast !== -1 && bestTotal > -50) {
      let cur = bestLast;
      for (let k = kCount - 1; k >= 0; k--) {
        chosenBoundaries[k] = allValleys[cur].midSample;
        cur = parent[k][cur];
      }
    } else {
      // Fallback to local quietest points
      let prev = activeStartSample + Math.round(sampleRate * 0.2);
      for (let k = 0; k < kCount; k++) {
        const maxBound = activeEndSample - Math.round(sampleRate * 0.2 * (kCount - k));
        chosenBoundaries[k] = findLocalQuietestSample(expectedBoundaries[k], prev, maxBound);
        prev = chosenBoundaries[k] + Math.round(sampleRate * 0.2);
      }
    }
  } else {
    // Fewer silence valleys than needed: snap each boundary to nearest good valley or local RMS minimum
    const used = new Set<number>();
    let prev = activeStartSample + Math.round(sampleRate * 0.2);
    for (let k = 0; k < kCount; k++) {
      const target = expectedBoundaries[k];
      const maxBound = activeEndSample - Math.round(sampleRate * 0.2 * (kCount - k));
      let bestValleyIdx = -1;
      let bestDist = activeSpan * 0.18;
      for (let v = 0; v < allValleys.length; v++) {
        if (used.has(v)) continue;
        const mid = allValleys[v].midSample;
        if (mid < prev || mid > maxBound) continue;
        const d = Math.abs(mid - target);
        if (d < bestDist) {
          bestDist = d;
          bestValleyIdx = v;
        }
      }
      if (bestValleyIdx !== -1) {
        used.add(bestValleyIdx);
        chosenBoundaries[k] = allValleys[bestValleyIdx].midSample;
      } else {
        chosenBoundaries[k] = findLocalQuietestSample(target, prev, maxBound);
      }
      prev = chosenBoundaries[k] + Math.round(sampleRate * 0.2);
    }
  }

  // Compute N sample ranges with 55ms safety padding so consonants & ending sounds never clip
  const padSamples = Math.round(sampleRate * 0.055);
  const edgePadSamples = Math.round(sampleRate * 0.08);
  const ranges: LineSampleRange[] = [];

  for (let i = 0; i < lineCount; i++) {
    const rawStart = i === 0
      ? Math.max(0, activeStartSample - edgePadSamples)
      : Math.max(0, chosenBoundaries[i - 1] - padSamples);
    const rawEnd = i === lineCount - 1
      ? Math.min(totalSamples, activeEndSample + edgePadSamples)
      : Math.min(totalSamples, chosenBoundaries[i] + padSamples);

    const safeStart = Math.min(rawStart, Math.max(0, totalSamples - 2));
    const safeEnd = Math.max(safeStart + 2, Math.min(totalSamples, rawEnd));
    ranges.push({ startSample: safeStart, endSample: safeEnd });
  }

  return ranges;
}

/**
 * Slices mono 16-bit LE PCM using precomputed [startSample, endSample] ranges
 * and applies gentle 10ms micro-fades to each line clip.
 */
export function slicePcmByLineRanges(
  pcmBytes: Uint8Array,
  ranges: LineSampleRange[],
  sampleRate = 24000,
): Uint8Array[] {
  const totalSamples = Math.floor(pcmBytes.byteLength / 2);
  if (totalSamples === 0 || ranges.length === 0) return [];

  return ranges.map((r) => {
    const safeStart = Math.max(0, Math.min(totalSamples - 2, Math.floor(r.startSample)));
    const safeEnd = Math.max(safeStart + 2, Math.min(totalSamples, Math.ceil(r.endSample)));
    const slice = pcmBytes.subarray(safeStart * 2, safeEnd * 2);
    return applyMicroFades(slice, sampleRate, 10);
  });
}

/**
 * Splits a multi-line mono 16-bit LE PCM batch buffer into exact N clean per-line
 * PCM buffers using RMS silence-valley detection guided by proportional spoken weights.
 */
export function splitBatchPcmIntoLines(
  pcmBytes: Uint8Array,
  lineTexts: string[],
  sampleRate = 24000,
): Uint8Array[] {
  if (lineTexts.length === 0 || pcmBytes.byteLength < 2) return [];
  if (lineTexts.length === 1) {
    return [applyMicroFades(pcmBytes, sampleRate, 8)];
  }
  const ranges = computeBatchLineSampleRanges(pcmBytes, lineTexts, sampleRate);
  return slicePcmByLineRanges(pcmBytes, ranges, sampleRate);
}
