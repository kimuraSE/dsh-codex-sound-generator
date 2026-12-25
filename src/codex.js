// Talks to `codex app-server --stdio`. No model turn is ever started: Sound's tools are called directly.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { SoundError, fail } from './errors.js';

const SERVER = 'codex_apps';
const CONNECTOR = 'connector_openai_audiogen';
const TOOL_PREFIX = 'sound.';
const SETUP_TIMEOUT_MS = 40_000;
const KILL_GRACE_MS = 2_000;
// With these set, Codex could bill an API account instead of using the ChatGPT login.
const REMOVED_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_DECISIONS_API_KEY'];

async function isExecutable(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Find a command: configured path, then well-known directories, then PATH. Returns undefined when absent. */
export async function findCommand(name, { configured = '', env = process.env, homeDir = homedir(), platform = process.platform, extraDirs } = {}) {
  const custom = configured.trim();
  if (custom) {
    const path = custom.startsWith('~/') || custom.startsWith('~\\') ? join(homeDir, custom.slice(2)) : custom;
    return (await isExecutable(path)) ? path : undefined;
  }
  const windows = platform === 'win32';
  const known = extraDirs ?? (windows
    ? [env.APPDATA && join(env.APPDATA, 'npm'), join(homeDir, '.local', 'bin')]
    : [join(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  const path = env.PATH ?? env.Path ?? '';
  const suffixes = windows ? ['.exe', '.cmd'] : [''];
  for (const dir of [...known, ...path.split(windows ? ';' : ':')]) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function findCodex(options = {}) {
  const path = await findCommand('codex', options);
  if (path) return { command: path, args: [] };
  return options.configured?.trim()
    ? fail('codex_not_found', `The configured codex path is not an executable file: ${options.configured}. Fix or clear codexPath in the plugin settings.`)
    : fail('codex_not_found', 'Codex CLI was not found. Install it (https://developers.openai.com/codex/cli), run `codex login`, or set codexPath in the plugin settings.');
}

/**
 * Start one app-server, check login and Sound, and return a caller for Sound's tools.
 * @param launch - {command, args} of the codex executable.
 */
export async function openSound({ launch, signal, env = process.env, homeDir = homedir(), setupTimeoutMs = SETUP_TIMEOUT_MS }) {
  signal?.throwIfAborted();
  const childEnv = { ...env };
  for (const key of REMOVED_ENV) delete childEnv[key];
  const script = /\.(cmd|bat)$/i.test(launch.command);
  const child = spawn(script ? `"${launch.command}"` : launch.command, [...launch.args, 'app-server', '--stdio'], {
    cwd: homeDir, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: script,
  });

  const waiting = new Map();
  let nextId = 0;
  let closedWith;
  const finish = (error) => {
    if (closedWith) return;
    closedWith = error;
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  const close = (error = new SoundError('codex_failed', 'The Codex session was closed.')) => {
    finish(error);
    signal?.removeEventListener('abort', onAbort);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
    }
  };
  const onAbort = () => close(new SoundError('cancelled', 'Cancelled.'));
  signal?.addEventListener('abort', onAbort, { once: true });
  child.on('error', () => finish(new SoundError('codex_failed', 'Codex CLI could not be started.')));
  child.on('exit', () => finish(new SoundError('codex_failed', 'Codex app-server stopped unexpectedly. Update Codex CLI and check that `codex app-server --stdio` starts.')));
  child.stdin.on('error', () => {});

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message === null || typeof message !== 'object' || message.id === undefined) return;
    if (message.method) {
      // Codex is asking its user something. Nobody is there to answer, so never approve on their behalf.
      if (message.method === 'mcpServer/elicitation/request') send({ id: message.id, result: { action: 'decline', content: null } });
      else send({ id: message.id, error: { code: -32601, message: 'Not supported by this client.' } });
      return;
    }
    const entry = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) entry?.reject(Object.assign(new Error(String(message.error.message ?? 'error')), { rpc: true }));
    else entry?.resolve(message.result ?? {});
  });

  const request = (method, params, timeoutMs) => new Promise((resolve, reject) => {
    if (closedWith) { reject(closedWith); return; }
    const id = ++nextId;
    const timer = timeoutMs && setTimeout(() => {
      waiting.delete(id);
      reject(new SoundError('codex_timeout', `Codex did not answer ${method} in time.`));
    }, timeoutMs);
    const settle = (done) => (value) => { clearTimeout(timer); done(value); };
    waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
    send({ id, method, params });
  });

  const setup = async (method, params) => {
    try { return await request(method, params, setupTimeoutMs); } catch (error) {
      if (error instanceof SoundError) throw error;
      return fail('codex_failed', `Codex rejected ${method}. This plugin may not support the installed Codex CLI version.`);
    }
  };

  try {
    await setup('initialize', { clientInfo: { name: 'dsh-codex-sound-generator', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized', params: {} });
    const { account } = await setup('account/read', {});
    if (account?.type !== 'chatgpt') fail('not_logged_in', 'Codex CLI is not logged in with ChatGPT. Run `codex login` in a terminal and choose the ChatGPT login.');
    const { thread } = await setup('thread/start', { ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    const threadId = thread?.id;
    const status = await setup('mcpServerStatus/list', { threadId, serverName: SERVER, connectorId: CONNECTOR });
    const tools = new Set((Array.isArray(status.data) ? status.data : []).flatMap((server) => Object.keys(server?.tools ?? {})));
    if (!tools.has(`${TOOL_PREFIX}generate_audio`)) {
      fail('sound_not_installed', 'The Sound plugin is not available in Codex. Run `codex`, open /plugins, install Sound, then try again.');
    }
    return {
      close: () => close(),
      /** Call one Sound tool. Without a timeout the call lasts until Sound answers or the session closes. */
      async call(tool, args, { timeoutMs } = {}) {
        if (!tools.has(TOOL_PREFIX + tool)) fail('sound_outdated', `The installed Sound plugin has no ${tool} tool. Update Codex CLI and Sound.`);
        try {
          return await request('mcpServer/tool/call', { threadId, server: SERVER, tool: TOOL_PREFIX + tool, arguments: args }, timeoutMs);
        } catch (error) {
          if (error instanceof SoundError) throw error;
          return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
