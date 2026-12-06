import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Bot, Check, Play, Square, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Graph, KnowledgeNode } from './model'
import { RunEstimate, kindOf, recordDuration, stepLabel, type Kind } from './RunEstimate'

export interface AgentInfo { id: string; name: string; path: string | null }
export interface CompletionNotice {
  id: string
  workspace: string
  node: string | null
  scope?: string
  component?: string | null
  chapter?: string
  title: string
  agent: string
}
const AGENT_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini', copilot: 'Copilot', qwen: 'Qwen', antigravity: 'Antigravity' }
const noticeKey = 'thoughtweb.agent-completions.v1'
let notices: CompletionNotice[] = []
try { notices = JSON.parse(localStorage.getItem(noticeKey) ?? 'null') ?? [] } catch { /* Start with an empty inbox. */ }
export const completionNotices = () => notices
function saveNotices(next: CompletionNotice[]) {
  notices = next
  try { localStorage.setItem(noticeKey, JSON.stringify(next)) } catch { /* Keep notices visible for this session. */ }
  version++
  listeners.forEach(listener => listener())
}
export function dismissCompletion(id: string) {
  saveNotices(notices.filter(notice => notice.id !== id))
}
interface Run { allowed?: string[]; instruction?: string; refused?: string[]; blocked?: string; cloud?: boolean; sessionOnly?: boolean; kind?: Kind; startedAt?: number; finishedAt?: number; id: string; node: string; agent: string; lines: string[]; running: boolean; status: string; reply: string; replyBlock?: { id: string; start: number }; succeeded?: boolean; commit?: string; storageKey?: string; destination?: CompletionNotice; worktree?: string }

// Runs outlive the inspector, so keep them in a module-level store keyed by node.
const runs = new Map<string, Run>()
const listeners = new Set<() => void>()
let version = 0
function update(nodeKey: string, change: (run: Run) => Run) {
  const run = runs.get(nodeKey)
  if (!run) return
  const next = change(run)
  runs.set(nodeKey, next)
  if (next.storageKey && (next.reply !== run.reply || next.status !== run.status || next.running !== run.running)) saveReply(next)
  version++
  listeners.forEach(listener => listener())
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
/** Re-renders the caller whenever any run changes. */
export const useRuns = () => useSyncExternalStore(subscribe, () => version)
function saveReply(run: Run) {
  if (!run.storageKey || run.sessionOnly) return
  const { id, node, agent, running, status, reply, succeeded, commit, startedAt, finishedAt, kind } = run
  const steps = run.lines.filter(line => line.startsWith('→')).length
  try {
    localStorage.setItem(run.storageKey, JSON.stringify({ id, node, agent, running, status, reply, succeeded, commit, startedAt, finishedAt, kind, steps }))
  } catch (error) {
    console.error('Could not save the local conversation reply.', error)
  }
}

/** Reopen saved replies without treating the previous app process as a live run. */
export function agentRun(workspace: string, node: string, storageKey?: string): Run | undefined {
  const live = runs.get(`${workspace}/${node}`)
  if (live && (!storageKey || live.storageKey === storageKey)) return live
  if (!storageKey) return undefined
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Run | null
    if (saved?.node !== node) return undefined
    return { ...saved, lines: [], running: false, status: saved.running ? 'Interrupted when Bridge closed.' : saved.status }
  } catch { return undefined }
}
/** Node IDs in a workspace that have an agent working right now. */
export function runningNodes(workspace: string) {
  return new Set([...runs.entries()].filter(([key, run]) => run.running && key.startsWith(`${workspace}/`)).map(([, run]) => run.node))
}
export const listAgents = () => invoke<AgentInfo[]>('agent_list')
/** Every AI coding tool on this Mac, with what's missing for the ones Bridge can run. */
export const scanTools = () => invoke<{ id: string; name: string; state: 'ready' | 'needs-agent' | 'detected'; found: string[]; hint: string }[]>('agent_scan')
/** Which agent a proposal belongs to, judged by its title. */
export function agentFor(node: KnowledgeNode) {
  return /codex/i.test(node.title) ? 'codex' : /cursor/i.test(node.title) ? 'cursor' : /antigravity/i.test(node.title) ? 'antigravity' : /gemini/i.test(node.title) ? 'gemini' : /copilot/i.test(node.title) ? 'copilot' : /qwen/i.test(node.title) ? 'qwen' : /claude/i.test(node.title) ? 'claude' : null
}

