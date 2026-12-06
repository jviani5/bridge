import { invoke } from '@tauri-apps/api/core'
import { ChevronRight, RefreshCw, Search, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { embedNow, similarity } from './localModel'
import { plain, unquoted, type SearchItem } from './Search'

/**
 * A project's map, made by the local AI from everything the project remembers and saved as text in
 * memory/project.json (and project.md to read): a paragraph on what the project is, with links, and the
 * components it breaks into, each with the eras, chats, versions, notes and evidence that shaped it.
 * Nothing here is specific to one project; moving an item by hand is kept across refreshes.
 */
export type ProjectComponent = { id: string; name: string; summary: string; items: string[] }
export type ProjectMap = {
  at: string
  /** The item ids the map was made from, in order; [n] in the overview is sources[n - 1]. */
  sources: string[]
  overview: string
  components: ProjectComponent[]
  /** Items moved by hand: item id → component id, or '' for none. */
  moves: Record<string, string>
  /** Records filed by meaning since the last full rewrite; the overview is rewritten after enough of them. */
  filedSinceRewrite?: number
  /** Code changed since the overview was written; it's rewritten the next time it's opened. */
  staleCode?: boolean
  /** What's still open, and what was answered (by a record the local AI found, or ticked off by you). */
  questions?: OpenQuestion[]
  /** "Try asking" questions about work already done, each answerable from the project's memory. */
  asks?: string[]
}
export type OpenQuestion = { id: string; text: string; component?: string; status: 'open' | 'answered'; answer?: string; ref?: string; by?: 'ai' | 'you' | 'run'; at: string }

/** Whether two component names mean the same part: "Exam data" and "Exams Data", "Study hours" and "Study hours calculator". */
export function sameComponent(a: string, b: string) {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1).map(w => w.replace(/(?:ies)$/, 'y').replace(/(?<=[a-z]{3})s$/, '')))
  const x = words(a), y = words(b)
  if (!x.size || !y.size) return false
  const shared = [...x].filter(w => y.has(w)).length
  return shared / Math.min(x.size, y.size) >= 0.99 || shared / new Set([...x, ...y]).size >= 0.5
}
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'part'
const dateOf = (at: string) => { const t = new Date(/^\d{4}-\d{2}$/.test(at) ? `${at}-01T12:00:00` : at).getTime(); return Number.isNaN(t) ? 0 : t }
const day = (at: string) => { const t = dateOf(at); return t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '' }
const newestFirst = (a: SearchItem, b: SearchItem) => dateOf(b.at) - dateOf(a.at)
const kindWords: Record<SearchItem['kind'], string> = { era: 'Era', chat: 'Chat', version: 'Version', note: 'Note', evidence: 'Evidence', file: 'File' }
const statusWords: Record<string, string> = { current: 'Current', kept: 'Kept', superseded: 'Replaced', rejected: 'Ruled out', archived: 'Archived', info: 'Finding' }

