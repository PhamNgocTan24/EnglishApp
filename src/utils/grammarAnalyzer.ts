import type { VocabItem } from '../types/learning';

export type GrammarCategory = 'modal' | 'tense' | 'structure' | 'phrase' | 'clause';

export interface GrammarHighlight {
  id: string;
  patternNameVi: string;
  formula: string;
  matchedText: string;
  wordIndices: number[];
  usageVi: string;
  commIntentVi: string;
  category: GrammarCategory;
}

export interface VoicemailPrompt {
  recipientVi: string;
  contextLabelVi: string;
  scenarioVi: string;
  starterEn: string;
  targetHintVi: string;
  closingEn: string;
  durationGoalSec: number;
}

interface GrammarRule {
  id: string;
  regex: RegExp;
  patternNameVi: string;
  formula: string;
  usageVi: string;
  commIntentVi: string;
  category: GrammarCategory;
}

const GRAMMAR_RULES: GrammarRule[] = [
  {
    id: 'polite-would-mind',
    regex: /\bwould you mind\b(?:\s+[a-z]+ing)?/i,
    patternNameVi: 'Lời nhờ lịch sự',
    formula: 'Would you mind + V-ing / if + S + V-ed?',
    usageVi: 'Cách nhờ vả lịch sự trong công sở và giao tiếp với người lạ.',
    commIntentVi: 'Yêu cầu lịch sự',
    category: 'modal',
  },
  {
    id: 'polite-could-you',
    regex: /\bcould (?:you|we)\b(?:\s+\w+){0,2}/i,
    patternNameVi: 'Đề nghị / nhờ vả trang nhã',
    formula: 'Could you / Could we + V (bare)?',
    usageVi: 'Dùng "could" thay cho "can" để giọng điệu mềm mỏng, chuyên nghiệp hơn.',
    commIntentVi: 'Đề xuất lịch sự',
    category: 'modal',
  },
  {
    id: 'would-rather',
    regex: /\bwould rather\b(?:\s+\w+){0,2}/i,
    patternNameVi: 'Bày tỏ sự ưu tiên',
    formula: 'S + would rather + V (bare) (than + V)',
    usageVi: 'Diễn tả lựa chọn bạn thích hơn một phương án khác trong giao tiếp hằng ngày.',
    commIntentVi: 'Chọn phương án',
    category: 'modal',
  },
  {
    id: 'look-forward-to',
    regex: /\blook(?:ing)? forward to\b(?:\s+\w+)?/i,
    patternNameVi: 'Cụm bày tỏ mong đợi',
    formula: 'look forward to + V-ing / Noun',
    usageVi: 'Lưu ý sau "to" ở đây là danh từ hoặc V-ing, rất hay gặp cuối email/tin nhắn.',
    commIntentVi: 'Kết thúc chuyên nghiệp',
    category: 'structure',
  },
  {
    id: 'indirect-question',
    regex: /\b(?:do you know|can you tell me|could you tell me|i was wondering|let me know)\s+(?:if|whether|when|where|how|what|why)\b/i,
    patternNameVi: 'Câu hỏi gián tiếp',
    formula: 'Do you know / Let me know + wh-/if + S + V',
    usageVi: 'Sau từ để hỏi giữ nguyên trật tự câu khẳng định (S + V), nghe tự nhiên và lịch sự.',
    commIntentVi: 'Hỏi thông tin khéo',
    category: 'clause',
  },
  {
    id: 'present-perfect',
    regex: /\b(?:have|has|'ve|'s)\s+(?:just|already|ever|never|not|yet|still)?\s*(?:been|done|made|seen|sent|got|taken|given|found|worked|started|finished|updated|checked|reviewed|scheduled|decided|prepared|discussed|reached|agreed|[a-z]{3,}ed)\b/i,
    patternNameVi: 'Hiện tại hoàn thành',
    formula: 'have / has + V3 / V-ed',
    usageVi: 'Nói về việc vừa xong, kinh nghiệm, hoặc kết quả còn liên quan đến hiện tại.',
    commIntentVi: 'Cập nhật tiến độ',
    category: 'tense',
  },
  {
    id: 'conditional-clause',
    regex: /\bif\s+[a-z']+(?:\s+[a-z']+){1,5}\s*,\s*(?:we|i|you|they|it|that)\s+(?:can|could|will|would|'ll|'d)\b/i,
    patternNameVi: 'Câu điều kiện giao tiếp',
    formula: 'If + mệnh đề điều kiện, S + will / would / can + V',
    usageVi: 'Nối giả định với phương án xử lý — cấu trúc xương sống khi bàn kế hoạch.',
    commIntentVi: 'Thương lượng & lập kế hoạch',
    category: 'clause',
  },
  {
    id: 'need-to-have-to',
    regex: /\b(?:need(?:s|ed)? to|have to|has to|had to|ought to|should|might want to)\b(?:\s+\w+)?/i,
    patternNameVi: 'Động từ chỉ nhu cầu / lời khuyên',
    formula: 'S + need to / should / have to + V (bare)',
    usageVi: 'Phân biệt nhanh: "should/might want to" khuyên nhẹ nhàng; "have to" bắt buộc theo quy định.',
    commIntentVi: 'Nhắc việc & khuyên nhủ',
    category: 'modal',
  },
  {
    id: 'going-to-plan',
    regex: /\b(?:am|is|are|'m|'re|'s)\s+going to\s+\w+/i,
    patternNameVi: 'Kế hoạch tương lai gần',
    formula: 'be going to + V (bare)',
    usageVi: 'Nói về dự định đã có sẵn trong đầu; khi nói nhanh thường nối thành "gonna".',
    commIntentVi: 'Thông báo dự định',
    category: 'tense',
  },
  {
    id: 'gerund-infinitive',
    regex: /\b(?:suggest|recommend|avoid|enjoy|consider|mind|finish|keep)\s+[a-z]+ing\b/i,
    patternNameVi: 'Động từ đi với V-ing',
    formula: 'suggest / avoid / enjoy / keep + V-ing',
    usageVi: 'Nhóm động từ trung cấp luôn kéo theo V-ing thay vì "to + V".',
    commIntentVi: 'Đưa ra góp ý',
    category: 'structure',
  },
  {
    id: 'passive-voice',
    regex: /\b(?:is|are|was|were|be|been)\s+(?:being\s+)?(?:made|done|sent|built|kept|set|scheduled|updated|reviewed|approved|delayed|cancelled|canceled|moved|shared|prepared|expected|supposed)\b/i,
    patternNameVi: 'Câu bị động thông dụng',
    formula: 'be + V3 / V-ed',
    usageVi: 'Tập trung vào sự việc/kết quả thay vì người thực hiện — rất phổ biến trong báo cáo.',
    commIntentVi: 'Báo cáo trạng thái',
    category: 'structure',
  },
  {
    id: 'used-to',
    regex: /\bused to\s+\w+/i,
    patternNameVi: 'Thói quen trong quá khứ',
    formula: 'S + used to + V (bare)',
    usageVi: 'Kể lại việc trước đây thường làm nhưng giờ đã thay đổi.',
    commIntentVi: 'Kể trải nghiệm',
    category: 'tense',
  },
  {
    id: 'phrasal-workplace',
    regex: /\b(?:follow up|wrap up|reach out|touch base|figure out|look into|put off|come up with|get back to|bring up|sort out|catch up|check in|run out of|keep in mind|in charge of|make sure)\b/i,
    patternNameVi: 'Cụm động từ giao tiếp',
    formula: 'Verb + preposition / particle (ý nghĩa cố định)',
    usageVi: 'Dùng cụm động từ thay vì động từ đơn trang trọng giúp câu nói tự nhiên như người bản ngữ.',
    commIntentVi: 'Giao tiếp tự nhiên',
    category: 'phrase',
  },
  {
    id: 'discourse-markers',
    regex: /\b(?:by the way|as a result|on the other hand|in fact|actually|basically|to be honest|sounds good|that makes sense|good point|fair enough|no worries|for instance|at the same time)\b/i,
    patternNameVi: 'Từ nối dẫn dắt câu chuyện',
    formula: 'Từ nối đầu / giữa câu + mệnh đề',
    usageVi: 'Giúp bạn có thêm nhịp nghỉ tự nhiên và chuyển ý mượt mà khi giao tiếp thực tế.',
    commIntentVi: 'Giữ mạch hội thoại',
    category: 'phrase',
  },
  {
    id: 'relative-clause',
    regex: /\b(?:who|which|that)\s+(?:is|are|was|were|has|have|can|will|would|needs?|helps?|makes?|takes?|works?)\b/i,
    patternNameVi: 'Mệnh đề quan hệ',
    formula: 'Danh từ + who / which / that + V',
    usageVi: 'Ghép 2 ý ngắn thành 1 câu mượt hơn để giải thích rõ người hoặc vật đang nhắc tới.',
    commIntentVi: 'Mô tả chi tiết',
    category: 'clause',
  },
];

