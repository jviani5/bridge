import { invoke } from '@tauri-apps/api/core'
import { SAME_TASK, aiLabel, similarity as closeness, useLocalModel, vectorOf } from './localModel'
import { openUrl } from '@tauri-apps/plugin-opener'
import { ArrowDownRight, ArrowUpRight, Ban, Check, ChevronLeft, ChevronRight, GitCommitHorizontal, LoaderCircle, Lightbulb, Maximize2, Minus, Play, Star, X } from 'lucide-react'
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import { Asset } from './Asset'
import { formatMetric } from './Metrics'
import type { Graph, KnowledgeNode, Metric } from './model'
import { versionInfo, type VersionInfo } from './VersionPreview'

/** Where an experiment stands. Kept and ruled out are your verdicts; the rest follow from its state. */
export type Verdict = 'running' | 'kept' | 'ruled-out' | 'done' | 'idea'
export const verdictLabel: Record<Verdict, string> = { running: 'Running', kept: 'Kept', 'ruled-out': 'Ruled out', done: 'Done', idea: 'Idea' }

export const isExperiment = (node: KnowledgeNode) => node.kind === 'version'
export function verdictOf(node: KnowledgeNode, working = false): Verdict {
  if (working) return 'running'
  if (node.emphasis === 'dimmed') return 'ruled-out'
  if (node.emphasis === 'highlighted') return 'kept'
  // Not run yet: no code, no numbers, and no notes beyond the idea itself.
  const untested = !node.git.trim() && !node.metrics?.length && (!node.body.trim() || /^## Idea\b/.test(node.body.trim()))
  return untested ? 'idea' : 'done'
}

/** The AI an experiment was sent to, from the " · Claude Opus"-style suffix on its title. */
export const aiLabels = ['Claude Opus', 'Claude Sonnet', 'Claude Haiku', 'Claude', 'Codex', 'Cursor']
export function agentOf(node: KnowledgeNode) {
  const tail = node.title.split(' · ').pop() ?? ''
  return node.title.includes(' · ') && aiLabels.includes(tail) ? tail : ''
}

/** The experiments this one was built from: every experiment with a link into it. */
export function parentsOf(graph: Graph, node: KnowledgeNode) {
  return graph.edges.filter(e => e.target === node.id)
    .map(e => graph.nodes.find(n => n.id === e.source))
    .filter((n): n is KnowledgeNode => !!n && isExperiment(n))
}

/** The setup you trade now: the decision node, linked to each experiment it uses. */
export const currentLink = 'uses'
export function currentSetup(graph: Graph) {
  const decisions = graph.nodes.filter(n => n.kind === 'decision')
  return decisions.find(n => /current setup/i.test(n.title)) ?? decisions[0]
}
export function inCurrentSetup(graph: Graph, node: KnowledgeNode) {
  const setup = currentSetup(graph)
  return !!setup && graph.edges.some(e => e.source === setup.id && e.target === node.id && e.label === currentLink)
}

/** "Setups/day (Sep–Nov)" → base "Setups/day", period "Sep–Nov". Also reads "Setups/day Sep IS". */
export function splitMetric(name: string) {
  const paren = /^(.*\S)\s*\(([^)]+)\)$/.exec(name)
  if (paren) return { base: paren[1], period: paren[2] }
  const sample = /^(.*\S)\s+((?:[A-Z][a-z]{2}(?:[–-][A-Z][a-z]{2})?\s+)?(?:IS|OOS))$/.exec(name)
  if (sample) return { base: sample[1], period: sample[2] }
  return { base: name, period: '' }
}
const isSampleSize = (base: string) => /^(setups|trades|n|samples?|sample size)$/i.test(base.trim())
export const smallSample = 30

/** A metric's change against the parent, as a direction and whether that's better. */
function change(m: Metric, before?: Metric) {
  if (!before || before.value === m.value) return null
  const delta = m.value - before.value
  const better = m.better === 'higher' ? delta > 0 : m.better === 'lower' ? delta < 0 : null
  return { delta, better, text: `${delta > 0 ? '+' : '−'}${formatMetric({ value: Math.abs(delta), unit: m.unit ?? '' })}` }
}

function Delta({ m, before }: { m: Metric; before?: Metric }) {
  const c = change(m, before)
  if (!c) return null
  const Icon = c.delta > 0 ? ArrowUpRight : ArrowDownRight
  return <span className={`delta ${c.better === null ? 'neutral' : c.better ? 'better' : 'worse'}`} title={`${c.text} against the parent`}><Icon size={11} />{c.text}</span>
}

