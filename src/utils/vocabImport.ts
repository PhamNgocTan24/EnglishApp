import type { ScannedWhiteboardDraft } from '../types/learning';

export interface ParsedManualEntry {
  term: string;
  meaningHint?: string;
}

/**
 * Parses raw user-pasted words/phrases (newline, semicolon, or bullet separated).
 * Supports optional meaning separators like "term - meaning", "term: meaning", or "term | meaning".
 */
export function parseManualVocabInput(rawText: string): ParsedManualEntry[] {
  const lines = rawText
    .split(/\r?\n|;/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, '').trim())
    .filter(Boolean);

  const entries: ParsedManualEntry[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    // Support "term - meaning", "term: meaning", "term | meaning", "term = meaning" while preserving hyphenated words
    const match = line.match(/^(.+?)(?:\s*[:=|–—]\s*|\s+-\s+)(.+)$/);
    const term = (match ? match[1] : line).trim();
    const meaningHint = match ? match[2].trim() : undefined;

    if (!term || term.length > 120) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    entries.push({
      term,
      meaningHint: meaningHint ? meaningHint.slice(0, 300) : undefined,
    });

    if (entries.length >= 20) break;
  }

  return entries;
}

/**
 * Builds an immediate local ScannedWhiteboardDraft from parsed manual entries
 * so the learner can edit and save without waiting for AI if desired.
 */
export function buildInstantDraftFromManualEntries(
  entries: ParsedManualEntry[],
  topicInput?: string,
): ScannedWhiteboardDraft {
  const topic = topicInput?.trim() || 'Từ vựng nhập tay';
  return {
    lessonTitle: `Bộ từ vựng: ${topic}`,
    topic,
    level: 'B1',
    sceneKey: 'office',
    summaryVi: `Danh sách ${entries.length} từ và cụm từ do bạn nhập trực tiếp để lưu vào kho ôn tập SRS và tạo bài tập thực hành.`,
    grammarNotes: [
      'Nhấn vào từng ô để chỉnh sửa nhanh nghĩa tiếng Việt hoặc phiên âm IPA trước khi lưu.',
    ],
    vocabulary: entries.map((e) => ({
      term: e.term,
      ipa: '/.../',
      partOfSpeech: e.term.includes(' ') ? 'phrase' : 'word',
      meaningVi: e.meaningHint || `Nghĩa của "${e.term}" (nhấn để chỉnh sửa)`,
      exampleEn: `Let us practice using "${e.term}" naturally in conversation.`,
      exampleVi: `Hãy luyện dùng "${e.term}" một cách tự nhiên trong giao tiếp.`,
      collocations: [],
      pronunciationTip: 'Chú ý nhấn đúng trọng âm và bật rõ âm cuối.',
    })),
  };
}

/**
 * Splits manual vocabulary entries into compact mini-batches (default 5 items)
 * so every AI JSON generation stays fast, accurate, and immune to output truncation.
 */
export function chunkManualEntries<T>(items: T[], batchSize = 5): T[][] {
  const safeSize = Math.max(1, Math.floor(batchSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Progressively merges a newly completed AI batch draft into the accumulated draft,
 * preserving first-batch metadata while deduplicating terms case-insensitively.
 */
export function mergeEnrichedBatchDraft(
  existing: ScannedWhiteboardDraft | null,
  incoming: ScannedWhiteboardDraft,
): ScannedWhiteboardDraft {
  if (!existing) {
    return {
      ...incoming,
      grammarNotes: incoming.grammarNotes.slice(0, 6),
      vocabulary: [...incoming.vocabulary],
    };
  }

  const seenTerms = new Set(existing.vocabulary.map((v) => v.term.trim().toLowerCase()));
  const mergedVocab = [...existing.vocabulary];
  for (const item of incoming.vocabulary) {
    const key = item.term.trim().toLowerCase();
    if (!key || seenTerms.has(key)) continue;
    seenTerms.add(key);
    mergedVocab.push(item);
  }

  const seenNotes = new Set(existing.grammarNotes.map((n) => n.trim().toLowerCase()));
  const mergedNotes = [...existing.grammarNotes];
  for (const note of incoming.grammarNotes) {
    const key = note.trim().toLowerCase();
    if (!key || seenNotes.has(key) || mergedNotes.length >= 6) continue;
    seenNotes.add(key);
    mergedNotes.push(note);
  }

  return {
    ...existing,
    grammarNotes: mergedNotes,
    vocabulary: mergedVocab,
  };
}

