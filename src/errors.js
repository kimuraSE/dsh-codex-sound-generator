/** A failure whose message is safe to show in chat. Never put signed URLs or raw server payloads in it. */
export class SoundError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SoundError';
    this.code = code;
  }
}

export function fail(code, message) { throw new SoundError(code, message); }

/** Strip anything that could carry a temporary credential before text leaves the plugin. */
export function redact(text) {
  return String(text)
    .replace(/https?:\/\/[^\s"'<>)]+/g, '<url>')
    .replace(/sediment:\/\/\S+/g, '<file>');
}
