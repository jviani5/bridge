import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { embedNow, similarity } from './localModel'

/**
 * A big project's long-term history, from docs/history/timeline.json in its repository: eras with dates,
 * a status, what each found, and what it carried forward. The repository is the source of truth, so the
 * same history is there for Claude Code and Codex sessions outside Bridge.
 */
export type EraStatus = 'current' | 'kept' | 'superseded' | 'rejected' | 'archived' | 'info'
export interface Era {
  id: string
  name: string
  start: string
  end?: string
  status: EraStatus | string
  summary?: string
  carried_forward?: string
  result?: Record<string, unknown> | null
}
export interface HistoryDoc {
  updated?: string
  units?: string
  hypothesis?: string
  timeline: Era[]
  current_strategy?: { name?: string; rules?: { id: string; text: string }[]; not_used?: string[] }
  status_values?: Record<string, string>
}

const statusWords: Record<string, string> = { current: 'Current', kept: 'Kept', superseded: 'Replaced', rejected: 'Rejected', archived: 'Archived', info: 'Finding' }

/** An era's first and last day. "2026-11" covers the whole month; no end means it's still going. */
export function eraRange(era: Era): [string, string] {
  const first = (d: string) => /^\d{4}-\d{2}$/.test(d) ? `${d}-01` : d.slice(0, 10)
  const last = (d: string) => {
    if (!/^\d{4}-\d{2}$/.test(d)) return d.slice(0, 10)
    const [y, m] = d.split('-').map(Number)
    return `${d}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
  }
  return [first(era.start), era.end ? last(era.end) : '9999-12-31']
}
const localDay = (at?: string) => {
  if (!at) return ''
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? at.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function eraDates(era: Era) {
  const month = (d: string) => new Date(`${d}-01T12:00:00`).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
  const day = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  const show = (d: string) => /^\d{4}-\d{2}$/.test(d) ? month(d) : day(d)
  if (!era.end || era.end === era.start) return show(era.start)
  return `${show(era.start)} – ${show(era.end)}`
}

/** An era's result as short chips: "53 trades", "$0.37/trade", "halves $0.49 · $0.13". */
export function resultChips(result?: Record<string, unknown> | null) {
  if (!result) return []
  const money = (v: unknown) => typeof v === 'number' ? `${v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}` : String(v)
  const pct = (v: unknown) => typeof v === 'number' ? `${Math.round(v * 100)}%` : String(v)
  const chips: string[] = []
  for (const [key, value] of Object.entries(result)) {
    if (value === null || value === undefined || key === 'note') continue
    if (key === 'per_trade') chips.push(`${money(value)}/trade`)
    else if (key === 'trades' || key === 'setups' || key === 'days') chips.push(`${value} ${key}`)
    else if (key === 'setups_per_day') chips.push(`${value} setups/day`)
    else if (key === 'win_rate') chips.push(`${pct(value)} win`)
    else if (key === 'months_up') chips.push(`${value} months up`)
    else if (key === 'halves' && Array.isArray(value)) chips.push(`halves ${value.map(money).join(' · ')}`)
    else if (/^reach/.test(key) && typeof value === 'number') chips.push(`${pct(value)} ${key.replace(/_/g, ' ').replace('reach ', 'reach ').replace(/ in (\d+)m$/, ' in $1 min')}`)
    else if (key === 'neither_bucket' && typeof value === 'object') continue
    else chips.push(`${key.replace(/_/g, ' ')} ${typeof value === 'number' ? value : JSON.stringify(value)}`)
  }
  if (typeof result.note === 'string') chips.push(result.note)
  return chips
}

/** Where each version and chat group belongs: the era whose dates contain it, the closest in meaning when several do. */
export async function placeInEras(eras: Era[], items: { id: string; at?: string; text: string }[]): Promise<Record<string, string>> {
  const ranges = eras.map(eraRange)
  const placed: Record<string, string> = {}
  const ambiguous: { id: string; text: string; candidates: number[] }[] = []
  for (const item of items) {
    const day = localDay(item.at)
    let candidates = eras.map((_, i) => i).filter(i => day && ranges[i][0] <= day && day <= ranges[i][1])
    if (!candidates.length) {
      // Outside every era: the latest era that started before it, else the first.
      const before = eras.map((_, i) => i).filter(i => ranges[i][0] <= day)
      candidates = [before.length ? before.reduce((a, b) => ranges[a][0] >= ranges[b][0] ? a : b) : 0]
    }
    if (candidates.length === 1) placed[item.id] = eras[candidates[0]].id
    else ambiguous.push({ id: item.id, text: item.text, candidates })
  }
  if (!ambiguous.length) return placed
  const eraTexts = eras.map(e => `${e.name}. ${e.summary ?? ''} ${e.carried_forward ?? ''}`)
  const vectors = await embedNow([...eraTexts, ...ambiguous.map(a => a.text)], 60000)
  ambiguous.forEach((item, n) => {
    const width = (i: number) => Date.parse(ranges[i][1] === '9999-12-31' ? '2100-01-01' : ranges[i][1]) - Date.parse(ranges[i][0])
    const pick = vectors
      ? item.candidates.reduce((a, b) => similarity(vectors[eras.length + n], vectors[b]) > similarity(vectors[eras.length + n], vectors[a]) ? b : a)
      : item.candidates.reduce((a, b) => width(b) < width(a) ? b : a)
    placed[item.id] = eras[pick].id
  })
  return placed
}

/** One era: its status, dates, result and what it carried forward; open, its versions and chat groups. */
export function EraSection({ era, open, toggle, rules, children }: {
  era: Era; open: boolean; toggle: () => void; rules?: { id: string; text: string }[]; children?: ReactNode
}) {
  const chips = resultChips(era.result)
  return <section className={`era status-${era.status}${open ? ' open' : ''}`} id={`era-${era.id}`}>
    <button type="button" className="era-head" aria-expanded={open} onClick={toggle}>
      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      <span className="era-status">{statusWords[era.status] ?? era.status}</span>
      <b>{era.name}</b>
      <small>{eraDates(era)}</small>
    </button>
    <div className="era-gist" onClick={open ? undefined : toggle}>
      {era.summary && <p>{era.summary}</p>}
      {open && (chips.length > 0 || era.carried_forward) && <div className="chips">
        {chips.map(c => <span key={c} className="chip">{c}</span>)}
        {era.carried_forward && <span className="chip carried" title="What this era carried forward">→ {era.carried_forward}</span>}
      </div>}
    </div>
    {open && (rules?.length || children) ? <div className="era-body">
      {rules && rules.length > 0 && <ol className="era-rules">{rules.map(r => <li key={r.id}>{r.text}</li>)}</ol>}
      {children}
    </div> : null}
  </section>
}

/** The eras as a list for the rail, newest first: status dot, name, dates. */
export function EraRail({ eras, current, go }: { eras: Era[]; current?: string; go: (era: Era) => void }) {
  const [query, setQuery] = useState('')
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matches = [...eras].reverse().filter(era => {
    const text = [era.name, eraDates(era), era.start, era.end, era.summary, statusWords[era.status]].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
  return <>
    <input type="search" className="era-search" aria-label="Find an era" placeholder="Find an era…" value={query} onChange={event => setQuery(event.target.value)} />
    {matches.length === 0 && <p className="era-search-empty">No matching eras</p>}
    <ol className="era-rail">{matches.map(era => <li key={era.id}>
      <button type="button" className={`rail-era status-${era.status}${current === era.id ? ' here' : ''}`} onClick={() => go(era)} aria-current={current === era.id ? 'location' : undefined}>
        <span>{era.name}</span><small>{eraDates(era)} · {statusWords[era.status] ?? era.status}</small>
      </button>
    </li>)}</ol>
  </>
}
