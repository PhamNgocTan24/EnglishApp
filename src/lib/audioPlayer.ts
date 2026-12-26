import {
  buildTtsCacheKey,
  pcm16LeToFloat32,
  rankBrowserVoices,
  splitAlignedInt16Pcm,
  stripLeadingSpeakerLabel,
  type EnglishAccent,
  type TtsVoiceName,
} from '../utils/audioHelpers';
import { buildWavFromPcm, parseWavBuffer } from '../utils/wavConcat';
import {
  slicePcmByLineRanges,
  splitBatchPcmIntoLines,
  type LineSampleRange,
} from '../utils/audioBatchSplit';
import {
  getCachedTtsKeys,
  loadTtsClipFromDb,
  saveTtsClipToDb,
} from './ttsCacheStore';

export type { EnglishAccent, TtsVoiceName };

const ACCENT_STORAGE_KEY = 'boardlingo_preferred_accent_v1';
const PCM_SAMPLE_RATE = 24000;
const MAX_RAM_CACHE_CLIPS = 60;

// L1 Hot RAM Cache (WAV Blobs for <5ms replay on active Shadowing lines)
const ramBlobCache = new Map<string, Blob>();

// Deduplicate in-flight prefetches & batch loads so rapid clicks never double-bill AI TTS
const inFlightPrefetches = new Map<string, Promise<boolean>>();
const inFlightBatchLoads = new Map<string, Promise<BatchCacheResult>>();

// Accent, cache, and 429 cooldown subscribers
const accentListeners = new Set<(accent: EnglishAccent) => void>();
const cacheListeners = new Set<(key: string) => void>();
const cooldownListeners = new Set<(remainingSec: number) => void>();

let aiCooldownUntilMs = 0;
let cooldownTicker: ReturnType<typeof setInterval> | null = null;

export interface BatchCacheResult {
  fetched: number;
  alreadyCached: number;
  rateLimited: boolean;
}

export function getAiTtsCooldownRemainingSec(): number {
  const diff = aiCooldownUntilMs - Date.now();
  return diff > 0 ? Math.ceil(diff / 1000) : 0;
}

export function subscribeAiTtsCooldown(
  listener: (remainingSec: number) => void,
): () => void {
  cooldownListeners.add(listener);
  return () => {
    cooldownListeners.delete(listener);
  };
}

function notifyCooldownListeners(): void {
  const remaining = getAiTtsCooldownRemainingSec();
  for (const listener of cooldownListeners) {
    listener(remaining);
  }
  if (remaining <= 0 && cooldownTicker) {
    clearInterval(cooldownTicker);
    cooldownTicker = null;
  }
}

function triggerAiTtsCooldown(seconds = 20): void {
  const safeSec = Math.max(5, Math.min(60, Math.round(seconds)));
  aiCooldownUntilMs = Math.max(aiCooldownUntilMs, Date.now() + safeSec * 1000);
  notifyCooldownListeners();
  if (!cooldownTicker && typeof window !== 'undefined') {
    cooldownTicker = setInterval(() => {
      notifyCooldownListeners();
    }, 1000);
  }
}

function base64ToWavBlob(base64: string, mimeType = 'audio/wav'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
}

let currentAccent: EnglishAccent = readInitialAccent();
let playbackToken = 0;
let activeAbortController: AbortController | null = null;
let activeAudioEl: HTMLAudioElement | null = null;
let activeAudioObjectUrl: string | null = null;
let sharedAudioCtx: AudioContext | null = null;
const activeSourceNodes = new Set<AudioBufferSourceNode>();

function readInitialAccent(): EnglishAccent {
  if (typeof window === 'undefined') return 'en-US';
  try {
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (raw === 'en-GB' || raw === 'en-US') return raw;
  } catch {
    // Ignore storage access errors
  }
  return 'en-US';
}

export function getPreferredAccent(): EnglishAccent {
  return currentAccent;
}

export function setPreferredAccent(accent: EnglishAccent): void {
  if (accent === currentAccent) return;
  currentAccent = accent;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, accent);
    } catch {
      // Ignore storage access errors
    }
  }
  for (const listener of accentListeners) {
    listener(accent);
  }
}