/** Asks the local AI to map the project. Earlier hand moves carry over. */
export async function makeProjectMap(project: string, items: SearchItem[], previous?: ProjectMap, step: (label: string) => void = () => undefined, workspace?: string): Promise<ProjectMap> {
  step(`Step 1 of 3: writing the ${project} overview and components`)
  const sources = [...items].sort(newestFirst).slice(0, 60)
  const reply = await invoke<{ overview: string; components: { name: string; summary: string; records: number[] }[] }>('local_project_map', {
    project, workspace, existing: previous?.components.map(c => c.name) ?? [], previous: previous?.overview ?? '', sources: sources.map(item => ({ title: `${previous?.overview && !previous.sources.includes(item.id) ? 'NEW ' : ''}${kindWords[item.kind]}: ${item.title}`, date: day(item.at), text: `${item.status ? `${statusWords[item.status] ?? item.status}. ` : ''}${item.text}` })),
  })
  const seen = new Set<string>()
  const components = reply.components.flatMap(c => {
    // A part that was already there keeps its id, so its chats and hand moves stay with it after a refresh.
    const earlier = previous?.components.find(p => !seen.has(p.id) && (p.id === slug(c.name) || sameComponent(p.name, c.name)))
    const id = earlier?.id ?? slug(c.name)
    if (seen.has(id)) return []
    seen.add(id)
    return [{ id, name: c.name, summary: c.summary.trim(), items: c.records.map(n => sources[n - 1]?.id).filter((x): x is string => Boolean(x)) }]
  })
  // A component named after the project itself isn't a part of it ("Study planner" in the Study Planner): drop it,
  // and its records join the closest real component below.
  for (let i = components.length - 1; i >= 0; i--) if (sameComponent(components[i].name, project)) { seen.delete(components[i].id); components.splice(i, 1) }
  // The model files only the clearest records; the rest join the component they're closest to in meaning.
  step('Step 2 of 3: sorting records into components')
  const filed = new Set(components.flatMap(c => c.items))
  const rest = items.filter(item => !filed.has(item.id))
  const vectors = rest.length && components.length ? await embedNow([
    ...components.map(c => `search_query: ${c.name}. ${c.summary}`),
    ...rest.map(item => `search_document: ${item.title}. ${item.text.slice(0, 800)}`)], 120000) : null
  if (vectors) rest.forEach((item, i) => {
    const scores = components.map((_, c) => similarity(vectors[c], vectors[components.length + i]))
    const best = scores.indexOf(Math.max(...scores))
    if (scores[best] >= 0.6) components[best].items.push(item.id)
  })
  // A component the model left out this time stays, with what was filed in it, so a refresh never removes a part.
  // Earlier components come first, in their order; anything new goes after them.
  const known = new Set(items.map(item => item.id))
  for (const part of previous?.components ?? []) {
    if (seen.has(part.id) || sameComponent(part.name, project)) continue
    seen.add(part.id)
    components.push({ ...part, items: part.items.filter(id => known.has(id)) })
  }
  // A record keeps the component it was already in, so a refresh doesn't shuffle the counts: the model and the
  // meaning match only place records that are new or weren't filed before.
  const present = new Set(components.map(c => c.id))
  // A record listed under two components keeps both.
  const placed = new Map<string, Set<string>>()
  for (const part of previous?.components ?? []) if (present.has(part.id)) for (const id of part.items) if (known.has(id)) placed.set(id, (placed.get(id) ?? new Set()).add(part.id))
  for (const c of components) {
    c.items = [...new Set(c.items)].filter(id => placed.get(id)?.has(c.id) ?? true)
    for (const [id, homes] of placed) if (homes.has(c.id) && !c.items.includes(id)) c.items.push(id)
  }
  const order = new Map((previous?.components ?? []).map((part, i) => [part.id, i]))
  components.sort((a, b) => (order.get(a.id) ?? 1000) - (order.get(b.id) ?? 1000))
  const moves = Object.fromEntries(Object.entries(previous?.moves ?? {}).filter(([, to]) => to === '' || seen.has(to)))
  const map: ProjectMap = { at: new Date().toISOString(), sources: [...sources.map(item => item.id), ...rest.map(item => item.id)], overview: reply.overview.trim(), components, moves }
  step('Step 3 of 3: updating open questions and questions to try')
  map.questions = await checkQuestions(project, map, sources, previous?.questions ?? []).catch(() => previous?.questions ?? [])
  map.asks = await makeAsks(project, sources).catch(() => previous?.asks)
  return map
}

/** "Try asking" questions from the newest records: what was tried, why something was dropped, what changed a result. */
export async function makeAsks(project: string, sources: SearchItem[]): Promise<string[]> {
  return invoke<string[]>('local_try_asking', { project, sources: [...sources].sort(newestFirst).slice(0, 24).map(item => ({ title: `${kindWords[item.kind]}: ${item.title}`, date: day(item.at), text: `${item.status ? `${statusWords[item.status] ?? item.status}. ` : ''}${item.text}` })) })
}

