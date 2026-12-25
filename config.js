import z from '@deepseek-ai/schemastery';

export const DEFAULTS = Object.freeze({ codexPath: '', ffmpegPath: '', waitSeconds: 180 });

export const Config = z.object({
  codexPath: z.string().default(DEFAULTS.codexPath)
    .description('codex コマンドのパス。空欄なら ~/.local/bin などの既知の場所 → PATH の順に自動検出します。'),
  ffmpegPath: z.string().default(DEFAULTS.ffmpegPath)
    .description('MP3 を頼まれたときに使う ffmpeg のパス。空欄なら自動検出します。'),
  waitSeconds: z.number().min(10).max(900).default(DEFAULTS.waitSeconds)
    .description('1回の生成を待つ秒数。超えた場合は「生成中」と返し、裏で受け取りを続けます（作り直しはしません）。'),
});

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const plain = (v) => (v !== null && typeof v === 'object' && VOLATILE_WRITE in v && typeof v.get === 'function' ? v.get() : v);

/** Read the live config row as a plain object. Tolerates volatile refs and missing values. */
export function readConfig(raw) {
  const config = plain(raw);
  const out = { ...DEFAULTS };
  if (config === null || typeof config !== 'object') return out;
  for (const key of Object.keys(DEFAULTS)) {
    const value = plain(config[key]);
    if (typeof value === typeof DEFAULTS[key]) out[key] = value;
  }
  return out;
}
