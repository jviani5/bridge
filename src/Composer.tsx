import { invoke } from '@tauri-apps/api/core'
import { ArrowUp, Check, ChevronDown, History, Search, X } from 'lucide-react'
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import type { AgentInfo } from './AgentPanel'
import { looksLikeQuestion, plain, searchStatusWords, searchWhen, type Related } from './Search'

/** One AI a message can go to: an agent, and optionally a model. Older models are listed but folded away. */
export interface Target { key: string; label: string; agent: string; model?: string; older?: boolean }
/** The models each CLI's own catalog lists (models.rs); empty when a catalog isn't on this Mac. */
export type AiModels = { claude: { id: string; label: string; current: boolean }[]; codex: { id: string; label: string; current: boolean }[] }
const codexModels: Target[] = [
  { key: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', agent: 'codex', model: 'gpt-6.2-sol' },
  { key: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', agent: 'codex', model: 'gpt-6.2-astra' },
  { key: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', agent: 'codex', model: 'gpt-6.1-terra' },
  { key: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', agent: 'codex', model: 'gpt-6.1-sol' },
]

/** The agents and model options available in the composer, from the CLIs' catalogs when they have them. */
export function targetsFor(agents: AgentInfo[], models?: AiModels): Target[] {
  const has = (id: string) => agents.some(a => a.id === id && a.path)
  const claude: Target[] = models?.claude.length
    ? models.claude.map(m => ({ key: m.id, label: `Claude ${m.label}`, agent: 'claude', model: m.id, older: !m.current }))
    : ['Opus', 'Sonnet', 'Haiku'].map(name => ({ key: `claude-${name.toLowerCase()}`, label: `Claude ${name}`, agent: 'claude', model: name.toLowerCase() }))
  const codex: Target[] = models?.codex.length
    ? models.codex.map(m => ({ key: m.id, label: m.label.replace(/-(?=[A-Z][a-z])/g, ' '), agent: 'codex', model: m.id, older: !m.current }))
    : codexModels
  return [
    ...(has('claude') ? claude : []),
    ...(has('codex') ? codex : []),
    ...(has('cursor') ? [{ key: 'cursor', label: 'Cursor', agent: 'cursor' }] : []),
    ...(has('copilot') ? [{ key: 'copilot', label: 'Auto', agent: 'copilot' }] : []),
    ...(has('antigravity') ? [{ key: 'antigravity', label: 'Auto', agent: 'antigravity' }] : []),
  ]
}
const short = (label: string) => label.replace(/^(?:Claude |GPT-)/, '')
const families: Record<string, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini', copilot: 'Copilot', qwen: 'Qwen Code', antigravity: 'Antigravity' }

/** Who answers: one button showing the current model, opening a menu grouped by AI. */
function ModelMenu({ options, target, choose }: { options: Target[]; target?: Target; choose: (target: Target) => void }) {
  const [open, setOpen] = useState(false)
  const [older, setOlder] = useState<string[]>([])
  const wrap = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) } }
    // A press anywhere outside the menu closes it (and still does what it was pressed for).
    const away = (event: PointerEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false) }
    window.addEventListener('keydown', close, true)
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('blur', () => setOpen(false), { once: true })
    return () => { window.removeEventListener('keydown', close, true); window.removeEventListener('pointerdown', away, true) }
  }, [open])
  if (!options.length) return <span className="model-button missing">No AI found on this Mac</span>
  const groups = [...new Set(options.map(o => o.agent))].map(agent => ({ agent, items: options.filter(o => o.agent === agent) }))
  return <span className="model-menu-wrap" ref={wrap}>
    <button type="button" className={`model-button ${target?.agent ?? ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}
      title="Choose who answers your next message">
      <i aria-hidden="true" /><span className="model-family">{families[target?.agent ?? ''] ?? ''}</span>{target ? short(target.label) : 'Choose'}<ChevronDown size={13} />
    </button>
    {open && <><button type="button" className="model-shade" aria-label="Close" onClick={() => setOpen(false)} />
      <div className="model-menu" role="menu">
        {groups.map(group => <section key={group.agent}>
          <h4 className={group.agent}><i aria-hidden="true" />{families[group.agent] ?? group.agent}</h4>
          {group.items.filter(option => !option.older || option.key === target?.key || older.includes(group.agent)).map(option => {
            const n = options.indexOf(option) + 1
            return <button key={option.key} type="button" role="menuitemradio" aria-checked={target?.key === option.key}
              className={target?.key === option.key ? 'on' : undefined} onClick={() => { choose(option); setOpen(false) }}>
              <span className="check">{target?.key === option.key && <Check size={13} />}</span>
              <span className="model-name">{short(option.label)}</span>
              {n < 10 && <kbd>⌘{n}</kbd>}
            </button>
          })}
          {group.items.some(option => option.older && option.key !== target?.key) && !older.includes(group.agent) &&
            <button type="button" className="model-older" onClick={() => setOlder(current => [...current, group.agent])}>Older models · {group.items.filter(o => o.older).length}</button>}
        </section>)}
      </div></>}
  </span>
}

interface Props {
  options: Target[]
  target?: Target
  choose: (target: Target) => void
  hasConversation: boolean
  busy: boolean
  /** Sends a prompt, with the earlier work it looks like (shown above the box) to attach. */
  submit: (idea: string, target: Target, related: Related[], fresh?: boolean) => Promise<boolean>
  /** Earlier work that looks like what's being typed. */
  findRelated?: (text: string) => Promise<Related[]>
  openRelated?: (ref: string) => void
  /** Text to put in the box as a prompt, such as an open question from the overview. */
  prefill?: { text: string; n: number }
  /** Answers a question from the project's saved history instead of sending it to an AI. */
  ask: (question: string) => void
  matchComponent?: (text: string, related: Related[]) => Promise<string | undefined>
  routeComponent?: (component: string) => void
  /** Stops the AI that's working, for Esc in an empty box. */
  stop?: () => void
  /** Where a queued message goes; it's dropped when this changes (another project or conversation). */
  queueKey?: string
}

/**
 * The one box at the bottom: ask the project's saved history a question, or prompt an AI to work on it.
 * Questions switch it to Ask as you type; the switch can be flipped by hand for the message being written.
 */
const draftsKey = 'bridge.composer-drafts.v1'
function readDrafts(): Record<string, string> { try { return JSON.parse(localStorage.getItem(draftsKey) ?? '{}') ?? {} } catch { return {} } }
function saveDraft(project: string, text: string, drafts = readDrafts()) {
  if (!project) return
  if (text.trim()) drafts[project] = text; else delete drafts[project]
  try { localStorage.setItem(draftsKey, JSON.stringify(drafts)) } catch { /* this session only */ }
}

export const Composer = forwardRef<HTMLTextAreaElement, Props>(function Composer({ options, target, choose, hasConversation, busy, submit, ask, findRelated, openRelated, prefill, matchComponent, routeComponent, stop, queueKey }, ref) {
  const [text, setText] = useState('')
  // An unsent message stays with its project, and is still there after Bridge restarts.
  // (It follows you between a project's chats, since typing files it into the right one on its own.)
  const project = (queueKey ?? '').split(':')[0]
  const shownProject = useRef<string | null>(null)
  useEffect(() => {
    if (shownProject.current === project) return
    const drafts = readDrafts()
    if (shownProject.current !== null) setText(current => { saveDraft(shownProject.current!, current, drafts); return drafts[project] ?? '' })
    else setText(current => current || drafts[project] || '')
    shownProject.current = project
  }, [project])
  useEffect(() => {
    if (shownProject.current !== project) return
    const timer = window.setTimeout(() => saveDraft(project, text), 300)
    return () => window.clearTimeout(timer)
  }, [text, project])
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false)
  const routed = useRef(false)
  const [picked, setPicked] = useState<'ask' | 'prompt' | null>(null)
  useEffect(() => {
    if (!prefill) return
    routed.current = false
    setText(prefill.text); setPicked('prompt'); setSuggestionsDismissed(false)
    requestAnimationFrame(() => { const field = input.current; if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length) } })
  }, [prefill?.n])
  // Images pasted into the box: saved by Bridge, shown as thumbnails, and named in the message so the AI opens them.
  const [images, setImages] = useState<{ name: string; url: string }[]>([])
  const [pasting, setPasting] = useState(false)
  const mode = images.length ? 'prompt' : picked ?? (looksLikeQuestion(text) ? 'ask' : 'prompt')
  // While a prompt is being written, look for earlier work like it, a moment after typing stops.
  const [related, setRelated] = useState<{ text: string; items: Related[] }>({ text: '', items: [] })
  useEffect(() => {
    const t = text.trim()
    if (suggestionsDismissed || mode !== 'prompt' || !findRelated || t.length < 12) return
    let live = true
    const timer = window.setTimeout(async () => {
      const items = await findRelated(t).catch(() => [])
      if (!live) return
      setRelated({ text: t, items })
      if (!routed.current && matchComponent && routeComponent) {
        const part = await matchComponent(t, items).catch(() => undefined)
        if (live && part && !routed.current) { routed.current = true; routeComponent(part) }
      }
    }, 600)
    return () => { live = false; window.clearTimeout(timer) }
  }, [text, mode, findRelated, suggestionsDismissed, matchComponent, routeComponent])
  const shown = !suggestionsDismissed && mode === 'prompt' && related.text === text.trim() ? related.items : []
  const [sending, setSending] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => input.current!)
  // A message longer than one line gets the box's whole width, with the buttons on a row below it. It stays that way
  // until the box is emptied, so the buttons don't jump back and forth as the text crosses the line.
  const [tall, setTall] = useState(false)
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    const resize = () => {
      field.style.height = '30px'
      field.style.height = `${Math.min(180, Math.max(30, field.scrollHeight))}px`
      if (!text) setTall(false)
      else if (field.scrollHeight > 36 || text.includes('\n')) setTall(true)
    }
    resize()
    let width = field.clientWidth
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return
      width = field.clientWidth
      resize()
    })
    observer.observe(field)
    return () => observer.disconnect()
  }, [text])

  // A message sent while the AI is working waits here and goes out when it finishes, like a follow-up typed ahead.
  const [queued, setQueued] = useState<{ text: string; target: Target; related: Related[]; key?: string } | null>(null)
  // Send the next message without the project's history: quicker and cheaper for one-off questions.
  const lastSent = useRef('')
  const [outgoing, setOutgoing] = useState('')
  // Moving to another conversation before it went out puts the queued message back in the box, unsent.
  useEffect(() => {
    // A message queued while the first one was still being sent belongs to the conversation that one starts.
    if (!queued || queued.key === queueKey || queued.key === undefined) return
    const back = queued.text
    setQueued(null)
    setText(current => current.trim() ? current : back)
  }, [queueKey])
  useEffect(() => {
    if (queued && queued.key === undefined && !sending) { setQueued({ ...queued, key: queueKey }); return }
    if (busy || sending || !queued || queued.key !== queueKey) return
    const next = queued
    setQueued(null)
    setSending(true)
    void submit(next.text, next.target, next.related).then(ok => { if (!ok) setText(current => current || next.text) }).finally(() => setSending(false))
  }, [busy, sending, queued, queueKey])
  const ready = (Boolean(text.trim()) || images.length > 0) && !pasting && (mode === 'ask' || (Boolean(target) && !((busy || sending) && queued)))
  const clearBox = () => { routed.current = false; setImages([]); setText(''); setPicked(null); setRelated({ text: '', items: [] }); setSuggestionsDismissed(false) }
  async function send() {
    if (!ready) return
    lastSent.current = text.trim()
    window.dispatchEvent(new Event('bridge:prompted'))
    if (mode === 'ask') { ask(text.trim()); clearBox(); return }
    if (!target) return
    const attached = images.length ? `${text.trim() || 'Look at the attached image.'}\n\nAttached ${images.length === 1 ? 'image' : 'images'} (open to see): ${images.map(image => `.bridge/attachments/${image.name}`).join(', ')}` : text.trim()
    if (busy || sending) { setQueued({ text: attached, target, related: shown, key: sending ? undefined : queueKey }); clearBox(); return }
    // The message leaves the box at once and shows as sending, like a chat, while Bridge files it and starts the AI.
    const message = attached
    setSending(true); setOutgoing(message); clearBox()
    try { if (!await submit(message, target, mode === 'prompt' ? shown : [])) setText(current => current.trim() ? current : message) }
    finally { setSending(false); setOutgoing('') }
  }
  const imageFile = (type: string) => /^image\/(?:png|jpe?g|gif|webp)$/.test(type)
  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.items].filter(item => item.kind === 'file' && imageFile(item.type)).map(item => item.getAsFile()).filter((f): f is File => Boolean(f))
    if (!files.length) return
    event.preventDefault()
    void addImages(files)
  }
  // Images dragged in from Finder or a browser, dropped anywhere in the window, attach the same way.
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    let depth = 0
    const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].includes('Files')
    const enter = (event: DragEvent) => { if (!hasFiles(event)) return; depth++; setDragging(true) }
    const leave = (event: DragEvent) => { if (!hasFiles(event)) return; depth = Math.max(0, depth - 1); if (!depth) setDragging(false) }
    const over = (event: DragEvent) => { if (hasFiles(event)) event.preventDefault() }
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault(); depth = 0; setDragging(false)
      const files = [...(event.dataTransfer?.files ?? [])]
      const pictures = files.filter(file => imageFile(file.type))
      if (pictures.length) { void addImages(pictures); input.current?.focus() }
      else if (files.length) setPasteError('Only images (PNG, JPEG, GIF or WebP) can be dropped here.')
    }
    window.addEventListener('dragenter', enter); window.addEventListener('dragleave', leave)
    window.addEventListener('dragover', over); window.addEventListener('drop', drop)
    return () => { window.removeEventListener('dragenter', enter); window.removeEventListener('dragleave', leave); window.removeEventListener('dragover', over); window.removeEventListener('drop', drop) }
  })
  async function addImages(files: File[]) {
    setPasting(true)
    try {
      for (const file of files.slice(0, 10 - images.length)) {
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
        const name = await invoke<string>('save_pasted_image', { bytes, extension: file.type.split('/')[1].replace('jpeg', 'jpg') })
        setImages(current => current.some(image => image.name === name) ? current : [...current, { name, url: URL.createObjectURL(file) }])
      }
    } catch (error) { setPasteError(String(error)) } finally { setPasting(false) }
  }
  const [pasteError, setPasteError] = useState('')
  useEffect(() => { if (!pasteError) return; const timer = window.setTimeout(() => setPasteError(''), 5000); return () => window.clearTimeout(timer) }, [pasteError])
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() }
    else if (event.key === 'Escape') {
      // Esc stops the AI when there's nothing typed; otherwise it leaves the box.
      if (!text.trim() && queued) { event.preventDefault(); setText(queued.text); setQueued(null) }
      else if (!text.trim() && stop) { event.preventDefault(); stop() }
      else event.currentTarget.blur()
    } else if (event.key === 'ArrowUp' && !text && lastSent.current) {
      // Up in an empty box brings back the last message, to fix and resend.
      event.preventDefault(); setText(lastSent.current)
    }
  }
  const top = mode === 'prompt' && !queued ? shown[0] : undefined
  return <div className={`composer mode-${mode}${tall ? ' tall' : ''}`}>
    {top && <aside className="tried-before" aria-live="polite">
      <header><History size={13} aria-hidden="true" /><span>Tried before · {searchWhen(top.at)}{top.status ? ` · ${searchStatusWords[top.status] ?? top.status}` : ''}</span>
        <button type="button" className="icon-button" aria-label="Dismiss suggestions for this message" title="Dismiss suggestions for this message" onClick={() => { setSuggestionsDismissed(true); setRelated({ text: '', items: [] }) }}><X size={12} /></button></header>
      <button type="button" className="tried-title" onClick={() => openRelated?.(top.ref)}>{top.title}</button>
      {(() => { const line = plain(top.text.split('\n').find(l => plain(l)) ?? ''); return <p>{line.slice(0, 170)}{line.length > 170 ? '…' : ''}</p> })()}
      <small>{shown.length > 1 ? `This and ${shown.length - 1} more like it are` : 'This is'} attached to your prompt, so the AI starts from it.</small>
    </aside>}
    {outgoing && !queued && <div className="composer-queued sending" aria-live="polite">
      <span><b>Sending</b> · starting the AI…</span>
      <p>{outgoing}</p>
    </div>}
    {queued && <div className="composer-queued" aria-live="polite">
      <span><b>Queued</b> · goes out when the AI finishes</span>
      <p>{queued.text}</p>
      <button type="button" className="button subtle" onClick={() => { setText(queued.text); setQueued(null); input.current?.focus() }}>Edit</button>
      <button type="button" className="icon-button" aria-label="Remove the queued message" onClick={() => setQueued(null)}><X size={12} /></button>
    </div>}
    {(images.length > 0 || pasting || pasteError) && <div className="composer-images">
      {images.map(image => <span key={image.name} className="composer-image"><img src={image.url} alt="Pasted image" />
        <button type="button" className="icon-button" aria-label="Remove this image" onClick={() => setImages(current => current.filter(i => i !== image))}><X size={11} /></button></span>)}
      {pasting && <small className="muted">Adding image…</small>}
      {pasteError && <small className="error-text">{pasteError}</small>}
    </div>}
    <textarea ref={input} rows={1} value={text} autoCorrect="off" autoCapitalize="off" autoComplete="off" spellCheck={false}
      aria-label={mode === 'ask' ? 'Question about the project' : 'Message to the AI'}
      placeholder={busy && stop ? 'Type a follow-up to queue · Esc to stop' : hasConversation ? 'Ask what you’ve tried, or send a follow-up…' : 'Ask what you’ve tried, or describe a change…'}
      onChange={event => {
        const draft = event.target.value
        setText(draft)
        if (!draft.trim()) {
          routed.current = false
          setSuggestionsDismissed(false)
          setRelated({ text: '', items: [] })
        }
      }}
      onKeyDown={key} onPaste={paste} />
    {dragging && <div className="composer-drop" aria-hidden="true">Drop an image to attach it</div>}
    <div className="composer-foot">
      <div className="composer-mode" role="radiogroup" aria-label="What this message does">
        <button type="button" role="radio" aria-checked={mode === 'ask'} title="Answer from the project's saved history, on this Mac" onClick={() => { setPicked('ask'); input.current?.focus() }}><Search size={12} /> Ask project</button>
        <button type="button" role="radio" aria-checked={mode === 'prompt'} title="Send to the AI to work on the project" onClick={() => { setPicked('prompt'); input.current?.focus() }}>Prompt AI</button>
      </div>
      {mode === 'prompt' && <ModelMenu options={options} target={target} choose={choose} />}
      <button type="button" className="composer-send" aria-label={mode === 'ask' ? 'Ask' : 'Send'} disabled={!ready} onClick={() => void send()}><ArrowUp size={16} /></button>
    </div>
  </div>
})