export function subscribePreferredAccent(
  listener: (accent: EnglishAccent) => void,
): () => void {
  accentListeners.add(listener);
  return () => {
    accentListeners.delete(listener);
  };
}

export function subscribeTtsCacheUpdates(
  listener: (key: string) => void,
): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

function notifyCacheUpdated(key: string): void {
  for (const listener of cacheListeners) {
    listener(key);
  }
}

function setRamCache(key: string, blob: Blob): void {
  if (ramBlobCache.has(key)) {
    ramBlobCache.delete(key);
  }
  ramBlobCache.set(key, blob);
  while (ramBlobCache.size > MAX_RAM_CACHE_CLIPS) {
    const oldestKey = ramBlobCache.keys().next().value;
    if (!oldestKey) break;
    ramBlobCache.delete(oldestKey);
  }
}

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx({ sampleRate: PCM_SAMPLE_RATE });
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

/**
 * Immediately stops all active playback (Web Audio PCM stream, HTMLAudioElement,
 * in-flight network stream, and Web Speech API) in <5ms for crisp barge-in.
 */
export function stopActiveAudio(): void {
  playbackToken += 1;

  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }

  for (const node of activeSourceNodes) {
    try {
      node.onended = null;
      node.stop();
      node.disconnect();
    } catch {
      // Node may already have stopped
    }
  }
  activeSourceNodes.clear();

  if (activeAudioEl) {
    activeAudioEl.onended = null;
    activeAudioEl.onerror = null;
    activeAudioEl.pause();
    activeAudioEl.currentTime = 0;
    activeAudioEl = null;
  }

  if (activeAudioObjectUrl) {
    URL.revokeObjectURL(activeAudioObjectUrl);
    activeAudioObjectUrl = null;
  }

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

/**
 * Instant, zero-cost Web Speech API playback using smart US/UK voice ranking.
 */
export function speakBrowserFallback(
  text: string,
  rate = 1.0,
  accent?: EnglishAccent,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const chosenAccent = accent ?? getPreferredAccent();
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }
    const synth = window.speechSynthesis;
    synth.cancel();

    const cleanText = stripLeadingSpeakerLabel(text);
    if (!cleanText) {
      resolve();
      return;
    }

    const clampedRate = Math.max(0.5, Math.min(2.0, rate));
    const utter = new SpeechSynthesisUtterance(cleanText);
    utter.lang = chosenAccent;
    utter.rate = clampedRate;

    const voices = synth.getVoices();
    const bestVoice = rankBrowserVoices(voices, chosenAccent);
    if (bestVoice) {
      utter.voice = bestVoice;
      utter.lang = bestVoice.lang || chosenAccent;
    }

    const totalChars = Math.max(1, cleanText.length);
    const estDurationMs = Math.max(
      700,
      ((cleanText.split(/\s+/).filter(Boolean).length / 2.6) * 1000) / clampedRate,
    );
    const startedAt = performance.now();
    let gotBoundary = false;
    let rafId: number | null = null;
    let settled = false;

    const tick = () => {
      if (settled) return;
      if (!gotBoundary && onProgress) {
        const elapsed = performance.now() - startedAt;
        onProgress(Math.min(0.98, elapsed / estDurationMs));
      }
      rafId = requestAnimationFrame(tick);
    };

    const finish = () => {
      if (!settled) {
        settled = true;
        if (rafId !== null) cancelAnimationFrame(rafId);
        onProgress?.(1);
        resolve();
      }
    };

    if (onProgress) {
      utter.onboundary = (ev) => {
        if (settled) return;
        if (typeof ev.charIndex === 'number' && ev.charIndex >= 0) {
          gotBoundary = true;
          onProgress(Math.min(0.98, ev.charIndex / totalChars));
        }
      };
      onProgress(0);
      rafId = requestAnimationFrame(tick);
    }

    utter.onend = finish;
    utter.onerror = finish;
    synth.speak(utter);
  });
}

/**
 * Plays a cached WAV Blob via HTMLAudioElement with natural pitch preservation
 * (preservesPitch = true) so slow shadowing speeds (0.75x - 0.9x) never sound distorted.
 */
