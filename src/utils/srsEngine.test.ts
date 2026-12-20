import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateNextReview,
  formatIntervalVi,
  getDueVocab,
  getMemoryDistribution,
  selectPodcastVocabBySrsPriority,
} from './srsEngine';
import type { VocabItem } from '../types/learning';

const baseNow = 1_750_000_000_000;

test('calculateNextReview promotes level and schedules 1 day on Good from level 1', () => {
  const res = calculateNextReview(
    { srsLevel: 1, easeFactor: 2.5, intervalMinutes: 10, reviewCount: 0 },
    'good',
    baseNow,
  );
  assert.equal(res.srsLevel, 2);
  assert.equal(res.intervalMinutes, 1440);
  assert.equal(res.nextReviewAt, baseNow + 1440 * 60 * 1000);
  assert.equal(res.reviewCount, 1);
});

test('calculateNextReview resets to level 1 and 10 min on Again', () => {
  const res = calculateNextReview(
    { srsLevel: 4, easeFactor: 2.5, intervalMinutes: 10080, reviewCount: 5 },
    'again',
    baseNow,
  );
  assert.equal(res.srsLevel, 1);
  assert.equal(res.intervalMinutes, 10);
  assert.equal(res.easeFactor, 2.25);
  assert.equal(res.reviewCount, 6);
});

test('calculateNextReview jumps 2 levels on Easy and clamps at level 5', () => {
  const res = calculateNextReview(
    { srsLevel: 4, easeFactor: 2.5, intervalMinutes: 10080, reviewCount: 3 },
    'easy',
    baseNow,
  );
  assert.equal(res.srsLevel, 5);
  assert.ok(res.intervalMinutes > 60 * 24 * 21);
});

test('getDueVocab filters only due items and sorts by lowest srsLevel first', () => {
  const makeItem = (id: string, srsLevel: number, nextReviewAt: number): VocabItem => ({
    id,
    userId: 'u1',
    lessonId: 'l1',
    term: id,
    ipa: '/t/',
    partOfSpeech: 'noun',
    meaningVi: 'nghia',
    exampleEn: 'ex',
    exampleVi: 'vd',
    collocations: [],
    pronunciationTip: '',
    srsLevel,
    easeFactor: 2.5,
    intervalMinutes: 10,
    nextReviewAt,
    reviewCount: 0,
    source: 'seed',
    createdAtMs: baseNow,
    updatedAtMs: baseNow,
  });

  const due = getDueVocab(
    [
      makeItem('future', 1, baseNow + 60000),
      makeItem('lvl3', 3, baseNow - 1000),
      makeItem('lvl1', 1, baseNow - 500),
    ],
    baseNow,
  );

  assert.deepEqual(
    due.map((i) => i.id),
    ['lvl1', 'lvl3'],
  );
});

test('getMemoryDistribution returns counts across 5 mastery stages', () => {
  const dist = getMemoryDistribution([
    { srsLevel: 1 } as VocabItem,
    { srsLevel: 1 } as VocabItem,
    { srsLevel: 4 } as VocabItem,
    { srsLevel: 5 } as VocabItem,
  ]);
  assert.equal(dist.length, 5);
  assert.equal(dist[0].count, 2);
  assert.equal(dist[0].percent, 50);
  assert.equal(dist[3].count, 1);
  assert.equal(dist[4].count, 1);
});

test('formatIntervalVi formats minutes, hours, and days naturally', () => {
  assert.equal(formatIntervalVi(10), '10 phút');
  assert.equal(formatIntervalVi(720), '12 giờ');
  assert.equal(formatIntervalVi(1440 * 3), '3 ngày');
});

test('selectPodcastVocabBySrsPriority prioritizes due low-level words, deduplicates, and fills from weakest upcoming cards', () => {
  const mk = (id: string, term: string, srsLevel: number, nextReviewAt: number): VocabItem => ({
    id,
    userId: 'u1',
    lessonId: 'l1',
    term,
    ipa: '/t/',
    partOfSpeech: 'noun',
    meaningVi: 'nghĩa',
    exampleEn: 'ex',
    exampleVi: 'vd',
    collocations: [],
    pronunciationTip: '',
    srsLevel,
    easeFactor: 2.5,
    intervalMinutes: 10,
    nextReviewAt,
    reviewCount: 0,
    source: 'seed',
    createdAtMs: baseNow,
    updatedAtMs: baseNow,
  });

  const pool = [
    mk('1', 'Deadline', 1, baseNow - 5000),
    mk('2', 'deadline', 3, baseNow + 10000), // duplicate term, less urgent
    mk('3', 'collaborate', 2, baseNow - 2000),
    mk('4', 'feedback', 1, baseNow - 1000),
    mk('5', 'mentor', 4, baseNow + 60000),
    mk('6', 'budget', 2, baseNow + 60000),
  ];

  // Deterministic rng returning 0 so ordering within each bucket is predictable
  const result = selectPodcastVocabBySrsPriority(pool, 4, baseNow, () => 0);

  assert.equal(result.selected.length, 4);
  assert.equal(result.dueCount, 3);
  assert.equal(result.fillerCount, 1);

  const terms = result.selected.map((i) => i.term.toLowerCase());
  // All 3 due items chosen first (level 1 before level 2), then lowest upcoming level (budget lvl 2 before mentor lvl 4)
  assert.ok(terms.slice(0, 2).includes('deadline'));
  assert.ok(terms.slice(0, 2).includes('feedback'));
  assert.equal(terms[2], 'collaborate');
  assert.equal(terms[3], 'budget');
});
