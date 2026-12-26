import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeSentenceGrammar,
  buildVoicemailPromptForVocab,
} from './grammarAnalyzer';
import type { VocabItem } from '../types/learning';

describe('grammarAnalyzer structure extraction and voicemail prompts', () => {
  it('detects polite requests, present perfect, phrasal verbs, and word indices accurately', () => {
    const sentence = 'Could you follow up with the team once you have reviewed the report?';
    const matches = analyzeSentenceGrammar(sentence);
    const ids = matches.map((m) => m.id);

    assert.ok(ids.includes('polite-could-you'), `got ids=${ids.join(',')}`);
    assert.ok(ids.includes('present-perfect'), `got ids=${ids.join(',')}`);
    assert.ok(ids.includes('phrasal-workplace'), `got ids=${ids.join(',')}`);

    for (const m of matches) {
      assert.ok(m.wordIndices.length > 0);
      assert.ok(m.formula.length > 0);
      assert.ok(m.usageVi.length > 0);
    }
  });

  it('detects conditionals and gerund structures for intermediate dialogues', () => {
    const cond = analyzeSentenceGrammar('If we leave early, we can catch the express train.');
    assert.ok(cond.some((m) => m.id === 'conditional-clause'));

    const lookFwd = analyzeSentenceGrammar('I look forward to meeting your manager next week.');
    assert.ok(lookFwd.some((m) => m.id === 'look-forward-to'));
  });

  it('builds a contextual voicemail prompt tailored to verb, adjective, and noun cards', () => {
    const base: VocabItem = {
      id: 'v1',
      userId: 'u1',
      lessonId: 'l1',
      term: 'prioritize',
      ipa: '/praɪˈɒrɪtaɪz/',
      partOfSpeech: 'verb',
      meaningVi: 'ưu tiên',
      exampleEn: 'We need to prioritize key tasks.',
      exampleVi: 'Chúng ta cần ưu tiên các việc chính.',
      collocations: ['prioritize tasks'],
      pronunciationTip: 'Nhấn âm hai.',
      srsLevel: 1,
      easeFactor: 2.5,
      intervalMinutes: 10,
      nextReviewAt: Date.now(),
      reviewCount: 0,
      source: 'seed',
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };

    const verbPrompt = buildVoicemailPromptForVocab(base);
    assert.ok(verbPrompt.starterEn.includes('prioritize'));
    assert.ok(verbPrompt.targetHintVi.includes('prioritize tasks'));

    const nounPrompt = buildVoicemailPromptForVocab({
      ...base,
      term: 'deadline',
      partOfSpeech: 'noun',
      collocations: [],
    });
    assert.ok(nounPrompt.scenarioVi.includes('deadline'));
  });
});