function playWavBlob(
  blob: Blob,
  rate: number,
  myToken: number,
  onFirstAudio?: () => void,
  onProgress?: (progress: number, currentTimeSec: number, durationSec: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (playbackToken !== myToken) {
      resolve();
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    audio.playbackRate = Math.max(0.5, Math.min(2.0, rate));
    const pitchAudio = audio as HTMLAudioElement & {
      preservesPitch?: boolean;
      mozPreservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    pitchAudio.preservesPitch = true;
    pitchAudio.mozPreservesPitch = true;
    pitchAudio.webkitPreservesPitch = true;

    activeAudioEl = audio;
    activeAudioObjectUrl = objectUrl;

    let rafId: number | null = null;
    const tick = () => {
      if (playbackToken !== myToken || audio.paused || audio.ended) return;
      if (onProgress && Number.isFinite(audio.duration) && audio.duration > 0) {
        onProgress(
          Math.min(0.999, audio.currentTime / audio.duration),
          audio.currentTime,
          audio.duration,
        );
      }
      rafId = requestAnimationFrame(tick);
    };

    const cleanup = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (activeAudioEl === audio) activeAudioEl = null;
      if (activeAudioObjectUrl === objectUrl) {
        URL.revokeObjectURL(objectUrl);
        activeAudioObjectUrl = null;
      } else {
        URL.revokeObjectURL(objectUrl);
      }
    };

    audio.onplaying = () => {
      onFirstAudio?.();
      if (onProgress && rafId === null) {
        onProgress(0, 0, Number.isFinite(audio.duration) ? audio.duration : 0);
        rafId = requestAnimationFrame(tick);
      }
    };
    audio.onended = () => {
      onProgress?.(1, audio.duration || 0, audio.duration || 0);
      cleanup();
      resolve();
    };
    audio.onerror = () => {
      cleanup();
      reject(new Error('Audio blob playback failed'));
    };
    audio.play().catch((err) => {
      cleanup();
      reject(err);
    });
  });
}

/**
 * Streams headerless 24kHz 16-bit LE Raw PCM from /api/ai/tts-stream and schedules chunks
 * progressively onto the persistent AudioContext (~250-500ms TTFA), while concurrently
 * assembling a valid 44-byte WAV Blob to persist in L1 RAM + L2 IndexedDB.
 */
