// Runs Sound requests as jobs that survive a tool call's wait, and never submits the same request twice on its own.
import { access, constants, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { convertToMp3, download, joinWavs, placeFile, readWav } from './audio.js';
import { findCodex, findCommand, openSound } from './codex.js';
import { SoundError, fail } from './errors.js';
import { Library, isClipId, isVoiceId, newClipId } from './library.js';
import { explainFailure, readReceipt, resultData } from './receipt.js';
import { buildRequest, resolveTarget } from './request.js';

const LOOKUP_TIMEOUT_MS = 60_000;
// Sound's own guidance: stop polling after 16 minutes, resume an unconfirmed task within ten.
const JOB_LIMIT_MS = 16 * 60_000;
const RESUME_LIMIT_MS = 10 * 60_000;
const UNCERTAIN = 'It is not known whether Sound accepted this request, so it was not sent again. Check codex_sound_clips with action "history" before generating anything similar, and tell the user.';

const exists = (path) => stat(path).then((info) => info.isFile(), () => false);

export class SoundService {
  #jobs = new Map();
  #disposed = new AbortController();

  /** Tests replace launch, fetch, delay and now. */
  constructor({ dataDir, getConfig = () => ({}), env = process.env, homeDir = homedir(), launch, fetch, wait = delay, now = Date.now } = {}) {
    this.library = new Library(dataDir ?? join(env.DSH_HOME || join(homeDir, '.dsh'), 'codex-sound'));
    Object.assign(this, { getConfig, env, homeDir, launch, fetch, wait, now });
  }

  dispose() { this.#disposed.abort(); }

  async #open(signal) {
    const launch = this.launch ?? await findCodex({ configured: this.getConfig().codexPath, env: this.env, homeDir: this.homeDir });
    return openSound({ launch, signal, env: this.env, homeDir: this.homeDir });
  }

  /** Run read-only or one-shot calls in a short session. */
  async #withSession(signal, run) {
    const session = await this.#open(signal ? AbortSignal.any([signal, this.#disposed.signal]) : this.#disposed.signal);
    try { return await run(session); } finally { session.close(); }
  }

  // ---- Generation -------------------------------------------------------

  async generate(input, { cwd, signal }) {
    const request = buildRequest(input);
    if (request.continueFrom) {
      const source = await this.library.get(request.continueFrom);
      if (!source) fail('not_found', `No clip ${request.continueFrom} is recorded on this computer.`);
      if (source.status !== 'completed' || !source.task_id) fail('not_ready', `Clip ${source.id} is not finished, so it cannot be continued yet.`);
      if (source.seconds + request.args.seconds > 180.05) {
        const left = Math.max(0, Math.floor((180 - source.seconds) * 10) / 10);
        fail('duration_exceeded', `Clip ${source.id} is ${source.seconds} s long, so its continuation can be at most ${left} s. Nothing was generated.`);
      }
    }
    const target = await this.#target(input, { cwd, description: request.args.caption.description });
    const record = {
      id: newClipId(), status: 'generating', created_at: this.now(),
      kind: request.args.voice_id ? 'speech' : request.continueFrom ? 'continuation' : 'sound',
      description: request.args.caption.description, tool: request.tool, args: request.args,
      ...(request.continueFrom && { continued_from: request.continueFrom }), ...target,
    };
    return this.#wait(this.#start(record, 'submit'), signal);
  }

  /** Check the folder before spending the user's allowance on something that cannot be saved. */
  async #target(input, { cwd, description }) {
    const { base, mp3 } = await resolveTarget({
      outputPath: input.output_path, name: input.name, description, mp3: input.mp3 === true, cwd, now: new Date(this.now()), homeDir: this.homeDir,
    });
    try {
      await mkdir(dirname(base), { recursive: true });
      await access(dirname(base), constants.W_OK);
    } catch (error) { fail('save_failed', `Cannot write to ${dirname(base)} (${error.code ?? 'error'}). Nothing was generated.`); }
    return { target_base: base, want_mp3: mp3 };
  }

  #start(record, mode) {
    const controller = new AbortController();
    const job = { record, controller, submitted: mode === 'collect' };
    const signal = AbortSignal.any([controller.signal, this.#disposed.signal, AbortSignal.timeout(JOB_LIMIT_MS)]);
    job.promise = this.#run(job, mode, signal).finally(() => this.#jobs.delete(record.id));
    job.promise.catch(() => {}); // The caller may have stopped waiting; the record keeps the outcome.
    this.#jobs.set(record.id, job);
    return job;
  }

  /** Wait for a job for the configured time. The job itself continues in the background afterwards. */
  async #wait(job, signal) {
    const timer = new AbortController();
    const waitMs = (this.getConfig().waitSeconds ?? 180) * 1000;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        if (!job.submitted) job.controller.abort();
        reject(new SoundError('cancelled', job.submitted
          ? `Stopped waiting. Sound already accepted the request; collect it later with codex_sound_clips action "get", clip_id ${job.record.id}.`
          : 'Cancelled before anything was generated.'));
      };
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([
        job.promise, aborted,
        delay(waitMs, undefined, { signal: timer.signal, ref: false }).then(() => ({ ...job.record }), () => new Promise(() => {})),
      ]);
    } finally {
      timer.abort();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async #run(job, mode, signal) {
    const { record } = job;
    let session;
    try {
      session = await this.#open(signal);
      const check = () => session.call('get_audio_result', { task_id: record.task_id }, { timeoutMs: LOOKUP_TIMEOUT_MS });
      let result;
      if (mode === 'collect') result = await check();
      else {
        const args = { ...record.args };
        if (record.continued_from) args.source_state = await this.#sourceState(session, record.continued_from);
        if (mode === 'resume') { args.retry_task_id = record.task_id; record.resumed = true; } else record.submitted_at = this.now();
        record.status = 'generating';
        await this.library.save(record);
        signal.throwIfAborted();
        job.submitted = true;
        result = await session.call(record.tool, args);
      }

      let receipt = readReceipt(result);
      for (let checkedUnknown = false; ; receipt = readReceipt(await check())) {
        if (receipt.taskId && receipt.taskId !== record.task_id) {
          record.task_id = receipt.taskId;
          await this.library.save(record);
        }
        if (receipt.status === 'pending') await this.wait(receipt.wait * 1000, undefined, { signal });
        else if (receipt.status === 'unknown' && !checkedUnknown) checkedUnknown = true;
        else break;
      }
      if (receipt.status === 'unconfirmed') {
        fail('unconfirmed', record.resumed
          ? 'Sound still has not confirmed this request after resuming it once. Do not send it again. Tell the user.'
          : `Sound saved the request but has not confirmed that generation started. Do not generate it again. Ask the user; if they want, codex_sound_clips action "resume" with clip_id ${record.id} may be used once within ten minutes.`);
      }
      if (receipt.status === 'unknown') fail('uncertain', UNCERTAIN);
      if (receipt.status === 'failed') throw receipt.error;
      await this.#deliver(record, receipt, check, signal);
      return { ...record };
    } catch (error) {
      throw await this.#recordFailure(job, error, mode);
    } finally { session?.close(); }
  }

  async #recordFailure(job, error, mode) {
    const { record } = job;
    let failure = error;
    if (!(error instanceof SoundError)) {
      failure = error?.name === 'AbortError' || error?.name === 'TimeoutError'
        ? new SoundError('cancelled', 'Stopped before Sound finished.')
        : new SoundError('internal', `Unexpected plugin error: ${error?.code ?? error?.name ?? 'unknown'}.`);
    }
    const interrupted = ['codex_failed', 'codex_timeout', 'cancelled', 'internal', 'download_failed', 'save_failed', 'invalid_audio'].includes(failure.code);
    if (job.submitted && interrupted) {
      // Quota is probably spent already, so keep the request recoverable instead of calling it failed.
      record.status = record.task_id ? 'generating' : 'uncertain';
      failure = new SoundError(record.task_id ? failure.code : 'uncertain', record.task_id
        ? `${failure.message} Do not generate it again: codex_sound_clips action "get" with clip_id ${record.id} fetches the finished audio.`
        : `${failure.message} ${UNCERTAIN}`);
    } else if (failure.code === 'unconfirmed' || failure.code === 'uncertain') record.status = failure.code;
    else record.status = 'failed';
    record.error = { code: failure.code, message: failure.message };
    // A request that never left this computer is not worth remembering.
    if (job.submitted && !(mode === 'collect' && failure.code === 'not_found')) await this.library.save(record).catch(() => {});
    return failure;
  }

  /** app-server does not upload local .dat files, so ask Sound for a fresh link to the stored one. */
  async #sourceState(session, clipId) {
    const source = await this.library.get(clipId);
    const receipt = readReceipt(await session.call('get_audio_result', { task_id: source.task_id }, { timeoutMs: LOOKUP_TIMEOUT_MS }));
    if (receipt.status !== 'completed' || !receipt.state) {
      fail('source_unavailable', `Sound no longer provides the continuation data of clip ${clipId}. Nothing was generated.`);
    }
    const { url, fileId, name, mime } = receipt.state;
    return { download_url: url, file_id: fileId, file_name: name, mime_type: mime };
  }

  async #deliver(record, receipt, check, signal) {
    const dir = await this.library.ensureClipDir(record.id);
    const segment = join(dir, 'segment.wav');
    const joined = join(dir, 'joined.wav');
    const mp3 = join(dir, 'audio.mp3');
    const warnings = [];
    const options = { signal, fetch: this.fetch };
    try {
      let files = receipt;
      try { await download(files.wav, segment, options); } catch (error) {
        if (error.code !== 'download_failed' || !record.task_id) throw error;
        files = readReceipt(await check()); // A fresh link to the same clip, not a new generation.
        if (files.status !== 'completed') throw error;
        await download(files.wav, segment, options);
      }
      const continuation = join(dir, 'continuation.dat');
      if (files.state) await download(files.state, continuation, options).catch(() => { signal.throwIfAborted(); });

      const own = await readWav(segment);
      let source = segment;
      record.extension_only = false;
      if (receipt.extension) {
        const previous = record.continued_from && await this.library.get(record.continued_from);
        const previousFile = previous && !previous.extension_only && previous.file;
        if (previousFile && await exists(previousFile) && await joinWavs(previousFile, segment, joined).catch(() => false)) source = joined;
        else {
          record.extension_only = true;
          warnings.push('Only the new part was saved, because the earlier audio file is missing or was changed. Join them by hand if the full piece is needed.');
        }
      }
      await mkdir(dirname(record.target_base), { recursive: true });
      record.file = await placeFile(source, record.target_base, '.wav');
      record.seconds = own.seconds;
      record.duration = (await readWav(record.file)).seconds;
      record.completed_at = this.now();
      if (record.want_mp3) {
        const ffmpeg = await findCommand('ffmpeg', { configured: this.getConfig().ffmpegPath, env: this.env, homeDir: this.homeDir });
        if (!ffmpeg) warnings.push('MP3 was not created because ffmpeg was not found. The WAV was saved.');
        else if (await convertToMp3(ffmpeg, source, mp3, signal)) record.mp3_file = await placeFile(mp3, record.file.slice(0, -4), '.mp3');
        else warnings.push('MP3 conversion failed. The WAV was saved.');
      }
      record.status = 'completed';
      record.warnings = warnings;
      delete record.error;
      await this.library.save(record);
    } finally {
      await Promise.all([segment, joined, mp3].map((path) => rm(path, { force: true })));
    }
  }

  // ---- Existing clips ---------------------------------------------------

  async getClip(input, { cwd, signal }) {
    const { clip_id: clipId, task_id: taskId } = input;
    let record;
    if (clipId) {
      if (!isClipId(clipId)) fail('invalid_argument', 'clip_id must look like snd_….');
      const job = this.#jobs.get(clipId);
      if (job) return this.#wait(job, signal);
      record = await this.library.get(clipId) ?? fail('not_found', `No clip ${clipId} is recorded on this computer.`);
    } else {
      if (!/^(?:ag|audiogen)_[a-f0-9]{32}$/.test(taskId ?? '')) fail('invalid_argument', 'Give a clip_id, or a task_id from action "history".');
      record = (await this.library.list()).find((entry) => entry.task_id === taskId);
      const job = record && this.#jobs.get(record.id);
      if (job) return this.#wait(job, signal);
      record ??= { id: newClipId(), status: 'generating', kind: 'recovered', created_at: this.now(), task_id: taskId, description: input.name || 'recovered sound' };
    }
    if (record.status === 'completed' && await exists(record.file)) return record;
    if (['failed', 'unconfirmed'].includes(record.status)) return record;
    if (!record.task_id) return { ...record, status: 'uncertain', error: { code: 'uncertain', message: UNCERTAIN } };
    if (!record.target_base || input.output_path || input.name) {
      Object.assign(record, await this.#target({ mp3: record.want_mp3, ...input }, { cwd, description: record.description }));
    }
    return this.#wait(this.#start(record, 'collect'), signal);
  }

  async resumeClip({ clip_id: clipId }, { signal }) {
    const record = await this.library.get(clipId) ?? fail('not_found', `No clip ${clipId} is recorded on this computer.`);
    if (this.#jobs.has(clipId) || record.status !== 'unconfirmed' || !record.task_id) fail('invalid_argument', 'Only an unconfirmed clip can be resumed.');
    if (record.resumed) fail('invalid_argument', 'This clip was already resumed once. Do not send it again.');
    if (this.now() - record.submitted_at > RESUME_LIMIT_MS) fail('expired', 'More than ten minutes have passed, so this request can no longer be resumed.');
    return this.#wait(this.#start(record, 'resume'), signal);
  }

  async listClips(limit = 20) { return (await this.library.list()).slice(0, limit); }

  async history({ after }, { signal }) {
    return this.#lookup('list_generations', { limit: 20, ...(after && { after }) }, signal);
  }

  // ---- Voices -----------------------------------------------------------

  async #lookup(tool, args, signal) {
    const result = await this.#withSession(signal, (session) => session.call(tool, args, { timeoutMs: LOOKUP_TIMEOUT_MS }));
    if (result.isError) throw explainFailure(result);
    return resultData(result);
  }

  async savedVoices({ after }, { signal }) {
    return this.#lookup('list_voices', after ? { after } : {}, signal);
  }

  /** The catalog has hundreds of long descriptions, so rank them here instead of filling the chat. */
  async catalogVoices({ query, limit = 20 }, { signal }) {
    const { voices = [] } = await this.#lookup('list_voices', { source: 'voicecaster' }, signal);
    const words = [...new Set(String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
    const ranked = voices.map((voice) => {
      const tokens = new Set(String(voice.description).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
      return { voice, score: words.filter((word) => tokens.has(word)).length };
    }).filter(({ score }) => !words.length || score > 0).sort((a, b) => b.score - a.score);
    return { total: voices.length, matched: ranked.length, voices: ranked.slice(0, limit).map(({ voice }) => voice) };
  }

  async previewVoice({ voice_id: voiceId }, { signal }) {
    if (!isVoiceId(voiceId)) fail('invalid_argument', 'voice_id must look like voice_….');
    return this.#withSession(signal, async (session) => {
      const catalog = voiceId.startsWith('voice_vc_');
      const result = await session.call('get_voice', { voice_id: voiceId, ...(catalog && { include_preview: true }) }, { timeoutMs: LOOKUP_TIMEOUT_MS });
      if (result.isError) throw explainFailure(result);
      const { description = '' } = resultData(result);
      const audio = (result.content ?? []).find((part) => part?.type === 'audio' && typeof part.data === 'string');
      if (!audio) return { voice_id: voiceId, description, preview: false };
      const path = this.library.previewFile(voiceId);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(audio.data, 'base64'), { mode: 0o600 });
      return { voice_id: voiceId, description, preview: true };
    });
  }

  async createVoice(input, { signal }) {
    if (input.user_approved !== true) {
      fail('approval_required', 'Saving a voice needs the user\'s approval first. Show them the description and the sample sentence, say that the voice is stored in their ChatGPT workspace and may not be deletable, and call again with user_approved: true only after they agree.');
    }
    const args = {};
    for (const key of ['description', 'script_hint']) {
      const value = typeof input[key] === 'string' ? input[key].trim() : '';
      if (!value || value.length > 2000) fail('invalid_argument', `${key} must be 1–2000 characters.`);
      args[key] = value;
    }
    const uncertain = 'It is not known whether the voice was saved. Do not create it again. Check codex_sound_voices action "list" once and tell the user.';
    return this.#withSession(signal, async (session) => {
      let result;
      try { result = await session.call('create_voice', args, { timeoutMs: 5 * 60_000 }); } catch { fail('uncertain', uncertain); }
      if (result.isError) throw explainFailure(result);
      const data = resultData(result);
      const voiceId = data.voice_id ?? /\bvoice_[A-Za-z0-9_-]+/.exec(JSON.stringify(result.content ?? ''))?.[0];
      if (!isVoiceId(voiceId)) fail('uncertain', uncertain);
      return { voice_id: voiceId, description: args.description };
    });
  }
}