function mapCharSpanToWordIndices(
  tokens: string[],
  matchStart: number,
  matchEnd: number,
): number[] {
  const indices: number[] = [];
  let cursor = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tokStart = cursor;
    const tokEnd = cursor + tokens[i].length;
    if (tokEnd > matchStart && tokStart < matchEnd) {
      indices.push(i);
    }
    cursor = tokEnd + 1;
  }
  return indices;
}

/**
 * Deterministically extracts key B1/B2 intermediate grammar structures and daily
 * communication phrases from an English dialogue line with 0 AI API calls.
 */
export function analyzeSentenceGrammar(textEn: string): GrammarHighlight[] {
  const trimmed = textEn.trim();
  if (!trimmed) return [];
  const normalized = trimmed.replace(/\s+/g, ' ');
  const tokens = normalized.split(' ');
  const results: GrammarHighlight[] = [];
  const seenIds = new Set<string>();

  for (const rule of GRAMMAR_RULES) {
    const match = rule.regex.exec(normalized);
    if (!match || seenIds.has(rule.id)) continue;

    const wordIndices = mapCharSpanToWordIndices(
      tokens,
      match.index,
      match.index + match[0].length,
    );
    if (wordIndices.length === 0) continue;

    seenIds.add(rule.id);
    results.push({
      id: rule.id,
      patternNameVi: rule.patternNameVi,
      formula: rule.formula,
      matchedText: match[0].trim(),
      wordIndices,
      usageVi: rule.usageVi,
      commIntentVi: rule.commIntentVi,
      category: rule.category,
    });

    if (results.length >= 3) break;
  }

  return results;
}