async function streamRawPcmAndPlay(params: {
  text: string;
  voice: TtsVoiceName;
  accent: EnglishAccent;
  rate: number;
  cacheKey: string;
  myToken: number;
  onFirstAudio?: () => void;
  onProgress?: (progress: number, currentTimeSec: number, durationSec: number) => void;
}): Promise<void> {
  const { text, voice, accent, rate, cacheKey, myToken, onFirstAudio, onProgress } = params;

  const ctx = getSharedAudioContext();
  if (!ctx) {
    throw new Error('Web Audio API unavailable');
  }
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  const abortController = new AbortController();
  activeAbortController = abortController;

  const res = await fetch('/api/ai/tts-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice, accent }),
    signal: abortController.signal,
  });

  if (!res.ok || !res.body) {
    if (res.status === 429) {
      const errBody = await res.json().catch(() => ({}));
      triggerAiTtsCooldown(Number(errBody?.retryAfterSec) || 20);
    }
    throw new Error(`TTS stream failed (${res.status})`);
  }

  const sampleRateHeader = Number(res.headers.get('X-Audio-Sample-Rate'));
  const sampleRate =
    Number.isFinite(sampleRateHeader) && sampleRateHeader >= 8000
      ? sampleRateHeader
      : PCM_SAMPLE_RATE;

  const reader = res.body.getReader();
  const rawPcmChunks: Uint8Array[] = [];
  let carryByte: number | null = null;
  let nextStartTime = 0;
  let streamStartCtxTime = 0;
  let startedAny = false;
  let lastSource: AudioBufferSourceNode | null = null;
  const clampedRate = Math.max(0.5, Math.min(2.0, rate));
  const wordCount = Math.max(1, text.split(/\s+/).filter(Boolean).length);
  const estTotalSec = Math.max(0.85, wordCount / (2.85 * clampedRate) + 0.16);
  let streamFinished = false;
  let rafId: number | null = null;
  const tickProgress = () => {
    if (!onProgress || playbackToken !== myToken) return;
    const elapsed = Math.max(0, ctx.currentTime - streamStartCtxTime);
    const knownScheduled = Math.max(0.1, nextStartTime - streamStartCtxTime);
    const total = streamFinished ? knownScheduled : Math.max(estTotalSec, knownScheduled);
    onProgress(Math.min(0.995, elapsed / Math.max(0.1, total)), elapsed, total);
    rafId = requestAnimationFrame(tickProgress);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamFinished = true;
        break;
      }
      if (playbackToken !== myToken) {
        await reader.cancel().catch(() => {});
        if (rafId !== null) cancelAnimationFrame(rafId);
        return;
      }
      if (!value || value.byteLength === 0) continue;

      rawPcmChunks.push(value);
      const { alignedBytes, nextCarry } = splitAlignedInt16Pcm(value, carryByte);
      carryByte = nextCarry;
      if (alignedBytes.byteLength === 0) continue;

      const float32 = pcm16LeToFloat32(alignedBytes);
      if (float32.length === 0) continue;

      const audioBuffer = ctx.createBuffer(1, float32.length, sampleRate);
      audioBuffer.getChannelData(0).set(float32);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.playbackRate.value = clampedRate;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      const startAt = startedAny
        ? Math.max(nextStartTime, now + 0.005)
        : now + 0.015;
      if (!startedAny) {
        streamStartCtxTime = startAt;
      }
      nextStartTime = startAt + audioBuffer.duration / clampedRate;

      activeSourceNodes.add(source);
      source.onended = () => {
        activeSourceNodes.delete(source);
      };

      source.start(startAt);
      lastSource = source;

      if (!startedAny) {
        startedAny = true;
        onFirstAudio?.();
        if (onProgress) {
          onProgress(0, 0, estTotalSec);
          rafId = requestAnimationFrame(tickProgress);
        }
      }
    }
  } finally {
    if (activeAbortController === abortController) {
      activeAbortController = null;
    }
  }

  // Persist assembled WAV Blob asynchronously to L1 RAM & L2 IndexedDB if stream completed cleanly
  if (rawPcmChunks.length > 0 && playbackToken === myToken) {
    const wavBytes = buildWavFromPcm(rawPcmChunks, sampleRate, 1, 16);
    const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
    setRamCache(cacheKey, wavBlob);
    notifyCacheUpdated(cacheKey);
    void saveTtsClipToDb({ key: cacheKey, blob: wavBlob, accent, voice });
  }

  if (!startedAny) {
    if (rafId !== null) cancelAnimationFrame(rafId);
    throw new Error('TTS stream returned empty audio');
  }

  // Wait until the final scheduled AudioBufferSourceNode finishes playing (or barge-in cancels it)
  if (lastSource && playbackToken === myToken) {
    await new Promise<void>((resolve) => {
      const remainingMs = Math.max(0, (nextStartTime - ctx.currentTime) * 1000);
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          onProgress?.(1, nextStartTime - streamStartCtxTime, nextStartTime - streamStartCtxTime);
          resolve();
        }
      };

      const prevOnEnded = lastSource!.onended;
      lastSource!.onended = (ev) => {
        if (typeof prevOnEnded === 'function') {
          prevOnEnded.call(lastSource!, ev);
        }
        done();
      };

      // Safety timer in case AudioContext suspends or playbackToken advances during playback
      setTimeout(done, remainingMs + 180);
    });
  } else if (rafId !== null) {
    cancelAnimationFrame(rafId);
  }
}

/**
 * Low-priority background prefetcher for Shadowing Studio (active line & 1-step next-line lookahead).
 * Checks L1 RAM & L2 IndexedDB first so already-cached lines incur 0 network calls.
 */
