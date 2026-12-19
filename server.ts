import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { scoreShadowAttempt } from './src/utils/shadowScoring.ts';
import {
  chunkDialogueForTts,
  concatenateWavBuffers,
  resolvePodcastPreset,
} from './src/utils/wavConcat.ts';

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

  function pruneOldJobs() {
    const cutoff = Date.now() - 25 * 60 * 1000;
    for (const [id, job] of aiJobs.entries()) {
      if (job.createdAtMs < cutoff) aiJobs.delete(id);
    }
    for (const [id, audio] of podcastAudioCache.entries()) {
      if (audio.createdAtMs < cutoff) podcastAudioCache.delete(id);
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
    const termList = vocabTerms
      .slice(0, 14)
      .map((v) => `${v.term}${v.meaningVi ? ` (${v.meaningVi})` : ''}`)
      .join(', ');

    const [minWords, maxWords] = presetCfg.wordsPerLineRange;
    const isTwoPartScript = presetCfg.targetLines >= 20;
    const firstPartCount = isTwoPartScript ? 12 : presetCfg.targetLines;

    onProgress?.({
      stage: 'script',
      message: isTwoPartScript
        ? `AI đang viết kịch bản Podcast ${presetCfg.approxMinutesLabel} (Phần 1/2)...`
        : `AI đang viết kịch bản Podcast ${presetCfg.approxMinutesLabel} (${presetCfg.targetLines} lượt thoại)...`,
      completedSteps: 0,
      totalSteps: isTwoPartScript ? 2 : 1,
    });

    const promptPart1 = `Tạo một bài Podcast hội thoại tiếng Anh tự nhiên giữa 2 host "Alex" và "Maya" cho người học Việt Nam.
Chủ đề: ${topic || 'Giao tiếp thực tế'}
Trình độ CEFR: ${level || 'B1'}
Thời lượng mục tiêu: ${presetCfg.approxMinutesLabel}${isTwoPartScript ? ' (Phần 1/2: Mở đầu, dẫn dắt câu chuyện và thảo luận ý chính)' : ''}.
Bắt buộc lồng ghép tự nhiên các từ vựng sau vào hội thoại: ${termList}.

Yêu cầu:
- BẮT BUỘC mọi phần tiếng Việt (textVi, summaryVi, grammarNotes) viết tiếng Việt có ĐẦY ĐỦ dấu thanh chuẩn UTF-8.
- Tạo đúng ${firstPartCount} lượt thoại tự nhiên như Podcast bản ngữ (mỗi lượt khoảng ${minWords}–${maxWords} từ tiếng Anh, có phản ứng tự nhiên xen kẽ giữa Alex và Maya).
- Với mỗi lượt thoại cung cấp: speaker ("Alex" hoặc "Maya"), textEn, textVi, ipaFocus (1 cụm từ quan trọng kèm IPA), durationSec (số giây ước tính khoảng ${Math.max(4, presetCfg.defaultLineDurationSec - 3)}–${presetCfg.defaultLineDurationSec + 4}).
- Cung cấp title (tiếng Anh ngắn gọn), summaryVi (tóm tắt tiếng Việt 1–2 câu), grammarNotes (2–3 cấu trúc hay trong bài).`;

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

    // For 5-minute (24-turn) podcasts, generate Part 2 smoothly continuing Part 1 so nothing truncates
    if (isTwoPartScript && allRawLines.length > 0) {
      const remainingCount = presetCfg.targetLines - allRawLines.length;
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

        const promptPart2 = `Tiếp nối mạch Podcast "${data.title}" giữa Alex và Maya (trình độ ${level || 'B1'}, chủ đề ${topic || data.topic}).
4 câu thoại gần nhất của Phần 1:
${lastFewLines}

Hãy viết tiếp Phần 2 gồm đúng ${remainingCount} lượt thoại (bắt đầu bằng ${nextSpeaker}, xen kẽ Alex và Maya), đào sâu thêm ví dụ thực tế, lời khuyên hữu ích và kết thúc tập Podcast tự nhiên.
Tiếp tục lồng ghép tự nhiên các từ vựng: ${termList}.
Mỗi lượt khoảng ${minWords}–${maxWords} từ tiếng Anh. BẮT BUỘC viết tiếng Việt có đầy đủ dấu thanh chuẩn UTF-8.`;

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
    const normalizedLines = allRawLines.slice(0, 24).map((line, idx) => {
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
        textEn: line.textEn,
        textVi: line.textVi,
        ipaFocus: line.ipaFocus || '',
        startSec,
        endSec,
      };
    });

    return {
      title: data.title,
      topic: topic || data.topic || 'Everyday English',
      level: data.level || level || 'B1',
      sceneKey: sceneKey || data.sceneKey || 'office',
      summaryVi: data.summaryVi,
      grammarNotes: (data.grammarNotes || []).slice(0, 6),
      targetTerms: vocabTerms.slice(0, 14).map((v) => v.term),
      dialogueLines: normalizedLines,
      durationPreset: presetCfg.preset,
    };
  }

  /**
   * Synthesizes a multi-turn dual-speaker podcast audio file on the server in compact 6-turn segments,
   * concatenates the resulting 24kHz WAV buffers into one seamless file, and serves it via binary URL.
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
  }> {
    const safeLines = lines.slice(0, 24).filter((l) => l.textEn?.trim());
    if (safeLines.length === 0) {
      throw Object.assign(new Error('Thiếu kịch bản hội thoại để tổng hợp giọng đọc.'), {
        httpStatus: 400,
      });
    }

    const segments = chunkDialogueForTts(safeLines, 6);
    const wavBuffers: Uint8Array[] = [];

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      onProgress?.({
        stage: 'audio',
        message: `AI đang thu âm 2 giọng Podcast (chặng ${sIdx + 1}/${segments.length})...`,
        completedSteps: sIdx,
        totalSteps: segments.length,
      });

      const segmentLines = segments[sIdx];
      const inputBlocks = segmentLines.map((line) => {
        const spk = line.speaker === 'Alex' ? 'Alex' : 'Maya';
        return {
          type: 'text' as const,
          text: `${spk}: ${line.textEn.trim().slice(0, 360)}`,
          annotations: [
            {
              type: 'speech_metadata' as const,
              speaker: spk,
              style:
                spk === 'Alex'
                  ? 'Warm, articulate American English podcast host at natural conversational pace'
                  : 'Friendly, clear English podcast co-host with expressive natural intonation',
            },
          ],
        };
      });

      let segmentAudioBase64: string | undefined;
      let lastErr: unknown;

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
            45000,
            `tts-segment-${sIdx + 1}`,
          );
          const outputAudio = (interaction as { output_audio?: { data?: string } })?.output_audio;
          if (outputAudio?.data) {
            segmentAudioBase64 = outputAudio.data;
            break;
          }
        } catch (err) {
          lastErr = err;
          if (!isTransientAiError(err)) throw err;
        }
      }

      if (!segmentAudioBase64) {
        throw lastErr || new Error(`Không thể tổng hợp giọng đọc ở chặng ${sIdx + 1}.`);
      }

      wavBuffers.push(new Uint8Array(Buffer.from(segmentAudioBase64, 'base64')));
    }

    onProgress?.({
      stage: 'audio',
      message: 'Đang ghép hoàn thiện file Podcast 2 giọng...',
      completedSteps: segments.length,
      totalSteps: segments.length,
    });

    const { wav, durationSec } = concatenateWavBuffers(wavBuffers, 300);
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

  // 3. Single-Speaker Native TTS for Vocabulary / Individual Shadowing Line
  app.post('/api/ai/tts-word', async (req, res) => {
    if (!assertApiKeyConfigured(res)) return;
    try {
      const { text, voice, style } = req.body as {
        text?: string;
        voice?: string;
        style?: string;
      };

      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        res.status(400).json({ error: 'Thiếu nội dung cần phát âm.' });
        return;
      }

      const safeText = text.trim().slice(0, 450);
      const allowedVoices = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];
      const chosenVoice = voice && allowedVoices.includes(voice) ? voice : 'Kore';

      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: safeText,
            annotations: [
              {
                type: 'speech_metadata',
                style: style || 'Clear, natural native English teacher articulation',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: 'en-US',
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
          text: `${spk}: ${line.textEn.trim().slice(0, 260)}`,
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
