// Stands in for `codex app-server --stdio`. FAKE_SCENARIO picks the behaviour; every tool call is logged to FAKE_LOG.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = process.env.FAKE_SCENARIO ?? 'ok';
const ID = (process.env.FAKE_TASK ?? 'a').repeat(32).slice(0, 32);
const TASK = `audiogen_${ID}`;
let polls = 0;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (value, extra) => ({ content: [{ type: 'text', text: value }], isError: false, ...extra });
const link = (name, mimeType) => ({ type: 'resource_link', name, mimeType, uri: `sediment://file_${ID}`, _meta: { 'openai/downloadUrl': `https://files.example/${name}?sig=SECRET` } });
const done = (extension) => ({
  isError: false,
  content: [link('sound-1s-aaaaaaaaaaaa.wav', 'audio/wav'), link('sound-1s-aaaaaaaaaaaa.dat', 'application/octet-stream'),
    { type: 'text', text: `${extension ? 'The WAV contains only the extension clip. ' : ''}Task ID: ${TASK}` }],
});

function callTool(tool, args) {
  if (tool === 'list_voices') {
    return args.source === 'voicecaster'
      ? text('', { structuredContent: { total: 2, voices: [{ voice_id: 'voice_vc_1', description: 'Calm older man' }, { voice_id: 'voice_vc_2', description: 'Bright young woman' }] } })
      : text('', { structuredContent: { voices: [], next_after: null } });
  }
  if (tool === 'get_voice') return { isError: false, content: [{ type: 'text', text: JSON.stringify({ voice_id: args.voice_id, description: 'Calm' }) }, { type: 'audio', data: Buffer.from('RIFFxxxxWAVE').toString('base64') }] };
  if (tool === 'create_voice') return text('', { structuredContent: { voice_id: 'voice_new' } });
  if (tool === 'get_audio_result') {
    polls++;
    if (scenario === 'pending' && polls < 2) return text(`Status: pending. Check again in 1 s. Task ID: ${TASK}`);
    if (scenario === 'unknown-forever') return text(`Status: unknown. Task ID: ${TASK}`);
    return done(false);
  }
  switch (scenario) {
    case 'pending': return text(`Status: pending. Check again in 1 s. Task ID: ${TASK}`);
    case 'unknown-once': case 'unknown-forever': return text(`Status: unknown. Task ID: ${TASK}`);
    case 'unconfirmed': return args.retry_task_id ? done(false) : text(`Status: unconfirmed. Task ID: ${TASK}`);
    case 'blocked': return { isError: true, content: [{ type: 'text', text: 'moderation_blocked https://files.example/x?sig=SECRET' }] };
    case 'limited': return { isError: true, content: [{ type: 'text', text: 'resource_exhausted' }] };
    case 'odd-error': return { isError: true, content: [{ type: 'text', text: 'Unknown tool, see https://files.example/x?sig=SECRET' }] };
    case 'crash': return process.exit(1);
    case 'hang': return undefined;
    default: return done(tool === 'extend_audio' && Boolean(args.source_state));
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  if (method === 'account/read') return send({ id, result: { account: scenario === 'logged-out' ? null : { type: 'chatgpt' } } });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 't1' } } });
  if (method === 'mcpServerStatus/list') {
    const names = scenario === 'no-sound' ? [] : ['generate_audio', 'extend_audio', 'get_audio_result', 'list_generations', 'list_voices', 'get_voice', 'create_voice'];
    return send({ id, result: { data: [{ name: 'codex_apps', tools: Object.fromEntries(names.map((name) => [`sound.${name}`, {}])) }] } });
  }
  if (method === 'mcpServer/tool/call') {
    const tool = params.tool.replace('sound.', '');
    if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool, args: params.arguments, apiKey: process.env.OPENAI_API_KEY })}\n`);
    const result = callTool(tool, params.arguments);
    if (result) setTimeout(() => send({ id, result }), Number(process.env.FAKE_DELAY ?? 0));
    return undefined;
  }
  return send({ id, result: {} });
});