export async function prefetchAiSpeech(
  text: string,
  options?: {
    voice?: TtsVoiceName;
    accent?: EnglishAccent;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const trimmed = stripLeadingSpeakerLabel(text);
  if (!trimmed) return false;

  const voice = options?.voice ?? 'Kore';
  const accent = options?.accent ?? getPreferredAccent();
  const cacheKey = buildTtsCacheKey(accent, voice, trimmed);

  if (ramBlobCache.has(cacheKey)) return true;

  const existingDbBlob = await loadTtsClipFromDb(cacheKey);
  if (existingDbBlob) {
    setRamCache(cacheKey, existingDbBlob);
    return true;
  }

  if (getAiTtsCooldownRemainingSec() > 0) {
    return false;
  }

  const pending = inFlightPrefetches.get(cacheKey);
  if (pending) return pending;

  const task = (async () => {
    try {
      if (options?.signal?.aborted || getAiTtsCooldownRemainingSec() > 0) return false;
      const res = await fetch('/api/ai/tts-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed, voice, accent }),
        signal: options?.signal,
      });
      if (res.status === 429) {
        const errBody = await res.json().catch(() => ({}));
        triggerAiTtsCooldown(Number(errBody?.retryAfterSec) || 20);
        return false;
      }
      if (!res.ok) return false;

      const sampleRateHeader = Number(res.headers.get('X-Audio-Sample-Rate'));
      const sampleRate =
        Number.isFinite(sampleRateHeader) && sampleRateHeader >= 8000
          ? sampleRateHeader
          : PCM_SAMPLE_RATE;

      const pcmBuffer = await res.arrayBuffer();
      if (pcmBuffer.byteLength === 0 || options?.signal?.aborted) return false;

      const wavBytes = buildWavFromPcm([new Uint8Array(pcmBuffer)], sampleRate, 1, 16);
      const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
      setRamCache(cacheKey, wavBlob);
      await saveTtsClipToDb({ key: cacheKey, blob: wavBlob, accent, voice });
      notifyCacheUpdated(cacheKey);
      return true;
    } catch {
      return false;
    } finally {
      inFlightPrefetches.delete(cacheKey);
    }
  })();

  inFlightPrefetches.set(cacheKey, task);
  return task;
}

/**
 * Checks whether a single Shadowing line is already cached in L1 RAM or L2 IndexedDB.
 */
export async function isTtsLineCached(
  text: string,
  voice: TtsVoiceName,
  accent?: EnglishAccent,
): Promise<boolean> {
  const trimmed = stripLeadingSpeakerLabel(text);
  if (!trimmed) return false;
  const resolvedAccent = accent ?? getPreferredAccent();
  const key = buildTtsCacheKey(resolvedAccent, voice, trimmed);
  if (ramBlobCache.has(key)) return true;
  const dbBlob = await loadTtsClipFromDb(key);
  if (dbBlob) {
    setRamCache(key, dbBlob);
    return true;
  }
  return false;
}

/**
 * Slices an already-saved full Podcast WAV Blob directly in the browser into individual
 * per-line WAV clips (L1 RAM + L2 IndexedDB) with 0 AI API calls and 0 network cost.
 * Uses exact server-computed sample ranges when present, or falls back to local DSP splitting.
 */
export async function hydrateShadowingLinesFromPodcastBlob(params: {
  podcastBlob: Blob;
  lines: Array<{ speaker: string; textEn: string }>;
  accent?: EnglishAccent;
  lineRanges?: LineSampleRange[];
  forceOverwrite?: boolean;
}): Promise<number> {
  const { podcastBlob, lines, lineRanges, forceOverwrite = false } = params;
  if (!podcastBlob || lines.length === 0) return 0;

  const resolvedAccent = params.accent ?? getPreferredAccent();
  const items = lines.map((line) => {
    const voice: TtsVoiceName = line.speaker === 'Alex' ? 'Puck' : 'Kore';
    const text = stripLeadingSpeakerLabel(line.textEn);
    return {
      voice,
      text,
      cacheKey: buildTtsCacheKey(resolvedAccent, voice, text),
    };
  });

  if (!forceOverwrite && items.every((it) => !it.text || ramBlobCache.has(it.cacheKey))) {
    return items.filter((it) => it.text.length > 0).length;
  }

  try {
    const rawBuf = await podcastBlob.arrayBuffer();
    const parsed = parseWavBuffer(new Uint8Array(rawBuf));
    const nonEmptyTexts = items.map((it) => it.text);

    const pcmSlices =
      Array.isArray(lineRanges) && lineRanges.length === items.length
        ? slicePcmByLineRanges(parsed.pcmData, lineRanges, parsed.sampleRate)
        : splitBatchPcmIntoLines(parsed.pcmData, nonEmptyTexts, parsed.sampleRate);

    let hydratedCount = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const segPcm = pcmSlices[i];
      if (!item.text || !segPcm || segPcm.byteLength === 0) continue;

      const wavBytes = buildWavFromPcm(
        [segPcm],
        parsed.sampleRate,
        parsed.numChannels,
        parsed.bitsPerSample,
      );
      const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
      setRamCache(item.cacheKey, wavBlob);
      void saveTtsClipToDb({
        key: item.cacheKey,
        blob: wavBlob,
        accent: resolvedAccent,
        voice: item.voice,
      });
      notifyCacheUpdated(item.cacheKey);
      hydratedCount += 1;
    }

    return hydratedCount;
  } catch {
    return 0;
  }
}

