import { useEffect, useState } from 'react'
import { VersionBuckets, type HistoryVersion } from './VersionBuckets'
import type { VisualSource } from './ChatReply'
import type { ReplaySpec } from './BotReplay'
import { BookPlus } from 'lucide-react'
import { embedNow, localModelReady, similarity, useLocalModel } from './localModel'

export interface ProgressRecord {
  id: string
  title: string
  status: string
  at: string
  change: string
  baseline?: string
  outcome?: string
  decision?: string
  source?: string
  version?: string
  visual?: { id: string; name: string; html: boolean; era?: string; eraName?: string; checkpoint?: string }
  replay?: ReplaySpec & { fingerprint: string }
  /** The version it most likely belongs to, shown in Unfiled until it's filed. */
  suggested?: string
}

const searchText = (entry: ProgressRecord) =>
  [entry.title, entry.status, entry.at, entry.change, entry.baseline, entry.outcome, entry.decision].filter(Boolean).join(' ')

export function rankedHistory(query: string, records: ProgressRecord[], vectors: number[][]) {
  const [question, ...entries] = vectors
  if (!question || entries.length !== records.length) return []
  const terms = query.toLowerCase().split(/\s+/).filter(word => word.length > 3)
  return records.map((record, index) => {
    const text = searchText(record).toLowerCase()
    const keyword = terms.filter(term => text.includes(term)).length / Math.max(1, terms.length)
    return { record, semantic: similarity(question, entries[index]), keyword }
  }).filter(match => match.semantic >= 0.4 || match.keyword >= 0.75)
    .sort((a, b) => (b.semantic + b.keyword * 0.2) - (a.semantic + a.keyword * 0.2))
    .slice(0, 12).map(match => match.record)
}

const statusLabel: Record<string, string> = { current: 'Active', kept: 'Kept', rejected: 'Ruled out', superseded: 'Replaced', archived: 'Archived', info: 'Finding' }

function statusTone(status: string) {
  switch (status.toLowerCase()) {
    case 'current': case 'kept': case 'adopted': return 'kept'
    case 'rejected': case 'ruled out': return 'ruled-out'
    case 'archived': case 'superseded': return 'inactive'
    default: return 'neutral'
  }
}

function dateLabel(value: string, monthOnly = false) {
  if (!/^\d{4}-\d{2}(?:-\d{2})?/.test(value)) return value || 'Undated'
  const date = new Date(`${value.slice(0, monthOnly ? 7 : 10)}${monthOnly || value.length === 7 ? '-01' : ''}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(undefined, monthOnly || value.length === 7
    ? { month: 'long', year: 'numeric', timeZone: 'UTC' }
    : { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date)
}

export function Progress({ workspace, project = '', records, selected, open, record, useInChat, heading = 'Versions', versions = [], move, fileVisual, loading = false }:  {
  workspace: string; project?: string; records: ProgressRecord[]; selected?: string; versions?: HistoryVersion[]; move?: (id: string, version: string) => void
  fileVisual?: (file: VisualSource & { alt?: string }, version: string) => void
  open: (id: string) => void; record?: () => void; heading?: string; useInChat: (entry: ProgressRecord) => void
  /** The repository's versions are still being read; show nothing else meanwhile. */
  loading?: boolean
}) {
  // Search moved to the middle of the project (Search.tsx); the rail shows versions.
  const query = ''
  const [answer, setAnswer] = useState<{ key: string; matches: ProgressRecord[] | null }>()
  useLocalModel()
  const ready = localModelReady()
  const question = query.trim()
  // Compare the saved content, not the array identity, because the chat also updates during a run.
  const collection = JSON.stringify(records)
  const key = `${question}|${collection}`
  useEffect(() => {
    if (!question || !ready) return
    let canceled = false
    const timer = window.setTimeout(async () => {
      const current = JSON.parse(collection) as ProgressRecord[]
      const texts = current.map(searchText)
      const batches: number[][] = []
      const [embedding] = await embedNow([`search_query: ${question}`]) ?? []
      if (canceled) return
      if (embedding) for (let i = 0; i < texts.length; i += 24) {
        const batch = await embedNow(texts.slice(i, i + 24))
        if (canceled) return
        if (!batch) break
        batches.push(...batch)
      }
      setAnswer({ key, matches: embedding && batches.length === texts.length ? rankedHistory(question, current, [embedding, ...batches]) : null })
    }, 250)
    return () => { canceled = true; window.clearTimeout(timer) }
  }, [key, question, collection, ready])
  const terms = question.toLowerCase().split(/\s+/).filter(Boolean)
  const keywords = records.filter(entry => terms.every(term => searchText(entry).toLowerCase().includes(term)))
  const result = answer?.key === key ? answer : undefined
  let matches = result?.matches ?? keywords
  const selectedRecord = records.find(entry => entry.id === selected)
  if (selectedRecord && !matches.some(match => match.id === selected)) matches = [selectedRecord, ...matches]
  const groups = new Map<string, ProgressRecord[]>()
  for (const entry of matches) {
    const label = question ? '' : dateLabel(entry.at, true)
    const group = groups.get(label)
    if (group) group.push(entry)
    else groups.set(label, [entry])
  }
  const renderEntry = (entry: ProgressRecord) => <details key={entry.id} id={`progress-${entry.id}`} open={selected === entry.id || undefined}>
        <summary><strong>{entry.title}</strong><small className="progress-status" data-tone={statusTone(entry.status)}>{statusLabel[entry.status] ?? entry.status}{entry.at && ` · ${dateLabel(entry.at)}`}</small></summary>
        <p>{entry.change}</p>
        {entry.visual?.eraName && <p>Era · {entry.visual.eraName}</p>}
        {entry.visual?.checkpoint && <p>Checkpoint · <code>{entry.visual.checkpoint.slice(0, 12)}</code></p>}
        {entry.baseline && <p><b>Compared with</b> · {entry.baseline}</p>}
        {entry.outcome && <p><b>Result</b> · {entry.outcome}</p>}
        {entry.decision && <p><b>Decision</b> · {entry.decision}</p>}
        <div className="progress-evidence-actions">
          {(entry.source || entry.replay || entry.visual) && <button className="button subtle" onClick={() => open(entry.visual ? `visual:${entry.id}` : entry.source ?? `replay:${entry.id}`)}>Open evidence</button>}
          <button className="button subtle" onClick={() => useInChat(entry)}>Use in chat</button>
        </div>
      </details>
  return <section className="project-progress" aria-label="Project progression">
    <header><h2>{heading}</h2>
      {record && <button type="button" className="icon-button" aria-label="Record a decision" title="Record a decision" onClick={record}><BookPlus size={15} /></button>}
    </header>
    {question && <small className="progress-search-mode" role="status">{result?.matches ? 'AI-ranked matches' : ready && !result ? 'Searching with local AI…' : 'Keyword matches · local AI unavailable'}</small>}
    {matches.length === 0 && (question || !versions.length) && (!question || !ready || result) && <p className="muted">No matching entries.</p>}
    <div className="progress-results">{loading ? <p className="muted small">Loading versions…</p> : !question && versions.length > 0 && move
      ? <VersionBuckets workspace={workspace} project={project} versions={versions} records={matches.filter(entry => !entry.id.startsWith('era-'))}
          move={move} open={open} selected={selected} fileVisual={fileVisual ?? (() => undefined)} />
      : [...groups].map(([label, entries]) => <section className="progress-period" key={label}>
      {label && <h3>{label}</h3>}
      {entries.map(entry => renderEntry(entry))}
    </section>)}</div>
  </section>
}
