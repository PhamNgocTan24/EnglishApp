import type {
  CefrLevel,
  DialogueLine,
  ScannedWhiteboardDraft,
  SceneKey,
  ShadowScoreReport,
} from '../types/learning';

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
 * Prevents Cloud Run / reverse-proxy 30s 502 Gateway Timeouts on heavy OCR or generation jobs.
 */
async function runAsyncAiJob<T>(startUrl: string, body: unknown): Promise<T> {
  const started = await postJson<{ jobId: string; status: string }>(startUrl, body, true);
  const jobId = started.jobId;
  const maxPolls = 90; // up to ~80s total across short <50ms poll requests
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
        if (consecutiveNetworkErrors > 5) {
          throw new Error('Máy chủ AI đang quá tải tạm thời. Vui lòng thử lại sau vài giây.');
        }
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Lỗi kiểm tra tiến trình (${res.status})`);
      }
      consecutiveNetworkErrors = 0;
      if (data.status === 'done') {
        return data.result as T;
      }
      if (data.status === 'error') {
        throw new Error(data.error || 'AI không thể xử lý yêu cầu này.');
      }
    } catch (err) {
      if (err instanceof TypeError) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors > 5) {
          throw new Error('Mất kết nối mạng khi đang chờ AI xử lý.');
        }
        continue;
      }
      throw err;
    }
  }
  throw new Error('Yêu cầu AI mất quá lâu. Vui lòng thử lại hoặc dùng tab Nhập nhanh bằng tay.');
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
}): Promise<{
  title: string;
  topic: string;
  level: CefrLevel;
  sceneKey: SceneKey;
  summaryVi: string;
  grammarNotes: string[];
  targetTerms: string[];
  dialogueLines: DialogueLine[];
}> {
  return runAsyncAiJob('/api/ai/jobs/generate-lesson', payload);
}

export function fetchTtsWord(payload: {
  text: string;
  voice?: 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
  style?: string;
}): Promise<{ audioBase64: string; mimeType: string }> {
  return postJson('/api/ai/tts-word', payload);
}

export function fetchTtsDialogue(payload: {
  lines: Array<{ speaker: string; textEn: string }>;
}): Promise<{ audioBase64: string; mimeType: string }> {
  return postJson('/api/ai/tts-dialogue', payload);
}

export function scoreShadowingAttempt(payload: {
  targetText: string;
  audioBase64?: string;
  mimeType?: string;
  spokenText?: string;
}): Promise<ShadowScoreReport> {
  return postJson<ShadowScoreReport>('/api/ai/shadow-score', payload);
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