/**
 * Generates a realistic daily-communication voicemail speaking prompt for a vocabulary
 * flashcard so learners bridge memorized words straight into natural spoken sentences.
 */
export function buildVoicemailPromptForVocab(item: VocabItem): VoicemailPrompt {
  const term = item.term.trim();
  const pos = (item.partOfSpeech || '').toLowerCase();
  const collocation = item.collocations[0];
  const hint = collocation
    ? `Dùng từ "${term}" (hoặc cụm "${collocation}") trong 2–3 câu ngắn.`
    : `Dùng tự nhiên từ "${term}" (${item.meaningVi}) trong 2–3 câu ngắn.`;

  if (pos.includes('verb') || pos.includes('phrasal')) {
    return {
      recipientVi: 'Đồng nghiệp cùng nhóm',
      contextLabelVi: 'Tin nhắn thoại công việc · ~20 giây',
      scenarioVi: `Đồng nghiệp vừa lỡ cuộc gọi của bạn. Hãy để lại voicemail ngắn cập nhật tình hình và nhớ dùng động từ "${term}".`,
      starterEn: `Hi Alex, sorry I missed you. I'm calling to ${term}...`,
      targetHintVi: hint,
      closingEn: 'Call me back when you have a minute. Thanks!',
      durationGoalSec: 20,
    };
  }

  if (pos.includes('adj')) {
    return {
      recipientVi: 'Quản lý / khách hàng',
      contextLabelVi: 'Tin nhắn thoại phản hồi · ~20 giây',
      scenarioVi: `Bạn cần gửi nhận xét nhanh về kế hoạch sắp tới. Hãy để lại voicemail giải thích lý do và dùng tính từ "${term}".`,
      starterEn: `Hello Maya, quick update on our plan — I think it's quite ${term} because...`,
      targetHintVi: hint,
      closingEn: 'Let me know what you think. Talk soon!',
      durationGoalSec: 20,
    };
  }

  return {
    recipientVi: 'Bạn bè / đồng nghiệp thân',
    contextLabelVi: 'Tin nhắn thoại hằng ngày · ~20 giây',
    scenarioVi: `Bạn gọi điện nhưng máy bận. Hãy để lại một tin nhắn thoại tự nhiên nhắc tới "${term}" và hẹn trao đổi lại.`,
    starterEn: `Hey, it's me! Just calling about the ${term}...`,
    targetHintVi: hint,
    closingEn: 'Give me a ring when you are free. Bye!',
    durationGoalSec: 20,
  };
}