/** Claude Code model alias implied by a label such as "Morgan · Claude Opus 5.5". */
export function modelFor(node: KnowledgeNode) {
  return agentFor(node) === 'claude' ? (/opus/i.test(node.title) ? 'opus' : /sonnet/i.test(node.title) ? 'sonnet' : /haiku/i.test(node.title) ? 'haiku' : null) : null
}

export interface RunRequest { allow?: string[]; grant?: 'network' | 'full' | 'cloud'; workspace: string; node: KnowledgeNode; agent: string; project: string; branch: string; instruction: string; model?: string; historyIndex?: string; base?: string; context?: string; draft?: boolean; sessionOnly?: boolean; storageKey?: string; destination?: Pick<CompletionNotice, 'node' | 'title' | 'agent' | 'scope' | 'component' | 'chapter'> }
/** Starts an agent run and tracks it so any view of the node can show its progress. */
export async function startRun({ workspace, node, agent, project, branch, instruction, model, historyIndex, base, context, draft, sessionOnly, storageKey, destination, allow, grant }: RunRequest) {
  await wire()
  const key = `${workspace}/${node.id}`
  if (runs.get(key)?.running) throw new Error('Wait for the current response to finish.')
  const id = crypto.randomUUID()
  const run: Run = {
    id, node: node.id, agent, lines: [], reply: '', running: true, status: 'Starting…', startedAt: Date.now(), storageKey, sessionOnly, instruction, allowed: allow,
    // The user's own words decide whether this is a quick answer or a change, for the time estimate.
    kind: kindOf(/Latest user message:\n([\s\S]*?)(?:\n\n|$)/.exec(instruction)?.[1] ?? instruction),
    destination: { id, workspace, ...(destination ?? { node: node.id, title: node.title, agent: AGENT_NAMES[agent] ?? agent }) },
  }
  runs.set(key, run)
  saveReply(run)
  version++
  listeners.forEach(listener => listener())
  try {
    const worktree = await invoke<string>('agent_run', { allow: allow ?? null, grant: grant ?? null, run: id, agent, workspace, node: node.id, project, branch, instruction, base: base || null, context: context || null, model: model ?? modelFor(node), historyIndex: historyIndex ?? null, draft: draft ?? false,
      // Images pasted into the message are named in it as .bridge/attachments/<name>; the run copies them in.
      images: [...new Set([...(/Latest user message:\n([\s\S]*)$/.exec(instruction)?.[1] ?? instruction).matchAll(/\.bridge\/attachments\/([0-9a-f]{16}\.(?:png|jpe?g|gif|webp))/g)].map(m => m[1]))] })
    update(key, r => ({ ...r, worktree, status: r.running ? 'Working…' : r.status }))
  } catch (e) {
    update(key, r => ({ ...r, running: false, finishedAt: Date.now(), status: String(e) }))
    throw e
  }
}
const keyFor = (runId: string) => [...runs.entries()].find(([, run]) => run.id === runId)?.[0]
let wired: Promise<unknown> | undefined
let codexNetwork = false
function wire() {
  void invoke<boolean>('codex_network_allowed').then(allowed => { codexNetwork = allowed }).catch(() => undefined)
  return wired ??= Promise.all([listen<{ run: string; stream: string; line: string }>('agent-output', ({ payload }) => {
    const key = keyFor(payload.run)
    if (!key) return
    const text = readable(payload.line, payload.stream)
    const append = payload.stream === 'stdout' ? replyUpdate(payload.line, text) : undefined
    const refusal = refusalIn(payload.line, text)
    if (!text && !append && !refusal) return
    update(key, run => ({
      ...run,
      ...(append ? mergeReply(run, append) : {}),
      ...(refusal?.refused ? { refused: [...new Set([...(run.refused ?? []), ...refusal.refused])] } : {}),
      ...(refusal?.blocked && !run.blocked ? { blocked: refusal.blocked } : {}),
      ...(refusal?.cloud ? { cloud: true } : {}),
      lines: text ? [...run.lines, text].slice(-400) : run.lines,
    }))
  }),
  listen<{ run: string; code: number | null; commit: string | null; message: string }>('agent-exit', ({ payload }) => {
    const key = keyFor(payload.run)
    const finished = key ? runs.get(key) : undefined
    const completed = finished?.destination
    if (payload.code === 0 && finished?.startedAt) recordDuration(completed?.agent ?? AGENT_NAMES[finished.agent] ?? finished.agent, finished.agent,
      (Date.now() - finished.startedAt) / 1000, finished.kind, finished.lines.filter(line => line.startsWith('→')).length)
    if (payload.code === 0 && completed && !notices.some(notice => notice.id === completed.id)) {
      saveNotices([...notices, completed])
    }
    if (key) update(key, run => ({ ...run, running: false, finishedAt: Date.now(), succeeded: payload.code === 0, commit: payload.code === 0 ? payload.commit ?? undefined : undefined, status: payload.message }))
    // Anything the AI wasn't allowed to do waits in its chat for your OK (or a dismissal).
    const ended = key ? runs.get(key) : undefined
    const scope = ended?.destination?.scope
    // Variants of something you already approved for this run don't ask again.
    const approvedPrograms = (ended?.allowed ?? []).filter(rule => rule.endsWith(':*')).map(rule => rule.slice(0, -2))
    const stillRefused = (ended?.refused ?? []).filter(command => !ended?.allowed?.includes(command)
      && !(programsIn(command).length > 0 && programsIn(command).every(program => approvedPrograms.includes(program))))
    // When Codex's config already allows the internet, a failed download was the site, not the sandbox.
    const sandboxBlock = ended?.blocked && !(ended.agent === 'codex' && codexNetwork && /internet/.test(ended.blocked))
    // A run you stopped yourself doesn't come back asking to retry what it was refused.
    const stoppedByYou = /^Stopped\.?$/.test(String(payload.message ?? '').trim())
    // A run that finished anyway found another way: only programs worth allowing for next time still ask, and nothing re-runs.
    const exitedCleanly = payload.code === 0
    const asking = exitedCleanly ? stillRefused.filter(command => programsIn(command).length > 0) : stillRefused
    // Claude asked for Google Cloud downloads instead of trying them: that waits for your OK, however the run ended.
    if (ended?.cloud && scope && !stoppedByYou) {
      const prompt = /Latest user message:\n([\s\S]*?)(?:\n\n|$)/.exec(ended.instruction ?? '')?.[1]?.trim() ?? ''
      saveApprovals({ ...approvals, [scope]: { agent: ended.agent, refused: [], blocked: 'Google Cloud downloads', cloud: true, prompt, at: Date.now() } })
    } else if (ended && scope && !stoppedByYou && (asking.length || (sandboxBlock && !exitedCleanly && !ended.allowed?.length))) {
      const prompt = /Latest user message:\n([\s\S]*?)(?:\n\n|$)/.exec(ended.instruction ?? '')?.[1]?.trim() ?? ''
      saveApprovals({ ...approvals, [scope]: { agent: ended.agent, refused: asking, blocked: asking.length || !sandboxBlock ? undefined : ended.blocked, prompt, at: Date.now(), finished: exitedCleanly } })
    }
  })])
}