/** The verdict chip used on cards and in the results page. */
export function VerdictChip({ verdict }: { verdict: Verdict }) {
  const Icon = verdict === 'running' ? LoaderCircle : verdict === 'kept' ? Star : verdict === 'ruled-out' ? Ban : verdict === 'idea' ? Lightbulb : Check
  return <span className={`verdict-chip ${verdict}`}><Icon size={11} className={verdict === 'running' ? 'spin' : undefined} />{verdictLabel[verdict]}</span>
}

/** A map card's body for an experiment: its verdict and its headline numbers, with the change against its parent. */
export function ExperimentCardBody({ graph, node, working }: { graph: Graph; node: KnowledgeNode; working: boolean }) {
  const parent = parentsOf(graph, node)[0]
  const overall = (node.metrics ?? []).filter(m => !splitMetric(m.name).period)
  const shown = (overall.length ? overall : node.metrics ?? []).filter(m => !isSampleSize(splitMetric(m.name).base)).slice(0, 3)
  const sample = (node.metrics ?? []).filter(m => isSampleSize(splitMetric(m.name).base)).map(m => m.value)
  const small = sample.length > 0 && Math.min(...sample) < smallSample
  return <>
    <div className="experiment-card-chips"><VerdictChip verdict={verdictOf(node, working)} />{inCurrentSetup(graph, node) && <span className="current-tag">Current</span>}{agentOf(node) && <span className="ai-tag">{agentOf(node)}</span>}{small && <span className="small-sample" title={`A sample under ${smallSample} setups`}>small sample</span>}</div>
    {shown.length ? <dl className="experiment-card-metrics">{shown.map(m => {
      const before = parent?.metrics?.find(p => p.name === m.name)
      return <div key={m.name}><dt>{m.name}</dt><dd>{formatMetric({ value: m.value, unit: m.unit ?? '' })}</dd><Delta m={m} before={before} /></div>
    })}</dl> : <span className="node-summary">{node.summary}</span>}
  </>
}

/** One result line: a metric in one period, with the parent's value for the same line. */
type ResultRow = { key: string; label: string; period: string; m: Metric; before?: Metric; sample: boolean }
function resultRows(node: KnowledgeNode, parent?: KnowledgeNode): ResultRow[] {
  const find = (list: Metric[] | undefined, base: string, period: string) => list?.find(x => { const s = splitMetric(x.name); return s.base === base && s.period === period })
  return (node.metrics ?? []).map(m => {
    const { base, period } = splitMetric(m.name)
    return { key: m.name, label: base, period, m, before: find(parent?.metrics, base, period), sample: isSampleSize(base) }
  }).sort((a, b) => Number(a.sample) - Number(b.sample) || Number(!!a.period) - Number(!!b.period))
}

/** The biggest changes against the parent, for the one-line summary at the top. */
function headlineChanges(rows: ResultRow[]) {
  return rows.filter(r => !r.sample && r.before && r.before.value !== r.m.value)
    .map(r => ({ r, c: change(r.m, r.before)!, size: Math.abs(r.m.value - r.before!.value) / Math.max(Math.abs(r.before!.value), 1e-9) }))
    .sort((a, b) => Number(!!a.r.period) - Number(!!b.r.period) || b.size - a.size).slice(0, 3)
}

/** The biggest metric changes against the parent as short chips, "Rest days 1 → 2"; new metrics when there's no parent. */
export function changeChips(node: KnowledgeNode, parent?: KnowledgeNode, limit = 3) {
  const fmt = (m: Metric) => formatMetric({ value: m.value, unit: m.unit ?? '' })
  const moved = headlineChanges(resultRows(node, parent)).map(({ r, c }) => ({ key: r.key, text: `${r.label}${r.period ? ` ${r.period}` : ''} ${fmt(r.before!)} → ${fmt(r.m)}`, better: c.better }))
  if (moved.length) return moved.slice(0, limit)
  return resultRows(node, parent).filter(r => !r.sample && !r.before).slice(0, limit).map(r => ({ key: r.key, text: `${r.label} ${fmt(r.m)}`, better: null as boolean | null }))
}

