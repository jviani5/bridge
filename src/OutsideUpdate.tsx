import { RefreshCw } from 'lucide-react'

export type OutsideTurn = { source: string; at: string; prompt: string; reply: string }
export type OutsideState = { files: string[]; commits: number; branch: string; turns: OutsideTurn[]; since: string; private: boolean }

/**
 * Shown when Bridge comes back to the front and the project folder has work from outside it: files changed by
 * hand or by Claude Code / Codex, commits not on GitHub, or new conversations there. One click takes it all in.
 */
export function OutsideUpdate({ state, name, busy, update, later }: { state: OutsideState; name: string; busy: boolean; update: () => void; later: () => void }) {
  const sources = [...new Set(state.turns.map(t => t.source))]
  const lines = [
    state.files.length ? `${state.files.length} ${state.files.length === 1 ? 'file' : 'files'} changed (${state.files.slice(0, 3).map(f => f.split('/').at(-1)).join(', ')}${state.files.length > 3 ? '…' : ''})` : '',
    state.commits ? `${state.commits} ${state.commits === 1 ? 'commit' : 'commits'} not on GitHub yet` : '',
    state.turns.length ? `${state.turns.length} ${state.turns.length === 1 ? 'prompt' : 'prompts'} in ${sources.join(' and ')}` : '',
  ].filter(Boolean)
  return <div className="outside-shade" role="presentation">
    <section className="outside-update" role="dialog" aria-modal="true" aria-labelledby="outside-title">
      <h2 id="outside-title">Update Bridge with your outside work?</h2>
      <p className="muted">Since you were last here, {name} changed outside Bridge:</p>
      <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>
      <p className="outside-what">Updating saves and backs up the changes to GitHub (never <code>.bridge/secrets.env</code>), brings them into Bridge’s chat{state.turns.length ? ', sorts the conversation into components,' : ''} and refreshes the overview.</p>
      <div className="outside-actions">
        <button type="button" className="button subtle" onClick={later} disabled={busy}>Not now</button>
        <button type="button" className="button primary" onClick={update} disabled={busy}>{busy ? <><RefreshCw size={14} className="spin" /> Updating…</> : 'Update Bridge'}</button>
      </div>
    </section>
  </div>
}