/**
 * Batch-fetches up to 10 consecutive uncached Shadowing lines in ONE SINGLE Gemini TTS API call
 * via POST /api/ai/tts-batch, splits them into individual WAV clips, and saves all of them into
 * L1 RAM + L2 IndexedDB. Cuts daily TTS request consumption by 10x to preserve Free Tier quota!
 */
export async function ensureShadowingBatchCached(
  lines: Array<{ speaker: string; textEn: string }>,
  startIndex: number,
  accent?: EnglishAccent,
  maxBatchSize = 10,
): Promise<BatchCacheResult> {
  const resolvedAccent = accent ?? getPreferredAccent();
  if (startIndex < 0 || startIndex >= lines.length) {
    return { fetched: 0, alreadyCached: 0, rateLimited: false };
  }

  const windowSlice = lines.slice(startIndex, startIndex + Math.max(1, Math.min(10, maxBatchSize)));
  const items = windowSlice.map((line) => {
    const speaker: 'Alex' | 'Maya' = line.speaker === 'Alex' ? 'Alex' : 'Maya';
    const voice: TtsVoiceName = speaker === 'Alex' ? 'Puck' : 'Kore';
    const text = stripLeadingSpeakerLabel(line.textEn);
    return {
      speaker,
      voice,
      text,
      cacheKey: buildTtsCacheKey(resolvedAccent, voice, text),
    };
  }).filter((it) => it.text.length > 0);

  if (items.length === 0) {
    return { fetched: 0, alreadyCached: 0, rateLimited: false };
  }

  // Check L1 RAM + L2 IndexedDB to avoid synthesizing lines already stored locally
  const missing: typeof items = [];
  for (const item of items) {
    if (ramBlobCache.has(item.cacheKey)) continue;
    const dbBlob = await loadTtsClipFromDb(item.cacheKey);
    if (dbBlob) {
      setRamCache(item.cacheKey, dbBlob);
      continue;
    }
    missing.push(item);
  }

  const alreadyCached = items.length - missing.length;
  if (missing.length === 0) {
    return { fetched: 0, alreadyCached, rateLimited: false };
  }

  if (getAiTtsCooldownRemainingSec() > 0) {
    return { fetched: 0, alreadyCached, rateLimited: true };
  }

  const batchDedupeKey = missing.map((m) => m.cacheKey).join('||');
  const existingTask = inFlightBatchLoads.get(batchDedupeKey);
  if (existingTask) return existingTask;

  const task: Promise<BatchCacheResult> = (async () => {
    try {
      const res = await fetch('/api/ai/tts-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accent: resolvedAccent,
          lines: missing.map((m) => ({
            text: m.text,
            speaker: m.speaker,
            voice: m.voice,
          })),
        }),
      });

      if (res.status === 429) {
        const errBody = await res.json().catch(() => ({}));
        triggerAiTtsCooldown(Number(errBody?.retryAfterSec) || 20);
        return { fetched: 0, alreadyCached, rateLimited: true };
      }

      if (!res.ok) {
        return { fetched: 0, alreadyCached, rateLimited: false };
      }

      const data = (await res.json()) as {
        clips?: Array<{ index: number; audioBase64: string; mimeType?: string }>;
      };

      const clips = Array.isArray(data?.clips) ? data.clips : [];
      let savedCount = 0;

      for (const clip of clips) {
        const target = missing[clip.index];
        if (!target || !clip.audioBase64) continue;
        const wavBlob = base64ToWavBlob(clip.audioBase64, clip.mimeType || 'audio/wav');
        setRamCache(target.cacheKey, wavBlob);
        void saveTtsClipToDb({
          key: target.cacheKey,
          blob: wavBlob,
          accent: resolvedAccent,
          voice: target.voice,
        });
        notifyCacheUpdated(target.cacheKey);
        savedCount += 1;
      }

      return { fetched: savedCount, alreadyCached, rateLimited: false };
    } catch {
      return { fetched: 0, alreadyCached, rateLimited: false };
    } finally {
      inFlightBatchLoads.delete(batchDedupeKey);
    }
  })();

  inFlightBatchLoads.set(batchDedupeKey, task);
  return task;
}

