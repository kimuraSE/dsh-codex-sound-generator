import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clipView } from '../index.js';
import { readWav } from '../src/audio.js';
import { SoundService } from '../src/service.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-codex.mjs', import.meta.url));

/** 8-bit mono at 1000 Hz, so one byte is one millisecond. */
function wav(ms, fill = 1, rate = 1000) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + ms, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write('data', 36); head.writeUInt32LE(ms, 40);
  return Buffer.concat([head, Buffer.alloc(ms, fill)]);
}

async function setup(t, scenario = 'ok', { env = {}, config = {}, fetch, now } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sound-test-'));
  const log = join(root, 'calls.log');
  let audio = wav(1000);
  const make = (name = scenario, extra = {}) => new SoundService({
    dataDir: join(root, 'data'), homeDir: root, getConfig: () => ({ waitSeconds: 30, ...config }),
    env: { ...process.env, OPENAI_API_KEY: 'must-not-leak', FAKE_SCENARIO: name, FAKE_LOG: log, ...env, ...extra },
    launch: { command: process.execPath, args: [FAKE] }, wait: async () => {}, now,
    fetch: fetch ?? (async (url) => new Response(url.includes('.dat') ? 'state' : audio)),
  });
  const service = make();
  t.after(async () => { service.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return {
    root, service, make, ctx: { cwd: root },
    setAudio: (value) => { audio = value; },
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}
const rain = { description: 'Rain on a roof', seconds: 1 };
const failsWith = (code) => (error) => { assert.equal(error.code, code, error.message); assert.doesNotMatch(error.message, /SECRET|https:\/\/files/); return true; };

test('saves the WAV under generated/audio and keeps private data elsewhere', async (t) => {
  const { service, ctx, root, calls } = await setup(t);
  const clip = await service.generate({ ...rain, name: '雨の音' }, ctx);
  assert.equal(clip.status, 'completed');
  assert.equal(clip.duration, 1);
  const files = await readdir(join(root, 'generated', 'audio'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^雨の音-\d{8}-\d{4}\.wav$/);
  assert.equal(await readFile(join(service.library.clipDir(clip.id), 'continuation.dat'), 'utf8'), 'state');
  const [call] = await calls();
  assert.deepEqual(call.args, { caption: { description: 'Rain on a roof' }, seconds: 1 });
  assert.equal(call.apiKey, undefined, 'API keys must not reach Codex');
  assert.doesNotMatch(JSON.stringify([clipView(clip), await service.library.get(clip.id)]), /SECRET/);
  assert.doesNotMatch(JSON.stringify(clipView(clip)), /audiogen_/);
});

test('never overwrites an existing file', async (t) => {
  const { service, ctx, root } = await setup(t);
  await writeFile(join(root, 'bgm.wav'), 'mine');
  const clip = await service.generate({ ...rain, output_path: 'bgm.wav' }, ctx);
  assert.equal(clip.file, join(root, 'bgm-2.wav'));
  assert.equal(await readFile(join(root, 'bgm.wav'), 'utf8'), 'mine');
});

test('polls a pending clip and submits it only once', async (t) => {
  const { service, ctx, calls } = await setup(t, 'pending');
  assert.equal((await service.generate(rain, ctx)).status, 'completed');
  assert.deepEqual((await calls()).map((call) => call.tool), ['generate_audio', 'get_audio_result', 'get_audio_result']);
});

test('checks an unknown result exactly once', async (t) => {
  const once = await setup(t, 'unknown-once');
  assert.equal((await once.service.generate(rain, once.ctx)).status, 'completed');
  const forever = await setup(t, 'unknown-forever');
  await assert.rejects(forever.service.generate(rain, forever.ctx), failsWith('uncertain'));
  assert.deepEqual((await forever.calls()).map((call) => call.tool), ['generate_audio', 'get_audio_result']);
});

test('returns "generating" after the wait and delivers the same clip later', async (t) => {
  const { service, ctx, calls } = await setup(t, 'ok', { env: { FAKE_DELAY: '1500' }, config: { waitSeconds: 0.5 } });
  const early = await service.generate(rain, ctx);
  assert.equal(early.status, 'generating');
  let clip = early;
  for (let i = 0; i < 20 && clip.status === 'generating'; i++) clip = await service.getClip({ clip_id: early.id }, ctx);
  assert.equal(clip.status, 'completed');
  assert.equal((await calls()).filter((call) => call.tool === 'generate_audio').length, 1);
});

test('cancelling after submission keeps the clip recoverable', async (t) => {
  const { service, ctx, calls } = await setup(t, 'ok', { env: { FAKE_DELAY: '700' } });
  const controller = new AbortController();
  const pending = service.generate(rain, { ...ctx, signal: controller.signal });
  while (!(await calls()).length) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(pending, failsWith('cancelled'));
  const [record] = await service.listClips();
  assert.equal((await service.getClip({ clip_id: record.id }, ctx)).status, 'completed');
});

test('a crash after submission is uncertain, not a reason to retry', async (t) => {
  const { service, ctx, calls } = await setup(t, 'crash');
  await assert.rejects(service.generate(rain, ctx), failsWith('uncertain'));
  assert.equal((await calls()).length, 1);
  assert.equal((await service.listClips())[0].status, 'uncertain');
});

test('a failed download can be collected later without generating again', async (t) => {
  let broken = true;
  const { service, ctx, calls } = await setup(t, 'ok', { fetch: async (url) => (broken ? new Response('', { status: 500 }) : new Response(url.includes('.dat') ? 'state' : wav(1000))) });
  await assert.rejects(service.generate(rain, ctx), failsWith('download_failed'));
  broken = false;
  const [record] = await service.listClips();
  assert.equal((await service.getClip({ clip_id: record.id }, ctx)).status, 'completed');
  assert.equal((await calls()).filter((call) => call.tool === 'generate_audio').length, 1);
});

test('an unconfirmed clip can be resumed once with the same arguments', async (t) => {
  let time = 1_800_000_000_000;
  const { service, ctx, calls } = await setup(t, 'unconfirmed', { now: () => time });
  await assert.rejects(service.generate(rain, ctx), failsWith('unconfirmed'));
  const [record] = await service.listClips();
  time += 11 * 60_000;
  await assert.rejects(service.resumeClip({ clip_id: record.id }, ctx), failsWith('expired'));
  time -= 5 * 60_000;
  assert.equal((await service.resumeClip({ clip_id: record.id }, ctx)).status, 'completed');
  const [first, second] = await calls();
  assert.deepEqual(second.args, { ...first.args, retry_task_id: record.task_id });
  await assert.rejects(service.resumeClip({ clip_id: record.id }, ctx), failsWith('invalid_argument'));
});

for (const [scenario, code] of [['blocked', 'blocked'], ['limited', 'rate_limited'], ['odd-error', 'sound_failed'], ['logged-out', 'not_logged_in'], ['no-sound', 'sound_not_installed']]) {
  test(`reports ${scenario} as ${code}`, async (t) => {
    const { service, ctx, calls } = await setup(t, scenario);
    await assert.rejects(service.generate(rain, ctx), failsWith(code));
    assert.ok((await calls()).length <= 1);
  });
}

test('explains a missing Codex CLI', async (t) => {
  const { root, ctx } = await setup(t);
  const service = new SoundService({ dataDir: join(root, 'd'), homeDir: root, env: { PATH: '' }, getConfig: () => ({ codexPath: join(root, 'nope') }) });
  await assert.rejects(service.generate(rain, ctx), failsWith('codex_not_found'));
});

test('continues a clip and saves the joined piece', async (t) => {
  const { service, ctx, calls, make, setAudio } = await setup(t);
  const first = await service.generate(rain, ctx);
  setAudio(wav(500, 2));
  const next = await make('ok', { FAKE_TASK: 'b' }).generate({ description: 'It fades', seconds: 0.5, continue_from: first.id }, ctx);
  assert.equal(next.duration, 1.5);
  assert.equal(next.extension_only, false);
  const { dataStart, dataBytes } = await readWav(next.file);
  const samples = (await readFile(next.file)).subarray(dataStart, dataStart + dataBytes);
  assert.deepEqual([samples[999], samples[1000]], [1, 2]);
  assert.equal((await readWav(first.file)).seconds, 1, 'the source file stays as it was');
  const extend = (await calls()).find((call) => call.tool === 'extend_audio');
  assert.match(extend.args.source_state.download_url, /\.dat\?sig=/);
  assert.equal(extend.args.source_state.file_id, `file_${'b'.repeat(32)}`);
});

test('saves only the new part when the earlier file is gone', async (t) => {
  const { service, ctx } = await setup(t);
  const first = await service.generate(rain, ctx);
  await rm(first.file);
  const next = await service.generate({ ...rain, continue_from: first.id }, ctx);
  assert.equal(next.extension_only, true);
  assert.equal(next.warnings.length, 1);
});

test('rejects a continuation beyond 180 seconds before contacting Codex', async (t) => {
  const { service, ctx, calls } = await setup(t);
  const first = await service.generate(rain, ctx);
  const before = (await calls()).length;
  await assert.rejects(service.generate({ description: 'More', seconds: 180, continue_from: first.id }, ctx), failsWith('duration_exceeded'));
  assert.equal((await calls()).length, before);
});

test('finds, previews and creates voices only with approval', async (t) => {
  const { service, ctx, calls } = await setup(t);
  const found = await service.catalogVoices({ query: 'calm man' }, ctx);
  assert.deepEqual([found.total, found.matched, found.voices[0].voice_id], [2, 1, 'voice_vc_1']);
  assert.equal((await service.previewVoice({ voice_id: 'voice_vc_1' }, ctx)).preview, true);
  const voice = { description: 'Calm narrator', script_hint: 'こんにちは。' };
  await assert.rejects(service.createVoice(voice, ctx), failsWith('approval_required'));
  assert.ok(!(await calls()).some((call) => call.tool === 'create_voice'));
  assert.equal((await service.createVoice({ ...voice, user_approved: true }, ctx)).voice_id, 'voice_new');
});