/** Results as parent → this → change, one line per metric and period. */
export function ResultsTable({ node, parent }: { node: KnowledgeNode; parent?: KnowledgeNode }) {
  const rows = useMemo(() => resultRows(node, parent), [node, parent])
  if (!rows.length) return null
  const fmt = (m?: Metric) => m ? formatMetric({ value: m.value, unit: m.unit ?? '' }) : '—'
  return <div className="results-table-wrap"><table className="results-table compare">
    <thead><tr><th>Result</th>{parent && <th title={parent.title}>Parent</th>}<th>This</th>{parent && <th>Change</th>}</tr></thead>
    <tbody>{rows.map(r => {
      const c = change(r.m, r.before)
      const small = r.sample && r.m.value < smallSample
      return <tr key={r.key} className={`${r.sample ? 'sample-row' : ''}${c ? ' changed' : ''}`}>
        <th scope="row">{r.label}{r.period && <span className="period">{r.period}</span>}{small && <span className="small-sample" title={`Only ${r.m.value} setups: treat with care`}>small</span>}</th>
        {parent && <td className="before">{fmt(r.before)}</td>}
        <td className="now">{fmt(r.m)}</td>
        {parent && <td>{c ? <span className={`delta ${c.better === null ? 'neutral' : c.better ? 'better' : 'worse'}`}>{c.delta > 0 ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}{c.text}</span> : r.before ? <span className="muted">same</span> : <span className="muted">new</span>}</td>}
      </tr>
    })}</tbody>
  </table></div>
}

