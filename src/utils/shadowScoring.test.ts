import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreShadowAttempt } from './shadowScoring';

test('scoreShadowAttempt gives 100% on exact match ignoring punctuation and case', () => {
  const report = scoreShadowAttempt(
    'We need to meet the tight deadline today!',
    'we need to meet the tight deadline today',
  );
  assert.equal(report.scorePercent, 100);
  assert.equal(report.matchedCount, 8);
  assert.equal(report.endingSoundAlerts.length, 0);
});

test('scoreShadowAttempt flags dropped ending sounds common for Vietnamese learners', () => {
  const report = scoreShadowAttempt(
    'She prioritized the deadlines yesterday.',
    'she prioritize the deadline yesterday',
  );
  assert.ok(report.scorePercent < 100 && report.scorePercent > 60);
  assert.ok(report.endingSoundAlerts.length >= 1);
  assert.match(report.endingSoundAlerts[0], /nuốt âm cuối/i);
});

test('scoreShadowAttempt handles missing words gracefully', () => {
  const report = scoreShadowAttempt(
    'Let us collaborate closely on this project.',
    'let us collaborate project',
  );
  assert.equal(report.totalWords, 7);
  assert.equal(report.matchedCount, 4);
  const missed = report.wordResults.filter((w) => w.status === 'missed');
  assert.equal(missed.length, 3);
});
