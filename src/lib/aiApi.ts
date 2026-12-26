import type {
  CefrLevel,
  DialogueLine,
  ScannedWhiteboardDraft,
  SceneKey,
  ShadowScoreReport,
} from '../types/learning';
import type { PodcastDurationPreset } from '../utils/wavConcat';
import type { LineSampleRange } from '../utils/audioBatchSplit';

export interface AiJobProgress {
  stage: 'script' | 'audio';
  message: string;
  completedSteps?: number;
  totalSteps?: number;
}

export interface PodcastAudioResult {
  audioId: string;
  audioUrl: string;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  lineRanges?: LineSampleRange[];
}

export interface GeneratedLessonPayload {
  title: string;
  topic: string;
  level: CefrLevel;
  sceneKey: SceneKey;
  summaryVi: string;
  grammarNotes: string[];
  targetTerms: string[];
  dialogueLines: DialogueLine[];
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson<T>(url: string, body: unknown, retryOnGatewayError = true): Promise<T> {
  const maxAttempts = retryOnGatewayError ? 2 : 1;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      await sleep(700);
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const isGatewayTransient = res.status === 502 || res.status === 503 || res.status === 504;
        lastError = new Error(
          data.error ||
            (isGatewayTransient
              ? 'Kết nối máy chủ AI đang chập chờn tạm thời. Vui lòng thử lại.'
              : `Lỗi máy chủ (${res.status})`),
        );
        if (isGatewayTransient && attempt + 1 < maxAttempts) {
          continue;
        }
        throw lastError;
      }
      return data as T;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Không thể kết nối máy chủ.');
      if (attempt + 1 < maxAttempts && !lastError.message.includes('Vui lòng')) {
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error('Không thể kết nối máy chủ.');
}

/**
 * Starts a short-lived server background job (202 Accepted) and polls every 900ms.
 * Prevents Cloud Run / reverse-proxy 30s 502 Gateway Timeouts on heavy OCR, script, or multi-minute podcast jobs.
 */
async function runAsyncAiJob<T>(
  startUrl: string,
  body: unknown,
  options?: {
    onProgress?: (progress: AiJobProgress) => void;
    maxPolls?: number;
  },
): Promise<T> {
  const started = await postJson<{ jobId: string; status: string }>(startUrl, body, true);
  const jobId = started.jobId;
  const maxPolls = options?.maxPolls ?? 90;
  let consecutiveNetworkErrors = 0;

  for (let i = 0; i < maxPolls; i++) {
    await sleep(i === 0 ? 500 : 900);
    try {
      const res = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        cache: 'no-store',
      });
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors > 6) {
          throw new Error('Máy chủ AI đang quá tải tạm thời. Vui lòng thử lại sau vài giây.');
        }
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Lỗi kiểm tra tiến trình (${res.status})`);
      }
      consecutiveNetworkErrors = 0;
      if (data.progress && options?.onProgress) {
        options.onProgress(data.progress as AiJobProgress);
      }
      if (data.status === 'done') {
        return data.result as T;
      }
      if (data.status === 'error') {
        throw new Error(data.error || 'AI không thể xử lý yêu cầu này.');
      }
    } catch (err) {
      if (err instanceof TypeError) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors > 6) {
          throw new Error('Mất kết nối mạng khi đang chờ AI xử lý.');
        }
        continue;
      }
      throw err;
    }
  }
  throw new Error('Yêu cầu AI mất quá lâu. Vui lòng thử lại sau vài giây.');
}

export function scanWhiteboardImage(payload: {
  imageBase64: string;
  mimeType: string;
  noteContext?: string;
}): Promise<ScannedWhiteboardDraft> {
  return runAsyncAiJob<ScannedWhiteboardDraft>('/api/ai/jobs/scan-whiteboard', payload);
}

export function enrichManualVocab(payload: {
  entries: Array<{ term: string; meaningHint?: string }>;
  topicContext?: string;
}): Promise<ScannedWhiteboardDraft> {
  return runAsyncAiJob<ScannedWhiteboardDraft>('/api/ai/jobs/enrich-vocab', payload);
}

export function generateAiLesson(payload: {
  vocabTerms: Array<{ term: string; meaningVi?: string }>;
  topic?: string;
  level?: CefrLevel;
  sceneKey?: SceneKey;
  durationPreset?: PodcastDurationPreset;
}): Promise<GeneratedLessonPayload> {
  return runAsyncAiJob<GeneratedLessonPayload>('/api/ai/jobs/generate-lesson', payload, {
    maxPolls: 120,
  });
}

/**
 * Server-owned end-to-end Podcast pipeline:
 * The server AI writes the script (1m / 3m / 5m) AND voices all segments directly on the server,
 * then streams the merged WAV binary back for persistent IndexedDB storage.
 */
export function createPodcastOnServer(
  payload: {
    vocabTerms: Array<{ term: string; meaningVi?: string }>;
    topic?: string;
    level?: CefrLevel;
    sceneKey?: SceneKey;
    durationPreset: PodcastDurationPreset;
    synthesizeAudio?: boolean;
  },
  onProgress?: (progress: AiJobProgress) => void,
): Promise<{
  lesson: GeneratedLessonPayload;
  audio: PodcastAudioResult | null;
}> {
  return runAsyncAiJob('/api/ai/jobs/create-podcast', payload, {
    onProgress,
    maxPolls: 240,
  });
}

/**
 * Non-blocking chunked audio synthesis for an existing episode (up to 24 dialogue turns).
 */
export function synthesizePodcastAudioJob(
  payload: {
    lines: Array<{ speaker: string; textEn: string }>;
  },
  onProgress?: (progress: AiJobProgress) => void,
): Promise<PodcastAudioResult> {
  return runAsyncAiJob<PodcastAudioResult>('/api/ai/jobs/tts-dialogue', payload, {
    onProgress,
    maxPolls: 220,
  });
}

export async function fetchPodcastAudioBlob(audioUrl: string): Promise<Blob> {
  const res = await fetch(audioUrl, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error('Không thể tải file âm thanh Podcast từ máy chủ.');
  }
  return res.blob();
}

export function fetchTtsWord(payload: {
  text: string;
  voice?: 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
  accent?: 'en-US' | 'en-GB';
  style?: string;
}): Promise<{ audioBase64: string; mimeType: string }> {
  return postJson('/api/ai/tts-word', payload);
}

export function fetchTtsDialogue(payload: {
  lines: Array<{ speaker: string; textEn: string }>;
}): Promise<{ audioBase64: string; mimeType: string }> {
  return postJson('/api/ai/tts-dialogue', payload);
}

export function groupVocabByThemeWithAi(payload: {
  vocab: Array<{ id: string; term: string; meaningVi?: string }>;
  targetCount: number;
  preferredTopic?: string;
}): Promise<{
  themeLabelVi: string;
  selectedIds: string[];
  reasonVi: string;
}> {
  return postJson('/api/ai/group-vocab-by-theme', payload);
}

export function scoreShadowingAttempt(payload: {
  targetText: string;
  audioBase64?: string;
  mimeType?: string;
  spokenText?: string;
}): Promise<ShadowScoreReport> {
  return postJson<ShadowScoreReport>('/api/ai/shadow-score', payload);
}

export interface FreeDictionaryLookupResult {
  term: string;
  ipa: string;
  partOfSpeech: string;
  meaningVi: string;
  definitionEn?: string;
  exampleEn: string;
  exampleVi: string;
  collocations: string[];
  pronunciationTip: string;
  audioUrl?: string;
  source: 'dictionary';
}

export async function lookupWordFreeDictionary(params: {
  word: string;
  accent?: 'en-US' | 'en-GB';
}): Promise<FreeDictionaryLookupResult> {
  const qs = new URLSearchParams({
    word: params.word,
    accent: params.accent || 'en-US',
  });
  const res = await fetch(`/api/dictionary/lookup?${qs.toString()}`, {
    method: 'GET',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Không tìm thấy từ trong từ điển.');
  }
  return data as FreeDictionaryLookupResult;
}

export function lookupWordWithAi(payload: {
  word: string;
  contextSentence?: string;
}): Promise<{
  term: string;
  ipa: string;
  partOfSpeech: string;
  meaningVi: string;
  exampleEn: string;
  exampleVi: string;
  collocations: string[];
  pronunciationTip: string;
}> {
  return postJson('/api/ai/lookup-word', payload);
}

export function sendRoleplayTurn(payload: {
  scenarioTitle: string;
  scenarioPrompt: string;
  targetTerms: string[];
  messages: Array<{ role: 'user' | 'assistant'; textEn: string }>;
}): Promise<{
  replyEn: string;
  replyVi: string;
  nativeRewrite: string;
  coachingTipVi: string;
  usedTargetTerms: string[];
  suggestedNextReplyEn: string;
}> {
  return postJson('/api/ai/roleplay', payload);
}
