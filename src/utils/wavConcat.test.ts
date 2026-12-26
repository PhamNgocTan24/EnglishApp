import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWavFromPcm,
  chunkDialogueForTts,
  clampWordCountForPreset,
  concatenateWavBuffers,
  parseWavBuffer,
  resolveDurationPresetForWordCount,
  resolvePodcastPreset,
  resolveTargetLinesForWordCount,
} from './wavConcat.ts';

test('resolvePodcastPreset maps 1m, 3m, and 5m+ with linked word-count ranges', () => {
  assert.equal(resolvePodcastPreset('1m').targetLines, 8);
  assert.equal(resolvePodcastPreset('1m').targetVocabCount, 6);
  assert.equal(resolvePodcastPreset('1m').minVocabCount, 3);
  assert.equal(resolvePodcastPreset('1m').maxVocabCount, 8);
  assert.equal(resolvePodcastPreset('3m').targetLines, 16);
  assert.equal(resolvePodcastPreset('3m').targetVocabCount, 15);
  assert.equal(resolvePodcastPreset('3m').minVocabCount, 9);
  assert.equal(resolvePodcastPreset('3m').maxVocabCount, 15);
  assert.equal(resolvePodcastPreset('5m').targetLines, 24);
  assert.equal(resolvePodcastPreset('5m').minVocabCount, 16);
  assert.equal(resolvePodcastPreset('5m').maxVocabCount, 30);
  assert.equal(resolvePodcastPreset('unknown').preset, '1m');

  assert.equal(resolveDurationPresetForWordCount(5), '1m');
  assert.equal(resolveDurationPresetForWordCount(15), '3m');
  assert.equal(resolveDurationPresetForWordCount(25), '5m');
  assert.equal(clampWordCountForPreset(20, '1m'), 8);
  assert.equal(clampWordCountForPreset(4, '3m'), 9);
  assert.equal(clampWordCountForPreset(10, '5m'), 16);
  assert.equal(resolveTargetLinesForWordCount('5m', 28), 30);
});

test('chunkDialogueForTts defaults to 10-turn segments (1 call for 1m, 2 for 3m, 3 for 5m+)', () => {
  const shortLines = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
  assert.deepEqual(
    chunkDialogueForTts(shortLines).map((s) => s.length),
    [10],
  );

  const medLines = Array.from({ length: 16 }, (_, i) => ({ id: i + 1 }));
  assert.deepEqual(
    chunkDialogueForTts(medLines).map((s) => s.length),
    [10, 6],
  );

  const longLines = Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
  const segments = chunkDialogueForTts(longLines);
  assert.equal(segments.length, 3);
  assert.deepEqual(
    segments.map((s) => s.length),
    [10, 10, 10],
  );
});

test('concatenateWavBuffers merges two valid 24kHz WAV clips with silence gap cleanly', () => {
  // 1 second of 24kHz 16-bit mono PCM = 48,000 bytes
  const pcm1 = new Uint8Array(48000).fill(7);
  const pcm2 = new Uint8Array(48000).fill(9);
  const wav1 = buildWavFromPcm([pcm1], 24000, 1, 16);
  const wav2 = buildWavFromPcm([pcm2], 24000, 1, 16);

  const { wav, durationSec } = concatenateWavBuffers([wav1, wav2], 500);
  const parsed = parseWavBuffer(wav);

  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.numChannels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  // 1s + 0.5s gap + 1s = 2.5s -> 120,000 PCM bytes
  assert.equal(parsed.pcmData.length, 120000);
  assert.equal(durationSec, 3); // Math.round(2.5) === 3
  assert.equal(parsed.pcmData[0], 7);
  assert.equal(parsed.pcmData[48000], 0); // silence gap
  assert.equal(parsed.pcmData[72000], 9);
});
