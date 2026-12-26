import type { SrsRating, VocabItem } from '../types/learning';

export const SRS_LEVEL_LABELS: Record<number, { title: string; subtitle: string }> = {
  1: { title: 'Cấp 1 · Mới nạp', subtitle: 'Cần ôn lại trong hôm nay' },
  2: { title: 'Cấp 2 · Nhớ ngắn hạn', subtitle: 'Ôn sau 1 ngày' },
  3: { title: 'Cấp 3 · Đang quen', subtitle: 'Ôn sau 3 ngày' },
  4: { title: 'Cấp 4 · Nhớ khá chắc', subtitle: 'Ôn sau 7 ngày' },
  5: { title: 'Cấp 5 · Ghi nhớ sâu', subtitle: 'Ôn sau 21 ngày' },
};

const LEVEL_INTERVAL_MINUTES: Record<number, number> = {
  1: 10,          // 10 minutes
  2: 60 * 24,     // 1 day
  3: 60 * 24 * 3, // 3 days
  4: 60 * 24 * 7, // 7 days
  5: 60 * 24 * 21 // 21 days
};

export interface SrsScheduleResult {
  srsLevel: number;
  easeFactor: number;
  intervalMinutes: number;
  nextReviewAt: number;
  reviewCount: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/**
 * MochiMochi Golden-Time + SM-2 hybrid scheduler.
 * Keeps mastery between levels 1..5 and calculates exact next review epoch.
 */
export function calculateNextReview(
  item: Pick<VocabItem, 'srsLevel' | 'easeFactor' | 'intervalMinutes' | 'reviewCount'>,
  rating: SrsRating,
  nowMs: number = Date.now(),
): SrsScheduleResult {
  const currentLevel = clamp(Math.round(item.srsLevel || 1), 1, 5);
  const currentEase = clamp(item.easeFactor || 2.5, 1.3, 3.5);
  const nextReviewCount = Math.max(0, Math.round(item.reviewCount || 0)) + 1;

  let nextLevel = currentLevel;
  let nextEase = currentEase;
  let intervalMinutes = LEVEL_INTERVAL_MINUTES[currentLevel] ?? 10;

  if (rating === 'again') {
    nextLevel = 1;
    nextEase = clamp(Number((currentEase - 0.25).toFixed(2)), 1.3, 3.5);
    intervalMinutes = 10; // Golden immediate retry in 10 min
  } else if (rating === 'hard') {
    nextLevel = clamp(currentLevel, 1, 5);
    nextEase = clamp(Number((currentEase - 0.1).toFixed(2)), 1.3, 3.5);
    intervalMinutes = Math.max(60 * 12, Math.round((LEVEL_INTERVAL_MINUTES[nextLevel] ?? 1440) * 0.6));
  } else if (rating === 'good') {
    nextLevel = clamp(currentLevel + 1, 1, 5);
    nextEase = clamp(Number((currentEase + 0.05).toFixed(2)), 1.3, 3.5);
    intervalMinutes = LEVEL_INTERVAL_MINUTES[nextLevel] ?? 60 * 24 * 21;
  } else {
    // easy
    nextLevel = clamp(currentLevel + 2, 1, 5);
    nextEase = clamp(Number((currentEase + 0.15).toFixed(2)), 1.3, 3.5);
    const base = LEVEL_INTERVAL_MINUTES[nextLevel] ?? 60 * 24 * 21;
    intervalMinutes = Math.min(525600, Math.round(base * 1.25));
  }

  return {
    srsLevel: nextLevel,
    easeFactor: nextEase,
    intervalMinutes,
    nextReviewAt: nowMs + intervalMinutes * 60 * 1000,
    reviewCount: nextReviewCount,
  };
}

export function getDueVocab(items: VocabItem[], nowMs: number = Date.now()): VocabItem[] {
  return items
    .filter((item) => item.nextReviewAt <= nowMs)
    .sort((a, b) => {
      if (a.srsLevel !== b.srsLevel) return a.srsLevel - b.srsLevel;
      return a.nextReviewAt - b.nextReviewAt;
    });
}

function shuffleWithRng<T>(arr: T[], randomFn: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(randomFn() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export interface PodcastVocabSelection {
  selected: VocabItem[];
  dueCount: number;
  fillerCount: number;
}

/**
 * Selects target vocabulary for a Podcast based on SRS review urgency.
 * Prioritizes due cards (lowest SRS level first, randomized within each level),
 * then fills remaining slots with upcoming lowest-level cards if needed.
 */
export function selectPodcastVocabBySrsPriority(
  items: VocabItem[],
  targetCount: number,
  nowMs: number = Date.now(),
  randomFn: () => number = Math.random,
): PodcastVocabSelection {
  const safeTarget = Math.max(0, Math.floor(targetCount));
  if (safeTarget === 0 || items.length === 0) {
    return { selected: [], dueCount: 0, fillerCount: 0 };
  }

  // Deduplicate by case-insensitive term while keeping the most urgent copy
  const byTerm = new Map<string, VocabItem>();
  for (const item of items) {
    const key = item.term.trim().toLowerCase();
    if (!key) continue;
    const prev = byTerm.get(key);
    if (!prev) {
      byTerm.set(key, item);
      continue;
    }
    const prevDue = prev.nextReviewAt <= nowMs;
    const currDue = item.nextReviewAt <= nowMs;
    if ((currDue && !prevDue) || (currDue === prevDue && item.srsLevel < prev.srsLevel)) {
      byTerm.set(key, item);
    }
  }

  const bucketByLevelAndShuffle = (pool: VocabItem[]): VocabItem[] => {
    const levels = new Map<number, VocabItem[]>();
    for (const item of pool) {
      const lvl = clamp(Math.round(item.srsLevel || 1), 1, 5);
      const list = levels.get(lvl) || [];
      list.push(item);
      levels.set(lvl, list);
    }
    const orderedLevels = Array.from(levels.keys()).sort((a, b) => a - b);
    const result: VocabItem[] = [];
    for (const lvl of orderedLevels) {
      result.push(...shuffleWithRng(levels.get(lvl) || [], randomFn));
    }
    return result;
  };

  const uniqueItems = Array.from(byTerm.values());
  const duePool = uniqueItems.filter((item) => item.nextReviewAt <= nowMs);
  const upcomingPool = uniqueItems.filter((item) => item.nextReviewAt > nowMs);

  const prioritizedDue = bucketByLevelAndShuffle(duePool);
  const prioritizedUpcoming = bucketByLevelAndShuffle(upcomingPool);

  const pickedDue = prioritizedDue.slice(0, safeTarget);
  const neededFiller = Math.max(0, safeTarget - pickedDue.length);
  const pickedFiller = neededFiller > 0 ? prioritizedUpcoming.slice(0, neededFiller) : [];

  return {
    selected: [...pickedDue, ...pickedFiller],
    dueCount: pickedDue.length,
    fillerCount: pickedFiller.length,
  };
}

export interface ThematicPodcastVocabSelection extends PodcastVocabSelection {
  themeLabelVi: string;
  sameLessonCount: number;
  strategy: 'lesson-cluster' | 'keyword-match' | 'srs-fallback';
}

const THEME_BUCKETS: Array<{ labelVi: string; keywords: string[] }> = [
  {
    labelVi: 'Công việc & Họp hành',
    keywords: [
      'meeting', 'project', 'deadline', 'team', 'report', 'client', 'manager', 'schedule',
      'budget', 'task', 'feedback', 'proposal', 'agenda', 'office', 'colleague', 'presentation',
      'review', 'update', 'launch', 'contract', 'strategy', 'goal', 'priority', 'reschedule',
      'họp', 'dự án', 'báo cáo', 'đồng nghiệp', 'khách hàng', 'công việc', 'kế hoạch', 'hạn chót',
      'lịch', 'quản lý', 'ưu tiên', 'góp ý', 'đề xuất', 'mục tiêu', 'hợp đồng', 'thuyết trình',
    ],
  },
  {
    labelVi: 'Du lịch & Di chuyển',
    keywords: [
      'flight', 'airport', 'ticket', 'hotel', 'trip', 'travel', 'luggage', 'booking',
      'itinerary', 'passport', 'delay', 'boarding', 'train', 'taxi', 'map', 'destination',
      'bay', 'sân bay', 'vé', 'khách sạn', 'du lịch', 'hành lý', 'đặt chỗ', 'lịch trình',
      'hộ chiếu', 'chuyến', 'di chuyển', 'trễ', 'điểm đến',
    ],
  },
  {
    labelVi: 'Ăn uống & Đời sống',
    keywords: [
      'coffee', 'cafe', 'restaurant', 'food', 'drink', 'order', 'menu', 'taste', 'cook',
      'dinner', 'lunch', 'breakfast', 'friend', 'weekend', 'relax', 'hobby', 'shopping',
      'cà phê', 'quán', 'nhà hàng', 'ăn', 'uống', 'gọi món', 'thực đơn', 'bạn bè',
      'cuối tuần', 'thư giãn', 'mua sắm', 'bữa',
    ],
  },
  {
    labelVi: 'Giao tiếp & Thương lượng',
    keywords: [
      'negotiate', 'agree', 'compromise', 'persuade', 'clarify', 'confirm', 'explain',
      'apologize', 'suggest', 'recommend', 'discuss', 'ask', 'answer', 'message', 'call',
      'đàm phán', 'thương lượng', 'đồng ý', 'thỏa thuận', 'thuyết phục', 'làm rõ', 'xác nhận',
      'giải thích', 'xin lỗi', 'gợi ý', 'thảo luận', 'nhắn', 'gọi điện', 'giao tiếp',
    ],
  },
  {
    labelVi: 'Tài chính & Kinh doanh',
    keywords: [
      'cost', 'price', 'profit', 'revenue', 'salary', 'invoice', 'payment', 'invest',
      'market', 'sales', 'growth', 'discount', 'refund', 'tax', 'expense', 'deal',
      'chi phí', 'giá', 'lợi nhuận', 'doanh thu', 'lương', 'hóa đơn', 'thanh toán', 'đầu tư',
      'thị trường', 'bán hàng', 'tăng trưởng', 'giảm giá', 'hoàn tiền', 'thuế',
    ],
  },
  {
    labelVi: 'Công nghệ & Học tập',
    keywords: [
      'software', 'app', 'feature', 'data', 'bug', 'design', 'user', 'online', 'ai',
      'study', 'learn', 'practice', 'skill', 'exam', 'vocabulary', 'grammar', 'course',
      'phần mềm', 'ứng dụng', 'tính năng', 'dữ liệu', 'lỗi', 'thiết kế', 'người dùng',
      'học', 'luyện', 'kỹ năng', 'thi', 'từ vựng', 'ngữ pháp', 'khóa học',
    ],
  },
];

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'your', 'into',
  'about', 'they', 'their', 'been', 'were', 'also', 'very', 'more', 'some', 'when',
  'của', 'và', 'cho', 'với', 'một', 'những', 'các', 'trong', 'trên', 'được', 'này',
  'là', 'có', 'đã', 'đang', 'sẽ', 'không', 'rất', 'từ', 'khi', 'hay', 'hoặc',
]);

function extractAffinityTokens(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_TOKENS.has(tok));
  return new Set(cleaned);
}

