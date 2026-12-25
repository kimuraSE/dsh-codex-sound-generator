// Private records of generated clips: task ids, continuation data and where each audio file was saved.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CLIP_ID = /^snd_[a-f0-9]{12}$/;
const VOICE_ID = /^voice_[A-Za-z0-9_-]{1,250}$/;

export const isClipId = (id) => typeof id === 'string' && CLIP_ID.test(id);
export const isVoiceId = (id) => typeof id === 'string' && VOICE_ID.test(id);
export const newClipId = () => `snd_${randomBytes(6).toString('hex')}`;

export class Library {
  constructor(dir) { this.dir = dir; }

  clipDir(id) {
    if (!isClipId(id)) throw new TypeError('Invalid clip id.');
    return join(this.dir, 'clips', id);
  }

  previewFile(voiceId) {
    if (!isVoiceId(voiceId)) throw new TypeError('Invalid voice id.');
    return join(this.dir, 'previews', `${voiceId}.wav`);
  }

  async ensureClipDir(id) {
    const dir = this.clipDir(id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async save(record) {
    const dir = await this.ensureClipDir(record.id);
    const temp = join(dir, `record.${randomBytes(4).toString('hex')}.tmp`);
    await writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
    await rename(temp, join(dir, 'record.json'));
  }

  async get(id) {
    if (!isClipId(id)) return undefined;
    try { return JSON.parse(await readFile(join(this.clipDir(id), 'record.json'), 'utf8')); } catch { return undefined; }
  }

  /** Every readable record, newest first. */
  async list() {
    let names;
    try { names = await readdir(join(this.dir, 'clips')); } catch { return []; }
    const records = await Promise.all(names.filter(isClipId).map((id) => this.get(id)));
    return records.filter(Boolean).sort((a, b) => b.created_at - a.created_at);
  }
}
