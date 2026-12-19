import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Static & structural security rule verification for the "Dirty Dozen" invariants
const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const blueprintPath = path.resolve(process.cwd(), 'firebase-blueprint.json');

test('firestore.rules exists and enforces default deny + rules_version 2', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /rules_version\s*=\s*'2';/);
  assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
});

test('Dirty Dozen #1: requires verified email for authentication', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /request\.auth\.token\.email_verified == true/);
});

test('Dirty Dozen #2 & #3: isolates user profile and enforces resource.data.userId on list', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /match \/users\/\{userId\}[\s\S]*?allow list: if false;/);
  assert.match(rules, /allow list: if isOwner\(userId\)[\s\S]*?resource\.data\.userId == request\.auth\.uid/);
});

test('Dirty Dozen #4: Master Gate enforces parentUserExists on subcollections', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /function parentUserExists\(userId\)/);
  assert.match(rules, /exists\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\)/);
});

test('Dirty Dozen #5, #6, #7: enforces strict hasOnly, isValidId, and userId ownership', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /function isValidId\(id\)/);
  assert.match(rules, /data\.keys\(\)\.hasOnly\(/);
  assert.match(rules, /affectedKeys\(\)\.hasOnly\(/);
  assert.match(rules, /data\.userId == request\.auth\.uid/);
});

test('Dirty Dozen #8, #9, #10, #11, #12: enforces request.time, immutability, bounded arrays, and terminal state locking', () => {
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.match(rules, /incoming\(\)\.createdAt == request\.time/);
  assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);
  assert.match(rules, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
  assert.match(rules, /data\.collocations\.size\(\) <= 6/);
  assert.match(rules, /existing\(\)\.status != 'archived'/);
});

test('Blueprint synchronization: all blueprint collections have matching rules', () => {
  const blueprint = JSON.parse(fs.readFileSync(blueprintPath, 'utf-8'));
  const rules = fs.readFileSync(rulesPath, 'utf-8');
  assert.ok(blueprint.firestore['/users/{userId}']);
  assert.ok(blueprint.firestore['/users/{userId}/vocab/{vocabId}']);
  assert.ok(blueprint.firestore['/users/{userId}/lessons/{lessonId}']);
  assert.match(rules, /match \/users\/\{userId\}/);
  assert.match(rules, /match \/vocab\/\{vocabId\}/);
  assert.match(rules, /match \/lessons\/\{lessonId\}/);
});
