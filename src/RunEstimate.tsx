import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'

/**
 * How far along a reply is. Two signals, both from this Mac's history:
 * - time: how long this AI took on similar requests (questions are quick, changes take longer);
 * - steps: how many actions (reading, editing, running) it has taken, against how many similar runs took.
 * Steps move the bar when the AI is busy and time moves it when it's thinking. It eases toward 95%
 * and only reaches 100% when the run has finished, with a short "done" moment before it folds away.
 */
const storage = 'bridge.run-durations.v2'
export type Kind = 'question' | 'change'
type Sample = { who: string; agent: string; kind?: Kind; seconds: number; steps?: number; at: number }
const defaults: Record<string, Record<Kind, number>> = { claude: { question: 25, change: 90 }, codex: { question: 40, change: 150 } }

function load(): Sample[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storage) ?? 'null') as Sample[] | null
    if (saved) return saved
    // Timings from the first version of the estimate, without kinds or steps.
    return (JSON.parse(localStorage.getItem('bridge.run-durations.v1') ?? '[]') as Sample[])
  } catch { return [] }
}
let samples = load()

/** Questions get short answers; anything that asks for a change takes longer. */
export function kindOf(message: string): Kind {
  const text = message.trim().toLowerCase()
  const asks = /\?\s*$/.test(text) || /^(what|why|how|which|who|when|where|is|are|does|do|did|can|could|should|would|explain|summari[sz]e|describe|tell me|quick question|compare)\b/.test(text)
  const changes = /\b(add|change|make|fix|implement|build|create|update|remove|delete|refactor|rewrite|raise|lower|increase|decrease|set|rename|move|run|test)\b/.test(text.replace(/no code changes?/g, ''))
  return asks && !(changes && !/\?\s*$/.test(text)) ? 'question' : 'change'
}

/** Records how long a finished run took and how many steps it needed. */
export function recordDuration(who: string, agent: string, seconds: number, kind?: Kind, steps?: number) {
  if (!(seconds > 2) || seconds > 3600) return
  samples = [...samples, { who, agent, kind, seconds, steps, at: Date.now() }].slice(-300)
  try { localStorage.setItem(storage, JSON.stringify(samples)) } catch { /* optional */ }
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
}
/** Expected seconds and steps, from the closest group of earlier runs that has at least two. */
export function estimate(who: string, agent: string, kind: Kind) {
  const groups = [
    samples.filter(s => s.who === who && s.kind === kind),
    samples.filter(s => s.agent === agent && s.kind === kind),
    samples.filter(s => s.who === who),
    samples.filter(s => s.agent === agent),
  ].map(g => g.slice(-9))
  const basis = groups.find(g => g.length >= 2) ?? []
  const steps = basis.map(s => s.steps).filter((n): n is number => typeof n === 'number')
  return {
    seconds: basis.length ? median(basis.map(s => s.seconds)) : (defaults[agent] ?? defaults.claude)[kind],
    steps: steps.length >= 2 ? Math.max(1, median(steps)) : undefined,
    runs: basis.length,
  }
}

/** Progress in percent: time and steps blended. 85% at the expected point, then easing toward 95%, so it never fakes 100%. */
export function progress(elapsed: number, expectedSeconds: number, steps: number, expectedSteps?: number) {
  const time = elapsed / expectedSeconds
  const raw = expectedSteps ? 0.55 * time + 0.45 * Math.min(steps / expectedSteps, 1.3) : time
  if (raw <= 1) return 85 * (1 - Math.exp(-1.5 * raw)) / (1 - Math.exp(-1.5))
  return 85 + 10 * (1 - Math.exp(-(raw - 1) * 1.5))
}

