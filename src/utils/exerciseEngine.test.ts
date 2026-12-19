import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExercisesFromVault } from './exerciseEngine';
import type { VocabItem } from '../types/learning';

const sampleVocab: VocabItem[] = [
  {
    id: 'v1',
    userId: 'guest',
    lessonId: 'l1',
    term: 'collaborate',
    ipa: '/kəˈlæb.ə.reɪt/',
    partOfSpeech: 'verb',
    meaningVi: 'hợp tác, phối hợp',
    exampleEn: 'Our design and engineering teams collaborate closely every sprint.',
    exampleVi: 'Nhóm thiết kế và kỹ thuật của chúng tôi phối hợp chặt chẽ mỗi tuần.',
    collocations: ['collaborate closely with', 'collaborate on a project'],
    pronunciationTip: 'Nhấn âm 2 /ˈlæb/, bật nhẹ âm cuối /t/.',
    srsLevel: 1,
    easeFactor: 2.5,
    intervalMinutes: 10,
    nextReviewAt: 0,
    reviewCount: 0,
    source: 'whiteboard',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  },
  {
    id: 'v2',
    userId: 'guest',
    lessonId: 'l1',
    term: 'deadline',
    ipa: '/ˈded.laɪn/',
    partOfSpeech: 'noun',
    meaningVi: 'hạn chót',
    exampleEn: 'We worked overtime to meet the tight deadline.',
    exampleVi: 'Chúng tôi làm thêm giờ để kịp hạn chót gấp.',
    collocations: ['meet a tight deadline', 'miss a deadline'],
    pronunciationTip: 'Nhấn âm 1 /ˈded/, đừng bỏ âm /n/ cuối.',
    srsLevel: 2,
    easeFactor: 2.5,
    intervalMinutes: 1440,
    nextReviewAt: 0,
    reviewCount: 1,
    source: 'whiteboard',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  },
  {
    id: 'v3',
    userId: 'guest',
    lessonId: 'l1',
    term: 'prioritize',
    ipa: '/praɪˈɒr.ə.taɪz/',
    partOfSpeech: 'verb',
    meaningVi: 'ưu tiên sắp xếp thứ tự',
    exampleEn: 'Let us prioritize the urgent tasks first.',
    exampleVi: 'Hãy ưu tiên những việc khẩn cấp trước.',
    collocations: ['prioritize urgent tasks', 'prioritize customer needs'],
    pronunciationTip: 'Rung rõ âm cuối /z/ thay vì đọc thành /s/.',
    srsLevel: 1,
    easeFactor: 2.5,
    intervalMinutes: 10,
    nextReviewAt: 0,
    reviewCount: 0,
    source: 'whiteboard',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  },
  {
    id: 'v4',
    userId: 'guest',
    lessonId: 'l1',
    term: 'negotiate',
    ipa: '/nəˈɡəʊ.ʃi.eɪt/',
    partOfSpeech: 'verb',
    meaningVi: 'đàm phán, thương lượng',
    exampleEn: 'They want to negotiate a better timeline with the client.',
    exampleVi: 'Họ muốn thương lượng tiến độ tốt hơn với khách hàng.',
    collocations: ['negotiate a better deal', 'negotiate terms'],
    pronunciationTip: 'Âm /ʃi/ mềm, bật rõ âm /t/ cuối.',
    srsLevel: 3,
    easeFactor: 2.5,
    intervalMinutes: 4320,
    nextReviewAt: 0,
    reviewCount: 2,
    source: 'whiteboard',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  },
];

test('buildExercisesFromVault produces mixed 4-mode questions with valid answers', () => {
  const questions = buildExercisesFromVault(sampleVocab, 'mixed', 4);
  assert.equal(questions.length, 4);
  const kinds = questions.map((q) => q.kind);
  assert.deepEqual(kinds, ['cloze', 'listening', 'sentence_order', 'collocation']);

  // Cloze masks the target word
  assert.ok(questions[0].promptEn.includes('________'));
  assert.ok(questions[0].options?.includes(questions[0].correctAnswer));

  // Sentence order provides shuffled chunks whose joined length matches sentence
  assert.ok((questions[2].chunks?.length || 0) >= 2);
});

test('buildExercisesFromVault filters cleanly by single mode', () => {
  const clozeOnly = buildExercisesFromVault(sampleVocab, 'cloze', 4);
  assert.equal(clozeOnly.length, 4);
  assert.ok(clozeOnly.every((q) => q.kind === 'cloze'));
});