/** The rules an experiment uses: its recorded settings, or the rule lists in its notes. */
type Rules = { items: { key?: string; text: string }[]; additive: boolean }
const clean = (text: string) => text.replace(/\*\*|`|__/g, '').replace(/\s+/g, ' ').trim()
function rulesOf(node: KnowledgeNode, setup?: [string, string][]): Rules {
  if (setup?.length) return { items: setup.map(([k, v]) => ({ key: k, text: `${k}: ${v}` })), additive: false }
  const items: { text: string }[] = []
  let inRules = false, additive = false
  for (const line of node.body.split('\n')) {
    const heading = /^#{2,4}\s+(.*)/.exec(line)
    if (heading) {
      const h = heading[1]
      inRules = /(rule|condition|filter|entry|exit|sizing|size by)/i.test(h) && !/(finding|tested|evidence|question|caveat|result|review|did not|helped)/i.test(h)
      if (inRules && /\b(added|new)\b/i.test(h)) additive = true
      continue
    }
    const item = inRules && /^(?:\s{0,1})(?:\d+\.|[-*])\s+(.*)/.exec(line)
    if (item) items.push({ text: clean(item[1]) })
  }
  return { items, additive }
}
const words = (text: string) => new Set(text.toLowerCase().replace(/[^a-z0-9$.%×≥≤<>+\-/]+/g, ' ').split(' ').filter(w => w.length > 1))
function similarity(a: string, b: string) {
  const [x, y] = [words(a), words(b)]
  const shared = [...x].filter(w => y.has(w)).length
  return shared / Math.max(1, new Set([...x, ...y]).size)
}
type RuleChange = { status: 'added' | 'changed' | 'same'; text: string; before?: string }
/** How the rules differ from the parent's: added, changed, unchanged, and dropped. */
function diffRules(child: Rules, parent: Rules | null): { rows: RuleChange[]; dropped: string[] } {
  if (!parent || !parent.items.length) return { rows: child.items.map(i => ({ status: child.additive ? 'added' : 'same', text: i.text })), dropped: [] }
  const used = new Set<number>()
  const rows: RuleChange[] = child.items.map(item => {
    if (child.additive) return { status: 'added', text: item.text }
    let best = -1, score = 0
    parent.items.forEach((p, i) => {
      if (used.has(i)) return
      const s = item.key && p.key ? (item.key.toLowerCase() === p.key.toLowerCase() ? (item.text === p.text ? 1 : 0.5) : 0) : similarity(item.text, p.text)
      if (s > score) { score = s; best = i }
    })
    // Nearly the same wording with a different number (10 → 30 minutes) is still a change.
    const numbers = (t: string) => (t.match(/\d+(?:\.\d+)?/g) ?? []).join(',')
    if (best >= 0 && score >= 0.72) {
      used.add(best)
      const before = parent.items[best].text
      return numbers(before) === numbers(item.text) ? { status: 'same', text: item.text } : { status: 'changed', text: item.text, before }
    }
    if (best >= 0 && score >= 0.35) { used.add(best); return { status: 'changed', text: item.text, before: parent.items[best].text } }
    return { status: 'added', text: item.text }
  })
  let dropped = child.additive || parent.additive ? [] : parent.items.filter((_, i) => !used.has(i)).map(i => i.text)
  // A new rule that resembles a dropped one replaced it: show them as one change.
  for (const row of rows) {
    if (row.status !== 'added' || !dropped.length) continue
    const match = dropped.map(text => ({ text, score: similarity(row.text, text) })).sort((a, b) => b.score - a.score)[0]
    if (match.score >= 0.2) { row.status = 'changed'; row.before = match.text; dropped = dropped.filter(t => t !== match.text) }
  }
  return { rows, dropped }
}

/** Marks the words that differ between a rule and the version it replaced. */
function Marked({ text, against, className }: { text: string; against: string; className: string }) {
  const other = new Set(against.toLowerCase().split(/\s+/))
  return <>{text.split(/(\s+)/).map((part, i) => part.trim() && !other.has(part.toLowerCase()) ? <mark key={i} className={className}>{part}</mark> : part)}</>
}

function SetupDiff({ node, parent, rules, parentRules }: { node: KnowledgeNode; parent?: KnowledgeNode; rules: Rules; parentRules: Rules | null }) {
  const { rows, dropped } = useMemo(() => diffRules(rules, parentRules), [rules, parentRules])
  if (!rules.items.length) return <p className="muted">{node.summary || 'No rules recorded for this experiment.'}</p>
  const changed = rows.filter(r => r.status !== 'same')
  const same = rows.filter(r => r.status === 'same')
  if (!parent || !parentRules?.items.length) return <ol className="rule-list">{rows.map((r, i) => <li key={i}>{r.text}</li>)}</ol>
  return <div className="setup-diff">
    {changed.length || dropped.length ? <ul className="rule-list diff">
      {changed.map((r, i) => <li key={i} className={r.status}>
        <span className="rule-mark">{r.status === 'added' ? 'New' : 'Changed'}</span>
        <span>{r.before ? <Marked text={r.text} against={r.before} className="rule-new-words" /> : r.text}{r.before && <small className="rule-before">was: <Marked text={r.before} against={r.text} className="rule-old-words" /></small>}</span>
      </li>)}
      {dropped.map((text, i) => <li key={`d${i}`} className="dropped"><span className="rule-mark">Dropped</span><span>{text}</span></li>)}
    </ul> : <p className="muted">Same rules as {parent.title}.</p>}
    {rules.additive && <p className="muted rule-note">Everything else is inherited from {parent.title}.</p>}
    {same.length > 0 && <details className="rule-same"><summary>{same.length} unchanged {same.length === 1 ? 'rule' : 'rules'}</summary>
      <ul className="rule-list">{same.map((r, i) => <li key={i}>{r.text}</li>)}</ul></details>}
  </div>
}

interface ViewProps {
  graph: Graph
  node: KnowledgeNode
  working: boolean
  busy: boolean
  open: (id: string) => void
  setVerdict: (verdict: 'kept' | 'ruled-out' | '') => void
  toggleCurrent: () => void
  saveMetrics: (metrics: Metric[]) => Promise<void>
  conversation?: ReactNode
  /** The iteration's prompt stack, shown above the conversation. */
  prompts?: ReactNode
  /** Continues a run that stopped before it finished, in the same working copy. */
  resume?: { label: string; run: () => void }
}

/** What you see when you open an experiment: what's different from its parent, in setup and output, first. */
export function ExperimentView({ graph, node, working, busy, open, setVerdict, toggleCurrent, saveMetrics, conversation, prompts, resume }: ViewProps) {
  const parents = parentsOf(graph, node)
  const parent = parents[0]
  const children = graph.edges.filter(e => e.source === node.id).map(e => graph.nodes.find(n => n.id === e.target)).filter((n): n is KnowledgeNode => !!n && isExperiment(n))
  const verdict = verdictOf(node, working)
  const current = inCurrentSetup(graph, node)
  const [info, setInfo] = useState<(VersionInfo & { charts?: string[] }) | null>(null)
  const [parentInfo, setParentInfo] = useState<VersionInfo | null>(null)
  const [infoError, setInfoError] = useState('')
  useEffect(() => {
    setInfo(null); setInfoError('')
    if (!node.git.trim() || !graph.projects.length) return
    let alive = true
    versionInfo(graph, node).then(i => { if (alive) setInfo(i) }).catch(e => { if (alive) setInfoError(String(e)) })
    return () => { alive = false }
  }, [graph.id, graph.projects.length, node.id, node.git]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setParentInfo(null)
    if (!parent?.git.trim() || !graph.projects.length) return
    let alive = true
    versionInfo(graph, parent).then(i => { if (alive) setParentInfo(i) }).catch(() => {})
    return () => { alive = false }
  }, [graph.id, graph.projects.length, parent?.id, parent?.git]) // eslint-disable-line react-hooks/exhaustive-deps
  const images = node.attachments.filter(a => /\.(png|jpe?g|gif|webp|svg)$/i.test(a.name))
  const charts = info?.charts ?? []
  const rules = useMemo(() => rulesOf(node, info?.run?.setup), [node, info])
  const parentRules = useMemo(() => parent ? rulesOf(parent, parentInfo?.run?.setup) : null, [parent, parentInfo])
  const { rows: ruleRows, dropped } = useMemo(() => diffRules(rules, parentRules), [rules, parentRules])
  const headlines = useMemo(() => headlineChanges(resultRows(node, parent)), [node, parent])
  const added = ruleRows.filter(r => r.status === 'added').length, changedRules = ruleRows.filter(r => r.status === 'changed').length

  return <div className="experiment">
    <div className="experiment-lineage">
      {parents.length ? <>from {parents.map((p, i) => <span key={p.id}>{i > 0 && ' + '}<button className="text-link" onClick={() => open(p.id)}>{p.title}</button></span>)}</> : <span className="muted">Starting point</span>}
      {node.git.trim() && <code title="The exact code this experiment ran"><GitCommitHorizontal size={12} />{node.git}</code>}
    </div>
    <div className="experiment-status">
      <VerdictChip verdict={verdict} />
      {current && <span className="current-chip">In the current setup</span>}
      <span className="experiment-actions">
        {verdict !== 'kept' && <button className="button subtle" disabled={busy || working} onClick={() => setVerdict('kept')}><Star size={13} /> Keep</button>}
        {verdict !== 'ruled-out' && <button className="button subtle" disabled={busy || working} onClick={() => setVerdict('ruled-out')}><Ban size={13} /> Rule out</button>}
        {(verdict === 'kept' || verdict === 'ruled-out') && <button className="button subtle" disabled={busy} onClick={() => setVerdict('')}><Minus size={13} /> Clear verdict</button>}
        <button className="button subtle" disabled={busy} onClick={toggleCurrent}>{current ? <><X size={13} /> Remove from current setup</> : <><Check size={13} /> Add to current setup</>}</button>
      </span>
    </div>
    {resume && !working && <div className="experiment-resume">
      <p><b>This run stopped before it finished.</b> Its work so far is still in its working copy. Resume to have {resume.label} pick up where it left off.</p>
      <button className="button primary" disabled={busy} onClick={resume.run}><Play size={13} /> Resume with {resume.label}</button>
    </div>}
    {node.summary && <p className="experiment-summary">{node.summary}</p>}
    {prompts}
    {conversation}
    {verdict === 'ruled-out' && node.dim_reason && <p className="experiment-reason"><b>Ruled out:</b> {node.dim_reason}</p>}

    <details className="experiment-evidence">
      <summary>Setup and output</summary>
    {parent && (added + changedRules + dropped.length > 0 || headlines.length > 0) && <div className="what-changed">
      <span className="what-changed-label">vs {parent.title}</span>
      {added > 0 && <span className="change-pill added">+{added} {added === 1 ? 'rule' : 'rules'}</span>}
      {changedRules > 0 && <span className="change-pill changed">{changedRules} changed</span>}
      {dropped.length > 0 && <span className="change-pill dropped">−{dropped.length} dropped</span>}
      {headlines.map(({ r, c }) => <span key={r.key} className={`change-pill metric ${c.better === null ? 'neutral' : c.better ? 'better' : 'worse'}`}>
        {r.label}{r.period ? ` (${r.period})` : ''} {formatMetric({ value: r.before!.value, unit: r.m.unit ?? '' })} → <b>{formatMetric({ value: r.m.value, unit: r.m.unit ?? '' })}</b>
      </span>)}
    </div>}

    <div className="experiment-overview">
      <section className="experiment-pane" aria-labelledby="experiment-setup">
        <h3 id="experiment-setup">Setup{parent && parentRules?.items.length ? <span className="pane-sub">changes from {parent.title}</span> : null}</h3>
        <SetupDiff node={node} parent={parent} rules={rules} parentRules={parentRules} />
      </section>
      <section className="experiment-pane" aria-labelledby="experiment-output">
        <h3 id="experiment-output">Output{parent?.metrics?.length ? <span className="pane-sub">against {parent.title}</span> : null}</h3>
        {node.metrics?.length ? <div className="experiment-results"><ResultsTable node={node} parent={parent?.metrics?.length ? parent : undefined} /></div>
          : <p className="muted">{working ? 'Running…' : 'No results recorded for this version.'}</p>}
        {(images.length > 0 || charts.length > 0) && <div className="experiment-charts">
          {charts.map(path => <figure key={path} className="experiment-chart">
            <button type="button" onClick={() => void openUrl(info!.url + path)} title="Open full size"><img src={info!.url + path} alt={path.split('/').pop()} /><Maximize2 size={13} /></button>
            <figcaption>{path.split('/').pop()}</figcaption>
          </figure>)}
          {images.map(file => <Asset key={file.id + file.name} workspace={graph.id} file={file} />)}
        </div>}
        {infoError && node.git.trim() && <p className="muted experiment-note">Couldn't open this experiment's code: {infoError}</p>}
      </section>
    </div>

    {info?.run && info.run.runs.length > 0 && <RunLog graph={graph} node={node} info={info} saveMetrics={saveMetrics} />}
    </details>
    {node.body && <details className="experiment-section experiment-notes">
      <summary><h3>Full notes</h3></summary>
      <div className="markdown"><Markdown allowedElements={['h1','h2','h3','h4','h5','h6','p','ul','ol','li','blockquote','code','pre','em','strong','hr','br','table','thead','tbody','tr','th','td']} unwrapDisallowed skipHtml>{node.body}</Markdown></div>
    </details>}

    {children.length > 0 && <section className="experiment-section">
      <h3>Tried next</h3>
      <div className="experiment-children">{children.map(c => <button key={c.id} onClick={() => open(c.id)}><VerdictChip verdict={verdictOf(c)} /><span>{c.title}</span></button>)}</div>
    </section>}
  </div>
}

/** What the experiment's commands printed when it was built, and running them again on this Mac. */
function RunLog({ graph, node, info, saveMetrics }: { graph: Graph; node: KnowledgeNode; info: VersionInfo; saveMetrics: (metrics: Metric[]) => Promise<void> }) {
  const run = info.run!
  const [tab, setTab] = useState(run.runs[0]?.name ?? '')
  const [live, setLive] = useState<Record<string, { output: string; code: number | null; seconds: number; metrics: Metric[] }> | null>(null)
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const current = run.runs.find(r => r.name === tab) ?? run.runs[0]
  const shown = current && (live?.[current.name] ?? null)
  const found = shown?.metrics ?? current?.metrics ?? []
  const unsaved = found.filter(m => { const old = node.metrics?.find(o => o.name.toLowerCase() === m.name.toLowerCase()); return !old || old.value !== m.value })
  async function again() {
    setRunning(true); setError('')
    try {
      const results = await invoke<{ name: string; output: string; code: number | null; seconds: number; metrics: Metric[] }[]>('version_run', { workspace: graph.id, node: node.id })
      setLive(Object.fromEntries(results.map(r => [r.name, r])))
    } catch (e) { setError(String(e)) } finally { setRunning(false) }
  }
  async function keep() {
    setSaving(true); setError('')
    try { await saveMetrics([...(node.metrics ?? []).filter(o => !found.some(m => m.name.toLowerCase() === o.name.toLowerCase())), ...found]) }
    catch (e) { setError(String(e)) } finally { setSaving(false) }
  }
  return <details className="experiment-section run-log" open={!!live}>
    <summary><h3>Run log</h3><span className="muted">{shown ? `ran just now · ${shown.code === 0 ? 'finished' : shown.code === null ? 'stopped' : `exited with ${shown.code}`} in ${shown.seconds.toFixed(1)}s` : 'saved when it was built'}</span></summary>
    <div className="run-tabs">
      {run.runs.map(r => <button key={r.name} aria-pressed={r.name === current?.name} onClick={() => setTab(r.name)}>{r.name}</button>)}
      <span className="run-spacer" />
      {unsaved.length > 0 && <button className="button subtle" disabled={saving} onClick={() => void keep()}>{saving ? 'Saving…' : `Save ${unsaved.length} new ${unsaved.length === 1 ? 'number' : 'numbers'}`}</button>}
      <button className="button subtle" onClick={() => void again()} disabled={running} title={`Runs this exact code on this Mac with the project's current data, networking blocked, up to ${Math.max(1, Math.round(run.limit / 60))} min`}>{running ? <><LoaderCircle size={13} className="spin" /> Running…</> : <><Play size={13} /> Run again</>}</button>
    </div>
    {current && <code className="run-command">$ {current.command}</code>}
    {error && <p className="error">{error}</p>}
    <pre className="run-text">{shown ? shown.output || '(no output)' : current?.output ?? 'No saved output. Use Run again to see it.'}</pre>
  </details>
}

