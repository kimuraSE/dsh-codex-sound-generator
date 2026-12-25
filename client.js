window.__ModuleLoader__.load({
  id: 'dsh-codex-sound-generator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'codexSoundGenerator'
    const TOOLS = ['codex_sound_generate', 'codex_sound_clips', 'codex_sound_voices']

    const en = {
      generate: 'Sound', clips: 'Sound clips', voices: 'Voices',
      working: 'Generating… Usually this takes 20 seconds to a few minutes.', loading: 'Loading…',
      pending: 'Still generating. Ask for this clip again in a moment.',
      download: 'Download WAV', downloadMp3: 'Download MP3', open: 'Open file',
      player: 'Audio player', sample: 'Voice sample', extensionOnly: 'New part only',
      missing: 'This audio cannot be played. The file may have been moved or deleted.',
    }
    const ja = {
      generate: '音声生成', clips: '作成した音声', voices: '声',
      working: '生成しています… 通常は20秒から数分かかります。', loading: '読み込んでいます…',
      pending: 'まだ生成中です。少し待ってから、この音声の受け取りを頼んでください。',
      download: 'WAVを保存', downloadMp3: 'MP3を保存', open: 'ファイルを開く',
      player: '音声プレーヤー', sample: '声の見本', extensionOnly: '続きの部分のみ',
      missing: 'この音声は再生できません。ファイルが移動または削除された可能性があります。',
    }
    const zh = {
      generate: '音频生成', clips: '已生成的音频', voices: '声音',
      working: '正在生成… 通常需要 20 秒到几分钟。', loading: '正在加载…',
      pending: '仍在生成。请稍后再获取此音频。',
      download: '下载 WAV', downloadMp3: '下载 MP3', open: '打开文件',
      player: '音频播放器', sample: '声音样本', extensionOnly: '仅新增部分',
      missing: '无法播放此音频。文件可能已被移动或删除。',
    }

    const muted = { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }
    const styles = {
      container: { display: 'flex', flexDirection: 'column', gap: 6, padding: '4px 0', minWidth: 0 },
      title: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      muted,
      output: { ...muted, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflowY: 'auto' },
      error: { ...muted, color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' },
      audio: { display: 'block', width: '100%', maxWidth: 480 },
      actions: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, lineHeight: '18px' },
      action: { font: 'inherit', color: 'var(--dsw-alias-label-secondary)', background: 'none', border: 0, padding: 0, cursor: 'pointer', textDecoration: 'underline' },
    }

    function parse(text) {
      try {
        const value = JSON.parse(text)
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
      } catch { return undefined }
    }

    function resultText(block) {
      const text = (Array.isArray(block.content) ? block.content : []).filter((part) => part.type === 'text').map((part) => part.text).join('\n')
      return text || (block.error ? `${block.error.name}: ${block.error.code}` : '')
    }

    /** Arguments may still be streaming, and older results only keep the raw JSON. */
    function argument(block, key) {
      try {
        const live = block.args?.textPrefix?.(key, 80)
        if (live) return live
      } catch { /* Fall through to the raw arguments. */ }
      const value = parse(block.call?.argsRaw ?? block.argsRaw ?? '')?.[key]
      return typeof value === 'string' ? value : ''
    }

    /** Nested calls carry no meta, but their text is the same JSON. */
    function readView(block) {
      const meta = block.meta
      if (meta !== null && typeof meta === 'object' && (meta.clip_id || meta.voice_id)) return meta
      return parse(resultText(block)) ?? {}
    }

    function sourceOf(view) {
      if (view.status === 'completed' && /^snd_[a-f0-9]{12}$/.test(view.clip_id ?? '')) return `/codex-sound/audio/${view.clip_id}`
      if (view.preview === true && /^voice_[A-Za-z0-9_-]+$/.test(view.voice_id ?? '')) return `/codex-sound/preview/${view.voice_id}`
      return undefined
    }

    function Player({ view, source, openFile, t }) {
      const [missing, setMissing] = React.useState(false)
      const clip = view.clip_id !== undefined
      const link = (href, label) => h('a', { key: label, href, download: '', style: styles.action }, label)
      return h(React.Fragment, null,
        clip ? null : h('p', { style: styles.muted }, t('sample')),
        missing
          ? h('p', { style: styles.error, role: 'status' }, t('missing'))
          : h('audio', { style: styles.audio, src: source, controls: true, preload: 'metadata', 'aria-label': t('player'), onError: () => setMissing(true) }),
        clip && !missing ? h('div', { style: styles.actions },
          link(`${source}?download=1`, t('download')),
          view.mp3_file ? link(`${source}.mp3?download=1`, t('downloadMp3')) : null,
          typeof openFile === 'function' && view.file ? h('button', { type: 'button', style: styles.action, onClick: () => openFile(view.file) }, t('open')) : null,
        ) : null,
        clip && view.file ? h('p', { style: { ...styles.muted, overflowWrap: 'anywhere' } },
          [view.duration_seconds !== undefined && `${view.duration_seconds} s`, view.extension_only && t('extensionOnly'), view.file].filter(Boolean).join(' · ')) : null,
      )
    }

    function SoundToolview(props) {
      const { block, toolName, openFile } = props
      const t = props.t ?? ((key) => en[key] ?? key)
      if (!block) return null
      const settled = 'kind' in block
      const label = t(toolName === 'codex_sound_clips' ? 'clips' : toolName === 'codex_sound_voices' ? 'voices' : 'generate')
      const detail = argument(block, 'name') || argument(block, 'description') || argument(block, 'query') || argument(block, 'action')
      const row = (...children) => h('div', { style: styles.container }, h('span', { style: styles.title }, detail ? `${label}: ${detail}` : label), ...children)
      if (!settled) return row(h('p', { style: styles.muted, role: 'status' }, t(toolName === 'codex_sound_generate' ? 'working' : 'loading')))
      const text = resultText(block)
      if (block.isError) return row(h('p', { style: styles.error }, text))
      const view = readView(block)
      const source = sourceOf(view)
      if (source) return row(h(Player, { key: source, view, source, openFile, t }))
      if (view.status === 'generating') return row(h('p', { style: styles.muted }, t('pending')))
      return row(h('p', { style: styles.output, tabIndex: 0 }, text))
    }

    function apply(ctx) {
      for (const [locale, dictionary] of Object.entries({ en, ja, zh })) {
        ctx.effect(() => ctx.locale.register(NS, locale, dictionary))
      }
      ctx.slots.inject('tool.call.toolview', function* () {
        for (const key of TOOLS) yield ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS }, SoundToolview)
      })
    }

    return { inject: ['slots', 'locale'], apply, __testing: { SoundToolview, sourceOf, readView, dictionaries: { en, ja, zh } } }
  },
})
