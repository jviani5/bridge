import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Check, ExternalLink, Github } from 'lucide-react'
import { useEffect, useState } from 'react'
import { LocalSetup } from './LocalSetup'

type Local = { installed: boolean; running: boolean; chat_ready: boolean; embed_ready: boolean }
type Account = { cli: boolean; user: string | null }

/**
 * Shown at launch when either of the two things most of Bridge depends on isn't ready: the local AI (overviews,
 * sorting, answers from memory) and GitHub (backups and bringing work back). "Set up later" hides it until the
 * next launch; it closes by itself once both are ready.
 */
export function SetupGate() {
  const [local, setLocal] = useState<Local>()
  const [account, setAccount] = useState<Account>()
  const [later, setLater] = useState(false)
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const check = () => {
      void invoke<Local>('local_status').then(setLocal).catch(() => undefined)
      void invoke<Account>('github_account').then(setAccount).catch(() => undefined)
    }
    check()
    const timer = window.setInterval(check, 5000)
    window.addEventListener('focus', check)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', check) }
  }, [])
  const localReady = Boolean(local?.running && local.chat_ready && local.embed_ready)
  const githubReady = Boolean(account?.user)
  // Installed but not running yet means Bridge is still starting Ollama itself: wait for it rather than ask.
  const starting = Boolean(local?.installed && !local.running)
  const [waited, setWaited] = useState(false)
  useEffect(() => { const timer = window.setTimeout(() => setWaited(true), 20_000); return () => window.clearTimeout(timer) }, [])
  const checked = local !== undefined && account !== undefined && (!starting || waited)
  // Decided once per launch: open only if you have something to do (install, download, sign in).
  const [decided, setDecided] = useState(false)
  useEffect(() => {
    if (!checked || decided) return
    setDecided(true)
    if (!later && (!localReady || !githubReady)) setShown(true)
  }, [checked, waited])
  if (!shown || later) return null
  const done = localReady && githubReady
  return <div className="outside-shade setup-gate-shade" role="presentation">
    <section className="outside-update setup-gate" role="dialog" aria-modal="true" aria-labelledby="setup-gate-title">
      <h2 id="setup-gate-title">Connect Ollama and GitHub</h2>
      <p className="muted">To use everything in Bridge, connect these two free tools. Each takes a couple of minutes, once; Bridge checks again on its own as you go.</p>
      <div className={`setup-gate-step${localReady ? ' ok' : ''}`}>
        <h3>{localReady ? <Check size={15} /> : <span className="setup-gate-n">1</span>} Ollama: the local AI</h3>
        <p>Writes each project's overview, sorts your work into components and answers questions from memory, free and on this Mac. {!localReady && 'How: install Ollama and open it once, then download its two models below.'}</p>
        {!localReady && <LocalSetup />}
      </div>
      <div className={`setup-gate-step${githubReady ? ' ok' : ''}`}>
        <h3>{githubReady ? <Check size={15} /> : <span className="setup-gate-n">2</span>} GitHub {githubReady && <small>signed in as {account?.user}</small>}</h3>
        <p>Backs up every change and lets you bring back any earlier work, even from another Mac. {!githubReady && 'How: install the GitHub CLI, then sign in once.'}</p>
        {account && !account.cli && <div className="github-step">
          <span>Install the GitHub CLI, which Bridge uses to sign in and push.</span>
          <button type="button" className="button" onClick={() => void openUrl('https://cli.github.com')}><ExternalLink size={14} /> Get it</button>
        </div>}
        {account?.cli && !account.user && <div className="github-step">
          <span>Sign in: Terminal opens GitHub's own sign-in in your browser.</span>
          <button type="button" className="button" onClick={() => void invoke('github_sign_in')}><Github size={14} /> Sign in</button>
        </div>}
      </div>
      <div className="outside-actions">
        {!done && <button type="button" className="button subtle" onClick={() => setLater(true)}>Set up later</button>}
        <button type="button" className="button primary" disabled={!done} onClick={() => setLater(true)}>{done ? 'Start using Bridge' : 'Waiting for setup…'}</button>
      </div>
    </section>
  </div>
}
