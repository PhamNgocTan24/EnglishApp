import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateVietnamesePronunciationTip,
  getLemmaCandidates,
} from './dictionaryHelpers';

describe('dictionaryHelpers lemmatizer and pronunciation tips', () => {
  it('generates accurate lemma candidates for regular and irregular English inflections', () => {
    assert.ok(getLemmaCandidates('collaborated').includes('collaborate'));
    assert.ok(getLemmaCandidates('deadlines').includes('deadline'));
    assert.ok(getLemmaCandidates('prioritizing').includes('prioritize'));
    assert.ok(getLemmaCandidates('companies').includes('company'));
    assert.ok(getLemmaCandidates('went').includes('go'));
    assert.ok(getLemmaCandidates('running').includes('run'));
    assert.ok(getLemmaCandidates('stopped').includes('stop'));
    assert.deepEqual(getLemmaCandidates('   ...   '), []);
  });

  it('generates targeted Vietnamese pronunciation tips for common L1 pitfalls', () => {
    const edIdTip = generateVietnamesePronunciationTip('collaborated', '/kəˈlæb.ə.reɪ.tɪd/');
    assert.match(edIdTip, /ɪd/);
    assert.match(edIdTip, /ˈ/);

    const edVoicelessTip = generateVietnamesePronunciationTip('worked');
    assert.match(edVoicelessTip, /\/t\//);

    const thTip = generateVietnamesePronunciationTip('thought');
    assert.match(thTip, /lưỡi/);

    const tionTip = generateVietnamesePronunciationTip('presentation');
    assert.match(tionTip, /-tion/);

    const stopTip = generateVietnamesePronunciationTip('feedback');
    assert.match(stopTip, /\/k\//);
  });
});
