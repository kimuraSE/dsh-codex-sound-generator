// WAV handling, safe file placement and MP3 conversion.
import { spawn } from 'node:child_process';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, open, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from './errors.js';

const MAX_WAV_BYTES = 0xffffffff - 64;

/** Locate the format and sample data of a WAV file. */
export async function readWav(path) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(12);
    await handle.read(head, 0, 12, 0);
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') fail('invalid_audio', 'The file is not a WAV file.');
    let format;
    for (let at = 12; at + 8 <= size;) {
      const chunk = Buffer.alloc(8);
      await handle.read(chunk, 0, 8, at);
      const id = chunk.toString('latin1', 0, 4);
      const length = chunk.readUInt32LE(4);
      if (id === 'fmt ') {
        format = Buffer.alloc(length);
        await handle.read(format, 0, length, at + 8);
      } else if (id === 'data' && format?.length >= 16) {
        const byteRate = format.readUInt32LE(8);
        const dataBytes = Math.min(length, size - at - 8);
        return { format, dataStart: at + 8, dataBytes, seconds: Math.round((dataBytes / byteRate) * 100) / 100 };
      }
      at += 8 + length + (length % 2);
    }
    return fail('invalid_audio', 'The WAV file is incomplete.');
  } finally { await handle.close(); }
}

/** Write first + second to a new WAV. Returns false when their formats differ and joining would garble the sound. */
export async function joinWavs(first, second, output) {
  const [a, b] = [await readWav(first), await readWav(second)];
  if (!a.format.equals(b.format)) return false;
  const dataBytes = a.dataBytes + b.dataBytes;
  if (dataBytes > MAX_WAV_BYTES) return false;
  const header = Buffer.alloc(28 + a.format.length);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(header.length - 8 + dataBytes + (dataBytes % 2), 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(a.format.length, 16);
  a.format.copy(header, 20);
  header.write('data', 20 + a.format.length, 'latin1');
  header.writeUInt32LE(dataBytes, 24 + a.format.length);
  await pipeline(async function* join() {
    yield header;
    for (const [path, wav] of [[first, a], [second, b]]) {
      if (wav.dataBytes) yield* createReadStream(path, { start: wav.dataStart, end: wav.dataStart + wav.dataBytes - 1 });
    }
    if (dataBytes % 2) yield Buffer.alloc(1);
  }, createWriteStream(output));
  return true;
}

/** Download one signed file. Errors never mention the URL. */
export async function download(file, path, { signal, fetch = globalThis.fetch }) {
  if (!file.url.startsWith('https://')) fail('download_failed', 'Sound returned an unexpected download address.');
  try {
    const response = await fetch(file.url, { redirect: 'error', signal });
    if (!response.ok || !response.body) throw new Error('status');
    await pipeline(Readable.fromWeb(response.body), createWriteStream(path));
    if (file.size !== undefined && (await stat(path)).size !== file.size) throw new Error('size');
  } catch {
    await rm(path, { force: true });
    signal?.throwIfAborted();
    fail('download_failed', 'The audio was generated but could not be downloaded.');
  }
}

/** Copy to `${base}${extension}`, adding -2, -3, … instead of ever replacing an existing file. */
export async function placeFile(source, base, extension) {
  for (let n = 1; n < 10_000; n++) {
    const target = `${base}${n === 1 ? '' : `-${n}`}${extension}`;
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') fail('save_failed', `Could not save ${target} (${error.code ?? 'error'}).`);
    }
  }
  return fail('save_failed', `Too many files are named like ${base}${extension}.`);
}

export function convertToMp3(ffmpeg, input, output, signal) {
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ['-nostdin', '-loglevel', 'error', '-n', '-i', input, '-codec:a', 'libmp3lame', '-q:a', '2', output], { stdio: 'ignore', signal, windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}
