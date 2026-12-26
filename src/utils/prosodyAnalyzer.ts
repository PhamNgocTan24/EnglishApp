import { pcm16LeToFloat32, stripLeadingSpeakerLabel } from './audioHelpers';
import { parseWavBuffer } from './wavConcat';

export interface WordTiming {
  token: string;
  clean: string;
  index: number;
  startRatio: number;
  endRatio: number;
}

export interface ProsodyContour {
  numBins: number;
  pitchSt: Array<number | null>; // normalized semitones relative to median voiced F0
  stress: number[]; // normalized RMS energy 0..1
  medianF0Hz: number | null;
  pitchRangeSt: number;
  voicedRatio: number;
  stressPeaks: number[]; // bin indices with prominent stress energy
  durationSec: number;
}

export interface ProsodyComparisonReport {
  overallScore: number; // 0..100
  pitchScore: number; // 0..100
  stressScore: number; // 0..100
  pitchCorrelation: number; // -1..1
  stressCorrelation: number; // -1..1
  endingIntonationMatch: boolean | null;
  nativeRangeSt: number;
  userRangeSt: number;
  feedbackVi: string[];
  nativeContour: ProsodyContour;
  userContour: ProsodyContour;
}

function estimateWordSyllables(cleanWord: string): number {
  const lower = cleanWord.toLowerCase().replace(/[^a-z]/g, '');
  if (!lower) return 1;
  if (lower.length <= 3) return 1;
  const trimmed = lower.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

const SHORT_FUNCTION_WORD_RE =
  /^(a|an|the|to|of|in|on|at|for|is|are|be|we|i|it|my|by|or|so|as|and|do|did|us|he|she|was|were)$/i;

/**
 * Pure spoken phonetic duration weight (excludes punctuation pause inflation because
 * waveform alignment reads real silence gaps directly from audio energy).
 */
function computeSpokenWordWeight(tok: string): number {
  const clean = tok.replace(/[^a-zA-Z0-9'-]/g, '');
  const syllables = estimateWordSyllables(clean);
  if (SHORT_FUNCTION_WORD_RE.test(clean)) {
    return 0.88;
  }
  const charWeight = Math.max(1, clean.length) * 0.24;
  const contractionBonus = clean.includes("'") ? 0.22 : 0;
  return Math.max(0.8, syllables * 1.28 + charWeight + contractionBonus);
}

/**
 * Estimates normalized word-by-word speaking intervals (0..1) across a sentence
 * using syllable counts, character length, and punctuation pause weights when no
 * waveform PCM is available yet (fallback for streaming/browser speech).
 */
export function computeWordTimings(text: string): WordTiming[] {
  const tokens = stripLeadingSpeakerLabel(text)
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const weights = tokens.map((tok) => {
    const base = computeSpokenWordWeight(tok);
    const commaPause = /[,;:—]$/.test(tok) ? 1.35 : 0;
    const endPause = /[.!?]$/.test(tok) ? 1.15 : 0;
    return Math.max(0.8, base + commaPause + endPause);
  });

  const total = weights.reduce((acc, w) => acc + w, 0) || 1;
  let cursor = 0;

  return tokens.map((token, index) => {
    const span = weights[index] / total;
    const startRatio = cursor;
    const endRatio = index === tokens.length - 1 ? 1 : cursor + span;
    cursor = endRatio;
    return {
      token,
      clean: token.replace(/[^a-zA-Z'-]/g, ''),
      index,
      startRatio,
      endRatio,
    };
  });
}

/**
 * Aligns karaoke word boundaries directly to actual mono Float32 PCM audio (0 AI cost, ~1ms).
 * 1. Trims exact leading & trailing silence so word 0 lights on actual voice onset.
 * 2. Detects real internal silence pauses (>= 70ms) and anchors punctuation clause breaks to them.
 * 3. Warps word spans strictly over cumulative spoken speech activity so silent pauses freeze
 *    progression instead of letting karaoke race ahead of the speaker.
 */
export function alignWordTimingsToPcm(
  text: string,
  samples: Float32Array,
  sampleRate: number,
): WordTiming[] {
  const cleanText = stripLeadingSpeakerLabel(text);
  const tokens = cleanText.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  if (samples.length < 160 || sampleRate <= 0) {
    return computeWordTimings(cleanText);
  }

  const hopSize = Math.max(80, Math.round(sampleRate * 0.01)); // 10ms resolution
  const winSize = Math.max(hopSize * 2, Math.round(sampleRate * 0.025)); // 25ms RMS window
  const numFrames = Math.max(1, Math.floor((samples.length - winSize) / hopSize) + 1);
  if (numFrames < 6) {
    return computeWordTimings(cleanText);
  }

  const rms = new Float32Array(numFrames);
  let maxRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize;
    const end = Math.min(samples.length, start + winSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    const val = Math.sqrt(sumSq / Math.max(1, end - start));
    rms[f] = val;
    if (val > maxRms) maxRms = val;
  }

  if (maxRms < 0.004) {
    return computeWordTimings(cleanText);
  }

  const sortedRms = Array.from(rms).sort((a, b) => a - b);
  const p10 = sortedRms[Math.floor(sortedRms.length * 0.1)] || 0;
  const p88 = sortedRms[Math.floor(sortedRms.length * 0.88)] || maxRms;
  const speechThresh = Math.max(0.01, p10 * 2.4, p88 * 0.11);
  const pauseThresh = Math.max(0.008, p10 * 2.0, p88 * 0.085);

  // 1. Locate exact speech onset and offset (confirmed by 2 frames or strong peak)
  let firstActive = -1;
  for (let f = 0; f < numFrames; f++) {
    if (
      rms[f] >= speechThresh &&
      (f + 1 >= numFrames || rms[f + 1] >= pauseThresh || rms[f] >= speechThresh * 1.6)
    ) {
      firstActive = Math.max(0, f - 1); // 10ms lead for unvoiced onset consonants (/p/, /t/, /s/)
      break;
    }
  }
  let lastActive = -1;
  for (let f = numFrames - 1; f >= Math.max(0, firstActive); f--) {
    if (
      rms[f] >= speechThresh &&
      (f - 1 < 0 || rms[f - 1] >= pauseThresh || rms[f] >= speechThresh * 1.6)
    ) {
      lastActive = Math.min(numFrames - 1, f + 1);
      break;
    }
  }

  if (firstActive === -1 || lastActive <= firstActive + 2) {
    return computeWordTimings(cleanText);
  }

  // 2. Build cumulative speech-activity curve (silence frames contribute 0!)
  const cumActivity = new Float64Array(numFrames + 1);
  const speechRef = Math.max(0.01, p88);
  for (let f = 0; f < numFrames; f++) {
    let act = 0;
    if (f >= firstActive && f <= lastActive && rms[f] >= pauseThresh) {
      act = 0.62 + 0.38 * Math.pow(Math.min(1, rms[f] / speechRef), 0.5);
    }
    cumActivity[f + 1] = cumActivity[f] + act;
  }

  const totalActivity = cumActivity[numFrames];
  if (totalActivity <= 0.1) {
    return computeWordTimings(cleanText);
  }

  // 3. Detect internal silence valleys (>= 70ms) strictly inside active speech
  interface InternalPause {
    startFrame: number;
    endFrame: number;
    durationFrames: number;
    cumRatio: number;
  }
  const internalPauses: InternalPause[] = [];
  let quietRunStart = -1;
  for (let f = firstActive + 3; f <= lastActive - 2; f++) {
    const isQuiet = rms[f] < pauseThresh;
    if (isQuiet && quietRunStart === -1) {
      quietRunStart = f;
    } else if (!isQuiet && quietRunStart !== -1) {
      const len = f - quietRunStart;
      if (len >= 7) {
        internalPauses.push({
          startFrame: quietRunStart,
          endFrame: f,
          durationFrames: len,
          cumRatio: cumActivity[quietRunStart] / totalActivity,
        });
      }
      quietRunStart = -1;
    }
  }

  // 4. Compute pure phonetic word weights (no artificial pause inflation)
  const wordWeights = tokens.map(computeSpokenWordWeight);
  const cumWordWeight = new Float64Array(tokens.length + 1);
  for (let i = 0; i < tokens.length; i++) {
    cumWordWeight[i + 1] = cumWordWeight[i] + wordWeights[i];
  }
  const totalWordWeight = cumWordWeight[tokens.length] || 1;

  // 5. Anchor internal punctuation clause breaks to real silence valleys monotonically
  interface ClauseAnchor {
    wordAfterIdx: number;
    pauseStartFrame: number;
    pauseEndFrame: number;
  }
  const anchors: ClauseAnchor[] = [];
  if (internalPauses.length > 0 && tokens.length >= 3) {
    let minPauseIdx = 0;
    for (let i = 0; i < tokens.length - 1; i++) {
      const tok = tokens[i];
      const isStrongBreak = /[.!?—]$/.test(tok);
      const isClauseBreak = /[,;:]$/.test(tok);
      if (!isStrongBreak && !isClauseBreak) continue;

      const expectedRatio = cumWordWeight[i + 1] / totalWordWeight;
      const maxDist = isStrongBreak ? 0.22 : 0.16;
      let bestIdx = -1;
      let bestScore = -Infinity;

      for (let p = minPauseIdx; p < internalPauses.length; p++) {
        const pause = internalPauses[p];
        const dist = Math.abs(pause.cumRatio - expectedRatio);
        if (dist > maxDist) continue;
        // Favor longer silence valleys closer to expected phonetic ratio
        const score = Math.min(pause.durationFrames, 60) * 0.04 - dist * 5.2;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = p;
        }
      }

      if (bestIdx !== -1) {
        const matched = internalPauses[bestIdx];
        anchors.push({
          wordAfterIdx: i + 1,
          pauseStartFrame: matched.startFrame,
          pauseEndFrame: matched.endFrame,
        });
        minPauseIdx = bestIdx + 1;
      }
    }
  }

  // Helper: invert cumActivity[fStart..fEnd] for target activity level -> fractional frame
  const invertActivityToFrame = (
    targetAct: number,
    fStart: number,
    fEnd: number,
  ): number => {
    if (fEnd <= fStart) return fStart;
    let lo = fStart;
    let hi = fEnd;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumActivity[mid] < targetAct) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const prevIdx = Math.max(fStart, lo - 1);
    const a0 = cumActivity[prevIdx];
    const a1 = cumActivity[lo];
    if (a1 > a0 + 1e-6) {
      const frac = Math.max(0, Math.min(1, (targetAct - a0) / (a1 - a0)));
      return prevIdx + frac * (lo - prevIdx);
    }
    return lo;
  };

  const frameToClipRatio = (frame: number): number => {
    const samplePos = frame * hopSize + winSize * 0.25;
    return Math.max(0, Math.min(1, samplePos / samples.length));
  };

  // 6. Map each independent clause's words strictly onto its active audio frames
  const clauses: Array<{
    wStart: number;
    wEnd: number;
    fStart: number;
    fEnd: number;
  }> = [];

  let curW = 0;
  let curF = firstActive;
  for (const a of anchors) {
    if (a.wordAfterIdx > curW && a.pauseStartFrame > curF) {
      clauses.push({
        wStart: curW,
        wEnd: a.wordAfterIdx,
        fStart: curF,
        fEnd: a.pauseStartFrame,
      });
      curW = a.wordAfterIdx;
      curF = a.pauseEndFrame;
    }
  }
  clauses.push({
    wStart: curW,
    wEnd: tokens.length,
    fStart: curF,
    fEnd: lastActive + 1,
  });

  const results: WordTiming[] = new Array(tokens.length);

  for (const clause of clauses) {
    const clauseWeightStart = cumWordWeight[clause.wStart];
    const clauseWeightSpan = Math.max(
      1e-6,
      cumWordWeight[clause.wEnd] - clauseWeightStart,
    );
    const actStart = cumActivity[clause.fStart];
    const actEnd = cumActivity[Math.min(numFrames, clause.fEnd)];
    const actSpan = actEnd - actStart;

    for (let i = clause.wStart; i < clause.wEnd; i++) {
      const relStart = (cumWordWeight[i] - clauseWeightStart) / clauseWeightSpan;
      const relEnd = (cumWordWeight[i + 1] - clauseWeightStart) / clauseWeightSpan;

      let fStartWord: number;
      let fEndWord: number;
      if (actSpan > 0.05) {
        fStartWord = invertActivityToFrame(
          actStart + relStart * actSpan,
          clause.fStart,
          Math.min(numFrames, clause.fEnd),
        );
        fEndWord = invertActivityToFrame(
          actStart + relEnd * actSpan,
          clause.fStart,
          Math.min(numFrames, clause.fEnd),
        );
      } else {
        const fSpan = Math.max(1, clause.fEnd - clause.fStart);
        fStartWord = clause.fStart + relStart * fSpan;
        fEndWord = clause.fStart + relEnd * fSpan;
      }

      const startRatio = frameToClipRatio(fStartWord);
      const endRatio = Math.max(
        Math.min(1, startRatio + 0.002),
        frameToClipRatio(fEndWord),
      );

      results[i] = {
        token: tokens[i],
        clean: tokens[i].replace(/[^a-zA-Z'-]/g, ''),
        index: i,
        startRatio,
        endRatio,
      };
    }
  }

  return results;
}

/**
 * Convenience wrapper that parses a 16-bit mono WAV byte buffer in ~1ms (without needing
 * AudioContext.decodeAudioData) and aligns karaoke word timings to its real waveform.
 */
export function alignWordTimingsToWavBytes(
  text: string,
  wavBytes: Uint8Array,
): WordTiming[] {
  const cleanText = stripLeadingSpeakerLabel(text);
  try {
    const parsed = parseWavBuffer(wavBytes);
    if (parsed.bitsPerSample === 16 && parsed.numChannels === 1 && parsed.pcmData.byteLength >= 320) {
      const samples = pcm16LeToFloat32(parsed.pcmData);
      return alignWordTimingsToPcm(cleanText, samples, parsed.sampleRate);
    }
  } catch {
    // Fall back cleanly if non-WAV or compressed bytes are passed
  }
  return computeWordTimings(cleanText);
}

/**
 * Maps playback progress (0..1) onto the active karaoke word index.
 * - Returns -1 during leading silence (before word 0 starts).
 * - Holds the just-spoken word cleanly across mid-sentence pauses instead of jumping early.
 */
export function getActiveWordIndexAtProgress(
  timings: WordTiming[],
  progress: number,
): number {
  if (timings.length === 0 || !Number.isFinite(progress) || progress < 0) {
    return -1;
  }
  const clamped = Math.min(0.9999, Math.max(0, progress));
  if (clamped < timings[0].startRatio) {
    return -1;
  }
  for (let i = 0; i < timings.length; i++) {
    const nextStart = i < timings.length - 1 ? timings[i + 1].startRatio : 1.0001;
    if (clamped >= timings[i].startRatio && clamped < nextStart) {
      return i;
    }
  }
  return timings.length - 1;
}

/**
 * Estimates fundamental frequency F0 (Hz) on a single audio frame via normalized
 * autocorrelation across human speech range (75Hz - 420Hz).
 */
function estimateFramePitchHz(
  samples: Float32Array,
  startIdx: number,
  frameSize: number,
  sampleRate: number,
  minEnergyRms: number,
): number | null {
  const endIdx = Math.min(samples.length, startIdx + frameSize);
  const len = endIdx - startIdx;
  if (len < Math.floor(sampleRate / 75)) return null;

  let energy = 0;
  for (let i = 0; i < len; i++) {
    const v = samples[startIdx + i];
    energy += v * v;
  }
  const rms = Math.sqrt(energy / len);
  if (rms < minEnergyRms) return null;

  const minLag = Math.max(1, Math.floor(sampleRate / 420));
  const maxLag = Math.min(len - 2, Math.floor(sampleRate / 75));
  if (maxLag <= minLag) return null;

  const count = maxLag - minLag + 1;
  const corrs = new Float64Array(count);
  let bestIdx = -1;
  let globalMaxCorr = 0;

  for (let idx = 0; idx < count; idx++) {
    const lag = minLag + idx;
    let cross = 0;
    let normA = 0;
    let normB = 0;
    const limit = len - lag;
    for (let i = 0; i < limit; i++) {
      const a = samples[startIdx + i];
      const b = samples[startIdx + i + lag];
      cross += a * b;
      normA += a * a;
      normB += b * b;
    }
    const denom = Math.sqrt(normA * normB);
    if (denom <= 1e-8) continue;
    const corr = cross / denom;
    corrs[idx] = corr;
    if (corr > globalMaxCorr) {
      globalMaxCorr = corr;
      bestIdx = idx;
    }
  }

  if (bestIdx === -1 || globalMaxCorr < 0.42) return null;

  // Prefer the first strong interior local peak to avoid octave-halving/sub-harmonic jumps
  const peakThreshold = globalMaxCorr * 0.88;
  let chosenIdx = bestIdx;
  for (let idx = 1; idx < count - 1; idx++) {
    const c = corrs[idx];
    if (c >= peakThreshold && c >= corrs[idx - 1] && c >= corrs[idx + 1]) {
      chosenIdx = idx;
      break;
    }
  }

  let refinedLag = minLag + chosenIdx;
  if (chosenIdx > 0 && chosenIdx < count - 1) {
    const prev = corrs[chosenIdx - 1];
    const curr = corrs[chosenIdx];
    const next = corrs[chosenIdx + 1];
    const denom = prev - 2 * curr + next;
    if (Math.abs(denom) > 1e-8) {
      const shift = Math.max(-0.5, Math.min(0.5, (0.5 * (prev - next)) / denom));
      refinedLag += shift;
    }
  }

  const f0 = sampleRate / refinedLag;
  return f0 >= 75 && f0 <= 420 ? f0 : null;
}

function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function percentileOf(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[idx];
}

function findStressPeaks(stress: number[]): number[] {
  const peaks: number[] = [];
  for (let i = 1; i < stress.length - 1; i++) {
    if (
      stress[i] >= 0.48 &&
      stress[i] >= stress[i - 1] &&
      stress[i] >= stress[i + 1]
    ) {
      if (peaks.length === 0 || i - peaks[peaks.length - 1] >= 4) {
        peaks.push(i);
      } else if (stress[i] > stress[peaks[peaks.length - 1]]) {
        peaks[peaks.length - 1] = i;
      }
    }
  }
  return peaks;
}

/**
 * Extracts speaker-normalized pitch (semitones relative to median F0) and stress/energy
 * contours from mono Float32 PCM audio so male/female/learner voices compare fairly.
 */
export function extractProsodyContour(
  samples: Float32Array,
  sampleRate: number,
  numBins = 48,
): ProsodyContour {
  if (samples.length === 0 || sampleRate <= 0 || numBins < 4) {
    return {
      numBins,
      pitchSt: new Array(numBins).fill(null),
      stress: new Array(numBins).fill(0),
      medianF0Hz: null,
      pitchRangeSt: 0,
      voicedRatio: 0,
      stressPeaks: [],
      durationSec: 0,
    };
  }

  const frameSize = Math.max(256, Math.round(sampleRate * 0.03)); // 30ms window
  const hopSize = Math.max(128, Math.round(sampleRate * 0.015)); // 15ms hop
  const rawFrameCount = Math.max(1, Math.floor((samples.length - frameSize) / hopSize) + 1);
  const rawRms = new Float32Array(rawFrameCount);

  for (let f = 0; f < rawFrameCount; f++) {
    const start = f * hopSize;
    let sum = 0;
    const end = Math.min(samples.length, start + frameSize);
    const n = Math.max(1, end - start);
    for (let i = start; i < end; i++) {
      sum += samples[i] * samples[i];
    }
    rawRms[f] = Math.sqrt(sum / n);
  }

  const rmsArray = Array.from(rawRms);
  const maxRms = Math.max(...rmsArray, 0.0001);
  const speechThreshold = Math.max(0.012, maxRms * 0.14);

  // Trim leading and trailing silence so native and user utterances align in time
  let firstActive = 0;
  let lastActive = rawFrameCount - 1;
  for (let i = 0; i < rawFrameCount; i++) {
    if (rawRms[i] >= speechThreshold) {
      firstActive = i;
      break;
    }
  }
  for (let i = rawFrameCount - 1; i >= firstActive; i--) {
    if (rawRms[i] >= speechThreshold) {
      lastActive = i;
      break;
    }
  }

  const activeStartSample = firstActive * hopSize;
  const activeEndSample = Math.min(samples.length, lastActive * hopSize + frameSize);
  const activeLen = Math.max(frameSize, activeEndSample - activeStartSample);
  const durationSec = Math.round((activeLen / sampleRate) * 100) / 100;

  const binF0Hz: Array<number | null> = new Array(numBins).fill(null);
  const rawStress: number[] = new Array(numBins).fill(0);
  const voicedF0: number[] = [];

  for (let b = 0; b < numBins; b++) {
    const centerRatio = (b + 0.5) / numBins;
    const winStart = Math.max(
      0,
      Math.min(
        samples.length - frameSize,
        Math.round(activeStartSample + centerRatio * activeLen - frameSize / 2),
      ),
    );
    const end = Math.min(samples.length, winStart + frameSize);
    let sum = 0;
    const count = Math.max(1, end - winStart);
    for (let i = winStart; i < end; i++) {
      sum += samples[i] * samples[i];
    }
    rawStress[b] = Math.sqrt(sum / count);

    const hz = estimateFramePitchHz(samples, winStart, frameSize, sampleRate, speechThreshold * 0.7);
    if (hz !== null) {
      binF0Hz[b] = hz;
      voicedF0.push(hz);
    }
  }

  // Smooth stress lightly with a 3-point kernel and normalize 0..1
  const smoothedStress = rawStress.map((v, i) => {
    const prev = rawStress[Math.max(0, i - 1)];
    const next = rawStress[Math.min(rawStress.length - 1, i + 1)];
    return prev * 0.2 + v * 0.6 + next * 0.2;
  });
  const stressMax = Math.max(...smoothedStress, 0.0001);
  const stress = smoothedStress.map((v) => Math.round((v / stressMax) * 1000) / 1000);

  const medianF0Hz = medianOf(voicedF0);
  const rawPitchSt: Array<number | null> = binF0Hz.map((hz) => {
    if (hz === null || medianF0Hz === null || medianF0Hz <= 0) return null;
    const st = 12 * Math.log2(hz / medianF0Hz);
    return Math.max(-8, Math.min(8, Math.round(st * 100) / 100));
  });

  // Gentle median-3 outlier smoothing for voiced pitch points
  const pitchSt = rawPitchSt.map((val, i) => {
    if (val === null) return null;
    const neighbors = [rawPitchSt[i - 1], val, rawPitchSt[i + 1]].filter(
      (x): x is number => x !== null,
    );
    return medianOf(neighbors);
  });

  const validSt = pitchSt.filter((v): v is number => v !== null);
  const p90 = percentileOf(validSt, 0.9);
  const p10 = percentileOf(validSt, 0.1);
  const pitchRangeSt = validSt.length >= 3 ? Math.round((p90 - p10) * 10) / 10 : 0;

  return {
    numBins,
    pitchSt,
    stress,
    medianF0Hz: medianF0Hz ? Math.round(medianF0Hz) : null,
    pitchRangeSt,
    voicedRatio: Math.round((validSt.length / numBins) * 100) / 100,
    stressPeaks: findStressPeaks(stress),
    durationSec,
  };
}

function pearsonCorrelation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  if (denom <= 1e-8) return 0;
  return Math.max(-1, Math.min(1, num / denom));
}

function computeTailSlope(pitchSt: Array<number | null>): number | null {
  const start = Math.floor(pitchSt.length * 0.72);
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = start; i < pitchSt.length; i++) {
    if (pitchSt[i] !== null) pts.push({ x: i, y: pitchSt[i]! });
  }
  if (pts.length < 3) return null;
  const first = pts[0].y;
  const last = pts[pts.length - 1].y;
  return last - first;
}

/**
 * Compares native and learner prosody contours (pitch melody + stress rhythm)
 * and produces a 0..100 visual match report with concrete Vietnamese coaching tips.
 */
export function compareProsodyContours(
  nativeContour: ProsodyContour,
  userContour: ProsodyContour,
): ProsodyComparisonReport {
  const stressCorr = pearsonCorrelation(nativeContour.stress, userContour.stress);
  const stressDiffAvg =
    nativeContour.stress.reduce((acc, v, i) => acc + Math.abs(v - (userContour.stress[i] ?? 0)), 0) /
    Math.max(1, nativeContour.stress.length);
  const stressScore = Math.round(
    Math.max(20, Math.min(100, (stressCorr + 1) * 32 + (1 - stressDiffAvg) * 36)),
  );

  // Compare pitch strictly on bins where both speaker & learner are voiced
  const sharedNative: number[] = [];
  const sharedUser: number[] = [];
  let absPitchDiffSum = 0;

  for (let i = 0; i < nativeContour.numBins; i++) {
    const np = nativeContour.pitchSt[i];
    const up = userContour.pitchSt[i];
    if (np !== null && up !== null) {
      sharedNative.push(np);
      sharedUser.push(up);
      absPitchDiffSum += Math.abs(np - up);
    }
  }

  let pitchCorr = 0;
  let pitchScore = 60;
  if (sharedNative.length >= 4) {
    pitchCorr = pearsonCorrelation(sharedNative, sharedUser);
    const meanStError = absPitchDiffSum / sharedNative.length;
    const errorPenalty = Math.min(45, meanStError * 8.5);
    pitchScore = Math.round(
      Math.max(18, Math.min(100, (pitchCorr + 1) * 34 + (32 - errorPenalty * 0.5))),
    );
  } else {
    pitchScore = Math.round(Math.max(25, Math.min(75, stressScore * 0.8)));
  }

  const overallScore = Math.round(stressScore * 0.52 + pitchScore * 0.48);

  const nativeSlope = computeTailSlope(nativeContour.pitchSt);
  const userSlope = computeTailSlope(userContour.pitchSt);
  let endingIntonationMatch: boolean | null = null;
  if (nativeSlope !== null && userSlope !== null) {
    const nDir = Math.abs(nativeSlope) < 0.8 ? 0 : nativeSlope > 0 ? 1 : -1;
    const uDir = Math.abs(userSlope) < 0.8 ? 0 : userSlope > 0 ? 1 : -1;
    endingIntonationMatch = nDir === uDir || Math.abs(nativeSlope - userSlope) < 1.8;
  }

  const feedbackVi: string[] = [];
  if (userContour.pitchRangeSt > 0 && nativeContour.pitchRangeSt > 0) {
    if (userContour.pitchRangeSt < nativeContour.pitchRangeSt * 0.6) {
      feedbackVi.push(
        `Ngữ điệu hơi đều (${userContour.pitchRangeSt} st so với ${nativeContour.pitchRangeSt} st bản ngữ). Hãy nhấn cao và hạ giọng rõ hơn ở từ khóa chính.`,
      );
    } else if (userContour.pitchRangeSt > nativeContour.pitchRangeSt * 1.55) {
      feedbackVi.push(
        'Độ lên xuống giọng khá mạnh — giữ nhịp tự nhiên và thả lỏng hơn ở các từ chức năng (the, to, of).',
      );
    }
  }

  if (endingIntonationMatch === false && nativeSlope !== null) {
    feedbackVi.push(
      nativeSlope > 0.8
        ? 'Cuối câu gốc lên giọng nhẹ (câu hỏi/gợi mở), thử nâng nhẹ cao độ ở âm tiết cuối.'
        : 'Cuối câu gốc hạ giọng xuống dứt khoát (câu trần thuật), thử hạ nhẹ giọng ở từ cuối.',
    );
  }

  if (stressScore >= 78) {
    feedbackVi.push('Nhịp nhấn trọng âm và khoảng nghỉ rất sát bản ngữ!');
  } else if (stressScore < 58) {
    feedbackVi.push(
      'Nhìn hàng cột trọng âm bên dưới: tăng lực và độ dài ở các cột xanh cao, đọc lướt nhanh hơn ở khoảng thấp.',
    );
  }

  if (feedbackVi.length === 0) {
    feedbackVi.push(
      'Cao độ và nhịp câu tương đối cân bằng. Nhại thêm 1–2 lượt theo highlight karaoke để mượt hơn.',
    );
  }

  return {
    overallScore,
    pitchScore,
    stressScore,
    pitchCorrelation: Math.round(pitchCorr * 100) / 100,
    stressCorrelation: Math.round(stressCorr * 100) / 100,
    endingIntonationMatch,
    nativeRangeSt: nativeContour.pitchRangeSt,
    userRangeSt: userContour.pitchRangeSt,
    feedbackVi,
    nativeContour,
    userContour,
  };
}