/**
 * Plays a real human dictionary MP3 URL if available, falling back instantaneously to
 * ranked browser Web Speech if the external audio fails to load.
 */
export async function playDictionaryAudio(
  audioUrl: string | undefined,
  fallbackText: string,
  accent?: EnglishAccent,
): Promise<void> {
  stopActiveAudio();
  const myToken = playbackToken;
  if (audioUrl && /^https?:\/\//i.test(audioUrl)) {
    try {
      await new Promise<void>((resolve, reject) => {
        if (playbackToken !== myToken) {
          resolve();
          return;
        }
        const audio = new Audio(audioUrl);
        activeAudioEl = audio;
        audio.onended = () => {
          if (activeAudioEl === audio) activeAudioEl = null;
          resolve();
        };
        audio.onerror = () => {
          if (activeAudioEl === audio) activeAudioEl = null;
          reject(new Error('Dictionary audio failed'));
        };
        audio.play().catch(reject);
      });
      return;
    } catch {
      if (playbackToken !== myToken) return;
    }
  }
  await speakBrowserFallback(fallbackText, 1.0, accent);
}

/**
 * Checks how many of the supplied Shadowing dialogue lines are currently cached in RAM or IndexedDB.
 */
export async function countCachedShadowingLines(
  lines: Array<{ speaker: string; textEn: string }>,
  accent?: EnglishAccent,
): Promise<number> {
  if (lines.length === 0) return 0;
  const resolvedAccent = accent ?? getPreferredAccent();
  const keys = lines.map((line) =>
    buildTtsCacheKey(
      resolvedAccent,
      line.speaker === 'Alex' ? 'Puck' : 'Kore',
      line.textEn,
    ),
  );

  const missingInRam: string[] = [];
  let cachedCount = 0;
  for (const key of keys) {
    if (ramBlobCache.has(key)) {
      cachedCount += 1;
    } else {
      missingInRam.push(key);
    }
  }

  if (missingInRam.length > 0) {
    const dbHits = await getCachedTtsKeys(missingInRam);
    cachedCount += dbHits.size;
  }
  return cachedCount;
}

/**
 * Returns the cached native WAV Blob for a Shadowing line from L1 RAM or L2 IndexedDB
 * so local DSP prosody analysis can compare pitch & stress against the learner's recording.
 */
export async function getCachedLineAudioBlob(
  text: string,
  voice: TtsVoiceName,
  accent?: EnglishAccent,
): Promise<Blob | null> {
  const trimmed = stripLeadingSpeakerLabel(text);
  if (!trimmed) return null;
  const resolvedAccent = accent ?? getPreferredAccent();
  const key = buildTtsCacheKey(resolvedAccent, voice, trimmed);
  const ramBlob = ramBlobCache.get(key);
  if (ramBlob) return ramBlob;
  const dbBlob = await loadTtsClipFromDb(key);
  if (dbBlob) {
    setRamCache(key, dbBlob);
    return dbBlob;
  }
  return null;
}

