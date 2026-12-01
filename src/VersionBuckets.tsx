import { invoke } from '@tauri-apps/api/core'
import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ProgressRecord } from './Progress'
import { aiVersionName, useLocalModel } from './localModel'
import { visualDragType, visualMime, type VisualSource } from './ChatReply'

/**
 * The project's versions, each holding its evidence: charts, findings and kept chat groups.
 */
export type HistoryVersion = {
  id: string; title: string; at: string; summary: string; checkpoint?: string; source: string
  metrics: { name: string; value: number; unit: string }[]
  /** For eras: current, kept, superseded, rejected, archived. */
  status?: string
  /** What the version is, for naming it: its summary and what it carried forward. */
  about?: string
}

const when = (at: string) => {
  const d = new Date(/^\d{4}-\d{2}$/.test(at) ? `${at}-15T12:00:00` : /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T12:00:00` : at)
  if (Number.isNaN(d.getTime())) return ''
  return /^\d{4}-\d{2}$/.test(at) ? d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
/** A metric's name as a label after its value: "per trade", "study hours". */
const metricLabel = (name: string) => name.replace(/_/g, ' ').toLowerCase()

export function recommendVersion(versions: HistoryVersion[], text: string, checkpoint?: string, era?: string) {
  const query = text.toLowerCase()
  const named = versions.filter(version => version.title.length >= 4 && query.includes(version.title.toLowerCase()))
    .sort((a, b) => b.title.length - a.title.length)
  if (named.length && (named.length === 1 || named[0].title.length > named[1].title.length && named[0].title.toLowerCase().includes(named[1].title.toLowerCase()))) return named[0].id
  return versions.find(version => checkpoint && version.checkpoint && (
    checkpoint.startsWith(version.checkpoint) || version.checkpoint.startsWith(checkpoint)
  ))?.id ?? (era && versions.some(version => version.id === `era:${era}`) ? `era:${era}` : '')
}

/** Where a piece of evidence is filed: where you put it, else nowhere yet. */
export function evidenceVersion(entry: ProgressRecord, versions: HistoryVersion[]) {
  return entry.version !== undefined && versions.some(item => item.id === entry.version) ? entry.version : ''
}
/** Where it probably belongs, for the suggestion in Unfiled. */
export function suggestFor(entry: ProgressRecord, versions: HistoryVersion[]) {
  if (entry.suggested && versions.some(v => v.id === entry.suggested)) return entry.suggested
  return recommendVersion(versions, [entry.title, entry.change, entry.baseline].filter(Boolean).join(' '), entry.visual?.checkpoint, entry.visual?.era)
}

const showMetric = (value: number, unit: string) => unit === '$/trade' || unit === '$'
  ? `${value < 0 ? '−' : ''}$${Math.abs(value).toFixed(2)}` : `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ''}`
/** The number that says most about a version: dollars per trade if there is one, else its first metric. */
const headline = (version: HistoryVersion) => version.metrics.find(m => /per trade|\$\/trade/i.test(`${m.name} ${m.unit}`)) ?? version.metrics.find(m => !/days|trades|setups/i.test(m.name)) ?? version.metrics[0]

/** A saved chart as a small thumbnail. */
function Thumb({ workspace, record, open }: { workspace: string; record: ProgressRecord; open: () => void }) {
  const [url, setUrl] = useState('')
  const visual = record.visual
  useEffect(() => {
    if (!visual || visual.html) return
    let objectUrl = ''
    let live = true
    void invoke<ArrayBuffer>('open_visual_evidence', { workspace, id: visual.id, html: false }).then(bytes => {
      if (!live) return
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: visualMime(visual.name) }))
      setUrl(objectUrl)
    }).catch(() => undefined)
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [workspace, visual?.id])
  return <button type="button" className="rail-thumb" title={record.title} onClick={open}>{url ? <img src={url} alt="" /> : <span>{visual?.html ? 'HTML' : ''}</span>}</button>
}

/** The project's main number across versions, oldest to newest, as a small line. */
function Trend({ points, label }: { points: { value: number; unit: string; name: string }[]; label: string }) {
  if (points.length < 2) return null
  const values = points.map(p => p.value)
  const min = Math.min(...values), max = Math.max(...values), span = max - min || 1
  const x = (i: number) => 4 + i * (192 / (points.length - 1))
  const y = (v: number) => 40 - ((v - min) / span) * 32
  const last = points.at(-1)!
  return <figure className="rail-trend" aria-label={`${label} across versions: ${points.map(p => showMetric(p.value, p.unit)).join(', ')}`}>
    <svg viewBox="0 0 200 46" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(' ')} />
      <circle cx={x(points.length - 1)} cy={y(last.value)} r="3" />
    </svg>
    <figcaption>{label} across versions · now {showMetric(last.value, last.unit)}</figcaption>
  </figure>
}

/**
 * The versions rail, simple at first: the main number's trend, the version in use now, the versions kept along
 * the way as one line each, and everything tried and replaced folded away. Click any line for its details.
 * Evidence files itself into the version it most likely belongs to; charts from the chat can still be dropped on a version.
 */
export function VersionBuckets({ workspace, project, versions, records, move, open, fileVisual, selected }: {
  workspace: string; project: string; versions: HistoryVersion[]; records: ProgressRecord[]
  move: (id: string, version: string) => void; open: (source: string) => void
  /** A chart dragged from the chat onto a version. */
  fileVisual: (file: VisualSource & { alt?: string }, version: string) => void
  selected?: string
}) {
  useLocalModel()
  const [expanded, setExpanded] = useState<string>()
  const [compare, setCompare] = useState<string>()
  const [showTried, setShowTried] = useState(false)
  const [over, setOver] = useState<string>()
  /** What the version does, from the local model; its own label until that arrives. */
  const nameOf = (version: HistoryVersion) => aiVersionName(project, version.title, version.about ?? version.summary) ?? version.title
  const filed = (id: string) => records.filter(record => evidenceVersion(record, versions) === id)
  const openRecord = (record: ProgressRecord) => open(record.visual ? `visual:${record.id}` : record.source ?? `replay:${record.id}`)

  // New evidence files itself where it most likely belongs; only what has no likely home stays unfiled.
  useEffect(() => {
    for (const record of records) {
      if (record.version !== undefined) continue
      const to = suggestFor(record, versions)
      if (to) move(record.id, to)
    }
  }, [records.map(r => `${r.id}:${r.version ?? '-'}`).join(), versions.map(v => v.id).join()])
  const unfiled = records.filter(record => !evidenceVersion(record, versions))

  const drop = (id: string) => ({
    onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes(visualDragType)) { event.preventDefault(); setOver(id) } },
    onDragLeave: (event: React.DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(undefined) },
    onDrop: (event: React.DragEvent) => {
      event.preventDefault(); setOver(undefined)
      const visual = event.dataTransfer.getData(visualDragType)
      if (visual) try { fileVisual(JSON.parse(visual), id) } catch { /* not a chart */ }
    },
  })

  const now = versions.find(v => v.status === 'current') ?? versions[0]
  const tried = versions.filter(v => v !== now && ['superseded', 'rejected', 'archived'].includes(v.status ?? ''))
  const kept = versions.filter(v => v !== now && !tried.includes(v))
  // The trend follows the number "now" is measured by, through every version that has it.
  const main = now && headline(now)
  const trend = main ? [...versions].reverse().flatMap(v => v.metrics.filter(m => m.name === main.name).slice(0, 1)) : []
  const nowIndex = now ? versions.indexOf(now) : -1
  const before = main ? versions.slice(nowIndex + 1).find(v => v.metrics.some(m => m.name === main.name)) : undefined
  const beforeValue = before?.metrics.find(m => m.name === main?.name)

  const details = (version: HistoryVersion) => {
    const items = filed(version.id)
    const charts = items.filter(item => item.visual && !item.visual.html)
    const against = compare === version.id && now && now !== version ? now : undefined
    const shared = against ? version.metrics.flatMap(m => { const o = against.metrics.find(x => x.name.toLowerCase() === m.name.toLowerCase()); return o ? [{ name: m.name, a: m, b: o }] : [] }) : []
    return <div className="rail-detail">
      {version.summary && <p>{version.summary}</p>}
      {version.metrics.length > 0 && <div className="chips">{version.metrics.slice(0, 6).map(m => <span key={m.name} className="chip">{showMetric(m.value, m.unit)} {metricLabel(m.name)}</span>)}</div>}
      {against && <div className="rail-compare">
        <small>This vs now ({nameOf(against)})</small>
        {shared.length ? shared.map(({ name, a, b }) => <div key={name}><span>{metricLabel(name)}</span><b>{showMetric(a.value, a.unit)}</b><i>→</i><b>{showMetric(b.value, b.unit)}</b></div>)
          : <p className="muted">No numbers in common yet.</p>}
      </div>}
      {charts.length > 0 && <div className="rail-thumbs">{charts.map(record => <Thumb key={record.id} workspace={workspace} record={record} open={() => openRecord(record)} />)}</div>}
      {items.filter(item => !charts.includes(item)).map(record => <div key={record.id} className={`rail-evidence${selected === record.id ? ' selected' : ''}`}>
        <button type="button" onClick={() => openRecord(record)}>{record.title}</button>
        <select aria-label={`Version for ${record.title}`} value={version.id} onChange={event => move(record.id, event.target.value)}>
          <option value="">Not filed</option>
          {versions.map(v => <option key={v.id} value={v.id}>{nameOf(v)}</option>)}
        </select>
      </div>)}
      <div className="rail-actions">
        {now && now !== version && <button type="button" className="text-link" onClick={() => setCompare(compare === version.id ? undefined : version.id)}>{compare === version.id ? 'Hide comparison' : 'Compare with now'}</button>}
        <button type="button" className="text-link" onClick={() => open(version.source)}>Show in the timeline</button>
      </div>
    </div>
  }

  const line = (version: HistoryVersion) => {
    const number = headline(version)
    const isOpen = expanded === version.id || filed(version.id).some(item => item.id === selected)
    return <section key={version.id} className={`rail-line status-${version.status ?? 'version'}${isOpen ? ' open' : ''}${over === version.id ? ' over' : ''}`} {...drop(version.id)}>
      <button type="button" className="rail-line-main" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? undefined : version.id)}>
        <i aria-hidden="true" /><span className="rail-name">{nameOf(version)}</span>
        {number ? <span className="rail-value">{showMetric(number.value, number.unit)}</span> : <span className="rail-date">{when(version.at)}</span>}
      </button>
      {isOpen && details(version)}
    </section>
  }

  return <div className="rail">
    {main && <Trend points={trend} label={metricLabel(main.name)} />}
    {now && <section className={`rail-now${over === now.id ? ' over' : ''}`} {...drop(now.id)}>
      <button type="button" className="rail-now-main" aria-expanded={expanded === now.id} onClick={() => setExpanded(expanded === now.id ? undefined : now.id)}>
        <span className="rail-now-top"><small>Now</small>{main && <b>{showMetric(main.value, main.unit)} <small>{metricLabel(main.name)}</small></b>}</span>
        <strong>{nameOf(now)}</strong>
        <span className="rail-now-sub">{[beforeValue && main && `${main.value >= beforeValue.value ? 'Up' : 'Down'} from ${showMetric(beforeValue.value, beforeValue.unit)}`, when(now.at)].filter(Boolean).join(' · ')}</span>
      </button>
      {expanded === now.id && details(now)}
    </section>}
    {kept.length > 0 && <div className="rail-group"><h4>Kept along the way</h4>{kept.map(line)}</div>}
    {tried.length > 0 && <div className="rail-group">
      <button type="button" className="rail-fold" aria-expanded={showTried} onClick={() => setShowTried(v => !v)}><ChevronRight size={13} /> Tried and replaced · {tried.length}</button>
      {showTried && tried.map(line)}
    </div>}
    {unfiled.length > 0 && <details className="rail-unfiled"><summary>Not filed · {unfiled.length}</summary>
      {unfiled.map(record => <div key={record.id} className="rail-evidence">
        <button type="button" onClick={() => openRecord(record)}>{record.title}</button>
        <select aria-label={`Version for ${record.title}`} value="" onChange={event => move(record.id, event.target.value)}>
          <option value="">File in…</option>
          {versions.map(v => <option key={v.id} value={v.id}>{nameOf(v)}</option>)}
        </select>
      </div>)}
    </details>}
  </div>
}
