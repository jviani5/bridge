import { ArrowUp, Check, ChevronDown, History, Search, X } from 'lucide-react'
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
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
    ...(has('gemini') ? [{ key: 'gemini', label: 'Auto', agent: 'gemini' }] : []),
    ...(has('cursor') ? [{ key: 'cursor', label: 'Cursor', agent: 'cursor' }] : []),
    ...(has('copilot') ? [{ key: 'copilot', label: 'Auto', agent: 'copilot' }] : []),
  ]
}
const short = (label: string) => label.replace(/^(?:Claude |GPT-)/, '')
const families: Record<string, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini', copilot: 'Copilot' }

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
  submit: (idea: string, target: Target, related: Related[]) => Promise<boolean>
  /** Earlier work that looks like what's being typed. */
  findRelated?: (text: string) => Promise<Related[]>
  openRelated?: (ref: string) => void
  /** Text to put in the box as a prompt, such as an open question from the overview. */
  prefill?: { text: string; n: number }
  /** Answers a question from the project's saved history instead of sending it to an AI. */
  ask: (question: string) => void
  matchComponent?: (text: string, related: Related[]) => Promise<string | undefined>
  routeComponent?: (component: string) => void
}

/**
 * The one box at the bottom: ask the project's saved history a question, or prompt an AI to work on it.
 * Questions switch it to Ask as you type; the switch can be flipped by hand for the message being written.
 */
export const Composer = forwardRef<HTMLTextAreaElement, Props>(function Composer({ options, target, choose, hasConversation, busy, submit, ask, findRelated, openRelated, prefill, matchComponent, routeComponent }, ref) {
  const [text, setText] = useState('')
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false)
  const routed = useRef(false)
  const [picked, setPicked] = useState<'ask' | 'prompt' | null>(null)
  useEffect(() => {
    if (!prefill) return
    routed.current = false
    setText(prefill.text); setPicked('prompt'); setSuggestionsDismissed(false)
    requestAnimationFrame(() => { const field = input.current; if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length) } })
  }, [prefill?.n])
  const mode = picked ?? (looksLikeQuestion(text) ? 'ask' : 'prompt')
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
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    const resize = () => {
      field.style.height = '30px'
      field.style.height = `${Math.min(180, Math.max(30, field.scrollHeight))}px`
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

  const ready = Boolean(text.trim()) && (mode === 'ask' || (Boolean(target) && !busy && !sending))
  async function send() {
    if (!ready) return
    if (mode === 'ask') { routed.current = false; ask(text.trim()); setText(''); setPicked(null); setRelated({ text: '', items: [] }); setSuggestionsDismissed(false); return }
    if (!target) return
    setSending(true)
    try { if (await submit(text.trim(), target, mode === 'prompt' ? shown : [])) { routed.current = false; setText(''); setPicked(null); setRelated({ text: '', items: [] }); setSuggestionsDismissed(false) } } finally { setSending(false) }
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
    else if (event.key === 'Escape') event.currentTarget.blur()
  }
  const top = mode === 'prompt' ? shown[0] : undefined
  return <div className={`composer mode-${mode}`}>
    {top && <aside className="tried-before" aria-live="polite">
      <header><History size={13} aria-hidden="true" /><span>Tried before · {searchWhen(top.at)}{top.status ? ` · ${searchStatusWords[top.status] ?? top.status}` : ''}</span>
        <button type="button" className="icon-button" aria-label="Dismiss suggestions for this message" title="Dismiss suggestions for this message" onClick={() => { setSuggestionsDismissed(true); setRelated({ text: '', items: [] }) }}><X size={12} /></button></header>
      <button type="button" className="tried-title" onClick={() => openRelated?.(top.ref)}>{top.title}</button>
      {(() => { const line = plain(top.text.split('\n').find(l => plain(l)) ?? ''); return <p>{line.slice(0, 170)}{line.length > 170 ? '…' : ''}</p> })()}
      <small>{shown.length > 1 ? `This and ${shown.length - 1} more like it are` : 'This is'} attached to your prompt, so the AI starts from it.</small>
    </aside>}
    <textarea ref={input} rows={1} value={text} autoCorrect="off" autoCapitalize="off" autoComplete="off" spellCheck={false}
      aria-label={mode === 'ask' ? 'Question about the project' : 'Message to the AI'}
      placeholder={hasConversation ? 'Ask what you’ve tried, or send a follow-up…' : 'Ask what you’ve tried, or describe a change…'}
      onChange={event => {
        const draft = event.target.value
        setText(draft)
        if (!draft.trim()) {
          routed.current = false
          setSuggestionsDismissed(false)
          setRelated({ text: '', items: [] })
        }
      }}
      onKeyDown={key} />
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
