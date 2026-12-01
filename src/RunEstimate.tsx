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
  const m = /^(\w+)\s*(.*)$/.exec(text)
  if (!m) return text
  const [, tool, rest] = m
  if (/^(Read|View)$/.test(tool)) return `Reading ${file(rest) ?? 'files'}`
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) return `Editing ${file(rest) ?? 'files'}`
  if (/^(Grep|Glob|LS|Search)$/.test(tool)) return 'Looking through the code'
  if (tool === 'Bash') return `Running ${rest}`
  if (tool === 'edited') return `Editing ${rest.split(', ').map(file).join(', ')}`
  if (/^(TodoWrite|Task)$/.test(tool)) return 'Planning'
  if (/^Web/.test(tool)) return 'Looking something up'
  return `Running ${text}`
}

// The bridge in the bar: deck from x 10 to 290, towers at 80 and 220, main cable sagging to y 32.
const cableY = (x: number) => x < 80 ? 36 - ((x - 10) / 70) * 24 : x > 220 ? 12 + ((x - 220) / 70) * 24 : 32 - 20 * ((x - 150) / 70) ** 2
const hangers = Array.from({ length: 13 }, (_, i) => 90 + i * 10)

/** A bridge that builds itself as the reply comes in, with the percentage, time left, and what the AI is doing. */
export function RunEstimate({ startedAt, finishedAt, who, agent, kind, steps, step, stop }: {
  startedAt: number; finishedAt?: number; who: string; agent: string; kind: Kind; steps: number; step?: string; stop?: () => void
}) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (finishedAt) return
    const timer = window.setInterval(() => setNow(Date.now()), 200)
    return () => window.clearInterval(timer)
  }, [finishedAt])
  const expected = estimate(who, agent, kind)
  const elapsed = Math.max(0, ((finishedAt ?? now) - startedAt) / 1000)
  const pct = finishedAt ? 100 : Math.min(95, progress(elapsed, expected.seconds, steps, expected.steps))
  const left = Math.max(expected.seconds - elapsed, expected.steps && steps < expected.steps ? (expected.steps - steps) * (elapsed / Math.max(steps, 1)) * 0.6 : 0)
  const front = 10 + (280 * pct) / 100
  const over = !finishedAt && elapsed > expected.seconds * 1.15
  return <div className={`run-estimate${finishedAt ? ' done' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}
    aria-valuetext={finishedAt ? `Done in ${clock(elapsed)}` : `${Math.round(pct)}%`}>
    <svg viewBox="0 0 300 54" aria-hidden="true">
      <path className="est-water" d="M0 47 Q 25 44 50 47 T 100 47 T 150 47 T 200 47 T 250 47 T 300 47 T 350 47" />
      <line className="est-plan" x1="10" y1="40" x2="290" y2="40" />
      {[80, 220].map(x => <g key={x} className={`est-tower${front >= x - 6 ? ' up' : ''}`} style={{ transformOrigin: `${x}px 44px` }}>
        <rect x={x - 3.5} y={10} width={2.4} height={34} /><rect x={x + 1.1} y={10} width={2.4} height={34} /><rect x={x - 4.5} y={9} width={9} height={2.2} />
      </g>)}
      <path className="est-cable" pathLength={100} strokeDasharray="100" strokeDashoffset={100 - pct} d="M10 36 Q45 26 80 12 Q150 52 220 12 Q255 26 290 36" />
      {hangers.filter(x => x <= front).map(x => <line key={x} className="est-hanger" x1={x} y1={cableY(x)} x2={x} y2={40} />)}
      <line className="est-deck" x1="10" y1="40" x2={front} y2="40" />
      {!finishedAt && <><circle className="est-spark" cx={front} cy={40} r={3.2} /><circle className="est-spark-core" cx={front} cy={40} r={1.6} /></>}
      {finishedAt && <circle className="est-crossing" cx={10} cy={38} r={2} />}
    </svg>
    <div className="est-line">
      <b>{finishedAt ? 'Done' : `${Math.round(pct)}%`}</b>
      <span>{finishedAt ? `in ${clock(elapsed)}` : over ? `Taking longer than usual · ${clock(elapsed)}` : `About ${clock(left)} left`}</span>
      {!finishedAt && <small title={expected.runs ? `From ${who}'s last ${expected.runs} similar replies on this Mac` : 'No similar replies yet, so this is a rough guess'}>
        {expected.runs ? `${kind === 'question' ? 'Answers' : 'Changes'} usually take ${clock(expected.seconds)}` : 'First estimate'}
      </small>}
      {stop && !finishedAt && <button type="button" className="est-stop" onClick={stop}>Stop</button>}
    </div>
    {!finishedAt && step && <p className="est-step">{step}</p>}
  </div>
}
