// Interprets what Sound's tools return.
import { SoundError, redact } from './errors.js';

const TASK_ID = /\b(?:ag|audiogen)_[a-f0-9]{32}\b/;

export function resultText(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean).join('\n');
}

/** The structured payload, whether Sound sent it as structuredContent or as a JSON text block. */
export function resultData(result) {
  const data = result?.structuredContent;
  if (data !== null && typeof data === 'object') return data;
  for (const part of Array.isArray(result?.content) ? result.content : []) {
    if (part?.type !== 'text') continue;
    try {
      const parsed = JSON.parse(part.text);
      if (parsed !== null && typeof parsed === 'object') return parsed;
    } catch { /* A plain text receipt. */ }
  }
  return {};
}

function file(part) {
  const url = part?._meta?.['openai/downloadUrl'];
  if (part?.type !== 'resource_link' || typeof url !== 'string') return undefined;
  return { url, name: String(part.name ?? ''), size: Number.isSafeInteger(part.size) ? part.size : undefined, mime: part.mimeType, fileId: String(part.uri ?? '').replace(/^sediment:\/\//, '') };
}

/** Reduce a generate/extend/get_audio_result reply to {status, taskId, wav, state, extension, wait, error}. */
export function readReceipt(result) {
  const text = resultText(result);
  const data = resultData(result);
  const taskId = TASK_ID.exec(typeof data.task_id === 'string' ? data.task_id : text)?.[0];
  const files = (Array.isArray(result?.content) ? result.content : []).map(file).filter(Boolean);
  const wav = files.find((f) => f.mime === 'audio/wav' || /\.wav$/i.test(f.name));
  const state = files.find((f) => f !== wav);
  const extension = /only the extension/i.test(text);
  if (!result?.isError && wav) return { status: 'completed', taskId, wav, state, extension };
  // The task id is hex, but strip it anyway so it can never look like a status word.
  const words = text.replace(TASK_ID, '');
  // Without an id there is nothing to follow up. In an error text, "unknown" is usually just prose ("Unknown tool").
  const pattern = result?.isError ? /\b(unconfirmed|pending)\b/i : /\b(unconfirmed|pending|unknown)\b/i;
  const known = typeof data.status === 'string'
    ? /^(unconfirmed|pending|unknown)$/i.exec(data.status)?.[1]?.toLowerCase()
    : pattern.exec(words)?.[1]?.toLowerCase();
  if (known && taskId) {
    const wait = Number(data.retry_after_seconds ?? data.poll_after_seconds ?? /(?:wait|in|after)\s+(\d+(?:\.\d+)?)\s*s/i.exec(words)?.[1] ?? 10);
    return { status: known, taskId, wait: Number.isFinite(wait) ? Math.min(60, Math.max(1, wait)) : 10 };
  }
  return { status: 'failed', taskId, error: explainFailure(result) };
}

/** Turn a Sound error into a coded, URL-free message. */
export function explainFailure(result) {
  const text = resultText(result);
  const data = resultData(result);
  const haystack = [data.error_code, data.code, data.status, result?._meta?.['openai/sheep_error']?.category, text]
    .filter((part) => typeof part === 'string').join(' ');
  if (/moderation_blocked|content_policy_violation|\bblocked\b/i.test(haystack)) {
    return new SoundError('blocked', 'Sound blocked this request. Do not retry it, reword it or send it through another tool. Tell the user, and offer a different original idea if that helps.');
  }
  if (/duration_exceeded/i.test(haystack)) {
    return new SoundError('duration_exceeded', 'The clip being continued plus the new audio is longer than 180 seconds. Shorten the new part.');
  }
  if (/resource_exhausted|rate.?limit|usage.?limit|quota/i.test(haystack)) {
    return new SoundError('rate_limited', 'Sound is busy or the ChatGPT usage limit was reached. Nothing was generated. Do not retry automatically.');
  }
  if (/script_hint_too_short/i.test(haystack)) {
    return new SoundError('script_hint_too_short', 'script_hint is too short to save a voice. One new call with a longer sentence (8–12 seconds of speech) is allowed.');
  }
  if (/voice_required/i.test(haystack)) {
    return new SoundError('voice_required', 'Speech needs a voice_id. Nothing was generated.');
  }
  if (/not_found/i.test(haystack)) {
    return new SoundError('not_found', 'Sound has no such clip or voice for this account and workspace.');
  }
  const detail = redact(text).replace(/\s+/g, ' ').trim().slice(0, 300);
  return new SoundError('sound_failed', `Sound reported an error${detail ? `: ${detail}` : '.'}`);
}
