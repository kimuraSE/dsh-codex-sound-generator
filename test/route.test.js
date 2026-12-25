import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Library } from '../src/library.js';
import { createAudioResource, parseRange } from '../src/route.js';

test('serves recorded clips only, with ranges and downloads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sound-route-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = join(root, '雨.wav');
  await writeFile(file, '0123456789');
  const library = new Library(join(root, 'data'));
  await library.save({ id: 'snd_0123456789ab', file, created_at: 1 });
  const resource = createAudioResource(library);
  const get = (path, init) => resource(new Request(`http://x${path}`, init));

  const whole = await get('/codex-sound/audio/snd_0123456789ab');
  assert.deepEqual([whole.status, whole.headers.get('content-type'), await whole.text()], [200, 'audio/wav', '0123456789']);
  const part = await get('/codex-sound/audio/snd_0123456789ab', { headers: { range: 'bytes=2-4' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 2-4/10', '234']);
  assert.equal((await get('/codex-sound/audio/snd_0123456789ab', { headers: { range: 'bytes=99-' } })).status, 416);
  const download = await get('/codex-sound/audio/snd_0123456789ab?download=1');
  assert.equal(download.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('雨.wav')}`);
  await download.text();
  for (const path of ['/codex-sound/audio/snd_ffffffffffff', '/codex-sound/audio/snd_0123456789ab.mp3', '/codex-sound/audio/..%2f..%2fetc', '/codex-sound/preview/voice_none', '/codex-sound/audio/snd_0123456789ab/x', '/codex-sound', '/codex-sound/other/x']) {
    assert.equal((await get(path)).status, 404, path);
  }
  await rm(file);
  assert.equal((await get('/codex-sound/audio/snd_0123456789ab')).status, 404);
});

test('parses ranges', () => {
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange('bytes=5-100', 10), { start: 5, end: 9 });
  assert.equal(parseRange('bytes=0-1,3-4', 10), undefined);
  assert.equal(parseRange(null, 10), undefined);
  assert.equal(parseRange('bytes=10-', 10), null);
});
