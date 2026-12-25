import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import YAML from 'yaml';
import { Config, apply, createTools } from '../index.js';
import { readConfig } from '../config.js';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');
const pkg = JSON.parse(await read('package.json'));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let client;
vm.runInNewContext(await read('client.js'), { window: { __ModuleLoader__: { load: (module) => { client = module; } } } });
const plugin = client.factory(createRequire(import.meta.url));
const { SoundToolview, dictionaries } = plugin.__testing;
const t = (key) => dictionaries.ja[key];

function render(props) {
  let tree;
  act(() => { tree = TestRenderer.create(React.createElement(SoundToolview, { t, toolName: 'codex_sound_generate', ...props })); });
  return tree.root;
}
const result = (value, meta) => ({ kind: 'tool-result', isError: false, content: [{ type: 'text', text: JSON.stringify(value) }], meta, call: { argsRaw: '{"description":"Rain"}' } });
const clip = { status: 'completed', clip_id: 'snd_0123456789ab', file: '/w/rain.wav', duration_seconds: 2 };

test('package, patch, locales and client agree', async () => {
  assert.equal(client.id, pkg.name);
  const [{ insert: [row] }] = YAML.parse(await read('cordis.patch.yml'));
  assert.equal(row.name, pkg.name);
  for (const file of pkg.files.filter((entry) => !entry.includes('*'))) await access(new URL(file, root));
  for (const locale of ['en', 'ja', 'zh']) {
    const { meta } = JSON.parse(await read(`locale/${locale}.json`));
    assert.ok(meta.title && meta.description);
    assert.deepEqual(Object.keys(dictionaries[locale]), Object.keys(dictionaries.en));
  }
  assert.deepEqual(readConfig(new Config({})), { codexPath: '', ffmpegPath: '', waitSeconds: 180 });
});

test('registers three tools and the audio route', () => {
  const tools = [];
  const routes = [];
  const ctx = {
    effect: (run) => run(), get: () => undefined, tools: { register: (tool) => { tools.push(tool); return () => {}; } },
    inject: (_names, run) => run({ effect: (fn) => fn(), webServer: { register: (route) => { routes.push(route); return () => {}; } } }),
  };
  apply(ctx, {});
  assert.deepEqual(tools.map((tool) => tool.name), ['codex_sound_generate', 'codex_sound_clips', 'codex_sound_voices']);
  assert.deepEqual([routes[0].path, routes[0].auth], ['/codex-sound', 'required']);
});

test('passes the working directory and signal to the service', async () => {
  let seen;
  const [generate] = createTools({ generate: async (_args, ctx) => { seen = ctx; return { id: 'snd_0123456789ab', status: 'generating' }; } }, async () => '/w');
  const { signal } = new AbortController();
  const value = await generate.execute({}, { signal });
  assert.deepEqual(seen, { signal, cwd: '/w' });
  assert.match(value.message, /Do not generate it again/);
  assert.deepEqual(generate.output.presentationMeta({}, value), { status: 'generating', clip_id: 'snd_0123456789ab' });
});

test('shows a player for finished clips, also without meta', () => {
  for (const block of [result(clip, clip), result(clip)]) {
    const opened = [];
    const view = render({ block, openFile: (path) => opened.push(path) });
    assert.equal(view.findByType('audio').props.src, '/codex-sound/audio/snd_0123456789ab');
    assert.equal(view.findByType('a').props.href, '/codex-sound/audio/snd_0123456789ab?download=1');
    view.findByType('button').props.onClick();
    assert.deepEqual(opened, ['/w/rain.wav']);
  }
});

test('falls back to a message when the file is gone', () => {
  const view = render({ block: result(clip, clip) });
  act(() => view.findByType('audio').props.onError());
  assert.equal(view.findAllByType('audio').length, 0);
  assert.equal(view.findByProps({ role: 'status' }).children[0], t('missing'));
});

test('shows running, pending, failed and voice states', () => {
  assert.equal(render({ block: { argsRaw: '{"descr' } }).findByProps({ role: 'status' }).children[0], t('working'));
  assert.equal(render({ block: result({ status: 'generating', clip_id: 'snd_0123456789ab' }) }).findAllByType('audio').length, 0);
  const failed = render({ block: { kind: 'tool-result', isError: true, content: [{ type: 'text', text: 'Sound blocked this request.' }] } });
  assert.equal(failed.findByType('p').children[0], 'Sound blocked this request.');
  const voice = render({ toolName: 'codex_sound_voices', block: result({ voice_id: 'voice_vc_1', preview: true }) });
  assert.equal(voice.findByType('audio').props.src, '/codex-sound/preview/voice_vc_1');
  assert.equal(render({ block: result({ ...clip, clip_id: '../../x' }) }).findAllByType('audio').length, 0);
});
