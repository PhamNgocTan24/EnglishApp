import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { scoreShadowAttempt } from './src/utils/shadowScoring.ts';
import {
  buildWavFromPcm,
  chunkDialogueForTts,
  concatenateWavBuffers,
  parseWavBuffer,
  resolvePodcastPreset,
  resolveTargetLinesForWordCount,
} from './src/utils/wavConcat.ts';
import {
  computeBatchLineSampleRanges,
  splitBatchPcmIntoLines,
  type LineSampleRange,
} from './src/utils/audioBatchSplit.ts';
import {
  buildTtsCacheKey,
  stripLeadingSpeakerLabel,
  type EnglishAccent,
  type TtsVoiceName,
} from './src/utils/audioHelpers.ts';
import {
  generateVietnamesePronunciationTip,
  getLemmaCandidates,
} from './src/utils/dictionaryHelpers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveServerPort(): number {
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number(process.env.PORT) || 3000;
}

const PORT = resolveServerPort();

// Prevent transient SDK aborts or background promise rejections from crashing the dev server
process.on('unhandledRejection', (reason) => {
  console.error('Handled stray promise rejection:', reason);
});

// Shared server-side Gemini clients (never expose GEMINI_API_KEY to browser)
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

// Dedicated v1beta client required for Gemini 3.8 TTS & 3.5 Transcribe
const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

function isTransientAiError(err: unknown): boolean {
  const raw = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    raw.includes('503') ||
    raw.includes('502') ||
    raw.includes('504') ||
    raw.includes('high demand') ||
    raw.includes('unavailable') ||
    raw.includes('overloaded') ||
    raw.includes('resource_exhausted') ||
    raw.includes('429') ||
    raw.includes('deadline') ||
    raw.includes('timeout') ||
    raw.includes('abort') ||
    raw.includes('fetch failed') ||
    raw.includes('econnreset')
  );
}

