import { invoke } from '@tauri-apps/api/core'
import { Check, Cpu, Download, LoaderCircle, Play } from 'lucide-react'
import { useEffect, useState } from 'react'
import { chooseModels, chosenModels, localJobs, restartLocalModel, useLocalModel } from './localModel'

/**
 * The local AI that labels, groups, names and judges what to keep, set up from the start screen:
 * whether Ollama is installed and running, which models Bridge uses, and one-click fixes when something's missing.
 */
type Status = { installed: boolean; running: boolean; models: string[]; chat: string; embed: string; chat_ready: boolean; embed_ready: boolean }
const isEmbedding = (name: string) => /embed|bge|minilm|e5-|gte/i.test(name)
const sizes: Record<string, string> = { 'qwen3:4b': '2.5 GB', 'nomic-embed-text': '270 MB' }

export function LocalSetup() {
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(false)
  const refresh = () => invoke<Status>('local_status').then(setStatus).catch(() => undefined)
  useEffect(() => { void refresh() }, [])
  async function act(label: string, work: () => Promise<unknown>) {
    setBusy(label); setError('')
    try { await work(); restartLocalModel() } catch (e) { setError(String(e)) } finally { setBusy(''); void refresh() }
  }
  if (!status) return null
  const chatModels = status.models.filter(m => !isEmbedding(m))
  const embedModels = status.models.filter(isEmbedding)
  const ready = status.running && status.chat_ready && status.embed_ready
  const missing = [!status.chat_ready && status.chat, !status.embed_ready && status.embed].filter(Boolean) as string[]
  const pick = (kind: 'chat' | 'embed', value: string) => void act('choose', () => chooseModels({ ...chosenModels(), [kind]: value }))

  // Working: one quiet line. Something to fix, or asked to change models: the full panel.
  const open = expanded || !ready
  return <section className={`local-setup${open ? '' : ' compact'}`} aria-label="Local AI">
    <header>
      <Cpu size={15} />
      <b>Local AI</b>
      <span className={`local-state ${ready ? 'ok' : 'off'}`}>{ready ? <><Check size={12} /> Connected</> : !status.installed ? 'Not installed' : !status.running ? 'Not running' : 'Model missing'}</span>
      {ready && !open && <span className="local-models-line">{status.chat} · {status.embed}</span>}
      {ready && <button type="button" className="local-change" onClick={() => setExpanded(v => !v)}>{open ? 'Done' : 'Change'}</button>}
    </header>
    {open && <p>Runs on this Mac through Ollama. It writes the overviews, labels and summaries, and finds what you tried before. Nothing leaves your computer.</p>}
    {!status.installed && <p className="local-step">Install Ollama from ollama.com, then come back here.</p>}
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
    {status.running && missing.map(model => <button key={model} type="button" className="button" disabled={Boolean(busy)} onClick={() => void act(`pull ${model}`, () => invoke('local_pull', { model }))}>
      {busy === `pull ${model}` ? <><LoaderCircle size={14} className="spin" /> Downloading {model}…</> : <><Download size={14} /> Download {model}{sizes[model] ? ` (${sizes[model]})` : ''}</>}
    </button>)}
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
