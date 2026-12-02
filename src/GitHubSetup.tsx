import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { ExternalLink, Github, LoaderCircle, X } from 'lucide-react'
import { useEffect, useState } from 'react'

type State = { cli: boolean; user: string | null; remote: string | null; suggested: string }

/**
 * What "Not on GitHub" opens: whether the GitHub CLI is installed and signed in, then a choice between creating a
 * new repository (private unless you say otherwise) and connecting one you already have. Nothing happens without a click.
 */
export function GitHubSetup({ workspace, project, close, connected }: { workspace: string; project: string; close: () => void; connected: (name: string) => void }) {
  const [state, setState] = useState<State>()
  const [name, setName] = useState('')
  const [existing, setExisting] = useState('')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    const check = () => void invoke<State>('github_state', { workspace, project }).then(next => {
      setState(next); setName(current => current || next.suggested)
    }).catch(error => setError(String(error)))
    check()
    // Installing the CLI or signing in happens elsewhere: look again when Bridge comes back to the front.
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [workspace, project])
  async function act(label: string, work: () => Promise<string>) {
    setBusy(label); setError('')
    try { connected(await work()) } catch (e) { setError(String(e)) } finally { setBusy('') }
  }
  return <div className="outside-shade" role="presentation" onClick={event => { if (event.target === event.currentTarget) close() }}>
    <section className="outside-update github-setup" role="dialog" aria-modal="true" aria-labelledby="github-title">
      <button type="button" className="icon-button github-close" aria-label="Close" onClick={close}><X size={14} /></button>
      <h2 id="github-title"><Github size={18} /> Back this project up to GitHub</h2>
      <p className="muted">Every change Bridge makes is then saved to GitHub and put into main. Secrets in <code>.bridge/secrets.env</code> never leave this Mac.</p>
      {!state ? <p className="muted github-checking"><LoaderCircle size={14} className="spin" /> Checking GitHub…</p>
        : !state.cli ? <div className="github-step">
            <span><b>Install the GitHub CLI</b>, which Bridge uses to sign in and push. Come back when it's installed.</span>
            <button type="button" className="button primary" onClick={() => void openUrl('https://cli.github.com')}><ExternalLink size={14} /> Get it</button>
          </div>
        : !state.user ? <div className="github-step">
            <span><b>Sign in to GitHub.</b> Terminal opens GitHub's own sign-in in your browser; come back here when it says you're signed in.</span>
            <button type="button" className="button primary" onClick={() => void invoke('github_sign_in').catch(e => setError(String(e)))}>Sign in</button>
          </div>
        : <>
            <p className="github-user">Signed in as <b>{state.user}</b>{state.remote ? <> · now connected to <b>{state.remote}</b></> : null}</p>
            <form className="github-choice" onSubmit={event => { event.preventDefault(); void act('create', () => invoke<string>('github_create', { workspace, project, name, public: visibility === 'public' })) }}>
              <strong>Create a new repository</strong>
              <div className="github-row">
                <span className="github-owner">{state.user} /</span>
                <input value={name} onChange={event => setName(event.target.value)} aria-label="Repository name" spellCheck={false} />
                <select value={visibility} onChange={event => setVisibility(event.target.value as 'private' | 'public')} aria-label="Who can see it">
                  <option value="private">Private</option>
                  <option value="public">Public</option>
                </select>
              </div>
              <button type="submit" className="button primary" disabled={Boolean(busy) || !name.trim()}>{busy === 'create' ? <><LoaderCircle size={14} className="spin" /> Creating…</> : 'Create and back up'}</button>
            </form>
            <form className="github-choice" onSubmit={event => { event.preventDefault(); void act('connect', () => invoke<string>('github_connect', { workspace, project, repository: existing })) }}>
              <strong>Or connect one you already have</strong>
              <div className="github-row">
                <input value={existing} onChange={event => setExisting(event.target.value)} placeholder="owner/name or its GitHub address" aria-label="Existing repository" spellCheck={false} />
              </div>
              <button type="submit" className="button subtle" disabled={Boolean(busy) || !existing.trim()}>{busy === 'connect' ? <><LoaderCircle size={14} className="spin" /> Connecting…</> : 'Connect'}</button>
            </form>
          </>}
      {error && <p className="local-error" role="alert">{error}</p>}
    </section>
  </div>
}
