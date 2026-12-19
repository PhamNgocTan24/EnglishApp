import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInstantDraftFromManualEntries,
  chunkManualEntries,
  mergeEnrichedBatchDraft,
  parseManualVocabInput,
} from './vocabImport';

test('parseManualVocabInput parses bullets, numbered lists, and term-meaning pairs', () => {
  const raw = `
    1. trick us - đánh lừa chúng ta
    - misdirection: sự đánh lạc hướng
    • it's so obvious!
    majority wins | số đông thắng
    strategy
  `;
  const parsed = parseManualVocabInput(raw);
  assert.equal(parsed.length, 5);
  assert.deepEqual(parsed[0], { term: 'trick us', meaningHint: 'đánh lừa chúng ta' });
  assert.deepEqual(parsed[1], { term: 'misdirection', meaningHint: 'sự đánh lạc hướng' });
  assert.deepEqual(parsed[2], { term: "it's so obvious!", meaningHint: undefined });
  assert.deepEqual(parsed[3], { term: 'majority wins', meaningHint: 'số đông thắng' });
  assert.deepEqual(parsed[4], { term: 'strategy', meaningHint: undefined });
});

test('parseManualVocabInput deduplicates case-insensitively and preserves hyphenated words', () => {
  const raw = `well-known - nổi tiếng\nWell-Known\ncheck-in`;
  const parsed = parseManualVocabInput(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].term, 'well-known');
  assert.equal(parsed[0].meaningHint, 'nổi tiếng');
  assert.equal(parsed[1].term, 'check-in');
});

test('buildInstantDraftFromManualEntries builds valid draft cards ready for SRS', () => {
  const entries = parseManualVocabInput('trick us - đánh lừa\nstrategy');
  const draft = buildInstantDraftFromManualEntries(entries, 'Speaking Class');
  assert.equal(draft.vocabulary.length, 2);
  assert.equal(draft.vocabulary[0].partOfSpeech, 'phrase');
  assert.equal(draft.vocabulary[0].meaningVi, 'đánh lừa');
  assert.equal(draft.vocabulary[1].partOfSpeech, 'word');
});

test('chunkManualEntries splits 20 words cleanly into 4 compact batches of 5', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ term: `word-${i + 1}` }));
  const batches = chunkManualEntries(twenty, 5);
  assert.equal(batches.length, 4);
  assert.deepEqual(
    batches.map((b) => b.length),
    [5, 5, 5, 5],
  );
  assert.equal(batches[3][4].term, 'word-20');
});

test('mergeEnrichedBatchDraft appends new batch cards while deduplicating terms and capping notes', () => {
  const batch1 = buildInstantDraftFromManualEntries(
    [{ term: 'ancestor worship', meaningHint: 'thờ cúng tổ tiên' }, { term: 'ceremony' }],
    'Traditions',
  );
  const batch2 = buildInstantDraftFromManualEntries(
    [{ term: 'Ceremony' }, { term: 'gold jewelry' }, { term: 'gather together' }],
    'Traditions',
  );
  const merged = mergeEnrichedBatchDraft(batch1, batch2);
  assert.equal(merged.vocabulary.length, 4);
  assert.deepEqual(
    merged.vocabulary.map((v) => v.term),
    ['ancestor worship', 'ceremony', 'gold jewelry', 'gather together'],
  );
  assert.equal(merged.lessonTitle, batch1.lessonTitle);
});
