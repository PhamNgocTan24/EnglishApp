import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMicroFades,
  computeBatchLineSampleRanges,
  detectSilenceValleys,
  estimateSpeechWeight,
  slicePcmByLineRanges,
  splitBatchPcmIntoLines,
} from './audioBatchSplit';
import {
  buildWavFromPcm,
  concatenateWavBuffers,
  parseWavBuffer,
} from './wavConcat';

/**
 * Generates synthetic mono 16-bit LE PCM containing alternating 440Hz tone bursts
 * (simulating spoken lines) and 0-amplitude silence gaps (simulating turn pauses).
 */
function buildMockBatchPcm(
  segments: Array<{ type: 'speech' | 'silence'; durationMs: number; amplitude?: number }>,
  sampleRate = 24000,
): Uint8Array {
  const totalSamples = segments.reduce(
    (sum, seg) => sum + Math.round((seg.durationMs * sampleRate) / 1000),
    0,
  );
  const bytes = new Uint8Array(totalSamples * 2);
  const view = new DataView(bytes.buffer);

  let sampleOffset = 0;
  for (const seg of segments) {
    const count = Math.round((seg.durationMs * sampleRate) / 1000);
    const amp = seg.amplitude ?? 9000;
    for (let i = 0; i < count; i++) {
      const val =
        seg.type === 'speech'
          ? Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / sampleRate))
          : 0;
      view.setInt16((sampleOffset + i) * 2, val, true);
    }
    sampleOffset += count;
  }
  return bytes;
}

