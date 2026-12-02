import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Check, Cpu, Download, ExternalLink, LoaderCircle, Play, RotateCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { chooseModels, chosenModels, localJobs, restartLocalModel, useLocalModel } from './localModel'

/**
 * The local AI that labels, groups, names and judges what to keep, set up from the start screen:
 * whether Ollama is installed and running, which models Bridge uses, and one-click fixes when something's missing.
 */
type Status = { installed: boolean; running: boolean; models: string[]; chat: string; embed: string; chat_ready: boolean; embed_ready: boolean }
const isEmbedding = (name: string) => /embed|bge|minilm|e5-|gte/i.test(name)
const sizes: Record<string, number> = { 'qwen3:4b': 2.5, 'nomic-embed-text': 0.27, 'all-minilm': 0.046 }
const gb = (bytes: number) => bytes < 1e9 ? `${Math.max(1, Math.round(bytes / 1e6))} MB` : `${(bytes / 1e9).toFixed(1)} GB`
type Pull = { model: string; status?: string; completed?: number; total?: number }

export function LocalSetup() {
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [pull, setPull] = useState<Pull>()
  // Setup finished while you watched: say so, once, before the panel folds into its quiet line.
  const [justReady, setJustReady] = useState(false)
  const wasReady = useRef<boolean | undefined>(undefined)
  // Only a step you had to take (install Ollama, download the models) earns the "ready" note; Bridge starting
  // Ollama on its own at launch doesn't.
  const neededYou = useRef(false)
  const refresh = () => invoke<Status>('local_status').then(next => {
    const ready = next.running && next.chat_ready && next.embed_ready
    if (!next.installed || (next.running && !ready)) neededYou.current = true
    if (wasReady.current === false && ready && neededYou.current) setJustReady(true)
    wasReady.current = ready
    setStatus(next)
  }).catch(() => undefined)
  useEffect(() => {
    void refresh()
    // While something's missing, look again every few seconds and whenever Bridge comes back to the front,
    // so installing Ollama elsewhere shows up here without a click.
    const timer = window.setInterval(() => { if (!wasReady.current) void refresh() }, 4000)
    window.addEventListener('focus', refresh)
    const unlisten = listen<Pull>('local-pull', event => setPull(event.payload))
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); void unlisten.then(off => off()) }
  }, [])
  async function act(label: string, work: () => Promise<unknown>) {
    setBusy(label); setError('')
    try { await work(); restartLocalModel() } catch (e) { setError(String(e)) } finally { setBusy(''); setPull(undefined); void refresh() }
  }
  if (!status) return null
  const chatModels = status.models.filter(m => !isEmbedding(m))
  const embedModels = status.models.filter(isEmbedding)
  const ready = status.running && status.chat_ready && status.embed_ready
  const missing = [!status.chat_ready && status.chat, !status.embed_ready && status.embed].filter(Boolean) as string[]
  const pick = (kind: 'chat' | 'embed', value: string) => void act('choose', () => chooseModels({ ...chosenModels(), [kind]: value }))

  // Working: one quiet line. Something to fix, or asked to change models: the full panel.
  const open = expanded || !ready || justReady
  const total = missing.reduce((sum, model) => sum + (sizes[model] ?? 0), 0)
  const percent = pull?.total ? Math.min(100, Math.round(100 * (pull.completed ?? 0) / pull.total)) : undefined
  return <section className={`local-setup${open ? '' : ' compact'}`} aria-label="Local AI">
    <header>
      <Cpu size={15} />
      <b>Local AI</b>
      <span className={`local-state ${ready ? 'ok' : 'off'}`}>{ready ? <><Check size={12} /> Connected</> : !status.installed ? 'Not installed' : !status.running ? 'Not running' : 'Model missing'}</span>
      {ready && !open && <span className="local-models-line">{status.chat} · {status.embed}</span>}
      {ready && <button type="button" className="local-change" onClick={() => setExpanded(v => !v)}>{open ? 'Done' : 'Change'}</button>}
    </header>
    {open && <p>Runs on this Mac through Ollama. It writes the overviews, labels and summaries, and finds what you tried before. Nothing leaves your computer.</p>}
    {justReady && <p className="local-done" role="status"><Check size={14} /> Local AI is ready. Bridge starts it on its own from now on.</p>}
    {!status.installed && <div className="local-step">
      <span><b>Step 1 of 2.</b> Install Ollama (free), open it once, then come back. Bridge notices on its own.</span>
      <button type="button" className="button" onClick={() => void openUrl('https://ollama.com/download')}><ExternalLink size={14} /> Download Ollama</button>
    </div>}
    {status.installed && !status.running && <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void act('start', () => invoke('local_start'))}>
      {busy === 'start' ? <LoaderCircle size={14} className="spin" /> : <Play size={14} />} Start Ollama</button>}
    {open && status.running && <div className="local-models">
      <label><span>Writing model</span>
        <select value={status.chat} disabled={Boolean(busy)} onChange={event => pick('chat', event.target.value)}>
          {[...new Set([status.chat, ...chatModels])].map(m => <option key={m} value={m}>{m}{status.models.includes(m) || status.models.includes(`${m}:latest`) ? '' : ' (not downloaded)'}</option>)}
        </select>
        <small>Labels, summaries, names, and what to keep</small>
      </label>
      <label><span>Matching model</span>
        <select value={status.embed} disabled={Boolean(busy)} onChange={event => pick('embed', event.target.value)}>
          {[...new Set([status.embed, ...embedModels])].map(m => <option key={m} value={m}>{m}{status.models.some(n => n === m || n === `${m}:latest`) ? '' : ' (not downloaded)'}</option>)}
        </select>
        <small>Grouping prompts and search</small>
      </label>
    </div>}
    {status.running && missing.length > 0 && <div className="local-step">
      <span><b>Step 2 of 2.</b> Download {missing.length === 1 ? 'the small model' : 'the two small models'} Bridge uses ({missing.join(' and ')}{total ? `, about ${total < 1 ? `${Math.round(total * 1000)} MB` : `${total.toFixed(1)} GB`}` : ''}).</span>
      {busy === 'pull'
        ? <div className="local-progress" role="progressbar" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
            <span>{pull?.model ?? missing[0]} · {pull?.total ? `${gb(pull.completed ?? 0)} of ${gb(pull.total)}` : (pull?.status ?? 'starting')}</span>
            <i style={{ width: `${percent ?? 2}%` }} />
          </div>
        : <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void act('pull', async () => { for (const model of missing) await invoke('local_pull', { model }) })}>
            {error ? <><RotateCw size={14} /> Try again</> : <><Download size={14} /> Download models</>}</button>}
    </div>}
    {error && <p className="local-error" role="alert">{error}</p>}
  </section>
}

/** A line in the sidebar while the local AI is on a long job, so a slow search or answer isn't a mystery. */
export function LocalBusy() {
  useLocalModel()
  const jobs = localJobs()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!jobs.length) return
    const timer = window.setInterval(() => tick(n => n + 1), 1000)
    return () => window.clearInterval(timer)
  }, [jobs.length])
  if (!jobs.length) return null
  const job = jobs[0]
  const seconds = Math.round((Date.now() - job.started) / 1000)
  return <div className="local-busy" role="status" title="Quick steps don't wait for this: search and sending carry on, using keywords until it's done.">
    <span className="local-busy-head"><LoaderCircle size={12} className="spin" aria-hidden="true" /><b>Local AI is working</b>
      <small>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</small></span>
    <span className="local-busy-task">{job.label}{jobs.length > 1 ? ` (+${jobs.length - 1} more)` : ''}</span>
  </div>
}
