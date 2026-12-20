import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWavFromPcm,
  chunkDialogueForTts,
  concatenateWavBuffers,
  parseWavBuffer,
  resolvePodcastPreset,
} from './wavConcat.ts';

test('resolvePodcastPreset maps 1m, 3m, and 5m within Firestore 24-line and 15-word caps', () => {
  assert.equal(resolvePodcastPreset('1m').targetLines, 8);
  assert.equal(resolvePodcastPreset('1m').targetVocabCount, 6);
  assert.equal(resolvePodcastPreset('3m').targetLines, 16);
  assert.equal(resolvePodcastPreset('3m').targetVocabCount, 10);
  assert.equal(resolvePodcastPreset('5m').targetLines, 24);
  assert.equal(resolvePodcastPreset('5m').targetVocabCount, 15);
  assert.equal(resolvePodcastPreset('unknown').preset, '1m');
});

test('chunkDialogueForTts splits 24-turn 5-minute podcast into 4 segments of 6 turns', () => {
  const lines = Array.from({ length: 24 }, (_, i) => ({ id: i + 1 }));
  const segments = chunkDialogueForTts(lines, 6);
  assert.equal(segments.length, 4);
  assert.deepEqual(
    segments.map((s) => s.length),
    [6, 6, 6, 6],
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
