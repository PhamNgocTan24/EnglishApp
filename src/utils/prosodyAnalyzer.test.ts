import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignWordTimingsToPcm,
  alignWordTimingsToWavBytes,
  compareProsodyContours,
  computeWordTimings,
  extractProsodyContour,
  getActiveWordIndexAtProgress,
} from './prosodyAnalyzer';
import { buildWavFromPcm } from './wavConcat';

function buildPitchGlideSamples(
  durationSec: number,
  sampleRate: number,
  f0Start: number,
  f0End: number,
  amplitudeFn?: (progress: number) => number,
): Float32Array {
  const n = Math.round(durationSec * sampleRate);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const p = i / Math.max(1, n - 1);
    const freq = f0Start + (f0End - f0Start) * p;
    phase += (2 * Math.PI * freq) / sampleRate;
    const amp = amplitudeFn ? amplitudeFn(p) : 0.45;
    out[i] = Math.sin(phase) * amp;
  }
  return out;
}

describe('prosodyAnalyzer karaoke timing and pitch/stress DSP', () => {
  it('computes monotonically covering word timings spanning 0 to 1', () => {
    const timings = computeWordTimings('We should definitely review the slides before Friday.');
    assert.equal(timings.length, 8);
    assert.equal(timings[0].startRatio, 0);
    assert.equal(timings[timings.length - 1].endRatio, 1);
    for (let i = 1; i < timings.length; i++) {
      assert.ok(timings[i].startRatio === timings[i - 1].endRatio);
      assert.ok(timings[i].endRatio > timings[i].startRatio);
    }
    assert.equal(getActiveWordIndexAtProgress(timings, 0.01), 0);
    assert.equal(getActiveWordIndexAtProgress(timings, 0.99), timings.length - 1);
    assert.equal(getActiveWordIndexAtProgress(timings, -1), -1);
  });

  it('aligns karaoke words to real audio waveform (trims leading/trailing silence and freezes across mid-sentence pauses)', () => {
    const sr = 24000;
    // Construct a 3.0s clip:
    // 0.00s - 0.50s: leading silence
    // 0.50s - 0.90s: Clause 1 speech ("Morning!")
    // 0.90s - 1.50s: 600ms silence pause after exclamation mark
    // 1.50s - 2.50s: Clause 2 speech ("Did you check our budget?")
    // 2.50s - 3.00s: trailing silence
    const totalSamples = sr * 3;
    const samples = new Float32Array(totalSamples);
    const fillTone = (startSec: number, endSec: number, freq: number) => {
      const s = Math.round(startSec * sr);
      const e = Math.round(endSec * sr);
      for (let i = s; i < e; i++) {
        samples[i] = Math.sin((2 * Math.PI * freq * i) / sr) * 0.4;
      }
    };
    fillTone(0.5, 0.9, 190);
    fillTone(1.5, 2.5, 210);

    const text = 'Morning! Did you check our budget?';
    const timings = alignWordTimingsToPcm(text, samples, sr);
    assert.equal(timings.length, 6);

    // Leading silence (0.0s..0.4s => ratio 0..0.133) must NOT light word 0 prematurely
    assert.ok(timings[0].startRatio >= 0.14 && timings[0].startRatio <= 0.19, `word 0 startRatio=${timings[0].startRatio}`);
    assert.equal(getActiveWordIndexAtProgress(timings, 0.05), -1);

    // At 0.65s (ratio 0.217), word 0 ("Morning!") must be active
    assert.equal(getActiveWordIndexAtProgress(timings, 0.65 / 3), 0);

    // During the 600ms pause (1.20s => ratio 0.40), highlight must HOLD on "Morning!" and NOT jump early to "Did"
    assert.equal(getActiveWordIndexAtProgress(timings, 1.2 / 3), 0);

    // Right after Clause 2 begins at 1.55s (ratio 0.517), word 1 ("Did") must activate!
    assert.ok(timings[1].startRatio >= 0.48 && timings[1].startRatio <= 0.53, `word 1 startRatio=${timings[1].startRatio}`);
    assert.equal(getActiveWordIndexAtProgress(timings, 1.55 / 3), 1);

    // Final word ("budget?") must finish near 2.50s (ratio ~0.833), well before trailing silence ends at 1.0
    const last = timings[timings.length - 1];
    assert.ok(last.endRatio <= 0.87 && last.endRatio >= 0.78, `last word endRatio=${last.endRatio}`);

    // Verify alignWordTimingsToWavBytes produces equivalent timings from a real 16-bit WAV buffer
    const pcm16 = new Uint8Array(totalSamples * 2);
    const dv = new DataView(pcm16.buffer);
    for (let i = 0; i < totalSamples; i++) {
      dv.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), true);
    }
    const wavBytes = buildWavFromPcm([pcm16], sr, 1, 16);
    const wavTimings = alignWordTimingsToWavBytes('Alex: ' + text, wavBytes);
    assert.equal(wavTimings.length, 6);
    assert.equal(wavTimings[0].token, 'Morning!');
    assert.ok(Math.abs(wavTimings[1].startRatio - timings[1].startRatio) < 0.02);
  });

  it('normalizes male and female pitch contours cleanly in semitones', () => {
    const sr = 16000;
    const femaleNative = buildPitchGlideSamples(1.2, sr, 200, 280); // rising +5.8 st
    const maleLearner = buildPitchGlideSamples(1.2, sr, 100, 140); // same rising contour, 1 octave lower

    const nativeContour = extractProsodyContour(femaleNative, sr, 32);
    const userContour = extractProsodyContour(maleLearner, sr, 32);
    const report = compareProsodyContours(nativeContour, userContour);

    assert.ok(report.pitchScore >= 85, `Expected high pitch match, got ${report.pitchScore}`);
    assert.equal(report.endingIntonationMatch, true);
    assert.ok(report.overallScore >= 85, `Expected high overall score, got ${report.overallScore}`);
  });

  it('flags mismatched ending intonation when native rises and learner falls', () => {
    const sr = 16000;
    const risingNative = buildPitchGlideSamples(1.2, sr, 160, 230);
    const fallingLearner = buildPitchGlideSamples(1.2, sr, 230, 150);

    const report = compareProsodyContours(
      extractProsodyContour(risingNative, sr, 32),
      extractProsodyContour(fallingLearner, sr, 32),
    );
    assert.equal(report.endingIntonationMatch, false);
    assert.ok(
      report.feedbackVi.some((tip) => tip.includes('lên giọng')),
      'Expected rising-ending feedback tip',
    );
  });
});
