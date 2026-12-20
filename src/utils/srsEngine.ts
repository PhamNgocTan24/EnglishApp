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