const clock = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds))
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`
}

/** The AI's latest action in plain words: "Editing planner.py", "Running python3 planner.py". */
export function stepLabel(line?: string) {
  if (!line) return undefined
  const text = line.replace(/^→\s*/, '')
  const file = (s: string) => s.split('/').pop()
  const m = /^(\w+)\s*([\s\S]*)$/.exec(text)
  if (!m) return text
  const [, tool, rest] = m
  if (/^(Read|View)$/.test(tool)) return `Reading ${file(rest) ?? 'files'}`
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) return `Editing ${file(rest) ?? 'files'}`
  if (/^(Grep|Glob|LS|Search)$/.test(tool)) return 'Looking through the code'
  // Just the command and a plain first argument ("Running git status"), never long paths or flags.
  if (tool === 'Bash') { const [command, next] = rest.trim().split('\n')[0].split(/\s+/); return `Running ${command ?? 'a command'}${next && /^[a-z][\w.-]*$/i.test(next) ? ` ${next}` : ''}` }
  if (tool === 'edited') return `Editing ${rest.split(', ').map(file).join(', ')}`
  if (/^(TodoWrite|Task)$/.test(tool)) return 'Planning'
  if (/^Web/.test(tool)) return 'Looking something up'
  return `Running ${text}`
}

/** One finished step in plain words, past tense: "Read README.md", "Ran python3 make_chart.py", "Edited index.html". */
export function doneLabel(line: string) {
  const text = line.replace(/^→\s*/, '')
  const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p
  // Commands keep their words but lose long paths, so "python3 /long/temp/path/chart.py" reads "python3 chart.py".
  const tidy = (command: string) => command
    .replace(/(["'])([^"']*\/[^"']*)\1/g, (_q, _mark, path: string) => base(path))  // "/Applications/Google Chrome.app/…/Google Chrome" → Google Chrome
    .replace(/(?<=^|[\s=:])(?:\$\w+|~)?(?:\/[^\s"';&|]+)+/g, path => base(path))     // /long/path/chart.py → chart.py
    .replace(/\s+/g, ' ').trim().slice(0, 90)
  const m = /^(\w+)\s*([\s\S]*)$/.exec(text)
  if (!m) return { verb: 'Did', detail: text }
  const [, tool, rest] = m
  if (/^(Read|View)$/.test(tool)) return { verb: 'Read', detail: base(rest) }
  if (/^(Edit|MultiEdit|NotebookEdit)$/.test(tool)) return { verb: 'Edited', detail: base(rest) }
  if (tool === 'Write') return { verb: 'Wrote', detail: base(rest) }
  if (tool === 'edited') return { verb: 'Edited', detail: rest.split(', ').map(base).join(', ') }
  if (/^(Grep|Glob|LS|Search)$/.test(tool)) return { verb: 'Searched for', detail: rest ? `“${rest.slice(0, 40)}”` : 'files' }
  if (tool === 'Bash') return { verb: 'Ran', detail: tidy(rest.split('\n')[0]) + (rest.includes('\n') ? ' …' : '') }
  if (/^(TodoWrite|Task)$/.test(tool)) return { verb: 'Planned', detail: 'the next steps' }
  if (/^Web/.test(tool)) return { verb: 'Looked up', detail: rest.slice(0, 60) || 'something online' }
  return { verb: 'Ran', detail: tidy(text) }
}

/** The run's steps, with neighbours that did the same thing merged: "Read README.md, styles.css". */
export function stepSummary(lines: string[]) {
  const out: { verb: string; details: string[] }[] = []
  for (const line of lines) {
    const { verb, detail } = doneLabel(line)
    const last = out.at(-1)
    // The same step twice in a row (a retry) is one line; reads and edits in a row are one list.
    if (last && last.verb === verb && last.details.at(-1) === detail) continue
    if (last && last.verb === verb && (verb === 'Read' || verb === 'Edited') && last.details.length < 4) { if (!last.details.includes(detail)) last.details.push(detail) }
    else out.push({ verb, details: [detail] })
  }
  return out
}

const short = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

/** A tiny suspension bridge: its cables draw themselves, two headlights cross, water shimmers below. Still with reduced motion. */
function BridgeMark({ done }: { done: boolean }) {
  return <svg className={`run-mark${done ? ' done' : ''}`} viewBox="0 0 26 16" aria-hidden="true">
    <path className="run-mark-water" d="M0 15 Q3.25 14 6.5 15 T13 15 T19.5 15 T26 15 T32.5 15" />
    <path className="run-mark-cable" pathLength={100} d="M1 10 Q4.5 7.5 7 2.5 Q13 12 19 2.5 Q21.5 7.5 25 10" />
    <rect className="run-mark-tower" x={6.2} y={2} width={1.6} height={10.5} rx={.5} />
    <rect className="run-mark-tower" x={18.2} y={2} width={1.6} height={10.5} rx={.5} />
    {[9, 11, 13, 15, 17].map(x => <line key={x} className="run-mark-hanger" x1={x} y1={x === 13 ? 7.4 : x === 11 || x === 15 ? 6.6 : 5} x2={x} y2={11.6} />)}
    <line className="run-mark-deck" x1={0.5} y1={11.8} x2={25.5} y2={11.8} />
    {!done && <><circle className="run-mark-car a" cx={1.5} cy={11} r={1.1} /><circle className="run-mark-car b" cx={24.5} cy={11} r={1.1} /></>}
  </svg>
}

/**
 * The run's progress as one line, like a coding agent's "thinking" row: a small bridge, what the AI is doing now,
 * and how long it's been. The chevron opens the estimate and Stop.
 */
export function RunEstimate({ startedAt, finishedAt, who, agent, kind, steps, step, stop, log = [] }: {
  startedAt: number; finishedAt?: number; who: string; agent: string; kind: Kind; steps: number; step?: string; stop?: () => void
  /** The run's steps so far ("→ Read README.md"), summarized when the row is opened. */
  log?: string[]
}) {
  const [now, setNow] = useState(Date.now)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (finishedAt) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [finishedAt])
  const expected = estimate(who, agent, kind)
  const elapsed = Math.max(0, ((finishedAt ?? now) - startedAt) / 1000)
  const pct = finishedAt ? 100 : Math.min(95, progress(elapsed, expected.seconds, steps, expected.steps))
  const left = Math.max(expected.seconds - elapsed, expected.steps && steps < expected.steps ? (expected.steps - steps) * (elapsed / Math.max(steps, 1)) * 0.6 : 0)
  const over = !finishedAt && elapsed > expected.seconds * 1.15
  return <div className={`run-line${finishedAt ? ' done' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}
    aria-valuetext={finishedAt ? `Done in ${clock(elapsed)}` : step ?? 'Working'}>
    <button type="button" className="run-line-row" onClick={() => setOpen(v => !v)} aria-expanded={open} title={finishedAt ? undefined : 'Show the estimate'}>
      <BridgeMark done={Boolean(finishedAt)} />
      <span className="run-line-step">{finishedAt ? `Done · ${log.length} ${log.length === 1 ? 'step' : 'steps'}` : step ?? `${who} is working`}</span>
      <span className="run-line-time">{short(elapsed)}</span>
      <ChevronRight size={14} className={`run-line-chevron${open ? ' open' : ''}`} />
    </button>
    {open && <div className="run-line-more">
      {!finishedAt && <div className="run-line-stats">
        <span className="run-line-bar" aria-hidden="true"><i style={{ width: `${Math.round(pct)}%` }} /></span>
        <b>{Math.round(pct)}%</b>
        <span>{over ? 'Taking longer than usual' : `about ${clock(left)} left`}</span>
        <small title={expected.runs ? `From ${who}'s last ${expected.runs} similar replies on this Mac` : 'No similar replies yet, so this is a rough guess'}>
          {expected.runs ? `${kind === 'question' ? 'answers' : 'changes'} usually take ${clock(expected.seconds)}` : 'first estimate'}</small>
        {stop && <button type="button" className="est-stop" onClick={stop}>Stop</button>}
      </div>}
      {log.length > 0 ? <ol className="run-line-log">
        {stepSummary(log).map((item, i, all) => <li key={i} className={!finishedAt && i === all.length - 1 ? 'now' : undefined}>
          <span className="run-line-verb">{item.verb}</span> <span className="run-line-detail">{item.details.join(', ')}</span>
          {!finishedAt && i === all.length - 1 && <em>now</em>}
        </li>)}
      </ol> : <p className="run-line-empty">{finishedAt ? 'No steps were recorded.' : 'Reading your message…'}</p>}
    </div>}
  </div>
}
