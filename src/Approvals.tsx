import { openInPane, paneHandlers } from './SidePane'
import { ShieldCheck } from 'lucide-react'
import { isRisky, programName, programRule, programsIn, withoutHeredocs, type PendingApproval } from './AgentPanel'

const names: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', cursor: 'Cursor', copilot: 'Copilot' }

/** What approving means for each AI: Claude gets the exact commands; the others get a looser run, once. */
export function approvalFor(waiting: PendingApproval, how: 'once' | 'always' | 'remember' | 'network' | 'full'): { allow?: string[]; grant?: 'network' | 'full' } {
  // Claude: the programs in what it was refused (and, for this run, the exact lines too).
  // Risky ones (rm, sudo, curl…) never by program: only their exact lines, and only once.
  if (waiting.agent === 'claude') { const rules = programsFor(waiting).filter(p => !isRisky(p)).map(programRule); return { allow: how === 'always' || how === 'remember' ? rules : [...rules, ...waiting.refused] } }
  if (waiting.agent === 'codex') return { grant: how === 'network' ? 'network' : 'full' }
  return { grant: 'full' }
}

export const programsFor = (waiting: PendingApproval) => [...new Set(waiting.refused.flatMap(programsIn))]

/**
 * Above the box when the last reply was refused something: what exactly, and the approvals that fit that AI.
 * Approving re-sends your message with that permission; typing "yes, approved" does the same.
 */
export function ApprovalBar({ approval, approve, dismiss }: { approval: PendingApproval; approve: (how: 'once' | 'always' | 'remember' | 'network' | 'full') => void; dismiss: () => void }) {
  const who = names[approval.agent] ?? approval.agent
  // Web addresses in what was refused open beside the chat, so you can see where it wanted to go before allowing it.
  const urls = [...new Set([...approval.refused, approval.blocked ?? ''].flatMap(line => withoutHeredocs(line).match(/https?:\/\/[^\s'"`<>)]+/g) ?? []))].slice(0, 3)
  const exact = [...approval.refused, ...(approval.blocked ? [approval.blocked] : [])].join('\n\n')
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
