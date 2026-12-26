export type EnglishAccent = 'en-US' | 'en-GB';
export type TtsVoiceName = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';

export interface VoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
  default?: boolean;
}

/**
 * Strips leading speaker labels (e.g. "Alex:", "**Maya:**", "Speaker 1:", "[Alex]")
 * so TTS engines never read character names aloud before a dialogue turn.
 */
export function stripLeadingSpeakerLabel(text: string): string {
  return text
    .trim()
    .replace(
      /^\*{1,2}\s*(?:alex|maya|sam|speaker\s*\d*|host\s*\d*)\s*[:\-–—]?\s*\*{1,2}\s*[:\-–—]?\s*/i,
      '',
    )
    .replace(/^\[\s*(?:alex|maya|sam|speaker\s*\d*|host\s*\d*)\s*\]\s*[:\-–—]?\s*/i, '')
    .replace(/^(?:alex|maya|sam|speaker\s*\d+|host\s*\d*)\s*[:\-–—]\s*/i, '')
    .replace(/^(?:a|b)\s*:\s*/i, '')
    .trim();
}

/**
 * Deterministic normalized cache key shared across L1 Hot RAM, L2 IndexedDB,
 * L3 Server Warm Cache, and Shadowing cached-line counters.
 */
export function buildTtsCacheKey(
  accent: EnglishAccent,
  voice: TtsVoiceName,
  text: string,
): string {
  const cleanText = stripLeadingSpeakerLabel(text).toLowerCase().replace(/\s+/g, ' ');
  return `v3::${accent}::${voice}::${cleanText}`;
}

/**
 * Aligns streaming raw 16-bit PCM chunks across arbitrary network chunk boundaries.
 * Because each sample is 2 bytes (Int16LE), an odd-length chunk carries its trailing byte
 * into the next chunk so Web Audio never decodes misaligned samples (zero clicks/static).
 */
export function splitAlignedInt16Pcm(
  incoming: Uint8Array,
  carryByte: number | null,
): { alignedBytes: Uint8Array; nextCarry: number | null } {
  if (incoming.byteLength === 0) {
    return { alignedBytes: new Uint8Array(0), nextCarry: carryByte };
  }

  const totalLen = incoming.byteLength + (carryByte !== null ? 1 : 0);
  if (totalLen < 2) {
    return {
      alignedBytes: new Uint8Array(0),
      nextCarry: carryByte !== null ? carryByte : incoming[0],
    };
  }

  const alignedLen = totalLen - (totalLen % 2);
  const alignedBytes = new Uint8Array(alignedLen);

  let writeOffset = 0;
  let readOffset = 0;
  if (carryByte !== null) {
    alignedBytes[0] = carryByte;
    writeOffset = 1;
  }

  const copyLen = alignedLen - writeOffset;
  alignedBytes.set(incoming.subarray(readOffset, readOffset + copyLen), writeOffset);

  const hasTrailing = totalLen % 2 === 1;
  const nextCarry = hasTrailing ? incoming[incoming.byteLength - 1] : null;
  return { alignedBytes, nextCarry };
}

/**
 * Converts aligned little-endian signed 16-bit PCM bytes into Float32 samples in [-1.0, 1.0]
 * ready for Web Audio API AudioBuffer channel buffers.
 */
export function pcm16LeToFloat32(alignedBytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(alignedBytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  if (sampleCount === 0) return out;

  const view = new DataView(
    alignedBytes.buffer,
    alignedBytes.byteOffset,
    sampleCount * 2,
  );
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true);
    out[i] = sample < 0 ? sample / 32768 : sample / 32767;
  }
  return out;
}

const PREMIUM_US_PATTERNS = [
  /google us english/i,
  /microsoft.*(aria|jenny|guy|ana).*natural/i,
  /microsoft.*(aria|jenny|guy)/i,
  /samantha/i,
  /ava.*enhanced|ava.*premium|ava/i,
  /allison/i,
  /alex\b/i,
  /natural/i,
  /neural/i,
];

const PREMIUM_GB_PATTERNS = [
  /google uk english/i,
  /microsoft.*(sonia|libby|ryan|maisie).*natural/i,
  /microsoft.*(sonia|libby|ryan)/i,
  /daniel/i,
  /serena/i,
  /martha/i,
  /kate/i,
  /natural/i,
  /neural/i,
];

const LOW_QUALITY_VOICE_PATTERN = /(espeak|festival|compact|fred|albert|whisper|trinoids|zarvox)/i;

/**
 * Ranks available browser SpeechSynthesis voices for the desired accent (en-US / en-GB),
 * prioritizing modern natural/neural voices over robotic legacy voices.
 */
export function rankBrowserVoices<T extends VoiceLike>(
  voices: T[],
  accent: EnglishAccent,
): T | null {
  if (!voices || voices.length === 0) return null;

  const targetLang = accent.toLowerCase();
  const patterns = accent === 'en-GB' ? PREMIUM_GB_PATTERNS : PREMIUM_US_PATTERNS;

  let bestVoice: T | null = null;
  let bestScore = -Infinity;

  for (const voice of voices) {
    const langLower = (voice.lang || '').toLowerCase().replace('_', '-');
    if (!langLower.startsWith('en')) continue;

    let score = 0;
    if (langLower === targetLang) {
      score += 100;
    } else if (langLower.startsWith(targetLang)) {
      score += 85;
    } else if (accent === 'en-GB' && (langLower === 'en-au' || langLower === 'en-ie')) {
      score += 35;
    } else {
      score += 15;
    }

    const name = voice.name || '';
    for (let i = 0; i < patterns.length; i++) {
      if (patterns[i].test(name)) {
        score += 60 - i * 4;
        break;
      }
    }

    if (LOW_QUALITY_VOICE_PATTERN.test(name)) {
      score -= 80;
    }
    if (voice.localService) {
      score += 4;
    }
    if (voice.default && langLower.startsWith(targetLang)) {
      score += 3;
    }

    if (score > bestScore) {
      bestScore = score;
      bestVoice = voice;
    }
  }

  return bestVoice;
}
