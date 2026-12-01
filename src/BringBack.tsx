import { RotateCcw } from 'lucide-react'
import { dayLabel } from './Chat'

/**
 * "Bring back what we tried about the light-day cap", "go back to the 2-hour cap", "revert to planner v3": a message
 * asking for earlier work back. Returns what it's about, or undefined for an ordinary message.
 */
export function bringBackQuery(text: string): string | undefined {
  const t = text.trim()
  const match = /^(?:(?:can you|could you|please|let'?s|lets)\s+)*(?:bring back|go back to|revert(?: back)? to|roll ?back to|restore|return to|switch back to|undo (?:back )?to|use (?:the )?(?:old|earlier|previous))\b\s*(.*)$/i.exec(t)
  if (!match) return undefined
  const about = match[1]
    .replace(/^(?:what|the (?:version|code|one|thing|change)s?)\s+(?:we|i)\s+(?:tried|had|did|made|built|used)\s*/i, '')
    .replace(/^(?:the\s+)?(?:version|code|one|thing|change)\s+(?:with|where|that had|about|for)\s+/i, '')
    .replace(/^(?:about|with|for|on|of|the)\s+/i, '')
    .replace(/^(?:the)\s+/i, '')
    .replace(/[.?!]+$/, '').trim()
  return about.length >= 2 ? about : undefined
}

type Option = { title: string; at?: string; about: string; files?: string[] }
const outcome = (text: string) => {
  const clean = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/^METRIC .*$/gm, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim()
  return clean.length > 220 ? `${clean.slice(0, 217).trimEnd()}…` : clean
}

/** In the chat: the best match for "bring back …", the other close ones, and one click to restore it. */
export function BringBackCard({ state, choose, confirm, cancel }: {
  state: { query: string; options: Option[]; pick: number; searching: boolean }
  choose: (index: number) => void; confirm: (wholeProject: boolean) => void; cancel: () => void
}) {
  const picked = state.options[state.pick]
  return <section className="bring-back" aria-label="Bring back earlier work">
    <header><RotateCcw size={14} aria-hidden="true" /><span>Bring back “{state.query}”</span></header>
    {state.searching ? <p className="muted">Looking through what you tried…</p>
      : !picked ? <><p className="muted">Nothing with saved code matches that. Try other words, or describe what it did.</p>
        <div className="bring-back-actions"><button type="button" className="button subtle" onClick={cancel}>Close</button></div></>
      : <>
        <div className="bring-back-pick">
          <strong>{picked.title}</strong>
          <small>{dayLabel(picked.at)}</small>
          {picked.about && <p>{outcome(picked.about)}</p>}
        </div>
        {state.options.length > 1 && <div className="bring-back-others"><span>Or:</span>
          {state.options.map((option, i) => i === state.pick ? null :
            <button key={i} type="button" onClick={() => choose(i)}>{option.title}<small> · {dayLabel(option.at)}</small></button>)}
        </div>}
        {picked.files?.length
          ? <p className="bring-back-note">Brings back {picked.files.map(f => <code key={f}>{f}</code>)} as {picked.files.length === 1 ? 'it was' : 'they were'} then. Everything else stays as it is now, and this is a new step, so you can come back.</p>
          : <p className="bring-back-note">The whole project goes back to how it was then, as a new step. Everything since stays in the chat, so you can come back.</p>}
        <div className="bring-back-actions">
          <button type="button" className="button primary" onClick={() => confirm(!picked.files?.length)}><RotateCcw size={14} /> {picked.files?.length ? `Bring back ${picked.files.length === 1 ? picked.files[0] : `${picked.files.length} files`}` : 'Bring it back'}</button>
          {Boolean(picked.files?.length) && <button type="button" className="button subtle" onClick={() => confirm(true)}>Whole project as it was</button>}
          <button type="button" className="button subtle" onClick={cancel}>Cancel</button>
        </div>
      </>}
  </section>
}