/** The setup you trade now: each experiment it uses, with its headline numbers, then its notes. */
export function CurrentSetupView({ graph, node, open }: { graph: Graph; node: KnowledgeNode; open: (id: string) => void }) {
  const used = graph.edges.filter(e => e.source === node.id && e.label === currentLink)
    .map(e => graph.nodes.find(n => n.id === e.target)).filter((n): n is KnowledgeNode => !!n)
  return <div className="experiment current-setup">
    {node.summary && <p className="experiment-summary">{node.summary}</p>}
    <section className="experiment-section">
      <h3>Experiments in it</h3>
      {used.length ? <div className="setup-parts">{used.map(n => {
        const headline = (n.metrics ?? []).filter(m => !splitMetric(m.name).period && !isSampleSize(splitMetric(m.name).base)).slice(0, 3)
        return <button key={n.id} className="setup-part" onClick={() => open(n.id)}>
          <span className="setup-part-title"><VerdictChip verdict={verdictOf(n)} />{n.title}</span>
          {headline.length > 0 && <span className="setup-part-metrics">{headline.map(m => <span key={m.name}><small>{m.name}</small>{formatMetric({ value: m.value, unit: m.unit ?? '' })}</span>)}</span>}
        </button>
      })}</div> : <p className="muted">None yet. Open an experiment and choose Add to current setup.</p>}
    </section>
    {node.body && <section className="experiment-section">
      <h3>Notes</h3>
      <div className="markdown"><Markdown allowedElements={['h1','h2','h3','h4','h5','h6','p','ul','ol','li','blockquote','code','pre','em','strong','hr','br','table','thead','tbody','tr','th','td']} unwrapDisallowed skipHtml>{node.body}</Markdown></div>
    </section>}
  </div>
}

