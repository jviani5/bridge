import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'

interface Window { label: string; used: number; resets_at: number | null }
interface AgentUsage { agent: string; windows: Window[]; at: number }

const names: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }

function span(seconds: number) {
  const m = Math.max(0, Math.round(seconds / 60))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

/** How much of each AI plan's limits is used: Claude from Bridge's own runs, Codex from its session logs. */
export function UsageBars() {
  const [usage, setUsage] = useState<AgentUsage[]>([])
  const [checking, setChecking] = useState(false)
  // Why Claude's usage couldn't be read: missing CLI, signed out, or signed in without plan usage.
  const [error, setError] = useState<{ kind: string; text: string }>()
  const [, tick] = useState(0)
  const load = () => invoke<AgentUsage[]>('agent_usage').then(setUsage).catch(() => {})
  useEffect(() => {
    void load()
    const stop = listen('usage-changed', () => void load())
    // Every prompt refreshes the bars, and so does coming back to Bridge (checking Claude after 15 minutes) the bars. Claude's own numbers only arrive with a
    // message, so when they're more than a few minutes old a tiny check runs, at most once every 3 minutes.
    let lastCheck = 0
    const refresh = async (maxAge: number) => {
      const fresh = await invoke<AgentUsage[]>('agent_usage').catch(() => [] as AgentUsage[])
      setUsage(fresh)
      const claude = fresh.find(u => u.agent === 'claude')
      if (claude && Date.now() / 1000 - claude.at > maxAge && Date.now() - lastCheck > 180_000) {
        lastCheck = Date.now()
        void invoke('agent_usage_check').then(() => load()).catch(() => undefined)
      }
    }
    const prompted = () => void refresh(180)
    window.addEventListener('bridge:prompted', prompted)
    const exited = listen('agent-exit', () => void load())
    const focused = () => { if (document.visibilityState === 'visible') void refresh(900) }
    window.addEventListener('focus', focused)
    const timer = setInterval(() => { tick(t => t + 1); void load() }, 60_000)
    return () => { clearInterval(timer); void stop.then(off => off()); void exited.then(off => off()); window.removeEventListener('bridge:prompted', prompted); window.removeEventListener('focus', focused) }
  }, [])
  async function check() {
    setChecking(true); setError(undefined)
    try { await invoke('agent_usage_check'); await load() } catch (e) {
      const [kind, text] = String(e).includes('|') ? String(e).split('|', 2) : ['unavailable', String(e)]
      setError({ kind, text })
    } finally { setChecking(false) }
  }
  const now = Date.now() / 1000
  const claude = usage.find(u => u.agent === 'claude')
  return <section className="usage" aria-label="AI plan usage">
    {usage.map(u => <div key={u.agent} className="usage-agent">
      <div className="usage-head">
        <strong>{names[u.agent] ?? u.agent}</strong>
        <small title={new Date(u.at * 1000).toLocaleString()}>{now - u.at < 120 ? 'just now' : `${span(now - u.at)} ago`}</small>
        {u.agent === 'claude' && <button className="usage-check" onClick={() => void check()} disabled={checking} title="Check Claude's usage now (sends one tiny message with its smallest model)" aria-label="Check Claude usage now"><RotateCw size={11} className={checking ? 'spin' : undefined} /></button>}
      </div>
      {u.windows.map(w => {
        const reset = w.resets_at !== null && w.resets_at <= now
        const used = reset ? 0 : w.used
        const level = used >= 90 ? 'high' : used >= 70 ? 'mid' : 'low'
        return <div key={w.label} className="usage-window" title={reset ? `${w.label} limit has reset since this report` : w.resets_at ? `${w.label} limit resets ${new Date(w.resets_at * 1000).toLocaleString()}` : w.label}>
          <span className="usage-label">{w.label}</span>
          <span className="usage-track"><i className={level} style={{ width: `${Math.max(used, 1.5)}%` }} /></span>
          <span className="usage-value">{reset ? 'reset' : `${Math.round(used)}%`}</span>
          {!reset && w.resets_at && <small className="usage-reset">resets in {span(w.resets_at - now)}</small>}
        </div>
      })}
    </div>)}
    {!claude && <button className="usage-empty" onClick={() => void check()} disabled={checking}>{checking ? 'Checking Claude…' : 'Show Claude usage'}</button>}
    {error && <div className="usage-error" role="status">
      <p>{error.text}</p>
      {error.kind === 'missing' && <button type="button" onClick={() => void openUrl('https://github.com/anthropics/claude-code')}>How to install</button>}
      {error.kind === 'signed-out' && <button type="button" onClick={() => void invoke('claude_sign_in').catch(e => setError({ kind: 'unavailable', text: String(e) }))}>Sign in</button>}
      <button type="button" onClick={() => void check()} disabled={checking}>{checking ? 'Checking…' : 'Try again'}</button>
    </div>}
  </section>
}