/** Asks the local AI which open questions the records now answer, and what new ones they raise. */
async function checkQuestions(project: string, map: ProjectMap, sources: SearchItem[], previous: OpenQuestion[]): Promise<OpenQuestion[]> {
  const open = previous.filter(q => q.status === 'open')
  const reply = await invoke<{ question: string; component: string; status: 'open' | 'answered'; answer: string; records: number[] }[]>('local_open_questions', {
    project, overview: map.overview.replace(/\s*\[\d+\]/g, ''), components: map.components.map(c => c.name), previous: open.map(q => q.text), reviewed: previous.filter(q => q.status === 'answered').slice(-12).map(q => q.text),
    sources: sources.slice(0, 40).map(item => ({ title: `${kindWords[item.kind]}: ${item.title}`, date: day(item.at), text: `${item.status ? `${statusWords[item.status] ?? item.status}. ` : ''}${item.text}` })),
  })
  const now = new Date().toISOString()
  const normal = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const closed = new Set(previous.filter(q => q.status === 'answered').map(q => normal(q.text)))
  const byText = new Map(open.map(q => [normal(q.text), q]))
  const used = new Set(closed)
  const next: OpenQuestion[] = reply.filter(q => {
    const key = normal(q.question)
    if (!key || used.has(key)) return false
    used.add(key)
    return q.status !== 'answered' || (Boolean(q.answer?.trim()) && q.records.some(n => n >= 1 && n <= Math.min(40, sources.length)))
  }).map(q => {
    const earlier = byText.get(normal(q.question))
    const source = q.records.map(n => sources[n - 1]).find(Boolean)
    return {
      id: earlier?.id ?? crypto.randomUUID(), text: q.question, at: earlier?.at ?? now,
      component: map.components.find(c => c.name === q.component)?.id ?? earlier?.component,
      status: q.status, ...(q.status === 'answered' ? { answer: q.answer, ref: source?.ref, by: 'ai' as const } : {}),
    }
  })
  for (const question of open) {
    if (!next.some(item => item.id === question.id)) next.push(question)
  }
  // Keep reviewed questions so the generator can avoid asking them again.
  const settled = previous.filter(q => q.status === 'answered' && !next.some(n => n.id === q.id))
  const openIds = new Set(open.map(q => q.id))
  const remaining = next.filter(q => q.status === 'open')
  return [[...remaining.filter(q => openIds.has(q.id)), ...remaining.filter(q => !openIds.has(q.id))].slice(0, 6),
    next.filter(q => q.status === 'answered'), settled].flat()
}

/**
 * Files records the map hasn't seen into its existing components by meaning: seconds on the small matching model,
 * instead of minutes rewriting the whole map. Records that fit no component closely enough stay unfiled.
 */
export async function fileNewRecords(map: ProjectMap, items: SearchItem[]): Promise<ProjectMap | null> {
  const fresh = unmapped(map, items)
  if (!fresh.length || !map.components.length) return null
  const vectors = await embedNow([...map.components.map(c => `search_query: ${c.name}. ${c.summary}`),
    ...fresh.map(item => `search_document: ${item.title}. ${item.text.slice(0, 800)}`)], 30000)
  if (!vectors) return null
  const components = map.components.map(c => ({ ...c, items: [...c.items] }))
  fresh.forEach((item, i) => {
    const scores = components.map((_, c) => similarity(vectors[c], vectors[components.length + i]))
    const best = scores.indexOf(Math.max(...scores))
    if (scores[best] >= 0.55) components[best].items.push(item.id)
  })
  return { ...map, components, sources: [...map.sources, ...fresh.map(item => item.id)], filedSinceRewrite: (map.filedSinceRewrite ?? 0) + fresh.length }
}

/** Adds or updates the open questions on an existing map, without rewriting its overview. */
export async function refreshQuestions(project: string, map: ProjectMap, items: SearchItem[]): Promise<ProjectMap> {
  return { ...map, questions: await checkQuestions(project, map, [...items].sort(newestFirst).slice(0, 60), map.questions ?? []) }
}

