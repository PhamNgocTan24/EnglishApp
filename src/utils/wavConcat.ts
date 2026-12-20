export type PodcastDurationPreset = '1m' | '3m' | '5m';

export interface PodcastPresetConfig {
  preset: PodcastDurationPreset;
  labelVi: string;
  approxMinutesLabel: string;
  targetLines: number;
  targetVocabCount: number;
  vocabCountLabelVi: string;
  wordsPerLineRange: [number, number];
  defaultLineDurationSec: number;
}

export const PODCAST_PRESETS: Record<PodcastDurationPreset, PodcastPresetConfig> = {
  '1m': {
    preset: '1m',
    labelVi: 'Ngắn (~1 phút)',
    approxMinutesLabel: '~1 phút',
    targetLines: 8,
    targetVocabCount: 6,
    vocabCountLabelVi: '5–6 từ',
    wordsPerLineRange: [12, 20],
    defaultLineDurationSec: 7,
  },
  '3m': {
    preset: '3m',
    labelVi: 'Trung bình (~3 phút)',
    approxMinutesLabel: '~3 phút',
    targetLines: 16,
    targetVocabCount: 10,
    vocabCountLabelVi: '10 từ',
    wordsPerLineRange: [22, 32],
    defaultLineDurationSec: 11,
  },
  '5m': {
    preset: '5m',
    labelVi: 'Dài (~5 phút)',
    approxMinutesLabel: '~5 phút',
    targetLines: 24,
    targetVocabCount: 15,
    vocabCountLabelVi: '15 từ',
    wordsPerLineRange: [26, 38],
    defaultLineDurationSec: 13,
  },
};

export function resolvePodcastPreset(raw?: string): PodcastPresetConfig {
  if (raw === '3m') return PODCAST_PRESETS['3m'];
  if (raw === '5m') return PODCAST_PRESETS['5m'];
  return PODCAST_PRESETS['1m'];
}

interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  pcmData: Uint8Array;
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    bytes[offset + i] = text.charCodeAt(i);
  }
}

/**
 * Parses a standard RIFF/WAVE buffer (handles arbitrary chunks such as LIST/JUNK before data).
 */
export function parseWavBuffer(wav: Uint8Array): ParsedWav {
  if (wav.length < 44 || readAscii(wav, 0, 4) !== 'RIFF' || readAscii(wav, 8, 4) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header');
  }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = readAscii(wav, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= wav.length) {
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, wav.length - bodyStart);
      break;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary)
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0) {
    throw new Error('WAV data chunk not found');
  }

  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    pcmData: wav.subarray(dataStart, dataStart + dataSize),
  };
}

/**
 * Creates a valid 44-byte RIFF/WAVE file from raw PCM payload bytes.
 */
export function buildWavFromPcm(
  pcmChunks: Uint8Array[],
  sampleRate = 24000,
  numChannels = 1,
  bitsPerSample = 16,
): Uint8Array {
  const totalPcmBytes = pcmChunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(44 + totalPcmBytes);
  const view = new DataView(out.buffer);

  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM audio format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, totalPcmBytes, true);

  let cursor = 44;
  for (const chunk of pcmChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/**
 * Concatenates multiple WAV segments (same PCM format from Gemini 3.8 TTS)
 * with a clean natural silence gap (default 320ms) between segments.
 */
export function concatenateWavBuffers(
  wavBuffers: Uint8Array[],
  gapMsBetweenSegments = 320,
): { wav: Uint8Array; durationSec: number } {
  if (wavBuffers.length === 0) {
    throw new Error('Cannot concatenate empty WAV buffer list');
  }

  const parsed = wavBuffers.map(parseWavBuffer);
  const { sampleRate, numChannels, bitsPerSample } = parsed[0];
  const bytesPerSampleFrame = (numChannels * bitsPerSample) / 8;
  const gapFrames = Math.max(0, Math.round((sampleRate * gapMsBetweenSegments) / 1000));
  const silenceGap = gapFrames > 0 ? new Uint8Array(gapFrames * bytesPerSampleFrame) : null;

  const chunks: Uint8Array[] = [];
  for (let i = 0; i < parsed.length; i++) {
    chunks.push(parsed[i].pcmData);
    if (silenceGap && i < parsed.length - 1) {
      chunks.push(silenceGap);
    }
  }

  const wav = buildWavFromPcm(chunks, sampleRate, numChannels, bitsPerSample);
  const totalPcmBytes = wav.length - 44;
  const durationSec = Math.round(totalPcmBytes / (sampleRate * bytesPerSampleFrame));

  return { wav, durationSec };
}

/**
 * Splits dialogue lines into compact TTS segments (default 6 lines per segment)
 * so multi-minute 16–24 turn podcasts synthesize reliably with live progress.
 */
export function chunkDialogueForTts<T>(lines: T[], linesPerSegment = 6): T[][] {
  const size = Math.max(1, Math.floor(linesPerSegment));
  const segments: T[][] = [];
  for (let i = 0; i < lines.length; i += size) {
    segments.push(lines.slice(i, i + size));
  }
  return segments;
}
