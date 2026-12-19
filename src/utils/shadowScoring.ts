import type { ShadowScoreReport, ShadowWordResult } from '../types/learning';

export function normalizeEnglishWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9']/g, '');
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

const ENDING_SUFFIXES = ['ed', 'es', 's', 't', 'k', 'd', 'p', 'z'];

function isEndingSoundDrop(targetNorm: string, spokenNorm: string): boolean {
  if (!targetNorm || !spokenNorm || targetNorm === spokenNorm) return false;
  for (const suffix of ENDING_SUFFIXES) {
    if (targetNorm.endsWith(suffix) && targetNorm.length > suffix.length + 2) {
      const stem = targetNorm.slice(0, -suffix.length);
      if (spokenNorm === stem) return true;
    }
  }
  return false;
}

/**
 * Evaluates a user's shadowing transcript against a target English sentence,
 * returning word-level accuracy and Vietnamese-specific ending-sound alerts.
 */
export function scoreShadowAttempt(
  targetSentence: string,
  spokenTranscript: string,
): ShadowScoreReport {
  const targetTokens = targetSentence.trim().split(/\s+/).filter(Boolean);
  const spokenTokens = spokenTranscript
    .trim()
    .split(/\s+/)
    .map(normalizeEnglishWord)
    .filter(Boolean);

  if (targetTokens.length === 0) {
    return {
      scorePercent: 0,
      matchedCount: 0,
      totalWords: 0,
      transcript: spokenTranscript,
      wordResults: [],
      endingSoundAlerts: [],
    };
  }

  const usedSpoken = new Set<number>();
  const wordResults: ShadowWordResult[] = [];
  const endingSoundAlerts: string[] = [];
  let points = 0;
  let matchedCount = 0;

  let cursor = 0;
  for (let i = 0; i < targetTokens.length; i++) {
    const rawTarget = targetTokens[i];
    const normTarget = normalizeEnglishWord(rawTarget);
    if (!normTarget) {
      continue;
    }

    // Search a sliding window around cursor for best match
    const searchStart = Math.max(0, cursor - 2);
    const searchEnd = Math.min(spokenTokens.length - 1, cursor + 4);

    let bestIdx = -1;
    let bestDist = Infinity;

    for (let j = searchStart; j <= searchEnd; j++) {
      if (usedSpoken.has(j)) continue;
      const candidate = spokenTokens[j];
      const dist = levenshtein(normTarget, candidate);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
      if (dist === 0) break;
    }

    if (bestIdx !== -1 && bestDist === 0) {
      usedSpoken.add(bestIdx);
      cursor = bestIdx + 1;
      matchedCount += 1;
      points += 1;
      wordResults.push({ word: rawTarget, status: 'matched', heard: spokenTokens[bestIdx] });
    } else if (
      bestIdx !== -1 &&
      (bestDist <= 2 && bestDist / Math.max(normTarget.length, 1) <= 0.38)
    ) {
      usedSpoken.add(bestIdx);
      cursor = bestIdx + 1;
      points += 0.6;
      const heard = spokenTokens[bestIdx];
      if (isEndingSoundDrop(normTarget, heard)) {
        endingSoundAlerts.push(
          `Từ "${rawTarget.replace(/[^a-zA-Z'-]/g, '')}" bị nuốt âm cuối (nghe gần giống "${heard}")`,
        );
      }
      wordResults.push({ word: rawTarget, status: 'close', heard });
    } else {
      wordResults.push({ word: rawTarget, status: 'missed' });
    }
  }

  const totalWords = wordResults.length;
  const scorePercent = totalWords === 0 ? 0 : Math.round((points / totalWords) * 100);

  return {
    scorePercent,
    matchedCount,
    totalWords,
    transcript: spokenTranscript.trim(),
    wordResults,
    endingSoundAlerts: Array.from(new Set(endingSoundAlerts)).slice(0, 4),
  };
}
