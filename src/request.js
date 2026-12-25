// Validates tool arguments and turns them into Sound's request and a save location.
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fail } from './errors.js';
import { isClipId, isVoiceId } from './library.js';

const MAX_SECONDS = 180;
const bad = (message) => fail('invalid_argument', message);

function text(value, name, max, { required = false } = {}) {
  if (value === undefined || value === null || (value === '' && !required)) {
    return required ? bad(`${name} is required.`) : undefined;
  }
  if (typeof value !== 'string' || !value.trim()) bad(`${name} must be a non-empty string.`);
  const trimmed = value.trim();
  if (trimmed.length > max) bad(`${name} must be at most ${max} characters.`);
  return trimmed;
}

function list(value, name) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) bad(`${name} must be an array.`);
  return value.length ? value : undefined;
}

function rows(value, name, key, seconds) {
  return list(value, name)?.map((row, index) => {
    const at = `${name}[${index}]`;
    if (row === null || typeof row !== 'object') bad(`${at} must be an object.`);
    const out = { [key]: text(row[key], `${at}.${key}`, 8000, { required: true }).replace(/\r\n?/g, '\n') };
    if (key === 'description' && row.label) out.label = text(row.label, `${at}.label`, 200);
    const timed = typeof row.start === 'number' || typeof row.end === 'number';
    if (row.throughout === true) {
      if (timed) bad(`${at} must use either start/end or throughout, not both.`);
      out.throughout = true;
    } else {
      if (!(row.start >= 0 && row.end > row.start)) bad(`${at} needs start and end in seconds (start < end), or throughout: true.`);
      if (row.end > seconds) bad(`${at}.end is after the end of the audio (${seconds} s).`);
      out.start = row.start;
      out.end = row.end;
    }
    return out;
  });
}

/** @returns {{tool: string, args: object, continueFrom?: string}} */
export function buildRequest(input) {
  const description = text(input.description, 'description', 4000, { required: true });
  const seconds = Math.round(input.seconds * 10) / 10;
  if (typeof input.seconds !== 'number' || !(seconds >= 0.1 && seconds <= MAX_SECONDS) || Math.abs(seconds - input.seconds) > 1e-6) {
    bad('seconds must be 0.1–180 in steps of 0.1.');
  }
  const voiceId = text(input.voice_id, 'voice_id', 256);
  const continueFrom = text(input.continue_from, 'continue_from', 64);
  if (voiceId && continueFrom) bad('Use either voice_id or continue_from, not both.');
  if (voiceId && !isVoiceId(voiceId)) bad('voice_id must look like voice_….');
  if (continueFrom && !isClipId(continueFrom)) bad('continue_from must be a clip_id (snd_…) returned by this plugin.');
  const transcript = rows(input.transcript, 'transcript', 'text', seconds);
  if (transcript && !voiceId && !continueFrom) {
    fail('voice_required', 'Speech needs a voice_id. Find one with codex_sound_voices, or propose creating one to the user. Nothing was generated.');
  }
  if (voiceId && !transcript) bad('voice_id needs a transcript with the words to speak.');

  const caption = { description };
  for (const key of ['genres', 'instruments', 'keywords']) {
    const values = list(input[key], key)?.map((entry, index) => text(entry, `${key}[${index}]`, 200, { required: true }));
    if (values?.length > 5) bad(`${key} accepts at most 5 entries.`);
    if (values) caption[key] = values;
  }
  const language = text(input.language, 'language', 100);
  if (language) caption.language = language;

  const args = { caption, seconds };
  const sections = rows(input.sections, 'sections', 'description', seconds);
  if (sections) args.sections = sections;
  if (transcript) args.transcript = transcript;
  if (voiceId) args.voice_id = voiceId;
  if (input.seed !== undefined && input.seed !== null) {
    if (!Number.isSafeInteger(input.seed) || input.seed < 0) bad('seed must be a non-negative integer.');
    args.seed = input.seed;
  }
  return { tool: voiceId || continueFrom ? 'extend_audio' : 'generate_audio', args, continueFrom };
}

/** Keep letters of any language, so Japanese names stay readable. */
export function slug(value) {
  const cleaned = String(value).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  return [...cleaned].slice(0, 40).join('').replace(/-+$/, '') || 'sound';
}

function stamp(date) {
  const two = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
}

/** Decide where to save. @returns {{base: string, mp3: boolean}} base has no extension. */
export async function resolveTarget({ outputPath, name, description, mp3 = false, cwd, now = new Date(), homeDir = homedir() }) {
  const fileName = `${slug(name || String(description).split(/\s+/).slice(0, 6).join(' '))}-${stamp(now)}`;
  const requested = text(outputPath, 'output_path', 4096);
  if (!requested) return { base: join(cwd, 'generated', 'audio', fileName), mp3 };
  const expanded = requested === '~' ? homeDir : /^~[\\/]/.test(requested) ? join(homeDir, requested.slice(2)) : requested;
  const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const isDirectory = /[\\/]$/.test(requested) || await stat(path).then((info) => info.isDirectory(), () => false);
  if (isDirectory) return { base: join(path, fileName), mp3 };
  const extension = extname(path).toLowerCase();
  if (extension === '.wav') return { base: join(dirname(path), basename(path).slice(0, -4)), mp3 };
  if (extension === '.mp3') return { base: join(dirname(path), basename(path).slice(0, -4)), mp3: true };
  if (/^\.[a-z][a-z0-9]{1,4}$/.test(extension)) bad('output_path must end in .wav or .mp3, or be a folder.');
  return { base: path, mp3 };
}
