import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildRequest, resolveTarget, slug } from '../src/request.js';

const base = { description: 'Rain', seconds: 2 };
const code = (expected) => (error) => error.code === expected;

test('chooses the Sound tool from the arguments', () => {
  assert.equal(buildRequest(base).tool, 'generate_audio');
  const speech = buildRequest({ ...base, voice_id: 'voice_a', language: 'Japanese', transcript: [{ text: 'こんにちは', start: 0, end: 1.5 }] });
  assert.equal(speech.tool, 'extend_audio');
  assert.deepEqual(speech.args.transcript, [{ text: 'こんにちは', start: 0, end: 1.5 }]);
  assert.equal(buildRequest({ ...base, continue_from: 'snd_0123456789ab' }).continueFrom, 'snd_0123456789ab');
});

test('accepts every tenth of a second', () => {
  for (let n = 1; n <= 1800; n++) assert.equal(buildRequest({ ...base, seconds: n / 10 }).args.seconds, n / 10);
});

test('rejects bad arguments before anything is sent', () => {
  for (const patch of [
    { description: ' ' }, { seconds: 0 }, { seconds: 180.1 }, { seconds: 1.25 }, { seconds: '2' }, { seconds: Number.NaN },
    { voice_id: 'voice_a' }, { voice_id: '../x' }, { continue_from: '../../etc' }, { voice_id: 'voice_a', continue_from: 'snd_0123456789ab' },
    { genres: ['a', 'b', 'c', 'd', 'e', 'f'] }, { seed: -1 },
    { sections: [{ description: 'x' }] }, { sections: [{ description: 'x', start: 1, end: 3 }] }, { sections: [{ description: 'x', start: 0, end: 1, throughout: true }] },
  ]) assert.throws(() => buildRequest({ ...base, ...patch }), code('invalid_argument'), JSON.stringify(patch));
  assert.throws(() => buildRequest({ ...base, transcript: [{ text: 'Hi', throughout: true }] }), code('voice_required'));
});

test('decides where to save', async () => {
  const cwd = resolve('/work');
  const now = new Date(2026, 11, 25, 9, 5);
  const target = (input) => resolveTarget({ description: 'Rain on a roof', cwd, now, ...input });
  assert.deepEqual(await target({}), { base: join(cwd, 'generated', 'audio', 'rain-on-a-roof-20261225-0905'), mp3: false });
  assert.deepEqual(await target({ outputPath: 'assets/bgm.wav' }), { base: join(cwd, 'assets', 'bgm'), mp3: false });
  assert.deepEqual(await target({ outputPath: 'bgm.mp3' }), { base: join(cwd, 'bgm'), mp3: true });
  assert.equal((await target({ outputPath: 'assets/', name: 'x' })).base, join(cwd, 'assets', 'x-20261225-0905'));
  assert.equal((await target({ outputPath: '~/a.wav' })).base, join(homedir(), 'a'));
  await assert.rejects(target({ outputPath: 'a.ogg' }), code('invalid_argument'));
});

test('file names are safe', () => {
  assert.equal(slug('../../Evil: name?'), 'evil-name');
  assert.equal(slug('ドアのノック'), 'ドアのノック');
  assert.equal(slug('///'), 'sound');
});