/**
 * Unified Tiered Speech Engine:
 * - mode: 'fast' (DEFAULT): 0ms zero-cost ranked browser Web Speech API (en-US / en-GB).
 * - mode: 'ai': Ultra-low-latency Gemini AI voice:
 *     L1 Hot RAM (<5ms) -> L2 IndexedDB (<15ms) -> Live Raw PCM Stream (~250-500ms) -> Web Speech fallback.
 */
export async function playEnglishSpeech(
  text: string,
  options?: {
    mode?: 'fast' | 'ai';
    voice?: TtsVoiceName;
    rate?: number;
    accent?: EnglishAccent;
    preferFastBrowser?: boolean;
    onFirstAudio?: () => void;
    onProgress?: (progress: number, currentTimeSec: number, durationSec: number) => void;
  },
): Promise<{ engine: 'gemini-cache' | 'gemini-stream' | 'browser' }> {
  const trimmed = stripLeadingSpeakerLabel(text);
  if (!trimmed) return { engine: 'browser' };

  const rate = options?.rate ?? 1.0;
  const voice = options?.voice ?? 'Kore';
  const accent = options?.accent ?? getPreferredAccent();
  const mode: 'fast' | 'ai' =
    options?.mode ?? (options?.preferFastBrowser === false ? 'ai' : 'fast');

  stopActiveAudio();
  const myToken = playbackToken;

  if (mode === 'fast') {
    options?.onFirstAudio?.();
    await speakBrowserFallback(
      trimmed,
      rate,
      accent,
      options?.onProgress
        ? (p) => options.onProgress?.(p, 0, 0)
        : undefined,
    );
    return { engine: 'browser' };
  }

  // Warm AudioContext synchronously inside user click gesture before any async awaits!
  getSharedAudioContext();

  const cacheKey = buildTtsCacheKey(accent, voice, trimmed);

  // 1. L1 Hot RAM Cache Hit (<5ms, preservesPitch enabled)
  const ramBlob = ramBlobCache.get(cacheKey);
  if (ramBlob) {
    try {
      await playWavBlob(ramBlob, rate, myToken, options?.onFirstAudio, options?.onProgress);
      return { engine: 'gemini-cache' };
    } catch {
      if (playbackToken !== myToken) return { engine: 'gemini-cache' };
    }
  }

  // 2. L2 Persistent IndexedDB Hit (<15ms, survives F5, 0 AI cost)
  const dbBlob = await loadTtsClipFromDb(cacheKey);
  if (playbackToken !== myToken) return { engine: 'gemini-cache' };
  if (dbBlob) {
    setRamCache(cacheKey, dbBlob);
    try {
      await playWavBlob(dbBlob, rate, myToken, options?.onFirstAudio, options?.onProgress);
      return { engine: 'gemini-cache' };
    } catch {
      if (playbackToken !== myToken) return { engine: 'gemini-cache' };
    }
  }

  // 3. Cold Miss -> If currently in 429 cooldown, skip network immediately & fall back cleanly
  if (getAiTtsCooldownRemainingSec() > 0) {
    options?.onFirstAudio?.();
    await speakBrowserFallback(
      trimmed,
      rate,
      accent,
      options?.onProgress
        ? (p) => options.onProgress?.(p, 0, 0)
        : undefined,
    );
    return { engine: 'browser' };
  }

  // Live Streaming Raw PCM via Web Audio API (~250-500ms TTFA)
  try {
    await streamRawPcmAndPlay({
      text: trimmed,
      voice,
      accent,
      rate,
      cacheKey,
      myToken,
      onFirstAudio: options?.onFirstAudio,
      onProgress: options?.onProgress,
    });
    return { engine: 'gemini-stream' };
  } catch (err) {
    // If cancelled by user barge-in, do NOT fall back to browser speech
    if (
      playbackToken !== myToken ||
      (err instanceof DOMException && err.name === 'AbortError')
    ) {
      return { engine: 'gemini-stream' };
    }
    // Network or server error -> smooth browser voice fallback so learning never freezes
    options?.onFirstAudio?.();
    await speakBrowserFallback(
      trimmed,
      rate,
      accent,
      options?.onProgress
        ? (p) => options.onProgress?.(p, 0, 0)
        : undefined,
    );
    return { engine: 'browser' };
  }
}