export function mapMarkdown(project: string, map: ProjectMap, items: SearchItem[]) {
  const byId = new Map(items.map(item => [item.id, item]))
  const lines = [`# ${project}`, '', `Mapped ${day(map.at)} by the local AI from the project's saved history.`, '',
    map.overview.replace(/\[(\d+)\]/g, (_, n) => `[${byId.get(map.sources[Number(n) - 1])?.title ?? n}]`), '']
  const open = (map.questions ?? []).filter(q => q.status === 'open')
  if (open.length) lines.push('## Open questions', '', ...open.map(q => `- [ ] ${q.text}`), '')
  if (map.asks?.length) lines.push('## Try asking', '', ...map.asks.map(q => `- ${q}`), '')
  const answered = (map.questions ?? []).filter(q => q.status === 'answered')
  if (answered.length) lines.push('## Reviewed questions', '', ...answered.map(q => `- [x] ${q.text}${q.answer ? ` ${q.answer}` : ''}`), '')
  for (const c of map.components) {
    lines.push(`## ${c.name}`, '', c.summary, '')
    for (const item of componentItems(map, c.id, items)) lines.push(`- ${day(item.at)} · ${kindWords[item.kind]}${item.status ? ` (${statusWords[item.status] ?? item.status})` : ''}: ${item.title}`)
    lines.push('')
  }
  return lines.join('\n') + '\n'
}

/** A component's items, newest first: what the AI put there, plus hand moves in, minus hand moves out. */
export function componentItems(map: ProjectMap, id: string, items: SearchItem[]) {
  const component = map.components.find(c => c.id === id)
  const ids = new Set([...(component?.items ?? []).filter(item => map.moves[item] === undefined), ...Object.entries(map.moves).filter(([, to]) => to === id).map(([item]) => item)])
  return items.filter(item => ids.has(item.id)).sort(newestFirst)
}

/** Items saved since the map was made. */
export const unmapped = (map: ProjectMap | undefined, items: SearchItem[]) => map ? items.filter(item => !map.sources.includes(item.id) && map.moves[item.id] === undefined) : items

function ItemRow({ item, children, open }: { item: SearchItem; children?: ReactNode; open: (ref: string) => void }) {
  const text = plain(item.text)
  const snippet = text.slice(0, 240)
  return <article className={`component-record${item.status === 'current' ? ' current' : ''}`}>
    <button type="button" className="component-open" onClick={() => open(item.ref)}>
      <span className="search-meta"><b className={`search-kind ${item.kind}`}>{kindWords[item.kind]}</b>
        {item.status && <span className={`search-status status-${item.status}`}>{statusWords[item.status] ?? item.status}</span>}
        <span className="search-when">{day(item.at)}</span></span>
      <strong>{item.title}</strong>
      {snippet && <span className="component-snippet">{snippet}{text.length > 240 ? '…' : ''}</span>}
    </button>
    {children}
  </article>
}