describe('audioBatchSplit DSP helpers', () => {
  it('estimates larger speech weight for longer and punctuated sentences', () => {
    const shortW = estimateSpeechWeight('Hi!');
    const longW = estimateSpeechWeight(
      'We should definitely collaborate closely before the quarterly deadline, right?',
    );
    assert.ok(longW > shortW * 3, `Expected ${longW} > ${shortW * 3}`);
  });

  it('detects internal silence valleys between spoken bursts accurately', () => {
    const sampleRate = 24000;
    const pcm = buildMockBatchPcm(
      [
        { type: 'speech', durationMs: 900 },
        { type: 'silence', durationMs: 400 },
        { type: 'speech', durationMs: 1400 },
        { type: 'silence', durationMs: 420 },
        { type: 'speech', durationMs: 800 },
      ],
      sampleRate,
    );

    const valleys = detectSilenceValleys(pcm, sampleRate, 120);
    assert.equal(valleys.length, 2);

    const firstMidMs = (valleys[0].midSample / sampleRate) * 1000;
    const secondMidMs = (valleys[1].midSample / sampleRate) * 1000;
    assert.ok(firstMidMs >= 950 && firstMidMs <= 1250, `firstMidMs=${firstMidMs}`);
    assert.ok(secondMidMs >= 2750 && secondMidMs <= 3080, `secondMidMs=${secondMidMs}`);
  });

  it('splits a 3-line batch PCM cleanly into 3 aligned segments with proportional lengths', () => {
    const sampleRate = 24000;
    const lines = [
      'Good morning Alex.',
      'We really need to prioritize the client presentation before Friday afternoon.',
      'Sounds good, let us start.',
    ];

    const pcm = buildMockBatchPcm(
      [
        { type: 'silence', durationMs: 120 },
        { type: 'speech', durationMs: 900 },
        { type: 'silence', durationMs: 400 },
        { type: 'speech', durationMs: 2200 },
        { type: 'silence', durationMs: 400 },
        { type: 'speech', durationMs: 1100 },
        { type: 'silence', durationMs: 120 },
      ],
      sampleRate,
    );

    const clips = splitBatchPcmIntoLines(pcm, lines, sampleRate);
    assert.equal(clips.length, 3);

    const durationsMs = clips.map((c) => ((c.byteLength / 2) / sampleRate) * 1000);
    // Middle sentence is longest; all three should be cleanly aligned without truncation
    assert.ok(durationsMs[0] >= 850 && durationsMs[0] <= 1450, `d0=${durationsMs[0]}`);
    assert.ok(durationsMs[1] >= 2050 && durationsMs[1] <= 2750, `d1=${durationsMs[1]}`);
    assert.ok(durationsMs[2] >= 1000 && durationsMs[2] <= 1650, `d2=${durationsMs[2]}`);
  });

  it('slices a concatenated multi-chunk Podcast WAV using exact per-chunk sample ranges', () => {
    const sampleRate = 24000;
    const gapMs = 300;
    const seg1Pcm = buildMockBatchPcm(
      [
        { type: 'speech', durationMs: 800 },
        { type: 'silence', durationMs: 360 },
        { type: 'speech', durationMs: 1200 },
      ],
      sampleRate,
    );
    const seg2Pcm = buildMockBatchPcm(
      [
        { type: 'speech', durationMs: 1500 },
        { type: 'silence', durationMs: 360 },
        { type: 'speech', durationMs: 700 },
      ],
      sampleRate,
    );

    const wav1 = buildWavFromPcm([seg1Pcm], sampleRate, 1, 16);
    const wav2 = buildWavFromPcm([seg2Pcm], sampleRate, 1, 16);
    const seg1Ranges = computeBatchLineSampleRanges(seg1Pcm, ['Hi Alex.', 'Let us finalize the deck.'], sampleRate);
    const seg2Ranges = computeBatchLineSampleRanges(seg2Pcm, ['We should review every key slide together.', 'Agreed.'], sampleRate);

    const seg1Samples = seg1Pcm.byteLength / 2;
    const gapSamples = Math.round((sampleRate * gapMs) / 1000);
    const combinedRanges = [
      ...seg1Ranges,
      ...seg2Ranges.map((r) => ({
        startSample: seg1Samples + gapSamples + r.startSample,
        endSample: seg1Samples + gapSamples + r.endSample,
      })),
    ];

    const { wav: fullPodcastWav } = concatenateWavBuffers([wav1, wav2], gapMs);
    const parsedFull = parseWavBuffer(fullPodcastWav);
    const sliced = slicePcmByLineRanges(parsedFull.pcmData, combinedRanges, parsedFull.sampleRate);

    assert.equal(sliced.length, 4);
    const durs = sliced.map((s) => ((s.byteLength / 2) / sampleRate) * 1000);
    assert.ok(durs[0] >= 750 && durs[0] <= 1250, `d0=${durs[0]}`);
    assert.ok(durs[1] >= 1150 && durs[1] <= 1650, `d1=${durs[1]}`);
    assert.ok(durs[2] >= 1450 && durs[2] <= 1950, `d2=${durs[2]}`);
    assert.ok(durs[3] >= 650 && durs[3] <= 1150, `d3=${durs[3]}`);
  });

  it('applies linear micro-fades to eliminate edge clicks', () => {
    const sampleRate = 24000;
    const flat = new Uint8Array(2400 * 2); // 100ms
    const view = new DataView(flat.buffer);
    for (let i = 0; i < 2400; i++) {
      view.setInt16(i * 2, 10000, true);
    }

    const faded = applyMicroFades(flat, sampleRate, 10);
    const outView = new DataView(faded.buffer);
    assert.equal(outView.getInt16(0, true), 0);
    assert.equal(outView.getInt16((2400 - 1) * 2, true), 0);
    assert.equal(outView.getInt16(1200 * 2, true), 10000);
  });

  it('handles 1-line and fallback no-silence buffers without throwing', () => {
    const sampleRate = 24000;
    const single = buildMockBatchPcm([{ type: 'speech', durationMs: 600 }], sampleRate);
    const singleRes = splitBatchPcmIntoLines(single, ['Hello world.'], sampleRate);
    assert.equal(singleRes.length, 1);
    assert.equal(singleRes[0].byteLength, single.byteLength);

    const continuous = buildMockBatchPcm([{ type: 'speech', durationMs: 2400 }], sampleRate);
    const fallbackRes = splitBatchPcmIntoLines(
      continuous,
      ['First sentence here.', 'Second sentence here.', 'Third sentence here.'],
      sampleRate,
    );
    assert.equal(fallbackRes.length, 3);
    for (const seg of fallbackRes) {
      assert.ok(seg.byteLength > 0);
    }
  });

  it('splits a 10-line shadowing batch PCM cleanly into 10 accurately aligned clips', () => {
    const sampleRate = 24000;
    const lines = [
      'Morning Maya! Did you get a chance to review our sprint roadmap?',
      'Yes, I went through it right after coffee.',
      'Awesome, we really need to prioritize the mobile onboarding flow first.',
      'Totally agree, users drop off right before the verification screen.',
      'Let us delegate the copy updates to Linh today.',
      'Good call! Should we also schedule a quick check-in with the QA team?',
      'Definitely, maybe around three o clock after the design sync.',
      'Works for me, I will send out the calendar invite now.',
      'Thanks Maya, this is going to save us hours next week.',
      'Anytime Alex, let us make this release super smooth!',
    ];
    // Synthetic speech durations roughly proportional to each sentence's spoken weight
    const targetSpeechMs = [1800, 1200, 2000, 1900, 1400, 2100, 1850, 1500, 1650, 1450];
    const segments: Array<{ type: 'speech' | 'silence'; durationMs: number }> = [
      { type: 'silence', durationMs: 140 },
    ];
    for (let i = 0; i < targetSpeechMs.length; i++) {
      segments.push({ type: 'speech', durationMs: targetSpeechMs[i] });
      if (i < targetSpeechMs.length - 1) {
        segments.push({ type: 'silence', durationMs: 420 });
      }
    }
    segments.push({ type: 'silence', durationMs: 140 });

    const pcm = buildMockBatchPcm(segments, sampleRate);
    const clips = splitBatchPcmIntoLines(pcm, lines, sampleRate);
    assert.equal(clips.length, 10);

    for (let i = 0; i < 10; i++) {
      const actualMs = ((clips[i].byteLength / 2) / sampleRate) * 1000;
      const expectedMs = targetSpeechMs[i];
      // Allow +/- 550ms for safety padding & turn pause midpoint inclusion
      assert.ok(
        actualMs >= expectedMs - 250 && actualMs <= expectedMs + 650,
        `Line ${i + 1} duration mismatch: actual=${actualMs.toFixed(0)}ms expected~${expectedMs}ms`,
      );
    }
  });
});