/** What an AI wasn't allowed to do in a run, waiting for your OK: Claude's refused commands, or another AI's sandbox note. */
export type PendingApproval = { agent: string; refused: string[]; blocked?: string; prompt: string; at: number; finished?: boolean; cloud?: boolean }
const approvalKey = 'bridge.pending-approvals.v1'
let approvals: Record<string, PendingApproval> = {}
try { approvals = JSON.parse(localStorage.getItem(approvalKey) ?? 'null') ?? {} } catch { /* none waiting */ }
function saveApprovals(next: Record<string, PendingApproval>) {
  approvals = next
  try { localStorage.setItem(approvalKey, JSON.stringify(next)) } catch { /* this session only */ }
  version++
  listeners.forEach(listener => listener())
}
export const pendingApproval = (scope: string) => approvals[scope]
export const clearApproval = (scope: string) => { if (approvals[scope]) { const { [scope]: _, ...rest } = approvals; saveApprovals(rest) } }

/** Commands you've allowed for good in a project ("Always allow"), passed to every Claude run there. */
const alwaysKey = 'bridge.always-allowed.v1'
export function alwaysAllowed(workspace: string): string[] {
  try { return (JSON.parse(localStorage.getItem(alwaysKey) ?? '{}') as Record<string, string[]>)[workspace] ?? [] } catch { return [] }
}
export function allowAlways(workspace: string, rules: string[]) {
  try {
    const all = JSON.parse(localStorage.getItem(alwaysKey) ?? '{}') as Record<string, string[]>
    all[workspace] = [...new Set([...(all[workspace] ?? []), ...rules])]
    localStorage.setItem(alwaysKey, JSON.stringify(all))
  } catch { /* this session only */ }
}
/** Shell words and programs Bridge already allows: never what a refusal is really about. */
const routine = new Set([':', 'seq', 'basename', 'dirname', 'sort', 'uniq', 'for', 'while', 'read', 'do', 'done', 'if', 'then', 'else', 'fi', 'in', 'test', '[', 'echo', 'printf', 'ls', 'cat', 'head', 'tail', 'wc', 'mkdir', 'cd', 'pwd', 'true', 'false', 'export', 'set', 'which', 'command', 'type', 'git', 'python3', 'python', 'node', 'npm', 'npx', 'make'])
/**
 * The programs a refused command line runs, so approving names them rather than one exact line (the AI rarely
 * repeats a line word for word): "mkdir -p out && \"/Applications/Google Chrome.app/…/Google Chrome\" --headless" → that Chrome.
 */
