import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTtsCacheKey,
  pcm16LeToFloat32,
  rankBrowserVoices,
  splitAlignedInt16Pcm,
  stripLeadingSpeakerLabel,
} from './audioHelpers.ts';

test('stripLeadingSpeakerLabel removes speaker prefixes without altering normal sentences', () => {
  assert.equal(stripLeadingSpeakerLabel('Alex: Hey Maya, how are you?'), 'Hey Maya, how are you?');
  assert.equal(stripLeadingSpeakerLabel('**Maya:** Let us jump right in.'), 'Let us jump right in.');
  assert.equal(stripLeadingSpeakerLabel('Maya — Wait a second!'), 'Wait a second!');
  assert.equal(stripLeadingSpeakerLabel('[Alex] Let us grab coffee.'), 'Let us grab coffee.');
  assert.equal(stripLeadingSpeakerLabel('Speaker 1: Check this out.'), 'Check this out.');
  assert.equal(stripLeadingSpeakerLabel('Alex told me the deadline moved.'), 'Alex told me the deadline moved.');
  assert.equal(stripLeadingSpeakerLabel('A: Sounds great!'), 'Sounds great!');
});

test('buildTtsCacheKey normalizes whitespace and casing while preserving accent and voice', () => {
  const k1 = buildTtsCacheKey('en-US', 'Kore', '  Let us   collaborate!  ');
  const k2 = buildTtsCacheKey('en-US', 'Kore', 'Alex: let us collaborate!');
  const k3 = buildTtsCacheKey('en-GB', 'Kore', 'let us collaborate!');
  const k4 = buildTtsCacheKey('en-US', 'Puck', 'let us collaborate!');

  assert.ok(k1.startsWith('v3::'));
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test('splitAlignedInt16Pcm preserves odd trailing bytes across network chunks', () => {
  // 3-byte chunk -> 2 aligned bytes + 1 carry byte
  const c1 = new Uint8Array([0x01, 0x02, 0x03]);
  const r1 = splitAlignedInt16Pcm(c1, null);
  assert.deepEqual(Array.from(r1.alignedBytes), [0x01, 0x02]);
  assert.equal(r1.nextCarry, 0x03);

  // Next 1-byte chunk completes the 16-bit sample -> 2 aligned bytes, no carry
  const c2 = new Uint8Array([0x04]);
  const r2 = splitAlignedInt16Pcm(c2, r1.nextCarry);
  assert.deepEqual(Array.from(r2.alignedBytes), [0x03, 0x04]);
  assert.equal(r2.nextCarry, null);

  // Another 1-byte chunk with no prior carry -> 0 aligned bytes, 1 carry byte
  const c3 = new Uint8Array([0x05]);
  const r3 = splitAlignedInt16Pcm(c3, null);
  assert.equal(r3.alignedBytes.length, 0);
  assert.equal(r3.nextCarry, 0x05);
});

test('pcm16LeToFloat32 decodes signed 16-bit little-endian PCM accurately', () => {
  const buf = new Uint8Array(6);
  const view = new DataView(buf.buffer);
  view.setInt16(0, 0, true);
  view.setInt16(2, 32767, true);
  view.setInt16(4, -32768, true);

  const out = pcm16LeToFloat32(buf);
  assert.equal(out.length, 3);
  assert.equal(out[0], 0);
  assert.ok(Math.abs(out[1] - 1.0) < 1e-5);
  assert.ok(Math.abs(out[2] + 1.0) < 1e-5);
});

test('rankBrowserVoices prefers natural en-US and en-GB voices over robotic eSpeak voices', () => {
  const voices = [
    { name: 'eSpeak English (America)', lang: 'en-US', localService: true },
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'eSpeak English (Great Britain)', lang: 'en-GB', localService: true },
    { name: 'Microsoft Sonia Online (Natural) - English (United Kingdom)', lang: 'en-GB', localService: false },
    { name: 'Vietnamese', lang: 'vi-VN', localService: true },
  ];

  const bestUs = rankBrowserVoices(voices, 'en-US');
  assert.equal(bestUs?.name, 'Google US English');

  const bestGb = rankBrowserVoices(voices, 'en-GB');
  assert.equal(
    bestGb?.name,
    'Microsoft Sonia Online (Natural) - English (United Kingdom)',
  );
});
