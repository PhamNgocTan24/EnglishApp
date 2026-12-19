import type { ExerciseKind, ExerciseQuestion, VocabItem } from '../types/learning';

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deterministicShuffle<T>(arr: T[], seed: number): T[] {
  const copy = [...arr];
  let s = seed + 1;
  for (let i = copy.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) % 4294967296;
    const j = s % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function splitSentenceIntoChunks(sentence: string): string[] {
  const words = sentence.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 5) return words;
  const chunks: string[] = [];
  let i = 0;
  while (i < words.length) {
    const remaining = words.length - i;
    const size = remaining === 3 ? 3 : remaining <= 2 ? remaining : 2;
    chunks.push(words.slice(i, i + size).join(' '));
    i += size;
  }
  return chunks;
}

const FALLBACK_DISTRACTORS = [
  'collaborate',
  'deadline',
  'prioritize',
  'negotiate',
  'take initiative',
  'constructive feedback',
  'itinerary',
  'streamline',
  'follow up',
  'clarify',
];

/**
 * Generates contextual multi-mode exercises directly from the learner's vocabulary vault.
 */
export function buildExercisesFromVault(
  vocabList: VocabItem[],
  modeFilter: ExerciseKind | 'mixed' = 'mixed',
  maxCount: number = 8,
): ExerciseQuestion[] {
  if (vocabList.length === 0) return [];

  const sorted = [...vocabList].sort((a, b) => a.srsLevel - b.srsLevel || a.reviewCount - b.reviewCount);
  const allTerms = Array.from(new Set([...vocabList.map((v) => v.term), ...FALLBACK_DISTRACTORS]));
  const kinds: ExerciseKind[] =
    modeFilter === 'mixed'
      ? ['cloze', 'listening', 'sentence_order', 'collocation']
      : [modeFilter];

  const questions: ExerciseQuestion[] = [];

  for (let i = 0; i < Math.min(maxCount, sorted.length); i++) {
    const item = sorted[i];
    const kind = kinds[i % kinds.length];

    if (kind === 'cloze') {
      const regex = new RegExp(`\\b${escapeRegExp(item.term)}\\b`, 'i');
      const hasTermInExample = regex.test(item.exampleEn);
      const maskedEn = hasTermInExample
        ? item.exampleEn.replace(regex, '________')
        : `Complete the sentence with the word meaning "${item.meaningVi}": We need to ________ effectively today.`;

      const distractors = deterministicShuffle(
        allTerms.filter((t) => t.toLowerCase() !== item.term.toLowerCase()),
        i + 7,
      ).slice(0, 3);

      const options = deterministicShuffle([item.term, ...distractors], i + 31);

      questions.push({
        id: `ex-cloze-${item.id}`,
        kind: 'cloze',
        vocabId: item.id,
        term: item.term,
        promptVi: `Điền từ phù hợp vào chỗ trống (${item.partOfSpeech} · ${item.meaningVi})`,
        promptEn: maskedEn,
        options,
        correctAnswer: item.term,
        explanationVi: `${item.term} (${item.ipa}): ${item.meaningVi}. Câu mẫu: "${item.exampleEn}" — ${item.exampleVi}`,
        ipa: item.ipa,
      });
    } else if (kind === 'listening') {
      const distractors = deterministicShuffle(
        vocabList
          .filter((v) => v.id !== item.id)
          .map((v) => v.meaningVi),
        i + 13,
      ).slice(0, 3);

      while (distractors.length < 3) {
        const extra = ['Lịch trình công tác', 'Thỏa thuận điều khoản', 'Ưu tiên công việc', 'Đưa ra nhận xét tích cực'];
        const pick = extra[distractors.length % extra.length];
        if (pick !== item.meaningVi && !distractors.includes(pick)) {
          distractors.push(pick);
        } else {
          distractors.push(`Nghĩa khác #${distractors.length + 1}`);
        }
      }

      const options = deterministicShuffle([item.meaningVi, ...distractors], i + 41);

      questions.push({
        id: `ex-listen-${item.id}`,
        kind: 'listening',
        vocabId: item.id,
        term: item.term,
        promptVi: 'Nghe phát âm bản ngữ và chọn đúng nghĩa tiếng Việt',
        promptEn: item.term,
        options,
        correctAnswer: item.meaningVi,
        explanationVi: `"${item.term}" (${item.ipa}) có nghĩa là "${item.meaningVi}". Lưu ý: ${item.pronunciationTip}`,
        ipa: item.ipa,
      });
    } else if (kind === 'sentence_order') {
      const baseSentence = item.exampleEn.trim();
      const chunks = splitSentenceIntoChunks(baseSentence);
      const shuffledChunks = deterministicShuffle(chunks, i + 59);
      // Ensure it is not already in exact order when chunks > 1
      if (shuffledChunks.join(' ') === chunks.join(' ') && shuffledChunks.length > 1) {
        [shuffledChunks[0], shuffledChunks[1]] = [shuffledChunks[1], shuffledChunks[0]];
      }

      questions.push({
        id: `ex-order-${item.id}`,
        kind: 'sentence_order',
        vocabId: item.id,
        term: item.term,
        promptVi: `Sắp xếp các cụm từ để tạo câu có nghĩa: "${item.exampleVi}"`,
        promptEn: item.term,
        chunks: shuffledChunks,
        correctAnswer: baseSentence,
        explanationVi: `Câu chuẩn: "${baseSentence}" (${item.exampleVi}).`,
        ipa: item.ipa,
      });
    } else {
      // collocation
      const targetCollocation =
        item.collocations[0] || `use ${item.term} naturally`;
      const otherCollocations = vocabList
        .filter((v) => v.id !== item.id && v.collocations.length > 0)
        .map((v) => v.collocations[0]);

      const fallbackColls = [
        'meet a tight deadline',
        'collaborate closely with',
        'give constructive feedback',
        'negotiate a better deal',
        'prioritize urgent tasks',
        'take the initiative',
      ].filter((c) => c.toLowerCase() !== targetCollocation.toLowerCase());

      const distractors = deterministicShuffle(
        Array.from(new Set([...otherCollocations, ...fallbackColls])).filter(
          (c) => c.toLowerCase() !== targetCollocation.toLowerCase(),
        ),
        i + 19,
      ).slice(0, 3);

      const options = deterministicShuffle([targetCollocation, ...distractors], i + 73);

      questions.push({
        id: `ex-coll-${item.id}`,
        kind: 'collocation',
        vocabId: item.id,
        term: item.term,
        promptVi: `Chọn cụm từ tự nhiên (Collocation) đi kèm với từ "${item.term}" (${item.meaningVi})`,
        promptEn: item.term,
        options,
        correctAnswer: targetCollocation,
        explanationVi: `Người bản ngữ thường dùng cụm "${targetCollocation}". Ví dụ: ${item.exampleEn}`,
        ipa: item.ipa,
      });
    }
  }

  return questions;
}
