// Serves recorded clips to the chat player. Only ids are accepted, never paths.
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { isClipId, isVoiceId } from './library.js';

export const ROUTE = '/codex-sound';

const plain = (status, headers = {}) => new Response(null, { status, headers: { 'cache-control': 'no-store', ...headers } });

/** Parse a single-range header. Returns undefined to send everything, null when unsatisfiable. */
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

async function locate(library, pathname) {
  const [kind, name, ...rest] = pathname.slice(ROUTE.length + 1).split('/');
  if (rest.length || !name) return undefined;
  if (kind === 'preview' && isVoiceId(name)) return library.previewFile(name);
  if (kind !== 'audio') return undefined;
  const mp3 = name.endsWith('.mp3');
  const id = mp3 ? name.slice(0, -4) : name;
  if (!isClipId(id)) return undefined;
  const record = await library.get(id);
  return mp3 ? record?.mp3_file : record?.file;
}

export function createAudioResource(library) {
  return async (request) => {
    const url = new URL(request.url);
    const path = await locate(library, url.pathname);
    if (!path) return plain(404);
    let handle;
    let info;
    try {
      handle = await open(path, 'r');
      info = await handle.stat();
    } catch { return plain(404); } finally { await handle?.close(); }
    if (!info.isFile()) return plain(404);

    const headers = {
      'content-type': /\.mp3$/i.test(path) ? 'audio/mpeg' : 'audio/wav',
      'accept-ranges': 'bytes', 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff',
    };
    if (url.searchParams.has('download')) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(path)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
    const range = parseRange(request.headers.get('range'), info.size);
    if (range === null) return plain(416, { 'content-range': `bytes */${info.size}` });
    const { start, end } = range ?? { start: 0, end: info.size - 1 };
    headers['content-length'] = String(end - start + 1);
    if (range) headers['content-range'] = `bytes ${start}-${end}/${info.size}`;
    const body = request.method === 'HEAD' || info.size === 0 ? null : Readable.toWeb(createReadStream(path, { start, end }));
    return new Response(body, { status: range ? 206 : 200, headers });
  };
}