async function sleepMs(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const currentIdx = nextIdx++;
        results[currentIdx] = await worker(items[currentIdx], currentIdx);
      }
    }),
  );
  return results;
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const workPromise = Promise.resolve().then(() => fn(ac.signal));
  // Always attach a silent catch so if timeout wins the race, a late AbortError never crashes Node
  workPromise.catch(() => {});

  try {
    return await Promise.race([
      workPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error(`AI request timeout after ${timeoutMs}ms (${label})`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs ai.interactions.create with strict per-attempt timeouts and automatic fallback
 * between gemini-3.5-flash-lite (fast, stable multimodal OCR & JSON) and gemini-4-hydrogen
 * so demand spikes or stalls never trigger upstream 502 gateway timeouts.
 */
async function createTextInteractionResilient(params: {
  input: unknown;
  response_format?: unknown;
  system_instruction?: string;
  thinking_level?: 'low' | 'medium';
}) {
  const attempts: Array<{
    model: string;
    thinking?: 'low' | 'medium' | 'minimal';
    timeoutMs: number;
    delayMs: number;
  }> = [
    { model: 'gemini-3.5-flash-lite', thinking: undefined, timeoutMs: 28000, delayMs: 0 },
    { model: 'gemini-4-hydrogen', thinking: params.thinking_level ?? 'low', timeoutMs: 20000, delayMs: 250 },
    { model: 'gemini-3.5-flash-lite', thinking: undefined, timeoutMs: 30000, delayMs: 700 },
  ];

  let lastErr: unknown;
  for (const attempt of attempts) {
    if (attempt.delayMs > 0) {
      await sleepMs(attempt.delayMs);
    }
    try {
      const payload: Record<string, unknown> = {
        model: attempt.model,
        input: params.input,
        store: false,
      };
      if (params.response_format) payload.response_format = params.response_format;
      if (params.system_instruction) payload.system_instruction = params.system_instruction;
      if (attempt.thinking) {
        payload.generation_config = { thinking_level: attempt.thinking };
      }
      return await runWithTimeout(
        (signal) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ai.interactions.create(payload as any, { signal } as any),
        attempt.timeoutMs,
        attempt.model,
      );
    } catch (err) {
      lastErr = err;
      if (!isTransientAiError(err)) {
        throw err;
      }
    }
  }
  throw lastErr;
}

function formatApiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 403,
      message:
        'Khóa Gemini API chưa hợp lệ hoặc thiếu quyền. Vui lòng kiểm tra trong Settings > Secrets.',
    };
  }
  if (
    raw.includes('503') ||
    raw.includes('502') ||
    raw.includes('504') ||
    raw.toLowerCase().includes('high demand') ||
    raw.toLowerCase().includes('unavailable') ||
    raw.toLowerCase().includes('timeout')
  ) {
    return {
      status: 503,
      message:
        'Máy chủ AI đang phản hồi chậm tạm thời. Hệ thống đã tự thử lại nhưng vẫn bận — bạn hãy bấm thử lại hoặc dùng tab Nhập nhanh từ bằng tay.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Đã chạm giới hạn lượt gọi AI tạm thời. Vui lòng thử lại sau vài giây.',
    };
  }
  return {
    status: 500,
    message: raw || 'Không thể xử lý yêu cầu AI lúc này. Vui lòng thử lại.',
  };
}

function assertApiKeyConfigured(res: express.Response): boolean {
  if (!process.env.GEMINI_API_KEY) {
    res.status(503).json({
      error:
        'Chưa cấu hình GEMINI_API_KEY trên máy chủ. Vui lòng thêm khóa trong Settings > Secrets.',
    });
    return false;
  }
  return true;
}

const WHITEBOARD_DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    lessonTitle: { type: 'string' },
    topic: { type: 'string' },
    level: { type: 'string', enum: ['A2', 'B1', 'B2', 'C1'] },
    sceneKey: { type: 'string', enum: ['office', 'coffee', 'airport'] },
    summaryVi: { type: 'string' },
    grammarNotes: {
      type: 'array',
      items: { type: 'string' },
    },
    vocabulary: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string' },
          ipa: { type: 'string' },
          partOfSpeech: { type: 'string' },
          meaningVi: { type: 'string' },
          exampleEn: { type: 'string' },
          exampleVi: { type: 'string' },
          collocations: {
            type: 'array',
            items: { type: 'string' },
          },
          pronunciationTip: { type: 'string' },
        },
        required: [
          'term',
          'ipa',
          'partOfSpeech',
          'meaningVi',
          'exampleEn',
          'exampleVi',
          'collocations',
          'pronunciationTip',
        ],
      },
    },
  },
  required: [
    'lessonTitle',
    'topic',
    'level',
    'sceneKey',
    'summaryVi',
    'grammarNotes',
    'vocabulary',
  ],
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '16mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, aiReady: Boolean(process.env.GEMINI_API_KEY) });
  });

  // Lightweight in-memory background AI job store (eliminates proxy 502/504 timeouts on long AI calls)
  interface AiJobProgress {
    stage: 'script' | 'audio';
    message: string;
    completedSteps?: number;
    totalSteps?: number;
  }

  interface AiJobRecord {
    id: string;
    status: 'running' | 'done' | 'error';
    progress?: AiJobProgress;
    result?: unknown;
    error?: string;
    errorStatus?: number;
    createdAtMs: number;
  }
  const aiJobs = new Map<string, AiJobRecord>();

  // Server-side temporary binary cache for generated podcast WAVs (streamed cleanly via HTTP binary instead of bloated JSON base64)
  interface CachedAudioEntry {
    wav: Buffer;
    mimeType: string;
    durationSec: number;
    createdAtMs: number;
  }
  const podcastAudioCache = new Map<string, CachedAudioEntry>();

  // L3 Server-Side Warm Cache for single-line / word Raw PCM (24kHz 16-bit LE) clips
  interface CachedTtsPcmEntry {
    pcm: Buffer;
    createdAtMs: number;
  }
  const ttsPcmWarmCache = new Map<string, CachedTtsPcmEntry>();
  const MAX_SERVER_TTS_PCM_CACHE = 120;
  const TTS_PCM_CACHE_TTL_MS = 60 * 60 * 1000;

  function buildServerTtsCacheKey(accent: EnglishAccent, voice: TtsVoiceName, text: string): string {
    return buildTtsCacheKey(accent, voice, text);
  }

  function getWarmTtsPcm(key: string): Buffer | null {
    const entry = ttsPcmWarmCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAtMs > TTS_PCM_CACHE_TTL_MS) {
      ttsPcmWarmCache.delete(key);
      return null;
    }
    // Refresh LRU position
    ttsPcmWarmCache.delete(key);
    ttsPcmWarmCache.set(key, entry);
    return entry.pcm;
  }

  function setWarmTtsPcm(key: string, pcm: Buffer): void {
    if (pcm.byteLength === 0 || pcm.byteLength > 2 * 1024 * 1024) return;
    if (ttsPcmWarmCache.has(key)) {
      ttsPcmWarmCache.delete(key);
    }
    ttsPcmWarmCache.set(key, { pcm, createdAtMs: Date.now() });
    while (ttsPcmWarmCache.size > MAX_SERVER_TTS_PCM_CACHE) {
      const oldestKey = ttsPcmWarmCache.keys().next().value;
      if (!oldestKey) break;
      ttsPcmWarmCache.delete(oldestKey);
    }
  }

  function pruneOldJobs() {
    const cutoff = Date.now() - 25 * 60 * 1000;
    for (const [id, job] of aiJobs.entries()) {
      if (job.createdAtMs < cutoff) aiJobs.delete(id);
    }
    for (const [id, audio] of podcastAudioCache.entries()) {
      if (audio.createdAtMs < cutoff) podcastAudioCache.delete(id);
    }
    const ttsCutoff = Date.now() - TTS_PCM_CACHE_TTL_MS;
    for (const [key, entry] of ttsPcmWarmCache.entries()) {
      if (entry.createdAtMs < ttsCutoff) ttsPcmWarmCache.delete(key);
    }
    // Keep cache bounded to 20 most recent podcast audio files in memory
    if (podcastAudioCache.size > 20) {
      const oldest = [...podcastAudioCache.entries()]
        .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs)
        .slice(0, podcastAudioCache.size - 20);
      for (const [id] of oldest) podcastAudioCache.delete(id);
    }
  }

  function createBackgroundJob(
    worker: (setProgress: (p: AiJobProgress) => void) => Promise<unknown>,
    initialProgress?: AiJobProgress,
  ): AiJobRecord {
    pruneOldJobs();
    const id = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const record: AiJobRecord = {
      id,
      status: 'running',
      progress: initialProgress,
      createdAtMs: Date.now(),
    };
    aiJobs.set(id, record);
    const setProgress = (p: AiJobProgress) => {
      record.progress = p;
    };
    worker(setProgress)
      .then((result) => {
        record.status = 'done';
        record.result = result;
      })
      .catch((err) => {
        const formatted = formatApiError(err);
        record.status = 'error';
        record.error = formatted.message;
        record.errorStatus = formatted.status;
      });
    return record;
  }

  async function executeWhiteboardScan(body: {
    imageBase64?: string;
    mimeType?: string;
    noteContext?: string;
  }) {
    const { imageBase64, mimeType, noteContext } = body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      throw Object.assign(new Error('Vui lòng tải lên hình ảnh bảng học hoặc ghi chú.'), {
        httpStatus: 400,
      });
    }

    const cleanBase64 = imageBase64.includes(',')
      ? imageBase64.split(',')[1]
      : imageBase64;
    const safeMime =
      mimeType && /^image\/(png|jpeg|jpg|webp|heic)$/i.test(mimeType)
        ? mimeType === 'image/jpg'
          ? 'image/jpeg'
          : mimeType
        : 'image/jpeg';

    const prompt = `Bạn là giáo viên tiếng Anh chuyên hỗ trợ học viên Việt Nam tại trung tâm Anh ngữ.
Hãy đọc toàn bộ nội dung chữ viết tay trên ảnh bảng lớp học / vở ghi chú này (bao gồm cả từ vựng, cụm từ, câu ví dụ và mẫu câu) và trích xuất thông tin có cấu trúc cực kỳ chính xác.
${noteContext ? `Ghi chú thêm từ học viên: ${noteContext}` : ''}

Yêu cầu:
1. Đọc kỹ TOÀN BỘ cả cột trái lẫn cột phải của ảnh và trích xuất ĐẦY ĐỦ các từ vựng / cụm từ chính xuất hiện trong ảnh (tối đa 14 mục, viết ngắn gọn súc tích để phản hồi nhanh).
2. BẮT BUỘC mọi nội dung tiếng Việt (meaningVi, exampleVi, pronunciationTip, summaryVi, grammarNotes) phải viết tiếng Việt có ĐẦY ĐỦ dấu thanh chuẩn UTF-8 (tuyệt đối không viết không dấu).
3. Với mỗi mục:
   - term: Từ/cụm từ tiếng Anh chuẩn xác
   - ipa: Phiên âm IPA chuẩn Anh-Mỹ (ví dụ /kəˈlæb.ə.reɪt/)
   - partOfSpeech: Từ loại ngắn gọn (verb, noun, adj, phrase, idiom)
   - meaningVi: Nghĩa tiếng Việt có dấu tự nhiên, sát ngữ cảnh bài học
   - exampleEn: 1 câu ví dụ thực tế, ngắn gọn, tự nhiên dùng đúng từ/cụm đó
   - exampleVi: Dịch nghĩa tiếng Việt có dấu của câu ví dụ
   - collocations: 2 cụm từ tự nhiên người bản ngữ hay dùng với từ này
   - pronunciationTip: 1 mẹo phát âm ngắn gọn bằng tiếng Việt có dấu (nuốt âm cuối /t/, /k/, /s/, /dʒ/, trọng âm, hoặc nối âm).
4. Tóm tắt bài học bằng tiếng Việt có dấu (summaryVi) và liệt kê 2-3 điểm ngữ pháp / mẫu câu chính có trong ảnh (grammarNotes).
5. Chọn sceneKey phù hợp nhất ('office', 'coffee', hoặc 'airport').`;

    const interaction = await createTextInteractionResilient({
      input: [
        {
          type: 'image',
          mime_type: safeMime,
          data: cleanBase64,
        },
        {
          type: 'text',
          text: prompt,
        },
      ],
      thinking_level: 'low',
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: WHITEBOARD_DRAFT_SCHEMA,
      },
    });

    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      throw new Error('AI không trả về dữ liệu từ ảnh này. Hãy thử ảnh rõ nét hơn.');
    }
    return JSON.parse(rawJson);
  }

  async function executeEnrichVocab(body: {
    entries?: Array<{ term: string; meaningHint?: string }>;
    topicContext?: string;
  }) {
    const { entries, topicContext } = body;
    if (!Array.isArray(entries) || entries.length === 0) {
      throw Object.assign(new Error('Vui lòng nhập ít nhất 1 từ hoặc cụm từ.'), {
        httpStatus: 400,
      });
    }

    const formattedList = entries
      .slice(0, 20)
      .map((e, i) => `${i + 1}. ${e.term}${e.meaningHint ? ` (gợi ý nghĩa: ${e.meaningHint})` : ''}`)
      .join('\n');

    const prompt = `Bạn là giáo viên tiếng Anh hỗ trợ học viên Việt Nam.
Học viên vừa nhập tay danh sách từ/cụm từ sau từ buổi học:
${formattedList}
${topicContext ? `Chủ đề buổi học: ${topicContext}` : ''}

Hãy bổ sung đầy đủ thông tin học thuật chuẩn xác cho TẤT CẢ các từ/cụm từ trên dưới dạng JSON:
- BẮT BUỘC viết mọi nội dung tiếng Việt (meaningVi, exampleVi, pronunciationTip, summaryVi, grammarNotes) có ĐẦY ĐỦ dấu thanh chuẩn UTF-8 (tuyệt đối không viết không dấu).
- Giữ nguyên đầy đủ từng term học viên đã nhập (chỉnh lỗi chính tả nhỏ nếu rõ ràng).
- Cung cấp ipa (Anh-Mỹ), partOfSpeech, meaningVi (sát ngữ cảnh, tham khảo gợi ý nghĩa nếu có), exampleEn, exampleVi, collocations (2 cụm tự nhiên), và pronunciationTip (mẹo phát âm ngắn gọn cho người Việt).
- Tạo lessonTitle, topic, level (A2/B1/B2/C1), sceneKey ('office' | 'coffee' | 'airport'), summaryVi, và 2-3 grammarNotes liên quan.`;

    const interaction = await createTextInteractionResilient({
      input: prompt,
      thinking_level: 'low',
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: WHITEBOARD_DRAFT_SCHEMA,
      },
    });

    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      throw new Error('AI không trả về dữ liệu phân tích từ vựng.');
    }
    return JSON.parse(rawJson);
  }

  const DIALOGUE_LINE_SCHEMA = {
    type: 'object',
    properties: {
      speaker: { type: 'string', enum: ['Alex', 'Maya'] },
      textEn: { type: 'string' },
      textVi: { type: 'string' },
      ipaFocus: { type: 'string' },
      durationSec: { type: 'number' },
    },
    required: ['speaker', 'textEn', 'textVi', 'ipaFocus', 'durationSec'],
  };

  async function executeGenerateLesson(
    body: {
      vocabTerms?: Array<{ term: string; meaningVi?: string }>;
      topic?: string;
      level?: string;
      sceneKey?: string;
      durationPreset?: string;
    },
    onProgress?: (p: AiJobProgress) => void,
  ) {
    const { vocabTerms, topic, level, sceneKey, durationPreset } = body;
    if (!Array.isArray(vocabTerms) || vocabTerms.length === 0) {
      throw Object.assign(
        new Error('Cần ít nhất 1 từ vựng để tạo bài hội thoại & shadowing.'),
        { httpStatus: 400 },
      );
    }

    const presetCfg = resolvePodcastPreset(durationPreset);
    const maxVocabForPreset = Math.max(30, presetCfg.maxVocabCount);
    const normalizedVocab = vocabTerms
      .filter((v) => v && typeof v.term === 'string' && v.term.trim().length > 0)
      .slice(0, maxVocabForPreset);

    const targetLines = resolveTargetLinesForWordCount(
      presetCfg.preset,
      normalizedVocab.length,
    );

    const formatTermList = (items: Array<{ term: string; meaningVi?: string }>) =>
      items.map((v) => `${v.term.trim()}${v.meaningVi ? ` (${v.meaningVi.trim()})` : ''}`).join(', ');

    const allTermList = formatTermList(normalizedVocab);
    const hasCustomTopic = typeof topic === 'string' && topic.trim().length > 0;
    const customTopic = hasCustomTopic ? topic!.trim() : '';

    const [minWords, maxWords] = presetCfg.wordsPerLineRange;
    const isTwoPartScript = targetLines >= 20;
    const firstPartCount = isTwoPartScript ? Math.ceil(targetLines / 2) : targetLines;

    const part1Vocab = isTwoPartScript && normalizedVocab.length > 8
      ? normalizedVocab.slice(0, Math.ceil(normalizedVocab.length / 2))
      : normalizedVocab;
    const part2Vocab = isTwoPartScript && normalizedVocab.length > 8
      ? normalizedVocab.slice(Math.ceil(normalizedVocab.length / 2))
      : normalizedVocab;

    onProgress?.({
      stage: 'script',
      message: isTwoPartScript
        ? `AI đang lên ý tưởng & viết kịch bản Podcast ${presetCfg.approxMinutesLabel} (Phần 1/2 · ${normalizedVocab.length} từ SRS)...`
        : hasCustomTopic
          ? `AI đang viết kịch bản Podcast ${presetCfg.approxMinutesLabel} (${normalizedVocab.length} từ SRS)...`
          : `AI đang tự nghĩ tình huống hài hước & viết Podcast ${presetCfg.approxMinutesLabel} (${normalizedVocab.length} từ SRS)...`,
      completedSteps: 0,
      totalSteps: isTwoPartScript ? 2 : 1,
    });

    const scenarioInstruction = hasCustomTopic
      ? `Bối cảnh / Tình huống người dùng yêu cầu: "${customTopic}". Hãy bám sát bối cảnh này và biến nó thành một tập Podcast duyên dáng, có duyên, dễ nghe.`
      : `Người dùng ĐỂ TRỐNG bối cảnh để bạn toàn quyền sáng tạo! Hãy TỰ NGHĨ MỘT TÌNH HUỐNG đời thường thú vị, bất ngờ hoặc hơi hài hước (ví dụ: chuyện dở khóc dở cười ở công ty, buổi đi chơi/du lịch gặp sự cố vui, một cuộc tranh luận lầy lội ở quán cà phê, hoặc một kế hoạch "cháy" hài hước) giúp kết nối TẤT CẢ các từ vựng dưới đây — KỂ CẢ KHI chúng thuộc nhiều lĩnh vực hoàn toàn khác nhau — thành MỘT câu chuyện thống nhất, hợp lý và cực kỳ đáng nhớ!`;

    const promptPart1 = `Bạn là biên kịch Podcast học tiếng Anh hàng đầu (phong cách trò chuyện hóm hỉnh, đời thường, tung hứng thông minh như hai người bạn thân "Alex" và "Maya" nói chuyện với khán giả Việt Nam).
${scenarioInstruction}
Trình độ CEFR: ${level || 'B1'}
Thời lượng mục tiêu: ${presetCfg.approxMinutesLabel}${isTwoPartScript ? ' (Phần 1/2: Mở màn lôi cuốn, thiết lập tình huống hài hước và tung hứng ý chính)' : ''}.
Bắt buộc lồng ghép TỰ NHIÊN các từ vựng sau vào mạch chuyện (KHÔNG liệt kê gượng ép, mỗi từ phải nằm đúng ngữ cảnh để người nghe tự hiểu nghĩa qua câu chuyện): ${formatTermList(part1Vocab)}.

Yêu cầu chất lượng kịch bản:
- Câu chuyện phải có mở đầu gây tò mò, sự tung hứng vui vẻ/hài hước nhẹ nhàng, phản ứng chân thực ("No way!", "Hold on...", "Wait a second...", cười đùa tự nhiên), và kết thúc có dư vị (nếu là bài trọn gói 1 phần).
- Nếu các từ vựng khác lĩnh vực, hãy dùng cách ví von thông minh, tình huống trớ trêu hoặc chuyển cảnh duyên dáng để nối chúng lại cực kỳ logic — tuyệt đối không nói lan man rời rạc.
- BẮT BUỘC mọi phần tiếng Việt (topic, textVi, summaryVi, grammarNotes) viết tiếng Việt có ĐẦY ĐỦ dấu thanh chuẩn UTF-8.
- Tạo đúng ${firstPartCount} lượt thoại tự nhiên (mỗi lượt khoảng ${minWords}–${maxWords} từ tiếng Anh, xen kẽ Alex và Maya).
- Với mỗi lượt thoại cung cấp: speaker ("Alex" hoặc "Maya"), textEn (TUYỆT ĐỐI KHÔNG viết tiền tố tên người nói như "Alex:" hay "Maya:" ở đầu textEn — chỉ viết đúng câu tiếng Anh nhân vật nói), textVi, ipaFocus (1 cụm từ mục tiêu kèm IPA), durationSec (số giây ước tính khoảng ${Math.max(4, presetCfg.defaultLineDurationSec - 3)}–${presetCfg.defaultLineDurationSec + 4}).
- Cung cấp:
  - title (tiêu đề tiếng Anh cuốn hút, ngắn gọn, thể hiện tình huống câu chuyện)
  - topic (${hasCustomTopic ? `giữ sát "${customTopic}"` : 'tên tình huống ngắn gọn bằng tiếng Việt 4–8 chữ bạn vừa nghĩ ra'})
  - sceneKey (chọn bối cảnh gần nhất: "office", "coffee", hoặc "airport")
  - summaryVi (tóm tắt tiếng Việt ngắn 1–2 câu nêu rõ tình huống vui của tập Podcast)
  - grammarNotes (2–3 cấu trúc/idiom hay xuất hiện trong bài).`;

    const interaction1 = await createTextInteractionResilient({
      input: promptPart1,
      thinking_level: 'low',
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            topic: { type: 'string' },
            level: { type: 'string', enum: ['A2', 'B1', 'B2', 'C1'] },
            sceneKey: { type: 'string', enum: ['office', 'coffee', 'airport'] },
            summaryVi: { type: 'string' },
            grammarNotes: { type: 'array', items: { type: 'string' } },
            dialogueLines: {
              type: 'array',
              items: DIALOGUE_LINE_SCHEMA,
            },
          },
          required: ['title', 'topic', 'level', 'sceneKey', 'summaryVi', 'grammarNotes', 'dialogueLines'],
        },
      },
    });

    const rawJson1 = interaction1.output_text?.trim();
    if (!rawJson1) {
      throw new Error('Không thể tạo kịch bản hội thoại từ AI.');
    }

    const data = JSON.parse(rawJson1);
    type RawDialogueLine = {
      speaker: 'Alex' | 'Maya';
      textEn: string;
      textVi: string;
      ipaFocus: string;
      durationSec?: number;
    };
    let allRawLines: RawDialogueLine[] = Array.isArray(data.dialogueLines)
      ? data.dialogueLines.slice(0, firstPartCount)
      : [];

    // For 5+ minute (24-30 turn) podcasts, generate Part 2 smoothly continuing Part 1 so all target words fit naturally
    if (isTwoPartScript && allRawLines.length > 0) {
      const remainingCount = targetLines - allRawLines.length;
      if (remainingCount > 0) {
        onProgress?.({
          stage: 'script',
          message: `AI đang viết tiếp kịch bản Podcast ${presetCfg.approxMinutesLabel} (Phần 2/2)...`,
          completedSteps: 1,
          totalSteps: 2,
        });

        const lastFewLines = allRawLines
          .slice(-4)
          .map((l) => `${l.speaker}: ${l.textEn}`)
          .join('\n');
        const nextSpeaker =
          allRawLines[allRawLines.length - 1]?.speaker === 'Alex' ? 'Maya' : 'Alex';

        const promptPart2 = `Tiếp nối mạch Podcast vui nhộn "${data.title}" giữa Alex và Maya (trình độ ${level || 'B1'}, tình huống: ${customTopic || data.topic}).
4 câu thoại gần nhất của Phần 1:
${lastFewLines}

Hãy viết tiếp Phần 2 gồm đúng ${remainingCount} lượt thoại (bắt đầu bằng ${nextSpeaker}, xen kẽ Alex và Maya), đẩy cao trào câu chuyện hoặc tạo cú twist hài hước nhẹ nhàng, rồi chốt lại bài học/câu nói đùa duyên dáng để kết thúc tập Podcast thật tự nhiên.
BẮT BUỘC lồng ghép tự nhiên nhóm từ vựng còn lại này: ${formatTermList(part2Vocab)}.
Có thể nhắc lại nhẹ 1–2 từ ở Phần 1 để câu chuyện liền mạch (toàn bộ bộ từ: ${allTermList}).
Mỗi lượt khoảng ${minWords}–${maxWords} từ tiếng Anh. TUYỆT ĐỐI KHÔNG viết tên nhân vật ("Alex:", "Maya:") ở đầu textEn. BẮT BUỘC viết tiếng Việt có đầy đủ dấu thanh chuẩn UTF-8.`;

        try {
          const interaction2 = await createTextInteractionResilient({
            input: promptPart2,
            thinking_level: 'low',
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  dialogueLines: {
                    type: 'array',
                    items: DIALOGUE_LINE_SCHEMA,
                  },
                },
                required: ['dialogueLines'],
              },
            },
          });
          const rawJson2 = interaction2.output_text?.trim();
          if (rawJson2) {
            const parsed2 = JSON.parse(rawJson2);
            if (Array.isArray(parsed2.dialogueLines)) {
              allRawLines = [...allRawLines, ...parsed2.dialogueLines.slice(0, remainingCount)];
            }
          }
        } catch {
          // Keep Part 1 cleanly if Part 2 fails transiently
        }
      }
    }

    let cursorSec = 0;
    const normalizedLines = allRawLines.slice(0, 32).map((line, idx) => {
      const dur = Math.max(
        3,
        Math.min(18, Math.round(line.durationSec || presetCfg.defaultLineDurationSec)),
      );
      const startSec = cursorSec;
      const endSec = cursorSec + dur;
      cursorSec = endSec;
      return {
        id: `line-${idx + 1}`,
        speaker: (line.speaker === 'Alex' ? 'Alex' : 'Maya') as 'Alex' | 'Maya',
        textEn: stripLeadingSpeakerLabel(String(line.textEn || '')),
        textVi: line.textVi,
        ipaFocus: line.ipaFocus || '',
        startSec,
        endSec,
      };
    });

    const resolvedScene: 'office' | 'coffee' | 'airport' =
      hasCustomTopic && sceneKey && ['office', 'coffee', 'airport'].includes(sceneKey)
        ? sceneKey
        : ['office', 'coffee', 'airport'].includes(data.sceneKey)
          ? data.sceneKey
          : sceneKey || 'coffee';

    return {
      title: data.title,
      topic: hasCustomTopic ? customTopic : data.topic || 'Câu chuyện vui Podcast AI',
      level: data.level || level || 'B1',
      sceneKey: resolvedScene,
      summaryVi: data.summaryVi,
      grammarNotes: (data.grammarNotes || []).slice(0, 6),
      targetTerms: normalizedVocab.map((v) => v.term.trim()),
      dialogueLines: normalizedLines,
      durationPreset: presetCfg.preset,
    };
  }

  async function synthesizeSingleLineLiteWav(
    text: string,
    speaker: 'Alex' | 'Maya',
    accent: EnglishAccent = 'en-US',
  ): Promise<Uint8Array> {
    const cleanText = stripLeadingSpeakerLabel(text).slice(0, 360);
    const voice: TtsVoiceName = speaker === 'Alex' ? 'Puck' : 'Kore';
    const accentLabel = accent === 'en-GB' ? 'British English' : 'American English';
    const interaction = await runWithTimeout(
      (signal) =>
        audioAi.interactions.create(
          {
            model: 'gemini-3.8-flash-lite-tts',
            input: [
              {
                type: 'text' as const,
                text: cleanText,
                annotations: [
                  {
                    type: 'speech_metadata' as const,
                    style:
                      speaker === 'Alex'
                        ? `Warm, articulate ${accentLabel} podcast host at natural conversational pace`
                        : `Friendly, clear ${accentLabel} podcast co-host with expressive natural intonation`,
                  },
                ],
              },
            ],
            response_format: { type: 'audio' },
            generation_config: {
              speech_config: [{ language: accent, voice }],
            },
            store: false,
          } as Parameters<typeof audioAi.interactions.create>[0],
          { signal } as Record<string, unknown>,
        ),
      35000,
      `tts-lite-line`,
    );
    const b64 = (interaction as { output_audio?: { data?: string } })?.output_audio?.data;
    if (!b64) {
      throw new Error('Không thể tổng hợp giọng đọc cho lượt thoại.');
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  /**
   * Synthesizes a multi-turn dual-speaker podcast audio file on the server in 10-turn segments,
   * concatenates the resulting 24kHz WAV buffers into one seamless file, and serves it via binary URL.
   * Automatically falls back to concurrent per-line gemini-3.8-flash-lite-tts if flash-tts hits quota limits.
   */
  async function synthesizeChunkedDialogueAudio(
    lines: Array<{ speaker: string; textEn: string }>,
    onProgress?: (p: AiJobProgress) => void,
  ): Promise<{
    audioId: string;
    audioUrl: string;
    mimeType: string;
    durationSec: number;
    sizeBytes: number;
    lineRanges: LineSampleRange[];
  }> {
    const safeLines = lines
      .slice(0, 32)
      .map((l) => ({
        speaker: (l.speaker === 'Alex' ? 'Alex' : 'Maya') as 'Alex' | 'Maya',
        textEn: stripLeadingSpeakerLabel(String(l.textEn || '')),
      }))
      .filter((l) => l.textEn.length > 0);
    if (safeLines.length === 0) {
      throw Object.assign(new Error('Thiếu kịch bản hội thoại để tổng hợp giọng đọc.'), {
        httpStatus: 400,
      });
    }

    const segments = chunkDialogueForTts(safeLines, 10);
    const wavBuffers: Uint8Array[] = [];
    // Track whether each wavBuffer is a multi-line segment or an exact single-line WAV (from lite fallback)
    const wavMeta: Array<{ lines: Array<{ speaker: 'Alex' | 'Maya'; textEn: string }>; exactSingleLine: boolean }> = [];
    let flashTtsQuotaExhausted = false;

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      onProgress?.({
        stage: 'audio',
        message: `AI đang thu âm 2 giọng Podcast (chặng ${sIdx + 1}/${segments.length})...`,
        completedSteps: sIdx,
        totalSteps: segments.length,
      });

      const segmentLines = segments[sIdx];
      let segmentAudioBase64: string | undefined;
      let lastErr: unknown;

      if (!flashTtsQuotaExhausted) {
        const inputBlocks = segmentLines.map((line) => ({
          type: 'text' as const,
          text: line.textEn.slice(0, 360),
          annotations: [
            {
              type: 'speech_metadata' as const,
              speaker: line.speaker,
              style:
                line.speaker === 'Alex'
                  ? 'Warm, articulate American English podcast host at natural conversational pace'
                  : 'Friendly, clear English podcast co-host with expressive natural intonation',
            },
          ],
        }));

        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await sleepMs(800);
          try {
            const interaction = await runWithTimeout(
              (signal) =>
                audioAi.interactions.create(
                  {
                    model: 'gemini-3.8-flash-tts',
                    input: inputBlocks,
                    response_format: { type: 'audio' },
                    generation_config: {
                      speech_config: {
                        speakers: [
                          { speaker: 'Alex', voice: 'Puck' },
                          { speaker: 'Maya', voice: 'Kore' },
                        ],
                      },
                    },
                    store: false,
                  } as Parameters<typeof audioAi.interactions.create>[0],
                  { signal } as Record<string, unknown>,
                ),
              70000,
              `tts-segment-${sIdx + 1}`,
            );
            const outputAudio = (interaction as { output_audio?: { data?: string } })?.output_audio;
            if (outputAudio?.data) {
              segmentAudioBase64 = outputAudio.data;
              break;
            }
          } catch (err) {
            lastErr = err;
            const errMsg = (err instanceof Error ? err.message : String(err)).toLowerCase();
            if (errMsg.includes('429') || errMsg.includes('rate limit') || errMsg.includes('resource_exhausted')) {
              flashTtsQuotaExhausted = true;
              break;
            }
            if (!isTransientAiError(err)) throw err;
          }
        }
      }

      if (segmentAudioBase64) {
        wavBuffers.push(new Uint8Array(Buffer.from(segmentAudioBase64, 'base64')));
        wavMeta.push({ lines: segmentLines, exactSingleLine: false });
      } else if (flashTtsQuotaExhausted) {
        // Fallback to gemini-3.8-flash-lite-tts per turn with bounded concurrency (preserves order & exact boundaries)
        const fallbackWavs = await runWithConcurrency(segmentLines, 4, (line) =>
          synthesizeSingleLineLiteWav(line.textEn, line.speaker, 'en-US'),
        );
        for (let i = 0; i < segmentLines.length; i++) {
          wavBuffers.push(fallbackWavs[i]);
          wavMeta.push({ lines: [segmentLines[i]], exactSingleLine: true });
        }
      } else {
        throw lastErr || new Error(`Không thể tổng hợp giọng đọc ở chặng ${sIdx + 1}.`);
      }
    }

    onProgress?.({
      stage: 'audio',
      message: 'Đang ghép hoàn thiện file Podcast 2 giọng...',
      completedSteps: segments.length,
      totalSteps: segments.length,
    });

    const gapMs = 280;
    const lineRanges: LineSampleRange[] = [];
    let runningSampleOffset = 0;

    for (let bIdx = 0; bIdx < wavBuffers.length; bIdx++) {
      const parsedSeg = parseWavBuffer(wavBuffers[bIdx]);
      const bytesPerFrame = (parsedSeg.numChannels * parsedSeg.bitsPerSample) / 8;
      const segSamples = Math.floor(parsedSeg.pcmData.byteLength / bytesPerFrame);
      const meta = wavMeta[bIdx];
      if (meta.exactSingleLine || meta.lines.length === 1) {
        lineRanges.push({
          startSample: runningSampleOffset,
          endSample: runningSampleOffset + segSamples,
        });
      } else {
        const localRanges = computeBatchLineSampleRanges(
          parsedSeg.pcmData,
          meta.lines.map((l) => l.textEn),
          parsedSeg.sampleRate,
        );
        for (const r of localRanges) {
          lineRanges.push({
            startSample: runningSampleOffset + r.startSample,
            endSample: runningSampleOffset + r.endSample,
          });
        }
      }
      const gapFrames = Math.max(0, Math.round((parsedSeg.sampleRate * gapMs) / 1000));
      runningSampleOffset += segSamples + (bIdx < wavBuffers.length - 1 ? gapFrames : 0);
    }

    const { wav, durationSec } = concatenateWavBuffers(wavBuffers, gapMs);
    const wavNodeBuffer = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
    const audioId = `pod-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    pruneOldJobs();
    podcastAudioCache.set(audioId, {
      wav: wavNodeBuffer,
      mimeType: 'audio/wav',
      durationSec,
      createdAtMs: Date.now(),
    });

    return {
      audioId,
      audioUrl: `/api/ai/podcast-audio/${audioId}`,
      mimeType: 'audio/wav',
      durationSec,
      sizeBytes: wavNodeBuffer.byteLength,
      lineRanges,
    };
  }

  // Binary Podcast WAV download/streaming endpoint
  app.get('/api/ai/podcast-audio/:audioId', (req, res) => {
    const entry = podcastAudioCache.get(req.params.audioId);
    if (!entry) {
      res.status(404).json({ error: 'Bản thu tạm trên máy chủ đã hết hạn. Hãy bấm tạo lại âm thanh.' });
      return;
    }
    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('Content-Length', String(entry.wav.byteLength));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(entry.wav);
  });

  // Async Job Polling Endpoints (immune to upstream reverse-proxy 30s 502 timeouts)
  app.post('/api/ai/jobs/scan-whiteboard', (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    if (!req.body?.imageBase64 || typeof req.body.imageBase64 !== 'string') {
      res.status(400).json({ error: 'Vui lòng tải lên hình ảnh bảng học hoặc ghi chú.' });
      return;
    }
    const job = createBackgroundJob(() => executeWhiteboardScan(req.body));
    res.status(202).json({ jobId: job.id, status: job.status });
  });

  app.post('/api/ai/jobs/enrich-vocab', (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    if (!Array.isArray(req.body?.entries) || req.body.entries.length === 0) {
      res.status(400).json({ error: 'Vui lòng nhập ít nhất 1 từ hoặc cụm từ.' });
      return;
    }
    const job = createBackgroundJob(() => executeEnrichVocab(req.body));
    res.status(202).json({ jobId: job.id, status: job.status });
  });

  app.post('/api/ai/jobs/generate-lesson', (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    if (!Array.isArray(req.body?.vocabTerms) || req.body.vocabTerms.length === 0) {
      res.status(400).json({ error: 'Cần ít nhất 1 từ vựng để tạo bài hội thoại & shadowing.' });
      return;
    }
    const job = createBackgroundJob((setProgress) =>
      executeGenerateLesson(req.body, setProgress),
    );
    res.status(202).json({ jobId: job.id, status: job.status });
  });

  // Ultra-light AI endpoint: groups a learner's vocabulary pool into one coherent theme set
  app.post('/api/ai/group-vocab-by-theme', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    const { vocab, targetCount, preferredTopic } = (req.body || {}) as {
      vocab?: Array<{ id?: string; term?: string; meaningVi?: string }>;
      targetCount?: number;
      preferredTopic?: string;
    };
    if (!Array.isArray(vocab) || vocab.length === 0) {
      res.status(400).json({ error: 'Kho từ vựng trống, không thể lọc chủ đề.' });
      return;
    }

    const safePool = vocab
      .filter((v) => v && typeof v.id === 'string' && typeof v.term === 'string' && v.term.trim())
      .slice(0, 120);
    const safeTarget = Math.min(safePool.length, Math.max(1, Math.min(30, Math.round(Number(targetCount) || 6))));
    const numberedList = safePool
      .map((v, idx) => `${idx}: ${v.term!.trim()}${v.meaningVi ? ` — ${v.meaningVi.trim().slice(0, 50)}` : ''}`)
      .join('\n');
    const topicHint = typeof preferredTopic === 'string' && preferredTopic.trim()
      ? `Chủ đề ưu tiên của người dùng: "${preferredTopic.trim().slice(0, 100)}".`
      : 'Tự chọn một chủ đề đời thường hoặc công sở gắn kết chặt chẽ nhất từ danh sách.';

    try {
      const interaction = await createTextInteractionResilient({
        input: `Chọn đúng ${safeTarget} từ vựng CÓ LIÊN QUAN CHẶT CHẼ VỀ CHỦ ĐỀ NHẤT từ danh sách dưới đây để viết một hội thoại Shadowing tự nhiên.
${topicHint}
Chỉ trả về JSON gồm:
- themeLabelVi: tên chủ đề ngắn gọn (3–7 chữ tiếng Việt có dấu)
- selectedIndices: mảng đúng ${safeTarget} số nguyên (chỉ mục từ danh sách, không trùng)
- reasonVi: 1 câu ngắn giải thích vì sao nhóm từ này đi cùng nhau tự nhiên

Danh sách từ:
${numberedList}`,
        thinking_level: 'low',
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              themeLabelVi: { type: 'string' },
              selectedIndices: { type: 'array', items: { type: 'integer' } },
              reasonVi: { type: 'string' },
            },
            required: ['themeLabelVi', 'selectedIndices', 'reasonVi'],
          },
        },
      });

      const raw = interaction.output_text?.trim();
      if (!raw) {
        throw new Error('Phản hồi AI rỗng.');
      }
      const parsed = JSON.parse(raw) as {
        themeLabelVi?: string;
        selectedIndices?: number[];
        reasonVi?: string;
      };
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawIdx of Array.isArray(parsed.selectedIndices) ? parsed.selectedIndices : []) {
        const idx = Math.floor(Number(rawIdx));
        if (idx >= 0 && idx < safePool.length) {
          const id = safePool[idx].id!;
          if (!seen.has(id)) {
            seen.add(id);
            uniqueIds.push(id);
          }
        }
        if (uniqueIds.length >= safeTarget) break;
      }

      res.json({
        themeLabelVi: String(parsed.themeLabelVi || 'Nhóm từ theo chủ đề AI').slice(0, 80),
        selectedIds: uniqueIds,
        reasonVi: String(parsed.reasonVi || '').slice(0, 200),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể lọc chủ đề bằng AI lúc này.',
      });
    }
  });

  // Server-owned end-to-end Podcast pipeline: AI writes the script AND voices it directly on the server!
  app.post('/api/ai/jobs/create-podcast', (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    if (!Array.isArray(req.body?.vocabTerms) || req.body.vocabTerms.length === 0) {
      res.status(400).json({ error: 'Cần ít nhất 1 từ vựng để tạo tập Podcast.' });
      return;
    }
    const synthesizeAudio = req.body?.synthesizeAudio !== false;
    const job = createBackgroundJob(
      async (setProgress) => {
        const lesson = await executeGenerateLesson(req.body, setProgress);
        let audio: {
          audioId: string;
          audioUrl: string;
          mimeType: string;
          durationSec: number;
          sizeBytes: number;
        } | null = null;

        if (synthesizeAudio && lesson.dialogueLines.length > 0) {
          try {
            audio = await synthesizeChunkedDialogueAudio(lesson.dialogueLines, setProgress);
          } catch {
            // Still deliver the complete script cleanly if audio synthesis fails transiently
            audio = null;
          }
        }
        return { lesson, audio };
      },
      {
        stage: 'script',
        message: 'AI đang khởi tạo kịch bản Podcast trên máy chủ...',
      },
    );
    res.status(202).json({ jobId: job.id, status: job.status });
  });

  // Non-blocking chunked audio synthesis for any existing episode (up to 24 turns)
  app.post('/api/ai/jobs/tts-dialogue', (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    if (!Array.isArray(req.body?.lines) || req.body.lines.length === 0) {
      res.status(400).json({ error: 'Thiếu kịch bản hội thoại.' });
      return;
    }
    const job = createBackgroundJob(
      (setProgress) => synthesizeChunkedDialogueAudio(req.body.lines, setProgress),
      {
        stage: 'audio',
        message: 'AI đang chuẩn bị thu âm 2 giọng Podcast...',
      },
    );
    res.status(202).json({ jobId: job.id, status: job.status });
  });

  app.get('/api/ai/jobs/:jobId', (req, res) => {
    const job = aiJobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Không tìm thấy tác vụ AI hoặc tác vụ đã hết hạn.' });
      return;
    }
    res.json({
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      result: job.status === 'done' ? job.result : undefined,
      error: job.status === 'error' ? job.error : undefined,
    });
  });

  // 1. Scan Classroom Whiteboard / Notebook Photo -> Structured Lesson & Vocabulary
  app.post('/api/ai/scan-whiteboard', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const parsed = await executeWhiteboardScan(req.body);
      res.json(parsed);
    } catch (err) {
      const status = (err as { httpStatus?: number })?.httpStatus;
      if (status === 400) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 1b. Enrich Manually Imported Words / Phrases -> Structured Lesson & Vocabulary Cards
  app.post('/api/ai/enrich-vocab', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const parsed = await executeEnrichVocab(req.body);
      res.json(parsed);
    } catch (err) {
      const status = (err as { httpStatus?: number })?.httpStatus;
      if (status === 400) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 2. Generate Contextual Dialogue & Shadowing Episode from Vault Vocabulary
  app.post('/api/ai/generate-lesson', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const result = await executeGenerateLesson(req.body);
      res.json(result);
    } catch (err) {
      const status = (err as { httpStatus?: number })?.httpStatus;
      if (status === 400) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 3. Single-Speaker Native TTS for Vocabulary / Individual Shadowing Line (Unary WAV fallback)
  app.post('/api/ai/tts-word', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { text, voice, style, accent } = req.body as {
        text?: string;
        voice?: string;
        style?: string;
        accent?: string;
      };

      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        res.status(400).json({ error: 'Thiếu nội dung cần phát âm.' });
        return;
      }

      const safeText = stripLeadingSpeakerLabel(text).slice(0, 450);
      const allowedVoices: TtsVoiceName[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];
      const chosenVoice: TtsVoiceName =
        voice && allowedVoices.includes(voice as TtsVoiceName) ? (voice as TtsVoiceName) : 'Kore';
      const chosenAccent: EnglishAccent = accent === 'en-GB' ? 'en-GB' : 'en-US';
      const defaultStyle =
        chosenAccent === 'en-GB'
          ? 'Clear, natural British English teacher articulation'
          : 'Clear, natural American English teacher articulation';

      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: safeText,
            annotations: [
              {
                type: 'speech_metadata',
                style: style || defaultStyle,
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: chosenAccent,
              voice: chosenVoice,
            },
          ],
        },
        store: false,
      });

      const audio = interaction.output_audio;
      if (!audio?.data) {
        res.status(502).json({ error: 'Không tạo được âm thanh phát âm.' });
        return;
      }

      res.json({
        audioBase64: audio.data,
        mimeType: audio.mime_type || 'audio/wav',
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 3b. Ultra-Low-Latency Streaming Raw PCM (24kHz, mono, 16-bit LE) + L3 Server Warm Cache
  // Eliminates full-sentence wait & Base64 JSON overhead so Shadowing lines begin playback in ~250-500ms.
  app.post('/api/ai/tts-stream', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;

    const { text, voice, style, accent } = (req.body || {}) as {
      text?: string;
      voice?: string;
      style?: string;
      accent?: string;
    };

    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      res.status(400).json({ error: 'Thiếu nội dung cần phát âm.' });
      return;
    }

    const safeText = stripLeadingSpeakerLabel(text).slice(0, 450);
    const allowedVoices: TtsVoiceName[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];
    const chosenVoice: TtsVoiceName =
      voice && allowedVoices.includes(voice as TtsVoiceName) ? (voice as TtsVoiceName) : 'Kore';
    const chosenAccent: EnglishAccent = accent === 'en-GB' ? 'en-GB' : 'en-US';
    const cacheKey = buildServerTtsCacheKey(chosenAccent, chosenVoice, safeText);

    // L3 Server Warm Cache Hit -> flush raw PCM immediately (~30ms, 0 Gemini cost)
    const warmPcm = getWarmTtsPcm(cacheKey);
    if (warmPcm) {
      res.status(200);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Audio-Format', 'pcm-s16le');
      res.setHeader('X-Audio-Sample-Rate', '24000');
      res.setHeader('X-Audio-Channels', '1');
      res.setHeader('X-Audio-Cache', 'HIT');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(warmPcm.byteLength));
      res.end(warmPcm);
      return;
    }

    let clientClosed = false;
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        abortController.abort();
      }
    });

    const defaultStyle =
      chosenAccent === 'en-GB'
        ? 'Clear, natural British English teacher articulation'
        : 'Clear, natural American English teacher articulation';

    try {
      const stream = await audioAi.interactions.create(
        {
          model: 'gemini-3.8-flash-lite-tts',
          input: [
            {
              type: 'text',
              text: safeText,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: style || defaultStyle,
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language: chosenAccent,
                voice: chosenVoice,
              },
            ],
          },
          stream: true,
          store: false,
        } as Parameters<typeof audioAi.interactions.create>[0],
        { signal: abortController.signal } as Record<string, unknown>,
      );

      let headersFlushed = false;
      const collectedChunks: Buffer[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const event of stream as AsyncIterable<any>) {
        if (clientClosed) break;
        if (
          event?.event_type === 'step.delta' &&
          event?.delta?.type === 'audio' &&
          typeof event?.delta?.data === 'string' &&
          event.delta.data.length > 0
        ) {
          const pcmChunk = Buffer.from(event.delta.data, 'base64');
          if (pcmChunk.byteLength === 0) continue;

          if (!headersFlushed) {
            res.status(200);
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('X-Audio-Format', 'pcm-s16le');
            res.setHeader('X-Audio-Sample-Rate', '24000');
            res.setHeader('X-Audio-Channels', '1');
            res.setHeader('X-Audio-Cache', 'MISS');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders();
            headersFlushed = true;
          }

          collectedChunks.push(pcmChunk);
          res.write(pcmChunk);
        }
      }

      if (clientClosed) {
        if (!res.writableEnded) res.end();
        return;
      }

      if (collectedChunks.length === 0) {
        if (!headersFlushed) {
          res.status(502).json({ error: 'Không nhận được dữ liệu luồng âm thanh.' });
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      const fullPcm = Buffer.concat(collectedChunks);
      setWarmTtsPcm(cacheKey, fullPcm);
      if (!res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (clientClosed || abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!res.headersSent) {
        const formatted = formatApiError(err);
        if (formatted.status === 429) {
          res.status(429).json({ error: formatted.message, retryAfterSec: 20 });
          return;
        }
        res.status(formatted.status).json({ error: formatted.message });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // 3c. Batch Multi-Line Shadowing TTS (up to 10 lines in 1 single Gemini call + DSP split)
  // Cuts daily TTS request usage by 10x (2x vs prior 5-line batch) to maximize Free Tier quota!
  app.post('/api/ai/tts-batch', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;

    const { lines, accent } = (req.body || {}) as {
      lines?: Array<{ text?: string; speaker?: string; voice?: string }>;
      accent?: string;
    };

    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'Thiếu danh sách câu thoại cần tạo âm thanh.' });
      return;
    }

    const chosenAccent: EnglishAccent = accent === 'en-GB' ? 'en-GB' : 'en-US';
    const allowedVoices: TtsVoiceName[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];
    const normalized = lines.slice(0, 10).map((item, idx) => {
      const safeText = stripLeadingSpeakerLabel(String(item?.text || '')).slice(0, 320);
      const speaker: 'Alex' | 'Maya' = item?.speaker === 'Alex' ? 'Alex' : 'Maya';
      const defaultVoice: TtsVoiceName = speaker === 'Alex' ? 'Puck' : 'Kore';
      const voice: TtsVoiceName =
        item?.voice && allowedVoices.includes(item.voice as TtsVoiceName)
          ? (item.voice as TtsVoiceName)
          : defaultVoice;
      return {
        index: idx,
        text: safeText,
        speaker,
        voice,
        cacheKey: buildServerTtsCacheKey(chosenAccent, voice, safeText),
      };
    }).filter((item) => item.text.length > 0);

    if (normalized.length === 0) {
      res.status(400).json({ error: 'Danh sách câu thoại rỗng.' });
      return;
    }

    const clipsMap = new Map<number, { audioBase64: string; mimeType: string }>();
    const missingItems: typeof normalized = [];

    // 1. Pull any already-warm lines directly from L3 Server Warm Cache (0 Gemini cost)
    for (const item of normalized) {
      const cachedPcm = getWarmTtsPcm(item.cacheKey);
      if (cachedPcm) {
        const wav = buildWavFromPcm([new Uint8Array(cachedPcm)], 24000, 1, 16);
        clipsMap.set(item.index, {
          audioBase64: Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString('base64'),
          mimeType: 'audio/wav',
        });
      } else {
        missingItems.push(item);
      }
    }

    // 2. Synthesize ALL missing lines in ONE SINGLE Gemini API request and split cleanly via DSP
    if (missingItems.length > 0) {
      const accentLabel = chosenAccent === 'en-GB' ? 'British English' : 'American English';
      const uniqueSpeakers = new Set(missingItems.map((m) => m.speaker));
      const useDualSpeaker = uniqueSpeakers.size > 1;

      try {
        let outputAudioBase64: string | undefined;

        let handledPerLineFallback = false;

        if (useDualSpeaker) {
          const inputBlocks = missingItems.map((m) => ({
            type: 'text' as const,
            text: stripLeadingSpeakerLabel(m.text),
            annotations: [
              {
                type: 'speech_metadata' as const,
                speaker: m.speaker,
                style:
                  m.speaker === 'Alex'
                    ? `Clear, warm ${accentLabel} speaker at steady conversational pace; leave a clean half-second pause at the end of this turn`
                    : `Clear, expressive ${accentLabel} speaker at steady conversational pace; leave a clean half-second pause at the end of this turn`,
              },
            ],
          }));

          try {
            const interaction = await runWithTimeout(
              (signal) =>
                audioAi.interactions.create(
                  {
                    model: 'gemini-3.8-flash-tts',
                    input: inputBlocks,
                    response_format: { type: 'audio' },
                    generation_config: {
                      speech_config: {
                        speakers: [
                          { speaker: 'Alex', voice: 'Puck' },
                          { speaker: 'Maya', voice: 'Kore' },
                        ],
                      },
                    },
                    store: false,
                  } as Parameters<typeof audioAi.interactions.create>[0],
                  { signal } as Record<string, unknown>,
                ),
              70000,
              'tts-batch-dual',
            );
            outputAudioBase64 = (interaction as { output_audio?: { data?: string } })?.output_audio?.data;
          } catch (dualErr) {
            const msg = (dualErr instanceof Error ? dualErr.message : String(dualErr)).toLowerCase();
            if (msg.includes('429') || msg.includes('rate limit') || msg.includes('resource_exhausted')) {
              // Seamless fallback to gemini-3.8-flash-lite-tts with bounded concurrency (keeps Alex=Puck / Maya=Kore & exact clips)
              const fallbackWavs = await runWithConcurrency(missingItems, 4, (item) =>
                synthesizeSingleLineLiteWav(item.text, item.speaker, chosenAccent),
              );
              for (let i = 0; i < missingItems.length; i++) {
                const item = missingItems[i];
                const lineWav = fallbackWavs[i];
                const parsedLine = parseWavBuffer(lineWav);
                setWarmTtsPcm(
                  item.cacheKey,
                  Buffer.from(
                    parsedLine.pcmData.buffer,
                    parsedLine.pcmData.byteOffset,
                    parsedLine.pcmData.byteLength,
                  ),
                );
                clipsMap.set(item.index, {
                  audioBase64: Buffer.from(
                    lineWav.buffer,
                    lineWav.byteOffset,
                    lineWav.byteLength,
                  ).toString('base64'),
                  mimeType: 'audio/wav',
                });
              }
              handledPerLineFallback = true;
            } else {
              throw dualErr;
            }
          }
        } else {
          const singleVoice = missingItems[0].voice;
          const inputBlocks = missingItems.map((m) => ({
            type: 'text' as const,
            text: stripLeadingSpeakerLabel(m.text),
            annotations: [
              {
                type: 'speech_metadata' as const,
                style: `Clear, natural ${accentLabel} teacher articulation; pause clearly for half a second after this sentence`,
              },
            ],
          }));

          const interaction = await runWithTimeout(
            (signal) =>
              audioAi.interactions.create(
                {
                  model: 'gemini-3.8-flash-lite-tts',
                  input: inputBlocks,
                  response_format: { type: 'audio' },
                  generation_config: {
                    speech_config: [
                      {
                        language: chosenAccent,
                        voice: singleVoice,
                      },
                    ],
                  },
                  store: false,
                } as Parameters<typeof audioAi.interactions.create>[0],
                { signal } as Record<string, unknown>,
              ),
            60000,
            'tts-batch-single',
          );
          outputAudioBase64 = (interaction as { output_audio?: { data?: string } })?.output_audio?.data;
        }

        if (!handledPerLineFallback) {
          if (!outputAudioBase64) {
            res.status(502).json({ error: 'Không tổng hợp được lô giọng đọc AI.' });
            return;
          }

          const rawWavBytes = new Uint8Array(Buffer.from(outputAudioBase64, 'base64'));
          const parsed = parseWavBuffer(rawWavBytes);
          const splitPcms = splitBatchPcmIntoLines(
            parsed.pcmData,
            missingItems.map((m) => m.text),
            parsed.sampleRate,
          );

          for (let i = 0; i < missingItems.length; i++) {
            const item = missingItems[i];
            const segPcm = splitPcms[i] || parsed.pcmData;
            setWarmTtsPcm(item.cacheKey, Buffer.from(segPcm.buffer, segPcm.byteOffset, segPcm.byteLength));
            const segWav = buildWavFromPcm(
              [segPcm],
              parsed.sampleRate,
              parsed.numChannels,
              parsed.bitsPerSample,
            );
            clipsMap.set(item.index, {
              audioBase64: Buffer.from(segWav.buffer, segWav.byteOffset, segWav.byteLength).toString('base64'),
              mimeType: 'audio/wav',
            });
          }
        }
      } catch (err) {
        const formatted = formatApiError(err);
        if (formatted.status === 429) {
          res.status(429).json({ error: formatted.message, retryAfterSec: 20 });
          return;
        }
        res.status(formatted.status).json({ error: formatted.message });
        return;
      }
    }

    const orderedClips = normalized
      .map((item) => {
        const clip = clipsMap.get(item.index);
        return clip
          ? { index: item.index, audioBase64: clip.audioBase64, mimeType: clip.mimeType }
          : null;
      })
      .filter((c): c is { index: number; audioBase64: string; mimeType: string } => c !== null);

    res.json({
      clips: orderedClips,
      cacheHits: normalized.length - missingItems.length,
      synthesizedCount: missingItems.length,
    });
  });

  // 3d. AI-Free Instant Dictionary Lookup (Free Dictionary API + MyMemory/Wiktionary EN->VI + Server LRU)
  // Zero Gemini API calls, zero 429 rate-limit impact, <300ms lookup with IPA, POS, Vietnamese meaning & real MP3 audio.
  interface FreeDictEntry {
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    definitionEn: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
    audioUrl?: string;
    source: 'dictionary';
    cachedAtMs: number;
  }
  const freeDictCache = new Map<string, FreeDictEntry>();
  const MAX_FREE_DICT_CACHE = 500;

  async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number): Promise<T | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        signal: ac.signal,
        headers: { 'User-Agent': 'BoardLingo-Dictionary/1.0' },
      });
      if (!resp.ok) return null;
      return (await resp.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function translateEnToViFree(text: string): Promise<string> {
    const trimmed = text.trim().slice(0, 220);
    if (!trimmed) return '';
    // Primary: MyMemory free public translation memory (no API key)
    const mm = await fetchJsonWithTimeout<{
      responseStatus?: number;
      responseData?: { translatedText?: string };
    }>(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed)}&langpair=en|vi`,
      3200,
    );
    const candidate = mm?.responseData?.translatedText?.trim() || '';
    if (
      candidate &&
      !candidate.toUpperCase().includes('MYMEMORY WARNING') &&
      candidate.toLowerCase() !== trimmed.toLowerCase()
    ) {
      return candidate;
    }
    return '';
  }

  async function lookupVietnameseWiktionaryFallback(word: string): Promise<string> {
    const data = await fetchJsonWithTimeout<{
      query?: { pages?: Record<string, { extract?: string }> };
    }>(
      `https://vi.wiktionary.org/w/api.php?action=query&prop=extracts&explaintext=1&exchars=360&format=json&titles=${encodeURIComponent(word)}`,
      3000,
    );
    const pages = data?.query?.pages;
    if (!pages) return '';
    const firstPage = Object.values(pages)[0];
    const extract = firstPage?.extract || '';
    if (!extract) return '';
    // Pick the first clean Vietnamese gloss line (skipping section headers like === Tiếng Anh ===)
    const lines = extract
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 2 && !l.startsWith('=') && !l.startsWith('IPA'));
    return (lines[0] || '').slice(0, 140);
  }

  app.get('/api/dictionary/lookup', async (req, res) => {
    const rawWord = String(req.query.word || '').trim();
    const accent = req.query.accent === 'en-GB' ? 'en-GB' : 'en-US';
    const candidates = getLemmaCandidates(rawWord);

    if (candidates.length === 0) {
      res.status(400).json({ error: 'Thiếu từ cần tra cứu.' });
      return;
    }

    const cacheKey = `${accent}::${candidates[0]}`;
    const existing = freeDictCache.get(cacheKey);
    if (existing && Date.now() - existing.cachedAtMs < 24 * 60 * 60 * 1000) {
      // Refresh LRU
      freeDictCache.delete(cacheKey);
      freeDictCache.set(cacheKey, existing);
      res.json(existing);
      return;
    }

    interface DictApiPhonetic {
      text?: string;
      audio?: string;
    }
    interface DictApiEntry {
      word?: string;
      phonetic?: string;
      phonetics?: DictApiPhonetic[];
      meanings?: Array<{
        partOfSpeech?: string;
        definitions?: Array<{ definition?: string; example?: string; synonyms?: string[] }>;
        synonyms?: string[];
      }>;
    }

    let matchedEntry: DictApiEntry | null = null;
    let matchedTerm = candidates[0];
    let allPhonetics: DictApiPhonetic[] = [];
    let fallbackPhoneticText = '';

    const collectPhonetics = (entries: DictApiEntry[]) => {
      for (const entry of entries) {
        if (Array.isArray(entry.phonetics)) {
          allPhonetics.push(...entry.phonetics);
        }
        if (!fallbackPhoneticText && entry.phonetic) {
          fallbackPhoneticText = entry.phonetic;
        }
      }
    };

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const entries = await fetchJsonWithTimeout<DictApiEntry[]>(
        `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(candidate)}`,
        3500,
      );
      if (Array.isArray(entries) && entries.length > 0) {
        if (!matchedEntry) {
          matchedEntry = entries[0];
          matchedTerm = matchedEntry.word || candidate;
        }
        collectPhonetics(entries);
        const hasIpa = Boolean(fallbackPhoneticText || allPhonetics.some((p) => p.text));
        const hasAudio = allPhonetics.some((p) => p.audio && p.audio.length > 0);
        // If inflected word matched without IPA or human MP3, try 1 base lemma candidate to enrich phonetics
        if (hasIpa && hasAudio) {
          break;
        }
        if (i >= 1) {
          break;
        }
      }
    }

    // Extract IPA + real human pronunciation MP3 matching user's preferred US / UK accent
    const accentSuffix = accent === 'en-GB' ? '-uk' : '-us';
    const preferredPhonetic =
      allPhonetics.find((p) => p.audio?.toLowerCase().includes(accentSuffix) && p.text) ||
      allPhonetics.find((p) => p.text) ||
      null;
    const preferredAudio =
      allPhonetics.find((p) => p.audio?.toLowerCase().includes(accentSuffix))?.audio ||
      allPhonetics.find((p) => p.audio && p.audio.length > 0)?.audio ||
      undefined;

    const ipa = preferredPhonetic?.text || fallbackPhoneticText || '/.../';
    const primaryMeaning = matchedEntry?.meanings?.[0];
    const partOfSpeech = primaryMeaning?.partOfSpeech || 'word';
    const firstDefObj = primaryMeaning?.definitions?.[0];
    const definitionEn = firstDefObj?.definition || '';
    const exampleEn =
      primaryMeaning?.definitions?.find((d) => d.example)?.example ||
      matchedEntry?.meanings?.flatMap((m) => m.definitions || []).find((d) => d.example)?.example ||
      '';

    const rawSynonyms = [
      ...(primaryMeaning?.synonyms || []),
      ...(firstDefObj?.synonyms || []),
    ].filter((s) => typeof s === 'string' && s.trim().length > 0);
    const collocations = Array.from(new Set(rawSynonyms)).slice(0, 4);

    // Concurrently fetch Vietnamese meaning (and example translation if present) with zero AI cost
    const [termViRaw, defViRaw, exampleViRaw] = await Promise.all([
      translateEnToViFree(matchedTerm),
      definitionEn ? translateEnToViFree(definitionEn) : Promise.resolve(''),
      exampleEn ? translateEnToViFree(exampleEn) : Promise.resolve(''),
    ]);

    let meaningVi = termViRaw;
    if (defViRaw && defViRaw.toLowerCase() !== termViRaw.toLowerCase()) {
      meaningVi = termViRaw ? `${termViRaw} — ${defViRaw}` : defViRaw;
    }
    if (!meaningVi) {
      meaningVi = await lookupVietnameseWiktionaryFallback(matchedTerm);
    }
    if (!meaningVi) {
      meaningVi = definitionEn || `Từ tiếng Anh "${matchedTerm}" (bấm Giải thích AI để xem nghĩa chi tiết theo ngữ cảnh).`;
    }

    const result: FreeDictEntry = {
      term: matchedTerm,
      ipa,
      partOfSpeech,
      meaningVi,
      definitionEn,
      exampleEn,
      exampleVi: exampleViRaw || '',
      collocations,
      pronunciationTip: generateVietnamesePronunciationTip(matchedTerm, ipa),
      audioUrl: preferredAudio,
      source: 'dictionary',
      cachedAtMs: Date.now(),
    };

    freeDictCache.set(cacheKey, result);
    while (freeDictCache.size > MAX_FREE_DICT_CACHE) {
      const oldestKey = freeDictCache.keys().next().value;
      if (!oldestKey) break;
      freeDictCache.delete(oldestKey);
    }

    res.json(result);
  });

  // 4. Dual-Speaker Natural Dialogue TTS for Listening & Shadowing Studio
  app.post('/api/ai/tts-dialogue', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { lines } = req.body as {
        lines?: Array<{ speaker: string; textEn: string }>;
      };

      if (!Array.isArray(lines) || lines.length === 0) {
        res.status(400).json({ error: 'Thiếu kịch bản hội thoại.' });
        return;
      }

      const trimmedLines = lines.slice(0, 12);
      const inputBlocks = trimmedLines.map((line) => {
        const spk = line.speaker === 'Alex' ? 'Alex' : 'Maya';
        return {
          type: 'text' as const,
          text: stripLeadingSpeakerLabel(line.textEn).slice(0, 260),
          annotations: [
            {
              type: 'speech_metadata' as const,
              speaker: spk,
              style:
                spk === 'Alex'
                  ? 'Warm, articulate American English speaker at natural conversational pace'
                  : 'Friendly, clear English speaker with natural intonation',
            },
          ],
        };
      });

      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-tts',
        input: inputBlocks,
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: {
            speakers: [
              { speaker: 'Alex', voice: 'Puck' },
              { speaker: 'Maya', voice: 'Kore' },
            ],
          },
        },
        store: false,
      });

      const audio = interaction.output_audio;
      if (!audio?.data) {
        res.status(502).json({ error: 'Không thể tổng hợp giọng đọc hội thoại.' });
        return;
      }

      res.json({
        audioBase64: audio.data,
        mimeType: audio.mime_type || 'audio/wav',
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 5. Shadowing Audio Transcription & Pronunciation Feedback for Vietnamese Learners
  app.post('/api/ai/shadow-score', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { targetText, audioBase64, mimeType, spokenText } = req.body as {
        targetText?: string;
        audioBase64?: string;
        mimeType?: string;
        spokenText?: string;
      };

      if (!targetText || typeof targetText !== 'string') {
        res.status(400).json({ error: 'Thiếu câu mẫu tiếng Anh để chấm điểm.' });
        return;
      }

      let transcript = (spokenText || '').trim();

      if (audioBase64 && typeof audioBase64 === 'string') {
        const cleanAudio = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
        const transInteraction = await audioAi.interactions.create({
          model: 'gemini-3.5-transcribe',
          input: [
            {
              type: 'audio',
              data: cleanAudio,
              mime_type: mimeType || 'audio/webm',
            },
            {
              type: 'text',
              text: 'Transcribe the English speech verbatim without correcting mistakes.',
            },
          ],
          store: false,
        });
        transcript = transInteraction.output_text?.trim() || transcript;
      }

      if (!transcript) {
        res.status(400).json({
          error: 'Không nghe rõ giọng nói. Vui lòng nói gần micro hơn hoặc thử nhập câu bạn vừa đọc.',
        });
        return;
      }

      const report = scoreShadowAttempt(targetText, transcript);

      // Ask Gemini for a concise, actionable Vietnamese pronunciation tip
      try {
        const tipInteraction = await createTextInteractionResilient({
          input: `Câu mẫu tiếng Anh: "${targetText}"
Người học Việt Nam vừa đọc (bản ghi nhận): "${transcript}"
Điểm khớp: ${report.scorePercent}%.
Hãy đưa ra đúng 2 câu nhận xét tiếng Việt ngắn gọn, khích lệ và thực tế (tập trung vào âm cuối /s/, /t/, /ed/, nối âm, hoặc trọng âm câu để đọc tự nhiên như bản ngữ).`,
          thinking_level: 'low',
        });
        report.coachingTipVi = tipInteraction.output_text?.trim() || undefined;
      } catch {
        // Keep deterministic score report even if secondary coaching tip fails
      }

      res.json(report);
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 6. Tap-to-Lookup Dictionary Word -> Instant SRS Card Draft
  app.post('/api/ai/lookup-word', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { word, contextSentence } = req.body as {
        word?: string;
        contextSentence?: string;
      };

      if (!word || typeof word !== 'string') {
        res.status(400).json({ error: 'Thiếu từ cần tra cứu.' });
        return;
      }

      const interaction = await createTextInteractionResilient({
        input: `Tra cứu nhanh từ tiếng Anh "${word.trim()}"${
          contextSentence ? ` trong câu ngữ cảnh: "${contextSentence}"` : ''
        } cho học viên Việt Nam. Trả về JSON đầy đủ IPA, từ loại, nghĩa tiếng Việt sát ngữ cảnh, câu ví dụ, 2 collocations, và 1 mẹo phát âm cho người Việt.`,
        thinking_level: 'low',
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              term: { type: 'string' },
              ipa: { type: 'string' },
              partOfSpeech: { type: 'string' },
              meaningVi: { type: 'string' },
              exampleEn: { type: 'string' },
              exampleVi: { type: 'string' },
              collocations: { type: 'array', items: { type: 'string' } },
              pronunciationTip: { type: 'string' },
            },
            required: [
              'term',
              'ipa',
              'partOfSpeech',
              'meaningVi',
              'exampleEn',
              'exampleVi',
              'collocations',
              'pronunciationTip',
            ],
          },
        },
      });

      const raw = interaction.output_text?.trim();
      if (!raw) {
        res.status(502).json({ error: 'Không thể tra cứu từ này.' });
        return;
      }
      res.json(JSON.parse(raw));
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 7. Low-Anxiety AI Roleplay Partner with Vocabulary Mission Tracking
  app.post('/api/ai/roleplay', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { scenarioTitle, scenarioPrompt, targetTerms, messages } = req.body as {
        scenarioTitle?: string;
        scenarioPrompt?: string;
        targetTerms?: string[];
        messages?: Array<{ role: 'user' | 'assistant'; textEn: string }>;
      };

      if (!Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: 'Thiếu nội dung hội thoại.' });
        return;
      }

      const historyText = messages
        .slice(-10)
        .map((m) => `${m.role === 'user' ? 'Learner' : 'Partner'}: ${m.textEn}`)
        .join('\n');

      const latestUserMessage = [...messages].reverse().find((m) => m.role === 'user')?.textEn || '';
      const targetList = (targetTerms || []).slice(0, 10);

      const prompt = `Bạn là đối tác luyện giao tiếp tiếng Anh trong tình huống "${scenarioTitle || 'Everyday Conversation'}".
Bối cảnh vai diễn: ${scenarioPrompt || 'Friendly English conversation partner'}.
Danh sách từ vựng mục tiêu học viên cần tập sử dụng: ${targetList.join(', ')}.

Lịch sử hội thoại:
${historyText}

Câu mới nhất của học viên: "${latestUserMessage}"

Hãy phản hồi bằng JSON gồm:
- replyEn: Câu đáp lại tự nhiên bằng tiếng Anh (1-2 câu ngắn, hỏi gợi mở để học viên tiếp tục nói).
- replyVi: Dịch nghĩa tiếng Việt của replyEn.
- nativeRewrite: Viết lại câu mới nhất của học viên sao cho tự nhiên như người bản ngữ hơn (nếu câu học viên đã rất tự nhiên, khen ngắn gọn và giữ nguyên câu đẹp nhất).
- coachingTipVi: Nhận xét ngữ pháp/từ vựng ngắn gọn bằng tiếng Việt (1 câu).
- usedTargetTerms: Mảng các từ trong danh sách mục tiêu mà học viên đã sử dụng (kể cả chia thì/dạng từ) trong câu mới nhất.
- suggestedNextReplyEn: 1 câu gợi ý trả lời cho lượt tiếp theo của học viên có lồng ghép 1 từ mục tiêu chưa dùng.`;

      const interaction = await createTextInteractionResilient({
        input: prompt,
        thinking_level: 'low',
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              replyEn: { type: 'string' },
              replyVi: { type: 'string' },
              nativeRewrite: { type: 'string' },
              coachingTipVi: { type: 'string' },
              usedTargetTerms: { type: 'array', items: { type: 'string' } },
              suggestedNextReplyEn: { type: 'string' },
            },
            required: [
              'replyEn',
              'replyVi',
              'nativeRewrite',
              'coachingTipVi',
              'usedTargetTerms',
              'suggestedNextReplyEn',
            ],
          },
        },
      });

      const raw = interaction.output_text?.trim();
      if (!raw) {
        res.status(502).json({ error: 'Không nhận được phản hồi từ đối tác AI.' });
        return;
      }
      res.json(JSON.parse(raw));
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // Mount Vite middleware in dev or serve static dist in production
  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`BoardLingo server listening on http://localhost:${PORT}`);
    });
  } else {
    // Open port 3000 immediately so cold-boot health checks never hit ECONNREFUSED
    // while Vite warms up its middleware in parallel.
    const vitePromise = createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`BoardLingo dev server listening on http://localhost:${PORT}`);
    });

    await vitePromise;
  }
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