function detectBestThemeBucket(text: string): { labelVi: string; score: number } | null {
  const lower = text.toLowerCase();
  let best: { labelVi: string; score: number } | null = null;
  for (const bucket of THEME_BUCKETS) {
    let score = 0;
    for (const kw of bucket.keywords) {
      if (lower.includes(kw)) score += 1;
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { labelVi: bucket.labelVi, score };
    }
  }
  return best;
}

/**
 * Selects SRS-weighted vocabulary grouped by shared theme rather than pure random draws.
 * Priority: same lesson/import cluster first, then semantic/keyword neighbors from other lessons.
 */
export function selectPodcastVocabByTheme(
  items: VocabItem[],
  targetCount: number,
  options?: {
    lessons?: Array<{ id: string; title: string; topic: string }>;
    clusterOffset?: number;
    preferredTopic?: string;
    nowMs?: number;
  },
): ThematicPodcastVocabSelection {
  const safeTarget = Math.max(0, Math.floor(targetCount));
  if (safeTarget === 0 || items.length === 0) {
    return {
      selected: [],
      dueCount: 0,
      fillerCount: 0,
      themeLabelVi: 'Chưa có từ vựng',
      sameLessonCount: 0,
      strategy: 'srs-fallback',
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const clusterOffset = Math.max(0, Math.floor(options?.clusterOffset ?? 0));
  const preferredTopic = options?.preferredTopic?.trim().toLowerCase() || '';
  const lessonMap = new Map((options?.lessons || []).map((l) => [l.id, l]));

  // Deduplicate keeping the most urgent copy of each term
  const byTerm = new Map<string, VocabItem>();
  for (const item of items) {
    const key = item.term.trim().toLowerCase();
    if (!key) continue;
    const prev = byTerm.get(key);
    if (!prev) {
      byTerm.set(key, item);
      continue;
    }
    const prevDue = prev.nextReviewAt <= nowMs;
    const currDue = item.nextReviewAt <= nowMs;
    if ((currDue && !prevDue) || (currDue === prevDue && item.srsLevel < prev.srsLevel)) {
      byTerm.set(key, item);
    }
  }

  const uniqueItems = Array.from(byTerm.values());
  const itemText = (it: VocabItem) => {
    const lesson = lessonMap.get(it.lessonId);
    return `${it.term} ${it.meaningVi} ${it.exampleEn} ${it.collocations.join(' ')} ${lesson?.topic || ''} ${lesson?.title || ''}`;
  };

  const urgencyScore = (it: VocabItem) => {
    const dueBonus = it.nextReviewAt <= nowMs ? 12 : 0;
    const levelBonus = (6 - clamp(Math.round(it.srsLevel || 1), 1, 5)) * 2;
    return dueBonus + levelBonus;
  };

  // Optional custom-topic mode: rank directly by topic keyword match + SRS urgency
  if (preferredTopic) {
    const topicTokens = extractAffinityTokens(preferredTopic);
    const ranked = [...uniqueItems]
      .map((it) => {
        const txt = itemText(it).toLowerCase();
        let match = 0;
        if (txt.includes(preferredTopic)) match += 15;
        for (const t of topicTokens) {
          if (txt.includes(t)) match += 6;
        }
        return { it, score: match + urgencyScore(it) * 0.25, match };
      })
      .sort((a, b) => b.score - a.score);

    const selected = ranked.slice(0, safeTarget).map((r) => r.it);
    const dueCount = selected.filter((it) => it.nextReviewAt <= nowMs).length;
    const matchCount = ranked.slice(0, safeTarget).filter((r) => r.match > 0).length;
    return {
      selected,
      dueCount,
      fillerCount: Math.max(0, selected.length - dueCount),
      themeLabelVi:
        matchCount > 0
          ? `Khớp chủ đề: ${options!.preferredTopic!.trim()} (${matchCount}/${selected.length} từ)`
          : 'Ưu tiên SRS (chưa thấy từ khớp sát chủ đề)',
      sameLessonCount: 0,
      strategy: matchCount > 0 ? 'keyword-match' : 'srs-fallback',
    };
  }

  // Group into lesson clusters (excluding loose singletons only if bigger clusters exist)
  const clusterMap = new Map<string, VocabItem[]>();
  for (const it of uniqueItems) {
    const bucketKey = it.lessonId || 'manual';
    const list = clusterMap.get(bucketKey) || [];
    list.push(it);
    clusterMap.set(bucketKey, list);
  }

  // Also add semantic theme-bucket virtual clusters so cross-lesson words form coherent sets
  interface CandidateCluster {
    key: string;
    labelVi: string;
    items: VocabItem[];
    isLessonCluster: boolean;
    rankScore: number;
  }

  const candidateClusters: CandidateCluster[] = [];

  for (const [lessonId, list] of clusterMap.entries()) {
    if (list.length < 2 && uniqueItems.length >= 4) continue;
    const lessonInfo = lessonMap.get(lessonId);
    const dueInCluster = list.filter((it) => it.nextReviewAt <= nowMs).length;
    const combinedText = list.map(itemText).join(' ');
    const detected = detectBestThemeBucket(combinedText);
    const labelVi = lessonInfo?.topic
      ? `Cùng bài: ${lessonInfo.topic}`
      : lessonInfo?.title
        ? `Cùng bài: ${lessonInfo.title}`
        : detected?.labelVi
          ? `Chủ đề: ${detected.labelVi}`
          : 'Cùng đợt nạp từ';
    const avgUrgency =
      list.reduce((sum, it) => sum + urgencyScore(it), 0) / Math.max(1, list.length);
    candidateClusters.push({
      key: `lesson:${lessonId}`,
      labelVi,
      items: list,
      isLessonCluster: true,
      rankScore: dueInCluster * 4 + avgUrgency + Math.min(list.length, safeTarget) * 1.6,
    });
  }

  for (const bucket of THEME_BUCKETS) {
    const matched = uniqueItems.filter((it) => {
      const txt = itemText(it).toLowerCase();
      return bucket.keywords.some((kw) => txt.includes(kw));
    });
    if (matched.length >= 3) {
      const dueInBucket = matched.filter((it) => it.nextReviewAt <= nowMs).length;
      const avgUrgency =
        matched.reduce((sum, it) => sum + urgencyScore(it), 0) / Math.max(1, matched.length);
      candidateClusters.push({
        key: `theme:${bucket.labelVi}`,
        labelVi: `Chủ đề: ${bucket.labelVi}`,
        items: matched,
        isLessonCluster: false,
        rankScore: dueInBucket * 3.5 + avgUrgency + Math.min(matched.length, safeTarget) * 1.4,
      });
    }
  }

  if (candidateClusters.length === 0) {
    const fallback = selectPodcastVocabBySrsPriority(uniqueItems, safeTarget, nowMs);
    return {
      ...fallback,
      themeLabelVi: 'Ưu tiên SRS gần nhất',
      sameLessonCount: 0,
      strategy: 'srs-fallback',
    };
  }

  candidateClusters.sort((a, b) => b.rankScore - a.rankScore);
  const chosenCluster = candidateClusters[clusterOffset % candidateClusters.length];

  const primarySorted = [...chosenCluster.items].sort(
    (a, b) => urgencyScore(b) - urgencyScore(a),
  );
  const picked = primarySorted.slice(0, safeTarget);
  const pickedIds = new Set(picked.map((it) => it.id));
  const sameLessonCount = chosenCluster.isLessonCluster ? picked.length : 0;

  if (picked.length < safeTarget) {
    const seedText = picked.map(itemText).join(' ');
    const seedTokens = extractAffinityTokens(seedText);
    const seedBucket = detectBestThemeBucket(seedText);

    const remaining = uniqueItems
      .filter((it) => !pickedIds.has(it.id))
      .map((it) => {
        const itTokens = extractAffinityTokens(itemText(it));
        let overlap = 0;
        for (const tok of itTokens) {
          if (seedTokens.has(tok)) overlap += 3;
        }
        const itBucket = detectBestThemeBucket(itemText(it));
        if (seedBucket && itBucket && seedBucket.labelVi === itBucket.labelVi) {
          overlap += 5;
        }
        return { it, score: overlap + urgencyScore(it) * 0.35 };
      })
      .sort((a, b) => b.score - a.score);

    for (const candidate of remaining) {
      if (picked.length >= safeTarget) break;
      picked.push(candidate.it);
    }
  }

  const dueCount = picked.filter((it) => it.nextReviewAt <= nowMs).length;
  return {
    selected: picked,
    dueCount,
    fillerCount: Math.max(0, picked.length - dueCount),
    themeLabelVi: chosenCluster.labelVi,
    sameLessonCount,
    strategy: chosenCluster.isLessonCluster ? 'lesson-cluster' : 'keyword-match',
  };
}

export function getMemoryDistribution(items: VocabItem[]): Array<{ level: number; count: number; percent: number }> {
  const counts = [0, 0, 0, 0, 0];
  for (const item of items) {
    const idx = clamp(Math.round(item.srsLevel || 1), 1, 5) - 1;
    counts[idx] += 1;
  }
  const total = items.length;
  return counts.map((count, i) => ({
    level: i + 1,
    count,
    percent: total === 0 ? 0 : Math.round((count / total) * 100),
  }));
}

export function formatIntervalVi(minutes: number): string {
  if (minutes < 60) {
    return `${Math.max(1, Math.round(minutes))} phút`;
  }
  if (minutes < 60 * 24) {
    const hrs = Math.round(minutes / 60);
    return `${hrs} giờ`;
  }
  const days = Math.round(minutes / (60 * 24));
  return `${days} ngày`;
}

export function getTodayDateKey(now: Date = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