/** A command without the text of its heredocs ("cat > a.svg <<'EOF' … EOF"): that text is file contents, not commands. */
export const withoutHeredocs = (command: string) =>
  command.replace(/(<<-?[ \t]*(['"]?)(\w+)\2)([^\n]*)\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g, '$1$4')
export function programsIn(full: string, includeRoutine = false): string[] {
  const command = withoutHeredocs(full)
  const found: string[] = []
  // Separators inside quotes are text, not pipes: grep -E "\.(jpg|webp)" is one command.
  const masked = command.replace(/"[^"]*"|'[^']*'/g, quoted => quoted[0] + '_'.repeat(quoted.length - 2) + quoted[0])
  const parts: string[] = []
  let start = 0
  for (const match of masked.matchAll(/;|&&|\|\||\||\n|\$\(|`/g)) { parts.push(command.slice(start, match.index)); start = match.index! + match[0].length }
  parts.push(command.slice(start))
  for (const part of parts) {
    // Shell keywords lead into the real command ("do wc -l $f" runs wc); a loop's list ("for f in a.txt b.txt") runs nothing.
    // "f=page.html; ls -l $f" sets a variable first: that part runs nothing ("export X=1" and "local x" don't either).
    // A group "(which gemini; true)" or "{ …; }" runs what's inside it.
    const words = part.trim().replace(/^[({]\s*/, '').replace(/\s*[)}]\s*$/, '').replace(/^(?:(?:do|then|else|elif|if|while|until|time|!)\s+)+/, '').replace(/^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)(?:\s+|$))+/, '')
    if (!words || /^(?:for|select|case)\s/.test(words) || /^(?:export|local|readonly|declare|unset)\b/.test(words)) continue
    const first = (/^"([^"]+)"|^'([^']+)'|^(\S+)/.exec(words) ?? []).slice(1).find(Boolean)
    // A wrapper runs another program: "timeout 150 gemini …" runs gemini too.
    const wrapped = /^(?:timeout(?:\s+-\S+)*\s+\S+|nice(?:\s+-n\s*-?\d+)?|nohup|caffeinate(?:\s+-\w+)*|env(?:\s+\w+=\S*)*)\s+([^\s-][^\s]*)/.exec(words)?.[1]
    for (const program of [first, wrapped]) {
      if (!program || /^[-$({]/.test(program) || /[()]/.test(program)) continue
      if (!includeRoutine && (routine.has(program) || routine.has(program.split('/').pop() ?? ''))) continue
      if (!found.includes(program)) found.push(program)
    }
  }
  return found
}
/** Programs whose any-arguments approval would be too broad: approved only as the exact line, once. */
export const risky = new Set(['rm', 'rmdir', 'sudo', 'su', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'dd', 'chmod', 'chown', 'kill', 'killall', 'pkill', 'osascript', 'security', 'launchctl', 'defaults', 'diskutil', 'mv', 'git push', 'gh', 'open'])
export const isRisky = (program: string) => risky.has(program.split('/').pop() ?? program)
/** A program's display name: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" → "Google Chrome". */
export const programName = (program: string) => program.split('/').pop() ?? program
/** "sips" → "sips:*": the program with any arguments, for approvals. */
export const programRule = (program: string) => `${program}:*`

/** Refusals in one line of a run: Claude's result lists the commands it was denied; the others say so in words. */
/** Codex wraps every command in a shell: "/bin/zsh -lc 'curl …'" → "curl …". */
export const unwrapShell = (command: string) => command.trim().replace(/^(?:\/bin\/)?(?:zsh|bash|sh) -l?c (['"])([\s\S]*)\1$/, '$2')

export function refusalIn(line: string, text: string): { refused?: string[]; blocked?: string; cloud?: boolean } | undefined {
  // Claude's brief has it end a reply with this line when it needs Google Cloud Storage downloads approved.
  // Checked in the raw line too: Antigravity's reply arrives in pieces, and only its final result holds it whole.
  // A line that quotes the brief itself ("Bridge then asks…") isn't the AI asking.
  if ((/\bBRIDGE_NEEDS_CLOUD\b/.test(text) || /\bBRIDGE_NEEDS_CLOUD\b/.test(line)) && !/Bridge then asks the user/.test(line)) return { cloud: true }
  try {
    const event = JSON.parse(line)
    // Codex: its sandbox cuts the network off silently, so a network command that fails (often with no output) means blocked.
    const item = event?.item ?? event?.msg
    if (item && /command_?execution/i.test(String(item.type ?? '')) && /completed/.test(String(event.type ?? '')) && (item.status === 'failed' || Number(item.exit_code ?? 0) !== 0)) {
      const command = unwrapShell(Array.isArray(item.command) ? String(item.command.at(-1) ?? '') : String(item.command ?? ''))
      const output = String(item.aggregated_output ?? '')
      if (/could not resolve host|network is unreachable|connection (?:refused|timed out)|operation not permitted|sandbox/i.test(output)
        || (!output.trim() && /\b(?:curl|wget|pip3? install|npm (?:install|i)\b|git (?:clone|fetch|pull|push)|brew install|https?:\/\/)/i.test(command)))
        return { blocked: `${command.slice(0, 80)} couldn't reach the internet` }
    }
    // Antigravity: a tool step that failed for want of permission.
    const step = event?.event === 'step_update' ? event.step_update : undefined
    const stepError = String(step?.tool_info?.error?.message ?? '')
    if (step?.step_type === 'tool' && /permission|denied|not allowed|approv/i.test(stepError)) {
      const command = String(step.tool_info?.parameters?.CommandLine ?? '')
      return command ? { refused: [command] } : { blocked: stepError.slice(0, 200) }
    }
    if (event?.type === 'result' && Array.isArray(event.permission_denials) && event.permission_denials.length) {
      const refused = event.permission_denials.map((d: { tool_name?: string; tool_input?: { command?: string } }) => d.tool_input?.command ?? d.tool_name ?? '').filter(Boolean)
      return refused.length ? { refused } : undefined
    }
  } catch { /* not JSON */ }
  const said = text.replace(/^[→!✓]\s*/, '')
  if (/operation not permitted|sandbox(?:ed)? (?:denied|blocked|prevent|restrict)|network access is (?:disabled|restricted|blocked)|could not resolve host|requires? (?:your )?approval|needs? (?:your )?approval|not allowed to run|permission (?:was )?denied|dangerously-skip-permissions|permissions\.allow/i.test(said)) return { blocked: said.slice(0, 200) }
  return undefined
}

type ReplyUpdate = { kind: 'start' | 'delta' | 'snapshot' | 'result'; text: string; id?: string }

export function replyUpdate(line: string, readableLine: string): ReplyUpdate | undefined {
  try {
    const event = JSON.parse(line)
    if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
      return { kind: event.delta === true ? 'delta' : 'snapshot', text: event.content, id: 'gemini:reply' }
    }
    // Antigravity: the reply streams as text deltas of agent_response steps; its result carries the whole answer.
    if (event.event === 'step_update') {
      const step = event.step_update
      return step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta
        ? { kind: 'delta', text: step.text_delta, id: `agy:${step.step_index ?? 0}` } : undefined
    }
    if (event.event === 'result') return typeof event.result?.response === 'string' && event.result.response ? { kind: 'result', text: event.result.response } : undefined
    if (event.type === 'stream_event') {
      const part = event.event
      if (part?.type === 'content_block_start' && part.content_block?.type === 'text') {
        return { kind: 'start', text: part.content_block.text ?? '', id: 'claude:message' }
      }
      if (part?.type === 'content_block_delta' && part.delta?.type === 'text_delta') {
        return { kind: 'delta', text: part.delta.text, id: 'claude:message' }
      }
      return
    }
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      const text = event.message.content.filter((part: { type?: string }) => part.type === 'text')
        .map((part: { text?: string }) => part.text ?? '').join('\n')
      return text ? { kind: 'snapshot', text } : undefined
    }
    if (event.type === 'result' && typeof event.result === 'string') return { kind: 'result', text: event.result }
    const item = event.item ?? event.msg
    if (item?.type === 'agent_message' && typeof item.id === 'string' && readableLine) {
      return { kind: 'snapshot', text: readableLine, id: item.id }
    }
  } catch {
    // Plain text (Copilot's answer): one reply, line by line, keeping its line breaks and lists.
    return /^[→!✓]/.test(readableLine) ? undefined : { kind: 'delta', text: `${line}\n`, id: 'text:reply' }
  }
  return readableLine && !/^[→!✓]/.test(readableLine) ? { kind: 'snapshot', text: readableLine } : undefined
}

export function mergeReply(run: Pick<Run, 'reply' | 'replyBlock'>, incoming: ReplyUpdate): Pick<Run, 'reply' | 'replyBlock'> {
  const { reply, replyBlock } = run
  const { kind, text, id } = incoming
  const activeClaude = replyBlock?.id.startsWith('claude:')
  const matching = replyBlock && (replyBlock.id === id || (!id && activeClaude))
  if (kind === 'start' || kind === 'delta') {
    if (matching) {
      const separator = replyBlock.start > reply.length ? '\n\n' : kind === 'start' && reply.length > replyBlock.start ? '\n' : ''
      return { reply: reply + separator + text, replyBlock }
    }
    const separator = reply ? '\n\n' : ''
    return { reply: text ? reply + separator + text : reply, replyBlock: { id: id!, start: reply.length + separator.length } }
  }
  if (kind === 'snapshot' && matching) {
    const start = replyBlock.start
    const prefix = reply.slice(0, start)
    const updated = activeClaude && !prefix.endsWith('\n\n') && prefix ? prefix + '\n\n' + text : prefix + text
    return { reply: updated, replyBlock: id ? { id, start } : undefined }
  }
  const clean = text.trim()
  if (!clean || reply.trim() === clean || reply.trimEnd().endsWith(`\n${clean}`)) return { reply, replyBlock }
  const separator = reply ? '\n\n' : ''
  return { reply: reply + separator + text, replyBlock: id ? { id, start: reply.length + separator.length } : undefined }
}

/** Turns Claude Code stream-json and Codex --json events into short readable lines. */
export function readable(line: string, stream: string): string {
  // Antigravity's progress notes on stderr aren't errors.
  if (stream === 'stderr') return line.trim() && !/^root agent idle\b/.test(line) ? `! ${line}` : ''
  let event: any
  try { event = JSON.parse(line) } catch { return line }
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    return event.message.content.map((part: any) =>
      part.type === 'text' ? part.text : part.type === 'tool_use' ? `→ ${part.name} ${summarize(part.input)}` : '').filter(Boolean).join('\n')
  }
  if (event.event === 'step_update') {
    const step = event.step_update
    if (step?.step_type !== 'tool' || (step.state !== 'DONE' && step.state !== 'ERROR')) return ''
    const params = step.tool_info?.parameters ?? {}
    const error = String(step.tool_info?.error?.message ?? '').split('\n')[0]
    const target = params.CommandLine !== undefined ? { command: params.CommandLine } : { path: params.TargetFile ?? params.AbsolutePath ?? params.FilePath ?? params.Path ?? params.SearchPath ?? params.Query ?? '' }
    return `→ ${step.tool_name ?? step.tool_info?.name ?? 'tool'} ${summarize(target)}${error ? `\n! ${error}` : ''}`
  }
  if (event.event === 'result') {
    const result = event.result ?? {}
    return result.status === 'SUCCESS' ? '✓ done' : `! ${result.error?.message ?? result.error ?? `Antigravity run ${String(result.status ?? 'failed').toLowerCase()}`}`
  }
  if (event.type === 'tool_use' && typeof event.tool_name === 'string') return `→ ${event.tool_name} ${summarize(event.parameters)}`
  if (event.type === 'result' && event.status === 'error') return `! ${event.error?.message ?? 'Gemini run failed'}`
  if (event.type === 'result') return `✓ ${event.result ?? event.subtype ?? 'done'}`
  const item = event.item ?? event.msg
  if (item?.type === 'agent_message') return item.text ?? item.message ?? ''
  if (item?.type === 'command_execution' && event.type === 'item.started') return `→ Bash ${unwrapShell(String(item.command ?? ''))}`
  if (item?.type === 'file_change' && event.type === 'item.completed') return `→ edited ${(item.changes ?? []).map((c: any) => c.path).join(', ')}`
  if (event.type === 'error' || event.type === 'turn.failed') return `! ${event.message ?? event.error?.message ?? 'error'}`
  return ''
}
function summarize(input: any) {
  if (!input) return ''
  const value = String(input.command ?? input.file_path ?? input.pattern ?? input.path ?? '')
  // A command reads from its start; a path from its end (a worktree path alone can pass 140 characters).
  if (input.command !== undefined || value.length <= 140) return value.slice(0, 140)
  return `…${value.slice(-139)}`
}

export function defaultBranch(node: KnowledgeNode) {
  // Generated IDs are UUIDs; give those a readable branch such as `codex/1a2b3c4d`.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(node.id)) return `${agentFor(node) ?? 'tw'}/${node.id.slice(0, 8)}`
  return /^[a-z0-9][a-z0-9-]{0,60}$/.test(node.id) ? node.id : `tw/${node.id.slice(0, 8)}`
}
function defaultInstruction(node: KnowledgeNode) {
  if (node.kind === 'decision') return 'Build this decision as the next version. Follow each picked part and its rationale.'
  if (node.kind === 'project') return 'Build your own take on the next version as this proposal. Keep the existing facts and content; do not invent details.'
  return `Work on “${node.title}”.`
}

export function AgentPanel({ graph, node }: { graph: Graph; node: KnowledgeNode }) {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agent, setAgent] = useState(() => agentFor(node) ?? 'claude')
  const [project, setProject] = useState(graph.projects[0]?.id ?? '')
  const [branch, setBranch] = useState(() => defaultBranch(node))
  const [instruction, setInstruction] = useState('')
  const [options, setOptions] = useState(false)
  const [error, setError] = useState('')
  const key = `${graph.id}/${node.id}`
  useRuns()
  const run = runs.get(key)

  const [missing, setMissing] = useState('')
  useEffect(() => { wire(); listAgents().then(setAgents).catch(e => setError(String(e))) }, [])
  const chosen = agents.find(a => a.id === agent)
  useEffect(() => {
    setMissing('')
    if (agents.length && !chosen?.path) scanTools().then(tools => setMissing(tools.find(t => t.id === agent)?.hint ?? '')).catch(() => {})
  }, [agents, agent, chosen?.path])
  const name = node.title.includes(' · ') ? node.title.split(' · ').slice(1).join(' · ') : chosen?.name ?? 'the agent'

  async function start() {
    setError('')
    try {
      await startRun({ workspace: graph.id, node, agent, project, branch: branch.trim(), instruction: instruction.trim() || defaultInstruction(node) })
      setInstruction('')
    } catch (e) { setError(String(e)) }
  }

  return <section className="agent-panel" aria-label="Ask the agent">
    <form className="agent-row" onSubmit={event => { event.preventDefault(); if (!run?.running) void start() }}>
      <Bot size={15} />
      <input value={instruction} onChange={e => setInstruction(e.target.value)} maxLength={20000} disabled={run?.running}
        placeholder={run?.running ? `${name} is working…` : `Ask ${name} to change this version…`} aria-label={`Instruction for ${name}`} />
      {run?.running
        ? <button type="button" className="button subtle" onClick={() => void invoke('agent_stop', { run: run.id }).catch(e => setError(String(e)))}><Square size={13} /> Stop</button>
        : <button className="button primary" disabled={!chosen?.path || !branch.trim() || !project}><Play size={13} /> {node.git ? 'Rebuild' : 'Build'}</button>}
      <button type="button" className="agent-options-toggle" aria-expanded={options} onClick={() => setOptions(v => !v)}>Options</button>
    </form>
    {options && <div className="agent-controls">
      <label className="field">Agent
        <select value={agent} onChange={e => setAgent(e.target.value)} disabled={run?.running}>
          {agents.map(a => <option key={a.id} value={a.id} disabled={!a.path}>{a.name}{a.path ? '' : ' (not installed)'}</option>)}
        </select>
      </label>
      {graph.projects.length > 1 && <label className="field">Project
        <select value={project} onChange={e => setProject(e.target.value)} disabled={run?.running}>
          {graph.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      <label className="field">Branch
        <input value={branch} onChange={e => setBranch(e.target.value)} disabled={run?.running} maxLength={100} />
      </label>
    </div>}
    {agents.length > 0 && !chosen?.path && <p className="muted">{missing || `${chosen?.name ?? agent} isn't on this Mac.`}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {run?.status && <p className="muted agent-status">{run.status}</p>}
    {run && run.lines.length > 0 && <pre className="agent-log" aria-live="polite">{run.lines.join('\n')}</pre>}
  </section>
}

/** What a finished run did, in a few words: how long, whether code changed, whether it's backed up. */
function outcome(run: Run) {
  const seconds = run.startedAt && run.finishedAt ? Math.max(1, Math.round((run.finishedAt - run.startedAt) / 1000)) : undefined
  const took = seconds === undefined ? '' : seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`
  if (!run.succeeded) {
    const reason = run.status.replace(/^Exited with .*?\.\s*/, '').trim() || run.status
    // Stopped with Esc or the stop button: your choice, not a failure. Anything sent next carries on from here.
    if (/^Stopped\.?$/.test(reason)) return { ok: false, stopped: true, text: 'Stopped by you · send a message to carry on', detail: '', took }
    // An AI that was never signed in says so in its own words; say what to do instead.
    const all = `${run.status}\n${run.lines.slice(-40).join('\n')}`
    if (/Please set an Auth method|No auth type is selected|not (?:logged|signed) in|Please log ?in|authenticat(?:e|ion) required/i.test(all)) {
      const cli = ({ gemini: 'gemini', qwen: 'qwen', antigravity: 'agy', claude: 'claude', codex: 'codex login', copilot: 'copilot', cursor: 'cursor-agent login' } as Record<string, string>)[run.agent] ?? run.agent
      return { ok: false, text: `${AGENT_NAMES[run.agent] ?? run.agent} isn’t signed in`, detail: `Open Terminal, run ${cli} once and sign in, then send your message again.`, took }
    }
    return { ok: false, text: /^Stopped/.test(run.status) ? 'Stopped' : 'Didn’t finish', detail: reason, took }
  }
  const notSent = /Not sent to GitHub: (.*?)(?:$| Saved to GitHub)/.exec(run.status)?.[1]
  const kept = /working copy was kept: (.*)$/.exec(run.status)?.[1]
  const facts = [
    run.commit ? `Changed code · ${run.commit.slice(0, 7)}` : 'No code changes',
    run.commit && /Saved to GitHub/.test(run.status) ? 'Backed up to GitHub' : '',
  ].filter(Boolean)
  const warning = notSent ? `Not backed up: ${notSent}` : kept ? `Working copy kept: ${kept}` : /Could not/.test(run.status) ? run.status.replace(/^Finished\.\s*/, '') : ''
  return { ok: true, text: facts.join(' · '), detail: warning, took }
}

/** An agent run on a node: the building-bridge progress while it works, then one quiet line about what it did. */
export function RunProgress({ graph, node, storageKey }: { graph: Graph; node: KnowledgeNode; collapseLog?: boolean; storageKey?: string }) {
  useRuns()
  const run = agentRun(graph.id, node.id, storageKey)
  const [error, setError] = useState('')
  const [log, setLog] = useState(false)
  // When a run finishes on screen, the bridge completes and says "Done" for a moment before folding away.
  const [justFinished, setJustFinished] = useState(false)
  const wasRunning = useRef(run?.running)
  useEffect(() => {
    if (wasRunning.current && run && !run.running) {
      setJustFinished(true)
      const timer = window.setTimeout(() => setJustFinished(false), 1800)
      wasRunning.current = false
      return () => window.clearTimeout(timer)
    }
    wasRunning.current = run?.running
  }, [run?.running])
  if (!run) return null
  const who = run.destination?.agent ?? AGENT_NAMES[run.agent] ?? run.agent
  const steps = run.lines.filter(line => line.startsWith('→'))
  const stop = () => void invoke('agent_stop', { run: run.id }).catch(e => setError(String(e)))
  const done = outcome(run)
  return <section className="run-progress" aria-label="AI progress">
    {error && <p className="error" role="alert">{error}</p>}
    {(run.running || justFinished) && run.startedAt
      ? <RunEstimate startedAt={run.startedAt} finishedAt={run.running ? undefined : run.finishedAt ?? Date.now()} who={who} agent={run.agent} kind={run.kind ?? 'change'}
        steps={steps.length} step={stepLabel(steps.at(-1))?.slice(0, 140)} stop={run.running ? stop : undefined} log={steps} />
      : <div className={`run-done${done.ok ? '' : 'stopped' in done ? ' stopped' : ' failed'}`}>
        {done.ok ? <Check size={13} /> : 'stopped' in done ? <Square size={11} /> : <TriangleAlert size={13} />}
        <span>{done.text}{done.took && <span className="run-took"> · {done.took}</span>}</span>
        {run.lines.length > 0 && <button type="button" className="run-log-toggle" aria-expanded={log} onClick={() => setLog(v => !v)}>{log ? 'Hide details' : 'Details'}</button>}
      </div>}
    {!run.running && done.detail && !justFinished && <p className="run-warning">{done.detail}</p>}
    {log && !run.running && <pre className="agent-log">{run.lines.join('\n')}</pre>}
  </section>
}
