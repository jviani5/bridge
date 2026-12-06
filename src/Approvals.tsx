import { openInPane, paneHandlers } from './SidePane'
import { ShieldCheck } from 'lucide-react'
import { isRisky, programName, programRule, programsIn, withoutHeredocs, type PendingApproval } from './AgentPanel'

const names: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', cursor: 'Cursor', copilot: 'Copilot', qwen: 'Qwen', antigravity: 'Antigravity' }

/** What approving means for each AI: Claude gets the exact commands; the others get a looser run, once. */
export function approvalFor(waiting: PendingApproval, how: 'once' | 'always' | 'remember' | 'network' | 'full' | 'cloud'): { allow?: string[]; grant?: 'network' | 'full' | 'cloud' } {
  // Read-only Google Cloud Storage downloads, for the next run only.
  if (waiting.cloud) return { grant: 'cloud' }
  // Claude: the programs in what it was refused (and, for this run, the exact lines too).
  // Risky ones (rm, sudo, curl…) never by program: only their exact lines, and only once.
  // Antigravity takes the same per-command rules (as command(<program>)) when it names what it was refused.
  if (waiting.agent === 'claude' || (waiting.agent === 'antigravity' && waiting.refused.length)) {
    // The programs shown on the card, plus everyday ones the lines use (cd, echo, which…): Claude's own list leaves those out.
    const programs = [...new Set(waiting.refused.flatMap(line => programsIn(line, true)))].filter(p => !isRisky(p))
    const rules = programs.map(programRule)
    return { allow: how === 'always' || how === 'remember' ? rules : [...rules, ...waiting.refused] }
  }
  if (waiting.agent === 'codex') return { grant: how === 'network' ? 'network' : 'full' }
  return { grant: 'full' }
}

export const programsFor = (waiting: PendingApproval) => [...new Set(waiting.refused.flatMap(line => programsIn(line)))]

/**
 * Above the box when the last reply was refused something: what exactly, and the approvals that fit that AI.
 * Approving re-sends your message with that permission; typing "yes, approved" does the same.
 */
export function ApprovalBar({ approval, approve, dismiss }: { approval: PendingApproval; approve: (how: 'once' | 'always' | 'remember' | 'network' | 'full' | 'cloud') => void; dismiss: () => void }) {
  const who = names[approval.agent] ?? approval.agent
  // Web addresses in what was refused open beside the chat, so you can see where it wanted to go before allowing it.
  const urls = [...new Set([...approval.refused, approval.blocked ?? ''].flatMap(line => withoutHeredocs(line).match(/https?:\/\/[^\s'"`<>)]+/g) ?? []))].slice(0, 3)
  const exact = [...approval.refused, ...(approval.blocked ? [approval.blocked] : [])].join('\n\n')
  if (approval.cloud) return <div className="approval-bar" role="status">
    <ShieldCheck size={15} />
    <div className="approval-text">
      <b>{who} needs your OK to download from Google Cloud</b>
      <small>{approval.agent === 'claude'
        ? 'Read-only, for one run: it can list Cloud Storage and copy files into this project with your gcloud sign-in. It can’t upload, delete or change anything in the cloud, and every other gcloud command stays blocked.'
        : `For one run, ${who} works without its sandbox so gcloud can use your sign-in and the internet. It’s told to only list and download from Cloud Storage, but unlike Claude nothing else enforces that; choose Claude for a strict read-only pull.`} The commands it wants are in its reply above.</small>
    </div>
    <div className="approval-actions">
      <button type="button" className="button primary" onClick={() => approve('cloud')}>Allow downloads and retry</button>
      <button type="button" className="button subtle" onClick={dismiss}>Not now</button>
    </div>
  </div>
  return <div className="approval-bar" role="status">
    <ShieldCheck size={15} />
    <div className="approval-text">
      {approval.refused.length > 0
        ? <><b>{approval.finished ? `${who} finished, but wasn’t allowed` : `${who} needs your OK to run`}</b>{(programsFor(approval).length ? programsFor(approval) : approval.refused).slice(0, 4).map(program => <code key={program} className={isRisky(program) ? 'risky' : undefined} title={isRisky(program) ? `${programName(program)} can delete or send things: approving allows only the exact command, once.\n\n${approval.refused.join('\n')}` : approval.refused.join('\n')}>{programName(program)}</code>)}</>
        : <><b>{who} was blocked</b><code title={approval.blocked}>{approval.blocked?.replace(/ couldn't reach.*$/, '')}</code><span>{/couldn't reach the internet/.test(approval.blocked ?? '') ? 'couldn’t reach the internet. If its sandbox blocked it, allow internet access and try again.' : ''}</span></>}
      {urls.length > 0 && <span className="approval-links">{urls.map(url => <a key={url} href={url} className="pane-link" title={`${url}\nOpen beside the chat to check it first`} {...paneHandlers({ kind: 'web', url })}>{url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 48)}</a>)}</span>}
      <small>{approval.finished ? (programsFor(approval).some(p => !isRisky(p)) ? 'It worked around it. Allow these so it can use them next time, or run your message again with them.' : 'It worked around it. This can delete or overwrite things, so it\'s only ever allowed once, for one run.') : 'Approve to run your message again with it, or reply “yes, approved”.'} <button type="button" className="text-link" onClick={() => openInPane({ kind: 'text', title: `What ${who} asked to run`, text: exact })}>See the exact {approval.refused.length > 1 ? 'commands' : 'command'}</button></small>
    </div>
    <div className="approval-actions">
      {approval.agent === 'claude' && approval.finished && programsFor(approval).some(p => !isRisky(p)) && <>
        <button type="button" className="button primary" onClick={() => approve('remember')} title={programsFor(approval).filter(p => !isRisky(p)).map(programName).join(', ')}>Allow next time</button>
        <button type="button" className="button subtle" onClick={() => approve('once')}>Retry with them</button>
      </>}
      {approval.agent === 'claude' && approval.finished && !programsFor(approval).some(p => !isRisky(p)) &&
        <button type="button" className="button primary" onClick={() => approve('once')} title="Allows exactly what was refused, for one run">Retry with it once</button>}
      {approval.agent === 'claude' && !approval.finished && <>
        <button type="button" className="button primary" onClick={() => approve('once')}>Allow and retry</button>
        <button type="button" className="button subtle" onClick={() => approve('always')} title={programsFor(approval).map(programName).join(', ')}>Always allow here</button>
      </>}
      {approval.agent === 'codex' && <>
        <button type="button" className="button primary" onClick={() => approve('network')}>Allow internet and retry</button>
        <button type="button" className="button subtle" onClick={() => approve('full')} title="Runs once without Codex's sandbox: it can change any file this Mac lets you change">Full access, once</button>
      </>}
      {approval.agent !== 'claude' && approval.agent !== 'codex' && <button type="button" className="button primary" onClick={() => approve('full')}>Allow and retry</button>}
      <button type="button" className="button subtle" onClick={dismiss}>{approval.finished ? 'Dismiss' : 'Not now'}</button>
    </div>
  </div>
}