/** One prompt in an iteration's stack: what you asked, who answered, and what it changed. */
export interface PromptCard { prompt: string; reply: string; speaker: string; commit?: string; running?: boolean }
/** A short label for a prompt: the local model's, once it has one, else the first sentence trimmed. */
export function promptLabel(prompt: string) {
  return aiLabel(prompt) ?? firstSentence(prompt)
}
function firstSentence(prompt: string) {
  const first = prompt.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0]
  return first.length > 64 ? `${first.slice(0, 62).trimEnd()}…` : first
}
/** What a prompt changed, in a few words. */
export function promptChange(card: PromptCard) {
  return card.running ? 'Working…' : card.commit ? `Changed code · ${card.commit.slice(0, 7)}` : card.reply.trim() ? 'Answered' : 'No reply'
}

/** Keep a short excerpt of the agent’s reported change, with status as a fallback. */
function promptResult(card: PromptCard) {
  if (card.running) return 'Working…'
  const lines = card.reply.split('\n').map(line => line.trim())
  const sentence = lines.reverse().find(line =>
    /^(?:[-*]\s+)?(?:I\s+)?(?:added|changed|updated|removed|fixed|rewrote|revised|replaced|kept|grouped|moved|found|verified|tested)\b/i.test(line))
  if (!sentence) return promptChange(card)
  const text = sentence.replace(/^[-*]\s+/, '').replace(/[*`]/g, '')
  return text.length > 120 ? `${text.slice(0, 117).trimEnd()}…` : text
}

const topicWords = /\b(?:the|this|that|with|from|have|want|make|change|update|please|could|should|would|need|just|edit|fix)\b/gi

/** Group consecutive refinements around the same task without rewriting the conversation. */
function promptGroups(cards: PromptCard[]) {
  const groups: { label: string; turns: { card: PromptCard; index: number }[]; topics: Set<string> }[] = []
  // With the local model, a prompt joins the task before it when it's about the same thing, by meaning rather than shared words.
  const meaning = cards.map(card => vectorOf(card.prompt))
  if (meaning.every(Boolean)) {
    const byMeaning: { label: string; turns: { card: PromptCard; index: number }[] }[] = []
    cards.forEach((card, index) => {
      const previous = byMeaning[byMeaning.length - 1]
      if (previous && previous.turns.some(turn => closeness(meaning[turn.index]!, meaning[index]!) >= SAME_TASK)) previous.turns.push({ card, index })
      else byMeaning.push({ label: promptLabel(card.prompt), turns: [{ card, index }] })
    })
    return byMeaning
  }
  cards.forEach((card, index) => {
    const label = firstSentence(card.prompt)
    const topics = new Set(label.toLowerCase().replace(topicWords, '').match(/[a-z]{4,}/g) ?? [])
    const previous = groups[groups.length - 1]
    const shared = previous ? [...topics].filter(topic => previous.topics.has(topic)).length : 0
    const followUp = /^(?:also|instead|try again|keep going|do the same|one more)\b/i.test(label)
    const directionChange = /\b(?:new approach|different direction|rewrite the thesis|start over)\b/i.test(label)
    const refinement = /\b(?:polish|tighten|smooth|trim|shorten|reword|fix|refine)\b/i
    const sameRefinement = previous && shared > 0 && refinement.test(label) && refinement.test(previous.label)
    if (previous && !directionChange && (followUp || shared >= 2 || sameRefinement)) {
      previous.turns.push({ card, index })
    } else {
      groups.push({ label, turns: [{ card, index }], topics })
    }
  })
  return groups
}

/** The label a bridge carries: what the big change between two iterations was, in rules and numbers. */
export function bridgeLabel(parent: KnowledgeNode, child: KnowledgeNode) {
  const { rows, dropped } = diffRules(rulesOf(child), rulesOf(parent))
  const added = rows.filter(r => r.status === 'added').length, changed = rows.filter(r => r.status === 'changed').length
  // Dropped counts are left off the bridge: rewritten notes often look like dropped rules. The page has the detail.
  void dropped
  const rules = [added && `+${added} ${added === 1 ? 'rule' : 'rules'}`, changed && `${changed} rule${changed === 1 ? '' : 's'} changed`].filter(Boolean).join(' · ')
  const top = headlineChanges(resultRows(child, parent))[0]
  const metric = top ? `${top.r.label} ${formatMetric({ value: top.r.before!.value, unit: top.r.m.unit ?? '' })} → ${formatMetric({ value: top.r.m.value, unit: top.r.m.unit ?? '' })}` : ''
  return { text: metric || rules, detail: metric ? rules : '', better: top ? top.c.better : null }
}

/** The prompts inside an iteration, as a stack you flip through: each one's label, who answered, and what changed. */
export function PromptStack({ cards, render }: { cards: PromptCard[]; render: (card: PromptCard) => ReactNode }) {
  const [open, setOpen] = useState<number | null>(null)
  useLocalModel()
  if (!cards.length) return null
  const card = open === null ? null : cards[open]
  return <section className="experiment-section prompt-stack" aria-label="Prompts in this iteration" onKeyDown={event => {
    if (open === null || !(event.target instanceof Element && event.target.closest('.prompt-open')) || window.getSelection()?.type === 'Range') return
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    if (!step) return
    event.preventDefault()
    setOpen(Math.min(cards.length - 1, Math.max(0, open + step)))
  }}>
    <h3>Prompt history</h3>
    <div className="prompt-spines">{promptGroups(cards).map(group => <section className="prompt-group" key={group.turns[0].index}>
      {group.turns.length > 1 && <h4>{group.label} <small>· {group.turns.length} prompts</small></h4>}
      {group.turns.map(({ card: c, index: i }) => <Fragment key={i}>
        <button type="button" className={`prompt-spine${open === i ? ' open' : ''}${c.running ? ' running' : ''}`}
          aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
          <span className="spine-text"><b>{promptLabel(c.prompt)}</b><small>{c.speaker} · {promptResult(c)}</small></span>
        </button>
        {open === i && card && <div className="prompt-open">
          <div className="prompt-open-head"><b>Prompt {i + 1} of {cards.length}</b><span>{card.speaker}</span>
            <button type="button" className="icon-button" aria-label="Previous prompt" disabled={i === 0} onClick={() => setOpen(i - 1)}><ChevronLeft size={15} /></button>
            <button type="button" className="icon-button" aria-label="Next prompt" disabled={i === cards.length - 1} onClick={() => setOpen(i + 1)}><ChevronRight size={15} /></button>
          </div>
          <p className="prompt-exact">{card.prompt}</p>
          {card.reply.trim() ? render(card) : <p className="muted">{card.running ? 'Still working.' : 'No reply recorded.'}</p>}
        </div>}
      </Fragment>)}
    </section>)}</div>
  </section>
}