export function ComponentHistory({ map, component, items, move, open }: {
  map: ProjectMap; component: string; items: SearchItem[]
  move: (item: string, to: string) => void; open: (ref: string) => void
}) {
  const part = map.components.find(c => c.id === component)
  if (!part) return null
  const entries = componentItems(map, component, items)
  return <section className="component-history" aria-label={part.name}>
    <h2>{part.name}</h2>
    {part.summary && <p className="component-summary">{part.summary}</p>}
    <h3>History, newest first <span className="count">{entries.length}</span></h3>
    {!entries.length && <p className="muted">Nothing is filed here yet.</p>}
    {entries.map(item => <ItemRow key={item.id} item={item} open={open}>
      <select aria-label={`Component for ${item.title}`} value={component} onChange={event => move(item.id, event.target.value)}>
        <option value="">No component</option>
        {map.components.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </ItemRow>)}
  </section>
}

const overviewSentences = new Intl.Segmenter('en', { granularity: 'sentence' })
const outstandingWork = /^\s*still open:|\b(?:plans? to|planning to|planned (?:for|work)|still (?:(?:has|have) (?:open|unanswered) questions|needs? to|testing|evaluating|validating|working on|in (?:testing|progress))|under (?:test|review)|currently (?:testing|evaluating|validating)|not yet (?:implemented|built|tested|validated)|(?:testing|validation|implementation) (?:is |remains )?(?:ongoing|pending|in progress)|next steps?\s*(?:are\b|include\b|(?=:)))/i

/** The overview paragraph: component names open that component, [n] opens the record it cites. */
function Linked({ map, items, openComponent, open }: { map: ProjectMap; items: SearchItem[]; openComponent: (id: string) => void; open: (ref: string) => void }) {
  const byId = new Map(items.map(item => [item.id, item]))
  const names = [...map.components].sort((a, b) => b.name.length - a.name.length)
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(\\[\\d+\\]${names.map(c => `|\\b${escape(c.name)}\\b`).join('')})`, 'gi')
  const renderLinks = (text: string) => text.split(pattern).map((part, i) => {
    if (i % 2 === 0) return part
    const n = /^\[(\d+)\]$/.exec(part)?.[1]
    if (n) {
      const item = byId.get(map.sources[Number(n) - 1])
      return item ? <button key={i} type="button" className="cite" title={`${item.title} · ${day(item.at)}`} onClick={() => open(item.ref)}>{n}</button> : null
    }
    const c = map.components.find(c => c.name.toLowerCase() === part.toLowerCase())
    return c ? <button key={i} type="button" className="overview-link" title={c.summary} onClick={() => openComponent(c.id)}>{part}</button> : part
  })
  return <p className="overview-text">{Array.from(overviewSentences.segment(map.overview), ({ segment, index }) =>
    segment.split(/(?<=;)|(?=,?\s+(?:but|while|and|however)\s+(?:(?:we|they|it|Bridge|the team)(?:[’'](?:re|s|ve|ll))?\s+|(?:still|currently|not yet)\s+))/i).map((clause, i) =>
      <span key={`${index}-${i}`} className={outstandingWork.test(clause) ? 'overview-outstanding' : undefined}>{renderLinks(clause)}</span>
    )
  )}</p>
}

/** What was saved since the last visit: one line that opens into the list, newest first, each title once. */
function SinceLastVisit({ since, items, open }: { since: string; items: SearchItem[]; open: (ref: string) => void }) {
  const [hidden, setHidden] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const after = dateOf(since)
  const seenTitles = new Set<string>()
  const fresh = items.filter(item => (item.kind === 'version' || (item.kind === 'era' && ['current', 'kept'].includes(item.status ?? ''))) && !/^\d{4}-\d{2}$/.test(item.at) && dateOf(item.at) > after).sort(newestFirst)
    .filter(item => { const key = item.title.trim().toLowerCase(); if (seenTitles.has(key)) return false; seenTitles.add(key); return true })
  if (hidden || !fresh.length) return null
  return <section className={`since-visit${expanded ? ' open' : ''}`}>
    <header>
      <button type="button" className="since-toggle" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        <ChevronRight size={14} aria-hidden="true" />
        <span className="since-when">What we’ve built since your last visit</span>
        <span className="since-counts">{fresh.length} {fresh.length === 1 ? 'change' : 'changes'}</span>
      </button>
      <button type="button" className="icon-button" aria-label="Hide" title="Hide" onClick={() => setHidden(true)}><X size={13} /></button>
    </header>
    {expanded && <ul>{fresh.map(item => <li key={item.id}>
      <button type="button" onClick={() => open(item.ref)}>
        <span className="since-kind">{kindWords[item.kind]}</span>
        <span className="since-title">{item.title}</span>
        <small>{day(item.at)}</small>
      </button>
    </li>)}</ul>}
  </section>
}

export function ProjectOverview({ name, map, items, mapping, error, refresh, openComponent, open, since, ask }: {
  name: string; map?: ProjectMap; items: SearchItem[]; mapping: boolean; error: string; refresh?: () => void
  openComponent: (id: string) => void; open: (ref: string) => void
  /** Ask one of the map's "Try asking" questions. */
  ask?: (question: string) => void
  /** When this project was last opened before now, for "since you were last here". */
  since?: string
}) {
  const fresh = unmapped(map, items).length
  return <section className="component-history project-overview" aria-label="Project overview">
    <h2>{name}</h2>
    {since && <SinceLastVisit since={since} items={items} open={open} />}
    {map ? <Linked map={map} items={items} openComponent={openComponent} open={open} />
      : <p className="overview-text muted">{mapping ? 'The local AI is reading this project’s history to write its overview…'
        : items.length ? 'No overview yet. The local AI writes one from the project’s eras, chats, versions and evidence.'
          : 'Nothing saved yet. Describe what to build in the box below; the overview is written once there is history to read.'}</p>}
    {ask && map?.asks && map.asks.length > 0 && <div className="overview-suggests" aria-label="Questions to try">
      {map.asks.slice(0, 3).map(question => <button key={question} type="button" className="overview-suggest" onClick={() => ask(question)}><Search size={13} /> {question}</button>)}
    </div>}
    <footer className="overview-footer">
      {refresh && <button className="button subtle" type="button" disabled={mapping} onClick={refresh}>
        <RefreshCw size={13} className={mapping ? 'spin' : undefined} /> {mapping ? 'Mapping…' : map ? 'Refresh overview' : 'Write overview'}</button>}
      {map && <small className="muted">{fresh ? `${fresh} new since ${day(map.at)}` : `Up to date · ${day(map.at)}`}</small>}
      {error && <small className="error-text">{error}</small>}
    </footer>
  </section>
}

/** An explicit filing takes priority over the model's imported chapter assignments. */
export function filedComponent(map: ProjectMap, id: string) {
  if (map.moves[id] !== undefined) return map.moves[id]
  const parts = map.components.filter(part => part.items.includes(id))
  return parts.length === 1 ? parts[0].id : undefined
}

export function closestComponent(parts: ProjectComponent[], scores: number[]) {
  const ranked = parts.map((part, index) => ({ part, score: scores[index] }))
    .sort((a, b) => b.score - a.score)
  const [best, second] = ranked
  return best && best.score >= 0.64 && (!second || best.score - second.score >= 0.07) ? best.part : undefined
}

/** Route only a clear match. A general or cross-component prompt stays in project chat. */
export async function matchPromptComponent(map: ProjectMap | undefined, prompt: string, relatedIds: string[]) {
  if (!map?.components.length) return undefined
  const normalize = (text: string) => ' ' + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '
  const text = normalize(prompt)
  const named = map.components.filter(part => part.name.trim().length >= 3 && text.includes(normalize(part.name)))
  if (named.length) return named.length === 1 ? named[0] : undefined
  // What the prompt is about comes first. Earlier work it resembles only settles a close call: a loose "tried
  // before" match (an image change that also touched index.html) used to file a font change under Performance.
  const related = map.components.filter(part => relatedIds.some(id => (map.moves[id] ?? (part.items.includes(id) ? part.id : '')) === part.id))
  const vectors = await embedNow([`search_query: ${unquoted(prompt)}`, ...map.components.map(part => `search_document: ${part.name}. ${part.summary}`)])
  if (!vectors) return related.length === 1 ? related[0] : undefined
  const scores = map.components.map((_, index) => similarity(vectors[0], vectors[index + 1]))
  const clear = closestComponent(map.components, scores)
  if (clear) return clear
  // Close call: the local model reads what each component covers ("Georgia" is a font, so Design).
  const picked = await invoke<string | null>('local_pick_component', { prompt: unquoted(prompt), components: map.components.map(part => [part.name, part.summary]) }).catch(() => undefined)
  if (picked) return map.components.find(part => part.name === picked)
  if (picked === null) return undefined
  const best = Math.max(...scores)
  // No local model answer: the related component wins only if it's among the closest by meaning.
  return related.length === 1 && scores[map.components.indexOf(related[0])] >= best - 0.03 ? related[0] : undefined
}
