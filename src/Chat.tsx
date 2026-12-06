import { invoke } from '@tauri-apps/api/core'
import { paneHandlers } from './SidePane'
import { ArrowUpRight, ChevronDown, ChevronRight, CornerUpLeft, FileDiff, GitBranch, History, Undo2 } from 'lucide-react'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { changeChips, promptLabel } from './Experiment'
import { aiSummary, embedNow, similarity, useLocalModel, vectorOf, within } from './localModel'
import { topicWords } from './Search'
import { kindOf } from './RunEstimate'
import { EraSection, type Era } from './Eras'
import { formatMetric } from './Metrics'
import { makeNode, type Graph, type KnowledgeNode, type Metric } from './model'
import { Asset } from './Asset'
import type { Target } from './Composer'

/**
 * Bridge's chat: one conversation per project, where prompts about the same task are filed into chapters.
 * Each chapter gets a short label and a one-line summary from the local model, and a chapter that changed code
 * becomes a checkpoint on the map, so the history reads top-down like a changelog.
 */
export type Turn = { prompt: string; reply: string; speaker: string; commit?: string; at?: string; chapter?: string }
export type Chapter = { id: string; at: string; node?: string; /** The component this part of the chat belongs to, filed when it was sent. */ component?: string; /** The history entry written to the repository: in main, or waiting for review when main may deploy. */ proposed?: { id: string; branch: string; url?: string; merged?: boolean }; /** The checkpoint fields last written, so later chapter changes update it once. */ synced?: string }
export type Thread = {
  /** Also the run's identity: its work happens on branch draft/<id>. */
  id: string
  workspace: string
  project: string
  component?: { id: string; name: string }
  target: Target
  /** The commit the thread starts from. */
  base?: string
  /** The checkpoint the thread continues from, for the map. */
  parentNode?: string
  /** Where a branch was tried from. */
  from?: { thread: string; chapter: string }
  turns: Turn[]
  /** The latest prompt, whose reply lives with its run. Empty before the first message. */
  prompt: string
  promptChapter?: string
  promptAt?: string
  sessionPrompt?: boolean
  chapters: Chapter[]
  commit?: string
  created: string
  /** Which grouping rules last checked this thread's groups. */
  grouping?: number
}

const storage = 'bridge.threads.v1'
const activeStorage = 'bridge.active-thread.v1'
export const threadReplyKey = (thread: Thread) => `${storage}/${thread.id}/${thread.sessionPrompt ? thread.promptAt : thread.turns.length}`
export function loadThreads(): Record<string, Thread> {
  try { return JSON.parse(localStorage.getItem(storage) ?? '{}') ?? {} } catch { return {} }
}
export function withoutSessionPrompt(thread: Thread): Thread {
  if (!thread.sessionPrompt) return thread
  const chapter = thread.promptChapter
  const keepChapter = thread.turns.some(turn => turn.chapter === chapter)
  return {
    ...thread, prompt: '', promptAt: undefined, promptChapter: undefined, sessionPrompt: undefined,
    chapters: keepChapter ? thread.chapters : thread.chapters.filter(item => item.id !== chapter || item.node || item.proposed),
  }
}

export function saveThreads(threads: Record<string, Thread>) {
  const durable = Object.fromEntries(Object.entries(threads).map(([id, thread]) => [id, withoutSessionPrompt(thread)]))
  try { localStorage.setItem(storage, JSON.stringify(durable)) } catch { /* the chat still works for this session */ }
}
export function loadActive(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(activeStorage) ?? '{}') ?? {} } catch { return {} }
}
export function saveActive(active: Record<string, string>) {
  try { localStorage.setItem(activeStorage, JSON.stringify(active)) } catch { /* optional */ }
}
/** The stand-in node a thread's runs are tracked under. */
export function threadNode(thread: Thread): KnowledgeNode {
  return { ...makeNode('version', thread.target.label, '', 0, 0), id: thread.id }
}

/** A thread's turns, with the latest one's live reply and commit filled in. */
export function threadTurns(thread: Thread, live?: { reply: string; commit?: string; running?: boolean }): (Turn & { running?: boolean })[] {
  if (!thread.prompt) return thread.turns
  return [...thread.turns, { prompt: thread.prompt, reply: live?.reply ?? '', speaker: thread.target.label, commit: live?.commit ?? undefined, at: thread.promptAt, chapter: thread.promptChapter, running: live?.running }]
}

/** `METRIC Name=value;unit;higher` lines an AI printed, last value per name. */
export function metricsIn(text: string): Metric[] {
  const found = new Map<string, Metric>()
  for (const match of text.matchAll(/^\s*`?METRIC\s+([^=\n]+?)=(-?[\d.,]+)(?:;([^;\n`]*))?(?:;(higher|lower))?/gm)) {
    const value = Number(match[2].replace(/,/g, ''))
    if (Number.isFinite(value)) found.set(match[1].trim(), { name: match[1].trim(), value, unit: match[3]?.trim() ?? '', better: (match[4] as Metric['better']) ?? '' })
  }
  return [...found.values()]
}

const followUp = /^(?:also|and|then|instead|now|ok|okay|yes|no|try again|keep going|do the same|one more|same|again|that|it|actually|wait|hmm|go ahead|do it)\b/i
const stop = /\b(?:the|this|that|with|from|have|want|make|change|update|please|could|should|would|need|just|edit|into|them|then|than|also|each|every)\b/gi
const words = (text: string) => new Set(text.toLowerCase().replace(stop, '').match(/[a-z]{4,}/g) ?? [])
/** Words that say how to answer rather than what about, so they don't make unrelated prompts look alike. */
const boilerplate = /^(?:quick question[^:]*:|no code changes[,:.]?)\s*|(?:re)?run [\w./-]+(?: on [\w./-]+)?(?: and)? print (?:the )?metric lines(?: again)?\.?|print (?:the )?metric lines(?: again)?\.?/gi
const gist = (text: string) => text.replace(boilerplate, '').replace(boilerplate, '').trim() || text

/** Identify a named strategy independently of whether a turn asks, edits, or tests. */
function strategyTopic(text: string): string | undefined {
  // A strategy named in so many words ("the breakout strategy") is the topic, whatever the turn does with it.
  for (const [, name] of text.matchAll(/\b([a-z][\w-]{2,})\s+strateg(?:y|ies)\b/gi)) {
    if (!/^(?:the|this|that|new|current|old|older|same|other|our|your|their|its|which|what|whole|overall|main|best|better|first|last|next|previous|different|any|each|every|one|test|testing|trading)$/i.test(name)) return `${name[0].toUpperCase()}${name.slice(1).toLowerCase()} strategy`
  }
  return undefined
}

/**
 * Whether a new message continues the current group. Groups are units of work:
 * - a named strategy stays together across questions, edits, and tests;
 * - a run of questions stays together unless the topic clearly moves (meaning similarity under 0.55);
 * - a change joins when it's close in meaning (0.8 or more), or fairly close (0.68 or more) and the
 *   local model judges it a follow-up of the same work.
 * Without the local model it falls back to follow-up words and shared words. Bridge's own steps, like reverts, stand alone.
 */
export async function continuesChapter(prompt: string, group: { label: string; prompts: string[]; summary?: string; system?: boolean }) {
  const prompts = group.prompts
  if (!prompts.length || group.system) return false
  const text = prompt.trim()
  if (followUp.test(text) && text.length < 160) return true
  const topic = strategyTopic(text)
  const previousTopic = strategyTopic(prompts.at(-1) ?? '') ?? strategyTopic(group.summary ?? '') ?? strategyTopic(group.label)
  if (topic && previousTopic) return topic === previousTopic
  const mine = kindOf(text), theirs = kindOf(prompts[prompts.length - 1])
  if (mine !== theirs) return false
  const vectors = await embedNow([...prompts.slice(-6).map(gist), gist(text)])
  if (vectors) {
    const last = vectors[vectors.length - 1]
    const closest = Math.max(...vectors.slice(0, -1).map(v => similarity(v, last)))
    if (mine === 'question') return closest >= 0.55
    if (closest >= 0.8) return true
    if (closest < 0.68) return false
    // A few seconds at most: sending never waits behind a long local-AI job.
    return await within(invoke<boolean>('local_same_group', { label: group.label, prompts: prompts.map(gist), message: gist(text) }), 4000, closest >= 0.75)
  }
  if (mine === 'question') return true
  const mineWords = words(gist(text))
  return prompts.some(p => [...words(gist(p))].filter(w => mineWords.has(w)).length >= 2)
}

export const GROUPING = 2
/**
 * Re-checks a thread's groups with the current rules, merging a group into the one before it when it continues it.
 * Only groups that didn't change code are merged, so saved versions and reverts stay as they are.
 */
export async function regroup(thread: Thread, label: (chapter: Chapter, turns: Turn[]) => string): Promise<Thread> {
  const turns = threadTurns(thread)
  const chapters: Chapter[] = []
  const moved = new Map<string, string>()
  for (const chapter of thread.chapters) {
    const target = moved.get(chapter.id) ?? chapter.id
    const own = turns.filter(t => (moved.get(t.chapter ?? '') ?? t.chapter) === target)
    const previous = chapters.at(-1)
    const before = previous ? turns.filter(t => (moved.get(t.chapter ?? '') ?? t.chapter) === previous.id) : []
    const merge = previous && !chapter.node && own.length && !own.some(t => t.commit) && !own.some(t => t.speaker === 'Bridge')
      && await continuesChapter(own[0].prompt, { label: label(previous, before), prompts: before.map(t => t.prompt), system: before.every(t => t.speaker === 'Bridge') })
    if (merge && previous) moved.set(chapter.id, previous.id)
    else chapters.push(chapter)
  }
  const to = (id?: string) => id && moved.get(id) ? moved.get(id) : id
  return { ...thread, chapters, turns: thread.turns.map(t => ({ ...t, chapter: to(t.chapter) })), promptChapter: to(thread.promptChapter), grouping: GROUPING }
}

/** What the local model reads to summarize a chapter: the prompts, the last reply, and the measured changes in words. */
export function chapterText(turns: Turn[], chips: { text: string }[]) {
  const last = turns.at(-1)?.reply.replace(/^\s*`?METRIC .*$/gm, '').trim().slice(-2500) ?? ''
  return [...turns.map(t => `Request: ${t.prompt.slice(0, 600)}`), last && `AI's final reply: ${last}`, chips.length ? `Measured: ${chips.map(c => c.text).join('; ')}` : ''].filter(Boolean).join('\n')
}

export type ChapterView = {
  chapter: Chapter
  thread: Thread
  turns: (Turn & { running?: boolean })[]
  label: string
  summary?: string
  chips: { key: string; text: string; better: boolean | null }[]
  /** The commit before this chapter and its last one, for listing changed files. */
  range?: { from: string; to: string }
  node?: KnowledgeNode
  running: boolean
}

/** A thread's chapters, ready to show: label, summary, metric chips, and the commits they span. */
export function chapterViews(graph: Graph, thread: Thread, turns: (Turn & { running?: boolean })[]): ChapterView[] {
  let before = thread.base
  return thread.chapters.map(chapter => {
    const own = turns.filter(t => t.chapter === chapter.id)
    const node = graph.nodes.find(n => n.id === chapter.node)
    const parent = node ? graph.nodes.find(p => graph.edges.some(e => e.source === p.id && e.target === node.id && e.label === 'evolves into')) : undefined
    const saved = thread.sessionPrompt && chapter.id === thread.promptChapter ? own.slice(0, -1) : own
    const chips = node ? changeChips(node, parent) : chipsFromReplies(saved, graph.nodes.find(n => n.id === thread.parentNode))
    const running = own.some(t => t.running)
    const to = [...own].reverse().find(t => t.commit)?.commit
    // A chat started from the project as it is has no base: its first change is one commit, so it starts at that commit's parent.
    const range = to && to !== before ? { from: before ?? `${to}^`, to } : undefined
    if (to) before = to
    const label = !saved[0] ? (own.length ? 'Current message' : 'New chapter') : saved[0].speaker === 'Bridge' ? saved[0].prompt
      : saved.length > 1 ? promptLabel(saved.map(t => gist(t.prompt)).join('\n')) : promptLabel(saved[0].prompt)
    const summary = !running && saved.length && saved.some(t => t.reply.trim()) ? aiSummary(chapterText(saved, chips)) : undefined
    return { chapter, thread, turns: own, label, summary, chips, range, node, running }
  })
}

function chipsFromReplies(turns: Turn[], parent?: KnowledgeNode) {
  const metrics = metricsIn(turns.map(t => t.reply).join('\n'))
  if (!metrics.length) return []
  const temp = { ...makeNode('version', '', '', 0, 0), metrics }
  return changeChips(temp, parent)
}

/** Old versions on the map that no chat chapter made: they head the history so it reads from the beginning. */
export function earlierVersions(graph: Graph, threads: Thread[]) {
  const fromChat = new Set(threads.flatMap(t => t.chapters.map(c => c.node)).filter(Boolean))
  return graph.nodes.filter(n => n.kind === 'version' && !fromChat.has(n.id))
    .sort((a, b) => (a.created || '').localeCompare(b.created || ''))
}

export function dayLabel(at?: string) {
  if (!at) return 'Earlier'
  // A plain date is a calendar day here, not midnight UTC.
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T12:00:00` : at)
  if (Number.isNaN(date.getTime())) return 'Earlier'
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const day = new Date(date); day.setHours(0, 0, 0, 0)
  const diff = Math.round((today.getTime() - day.getTime()) / 86400000)
  return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) })
}

function Chips({ chips }: { chips: ChapterView['chips'] }) {
  return <>{chips.map(c => <span key={c.key} className={`chip ${c.better === null ? '' : c.better ? 'better' : 'worse'}`}>{c.text}</span>)}</>
}

type FileChange = { status: string; path: string }
const changeCache = new Map<string, FileChange[]>()
/** The files a chapter's commits changed, read from Git. */
function useFiles(path: string | undefined, range: ChapterView['range']) {
  const key = path && range ? `${path}|${range.from}..${range.to}` : ''
  const [result, setResult] = useState<{ key: string; files: FileChange[] }>()
  useEffect(() => {
    if (!key || changeCache.has(key)) return
    let live = true
    void invoke<FileChange[]>('project_changes', { path, from: range!.from, to: range!.to })
      .then(list => { changeCache.set(key, list); if (live) setResult({ key, files: list }) }).catch(() => undefined)
    return () => { live = false }
  }, [key])
  return result?.key === key ? result.files : changeCache.get(key)
}
const attachedLine = /\n*Attached images? \(open to see\): ((?:\.bridge\/attachments\/[0-9a-f]{16}\.\w+(?:, )?)+)\s*$/
/** A sent message: its words, and any images pasted into it as small previews (click for full size). */
export function PromptText({ text }: { text: string }) {
  const match = attachedLine.exec(text)
  if (!match) return <Linked text={text} />
  const names = match[1].split(', ').map(path => path.split('/').at(-1)!)
  return <><Linked text={text.slice(0, match.index)} /><span className="bubble-images">{names.map(name => <PastedImage key={name} name={name} />)}</span></>
}
/** Web addresses in a sent message open beside the chat, like the ones in replies. */
function Linked({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>()`'"]+[^\s<>()`'".,;:!?])/)
  return <>{parts.map((part, i) => i % 2 ? <a key={i} href={part} className="pane-link" title="Open beside the chat · ⌘-click for your browser" {...paneHandlers({ kind: 'web', url: part })}>{part}</a> : part)}</>
}
function PastedImage({ name }: { name: string }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let objectUrl = ''
    let live = true
    void invoke<ArrayBuffer>('pasted_image', { name }).then(bytes => {
      if (!live) return
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: name.endsWith('.png') ? 'image/png' : name.endsWith('.gif') ? 'image/gif' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg' }))
      setUrl(objectUrl)
    }).catch(() => undefined)
    // Not revoked: the panel can keep showing it after this message scrolls away.
    return () => { live = false }
  }, [name])
  return url ? <img src={url} alt="Attached image" title="Click to open beside the chat" {...paneHandlers({ kind: 'image', src: url, title: name })} /> : <small className="muted">Image</small>
}

/** What a part of the chat changed, file by file, as added and removed lines; opened from "Changed …" under it. */
function DiffView({ path, range, close, workspace, draft }: { path: string; range: NonNullable<ChapterView['range']>; close: () => void; workspace: string; draft: string }) {
  const [text, setText] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void invoke<string>('project_diff', { path, from: range.from, to: range.to }).then(t => { if (live) setText(t) }).catch(e => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [path, range.from, range.to])
  const files = (text ?? '').split(/^(?=diff --git )/m).filter(Boolean).map(chunk => {
    const name = /^diff --git a\/(.+?) b\//.exec(chunk)?.[1] ?? 'file'
    const lines = chunk.split('\n')
    const start = lines.findIndex(l => l.startsWith('@@'))
    const binary = /^Binary files/m.test(chunk)
    const deleted = /^deleted file mode/m.test(chunk)
    // The first line this change added or edited, in the new file (the hunk header counts from the context above it).
    let line: number | undefined
    let at = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(chunk)?.[1]) || 0
    for (const text of start < 0 ? [] : lines.slice(start + 1)) {
      if (text.startsWith('@@')) break
      if (text.startsWith('+')) { line = at; break }
      if (text.startsWith('-')) { line = at; break }
      at++
    }
    return { name, binary, deleted, line, body: binary || start < 0 ? [] : lines.slice(start),
      added: lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length, removed: lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length }
  })
  return <div className="diff-view">
    <header><strong>What changed</strong><button type="button" className="button subtle" onClick={close}>Hide</button></header>
    {error ? <p className="error-text">{error}</p> : text === undefined ? <p className="muted">Reading the changes…</p> : !files.length ? <p className="muted">No code changes.</p>
      : files.map(file => <details key={file.name} open={files.length <= 3}>
        <summary>{file.binary || file.deleted ? <span className="diff-name">{file.name}</span>
          : <span className="diff-name pane-link" role="link" tabIndex={0} title={`Open ${file.name} beside the chat`}
            {...paneHandlers({ kind: 'file', workspace, draft, path: file.name, line: file.line })}>{file.name}</span>}<span className="diff-add">+{file.added}</span><span className="diff-del">−{file.removed}</span></summary>
        {file.binary ? <p className="muted">Binary file (an image or similar)</p> : <pre className="diff-body">{file.body.map((line, i) =>
          <span key={i} className={line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}>{line || ' '}</span>)}</pre>}
      </details>)}
  </div>
}
function FileChip({ files }: { files?: FileChange[] }) {
  if (!files?.length) return null
  const added = files.filter(f => f.status === 'A').length, removed = files.filter(f => f.status === 'D').length
  const changed = files.length - added - removed
  const names = files.slice(0, 3).map(f => f.path.split('/').pop()).join(', ') + (files.length > 3 ? ` +${files.length - 3}` : '')
  return <span className="chip files" title={files.map(f => `${f.status} ${f.path}`).join('\n')}><FileDiff size={11} />
    {[added && `${added} new`, changed && `${changed} changed`, removed && `${removed} removed`].filter(Boolean).join(' · ')} · {names}</span>
}

/** One chapter: a headline you can scan, opening to the full exchange. Only one is open at a time. */
function ChapterBlock({ view, open, select, projectPath, renderReply, revert, tryFrom, footer, current, history }: {
  view: ChapterView; open: boolean; select: () => void; projectPath?: string
  renderReply: (turn: Turn & { running?: boolean }) => ReactNode; revert?: () => void; tryFrom: () => void; footer?: ReactNode; current: boolean; history?: ReactNode
}) {
  const files = useFiles(projectPath, view.range)
  const last = view.turns.at(-1)
  const showResult = current && !view.running && Boolean(last?.commit || (last?.reply.trim() && view.thread.promptChapter !== view.chapter.id))
  const fallback = last?.commit ? 'Saved a local code checkpoint.' : 'See the reply above for the result.'
  return <article className={`chapter${open ? ' open' : ''}${view.running ? ' running' : ''}${current ? ' current' : ''}`} id={`chapter-${view.chapter.id}`}>
    <button type="button" className="chapter-head" aria-expanded={open} onClick={select}>
      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      <b>{view.label}</b>
      {current && !open && <span className="now-tag">Now</span>}
      <small>{view.running ? 'Working…' : `${view.turns.length} ${view.turns.length === 1 ? 'prompt' : 'prompts'}`}</small>
    </button>
    {(view.summary || (open && (view.chips.length > 0 || files?.length))) && <div className="chapter-gist" onClick={open ? undefined : select}>
      {view.summary && !(open && showResult) && <p>{view.summary}</p>}
      {open && !showResult && (view.chips.length > 0 || !!files?.length) && <div className="chips"><Chips chips={view.chips} /><FileChip files={files} /></div>}
    </div>}
    {open && <div className="chapter-turns">
      {view.turns.map((turn, i) => <Fragment key={i}>
        <div className={`bubble you${turn.speaker === 'Bridge' ? ' system' : ''}`}><PromptText text={turn.prompt} /></div>
        {turn.reply.trim() && <div className="bubble ai">{(i === 0 || view.turns[i - 1].speaker !== turn.speaker) && <span className="who">{turn.speaker}</span>}{renderReply(turn)}</div>}
      </Fragment>)}
      {footer}
      {showResult && <section className="run-result" aria-label="What changed">
        <strong>What changed</strong>
        <p>{view.summary ?? fallback}</p>
        {(view.chips.length > 0 || !!files?.length) && <div className="chips"><Chips chips={view.chips} /><FileChip files={files} /></div>}
        {view.node?.attachments.map(file => <Asset key={file.id} workspace={view.thread.workspace} file={file} />)}
        {history && <div className="chapter-actions">{history}</div>}
      </section>}
      {!view.running && <div className="chapter-actions">
        {revert && <button type="button" className="button subtle" onClick={revert} title="Put the code back to how it was at the end of this group. Later work stays in the history."><Undo2 size={14} /> Revert to here</button>}
        <button type="button" className="button subtle" onClick={tryFrom} title="Try a different direction from here, keeping the current line as it is"><GitBranch size={14} /> Try from here</button>
        {!showResult && history}
      </div>}
    </div>}
  </article>
}

/** An older version from before the chat, shown as a group in the history. */
function VersionRow({ graph, node, open, select, revert, tryFrom, prompts }: { graph: Graph; node: KnowledgeNode; open: boolean; select: () => void; revert?: () => void; tryFrom?: () => void; prompts?: ReactNode }) {
  const parent = graph.nodes.find(p => graph.edges.some(e => e.source === p.id && e.target === node.id && e.label === 'evolves into'))
  const chips = changeChips(node, parent)
  return <article className={`chapter version${open ? ' open' : ''}${node.emphasis === 'dimmed' ? ' dimmed' : ''}`} id={`chapter-${node.id}`}>
    <button type="button" className="chapter-head" aria-expanded={open} onClick={select}>
      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      <b>{node.title}</b>
      <small>{node.emphasis === 'dimmed' ? 'Ruled out' : node.emphasis === 'highlighted' ? 'Kept' : 'Version'}</small>
    </button>
    <div className="chapter-gist" onClick={open ? undefined : select}>
      {node.summary && <p>{node.summary}</p>}
      {open && chips.length > 0 && <div className="chips"><Chips chips={chips} /></div>}
    </div>
    {open && <div className="chapter-turns">
      {node.emphasis === 'dimmed' && node.dim_reason && <p className="muted">Ruled out: {node.dim_reason}</p>}
      {prompts}
      {node.attachments.length > 0 && <details className="version-notes"><summary>Files and charts ({node.attachments.length})</summary>
        {node.attachments.map(file => <Asset key={file.id} workspace={graph.id} file={file} />)}
      </details>}
      {node.markdown.trim() && node.markdown.trim() !== node.body.trim() && <details className="version-notes"><summary>Saved evidence</summary><pre>{node.markdown.trim()}</pre></details>}
      {node.refs.length > 0 && <details className="version-notes"><summary>Saved references</summary><ul>{node.refs.map((ref, index) => <li key={index}>{ref}</li>)}</ul></details>}
      {node.body.trim() && <details className="version-notes"><summary>Notes</summary><pre>{node.body.trim().slice(0, 6000)}</pre></details>}
      {(revert || tryFrom) && <div className="chapter-actions">
        {revert && <button type="button" className="button subtle" onClick={revert}><Undo2 size={14} /> Revert to here</button>}
        {tryFrom && <button type="button" className="button subtle" onClick={tryFrom}><GitBranch size={14} /> Try from here</button>}
      </div>}
    </div>}
  </article>
}

export type HistoryEntry =
  | { kind: 'version'; id: string; at?: string; node: KnowledgeNode }
  | { kind: 'chapter'; id: string; at?: string; view: ChapterView; depth: number }

/** The chat: the groups in order with day markers between them; the open one shows its full exchange. */
type PromptChapterEntry = Extract<HistoryEntry, { kind: 'chapter' }>

/** A strategy can span several checkpoints. Group for display while retaining each checkpoint. */
export function strategyGroups(entries: PromptChapterEntry[]) {
  const groups: { topic?: string; entries: PromptChapterEntry[] }[] = []
  for (const entry of entries) {
    const { view } = entry
    const topic = view.turns.some(turn => turn.speaker === 'Bridge') ? undefined
      : view.turns.map(turn => strategyTopic(turn.prompt)).find(Boolean) ?? strategyTopic(view.summary ?? '') ?? strategyTopic(view.label)
    const previous = groups.at(-1)
    if (topic && previous?.topic === topic) previous.entries.push(entry)
    else groups.push({ topic, entries: [entry] })
  }
  return groups
}

/** One thing you can do with a part of the conversation, with a line saying what it does. */
export type GroupAction = { label: string; detail: string; icon?: ReactNode; run?: () => void }


/** One part of the conversation, Claude Code style: a quiet divider with its topic, then the messages in full. */
/** An earlier prompt and its reply, from any chat in the project. */
export type PastTurn = { prompt: string; reply: string; at?: string; speaker: string; thread?: Thread; turn?: Turn }
/** The page anchor of a prompt in the conversation, so links can jump to it. */
export const turnAnchor = (turn: { prompt: string; at?: string }) => `turn-${(turn.at ?? '').replace(/\W/g, '')}-${turn.prompt.length}`

const scoreCache = new Map<string, number>()
/** Words that mean the same thing in prompts; the local model's vectors don't always see it (graph vs chart: 0.72). */
const sameAs: string[][] = [['graph', 'chart', 'plot', 'visua', 'diagr', 'figur'], ['filter', 'rule'], ['rever', 'undo', 'rollb', 'go back'], ['compa', 'versus']]
const canonical = (word: string) => sameAs.find(group => group.some(w => word.startsWith(w)))?.[0] ?? word
const topicsOf = (text: string) => new Set(topicWords(text).map(canonical))
/**
 * Earlier prompts like this one. Prompt vectors alone mislead in one project (unrelated prompts reach 0.81), so a match
 * needs a topic in common (synonyms count; words in most of the project's prompts don't) and 0.84 or more, or 0.90 alone.
 * Measured Dec 2: real repeats scored 0.86–0.96; unrelated prompts sharing a word ("file", "long") 0.70–0.82.
 * Messages in the conversation on screen are left out: you can already see them.
 */
function similarPrompts(prompt: string, at: string | undefined, pool: PastTurn[], visible: Turn[] = []) {
  const mine = vectorOf(prompt)
  if (!mine) return []
  const counts = new Map<string, number>()
  for (const past of pool) for (const w of topicsOf(past.prompt)) counts.set(w, (counts.get(w) ?? 0) + 1)
  const common = (w: string) => pool.length >= 5 && (counts.get(w) ?? 0) > pool.length * 0.4
  const topics = [...topicsOf(prompt)].filter(w => !common(w))
  return pool.flatMap(past => {
    if (past.prompt === prompt || !past.reply.trim() || (at && past.at && past.at >= at)) return []
    if (visible.some(turn => turn.prompt === past.prompt && turn.at === past.at)) return []
    const key = `${prompt}\u0000${past.prompt}`
    let score = scoreCache.get(key)
    if (score === undefined) {
      const theirs = vectorOf(past.prompt)
      if (!theirs) return []
      score = similarity(mine, theirs)
      scoreCache.set(key, score)
    }
    const theirs = topicsOf(past.prompt)
    const shared = topics.some(w => theirs.has(w))
    return score >= 0.9 || (score >= 0.84 && shared) ? [{ past, score }] : []
  }).sort((a, b) => (b.past.at ?? '').localeCompare(a.past.at ?? '')).slice(0, 5).map(x => x.past)
}

/** The end of a reply, where the result usually is: its last real paragraph, without images or METRIC lines. */
function outcome(reply: string) {
  const paragraphs = reply.split(/\n\s*\n/).map(p => p.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/^METRIC .*$/gm, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim()).filter(p => p.length > 20)
  const last = paragraphs.at(-1) ?? ''
  return last.length > 200 ? `${last.slice(0, 197).trimEnd()}…` : last
}

/** Under a prompt: the earlier prompts like it, folded into one line; open, a summary of what came of them and each one raw. */
function SimilarPrompts({ prompt, at, pool, visible, startOpen, jump, renderPast }: { prompt: string; at?: string; pool: PastTurn[]; visible?: Turn[]; startOpen: boolean; jump: (anchor: string) => void; renderPast: (past: PastTurn) => ReactNode }) {
  const [open, setOpen] = useState(startOpen)
  const [all, setAll] = useState(false)
  const matches = similarPrompts(prompt, at, pool, visible)
  const summary = open && matches.length ? aiSummary(matches.map(m => `You: ${m.prompt.slice(0, 400)}\n${m.speaker}: ${m.reply.slice(-600)}`).join('\n\n')) : undefined
  if (!matches.length) return null
  return <div className={`similar-prompts${open ? ' open' : ''}`}>
    <button type="button" className="similar-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <History size={12} aria-hidden="true" />Asked {matches.length === 1 ? 'something like this once before' : `something like this ${matches.length} times before`}
      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
    </button>
    {open && <div className="similar-card">
      <p className="similar-summary">{summary ?? 'Summarizing what came of them…'}</p>
      <ul>{matches.slice(0, all ? matches.length : 3).map((m, i) => <li key={i}>
        <details>
          <summary><span className="similar-prompt">{m.prompt}</span><small>{dayLabel(m.at)}</small></summary>
          <div className="similar-reply">
            <p className="similar-outcome">{outcome(m.reply)}</p>
            <div className="similar-links">
              <button type="button" onClick={() => jump(turnAnchor(m))}>Go to it in the chat <ArrowUpRight size={11} /></button>
            </div>
            <div className="similar-full">{renderPast(m)}</div>
          </div>
        </details>
      </li>)}</ul>
      {matches.length > 3 && !all && <button type="button" className="similar-all" onClick={() => setAll(true)}>Show {matches.length - 3} more</button>}
    </div>}
  </div>
}

type DraftState = { remote: boolean; exists: boolean; pushed: boolean; merged: boolean; main: string }
type Promotion = { kind: 'complete'; message: string } | { kind: 'conflict'; main: string; files: string[] }

function DraftSync({ view, fallback }: { view: ChapterView; fallback?: string }) {
  const commit = view.turns.at(-1)?.commit
  const branch = `draft/${view.thread.id}`
  const { workspace, project } = view.thread
  const [state, setState] = useState<DraftState>()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [conflict, setConflict] = useState<Extract<Promotion, { kind: 'conflict' }>>()
  const load = () => { if (project) void invoke<DraftState>('draft_state', { workspace, project, branch, commit }).then(setState).catch(() => undefined) }
  useEffect(load, [workspace, project, branch, commit])
  if (!state?.exists) return fallback ? <span>{fallback}</span> : null
  async function makeMain() {
    setBusy(true); setNote(''); setConflict(undefined)
    try {
      const result = await invoke<Promotion>('merge_draft', { workspace, project, branch, commit, label: view.label })
      if (result.kind === 'conflict') setConflict(result)
      // Done: the line itself now says it's in main, so no extra note.
    } catch (error) { setNote(String(error)) } finally { setBusy(false); load() }
  }
  const where = state.merged ? `In ${state.main}` : state.pushed ? 'Backed up to GitHub' : 'Saved on this Mac'
  return <div className="draft-sync">
    <span className="draft-where">{where}</span>
    {commit && state.remote && !state.merged &&
      <button type="button" className="draft-link" disabled={busy} onClick={() => void makeMain()}>
        {busy ? 'Checking main…' : 'Make this main'}
      </button>}
    {conflict && <div className="draft-confirm" role="status">
      <strong>Conflicts with {conflict.main}</strong>
      {conflict.files.length > 0 && <ul>{conflict.files.map(file => <li key={file}>{file}</li>)}</ul>}
      <span>Resolve these changes in the chat and then try again.</span>
    </div>}
    {note && <small className="draft-note" role="status">{note}</small>}
  </div>
}

function ConversationPart({ view, projectPath, renderReply, actions, footer, current, previousSpeaker, pastTurns = [], jump, renderPast }: {
  view: ChapterView; projectPath?: string; renderReply: (turn: Turn & { running?: boolean }) => ReactNode; actions: GroupAction[]; footer?: ReactNode; current: boolean; previousSpeaker?: string
  pastTurns?: PastTurn[]; jump: (anchor: string) => void; renderPast: (past: PastTurn) => ReactNode
}) {
  const files = useFiles(projectPath, view.range)
  const [showDiff, setShowDiff] = useState(false)
  const last = view.turns.at(-1)
  const restoredVersion = view.turns.length === 1 && last?.speaker === 'Bridge'
    ? /^Revert to “(.+)”$/.exec(last.prompt)?.[1]
    : undefined
  const restoreDetails = restoredVersion && last
    ? /^Restored the code to how it was after “.+” \(([0-9a-f]+)\)\. Everything after it stays in the history above\.\s*(.*)$/s.exec(last.reply)
    : null
  if (restoredVersion && restoreDetails && last && !view.node && !actions.some(action => action.run)) {
    const restoreNote = restoreDetails[2]
    return <section className="convo-part restore-event" id={`chapter-${view.chapter.id}`}>
      <div className="restore-heading" id={turnAnchor(last)}>
        <Undo2 size={16} aria-hidden="true" />
        <strong>Restored {restoredVersion}</strong>
        <small>{dayLabel(last.at ?? view.chapter.at)}</small>
      </div>
      <div className="restore-details">
        {!!files?.length && <span title={files.map(file => file.path).join('\n')}>
          {files.slice(0, 2).map(file => file.path.split('/').at(-1)).join(', ')}{files.length > 2 ? ` +${files.length - 2} files` : ''}
        </span>}
        <code title="Restored checkpoint">{restoreDetails[1]}</code>
        {last.commit && <DraftSync key={last.commit} view={view} fallback={restoreNote === 'Saved to GitHub.' ? restoreNote : undefined} />}
        {restoreNote && (!last.commit || restoreNote !== 'Saved to GitHub.') && <span>{restoreNote}</span>}
      </div>
      {footer}
    </section>
  }
  const changed = !view.running && Boolean(last?.commit) && (view.chips.length > 0 || !!files?.length || view.node)
  const chartOnly = Boolean(files?.length) && files!.every(f => f.path.startsWith('.bridge/visuals/'))
  const charts = view.running ? [] : (files ?? []).filter(f => f.status !== 'D' && /^\.bridge\/visuals\/.+\.(png|jpe?g|svg|webp)$/i.test(f.path)).map(f => f.path)
    .filter(path => !view.turns.some(t => t.reply.includes(path)))
  return <section className={`convo-part${view.running ? ' running' : ''}${current ? ' current' : ''}`} id={`chapter-${view.chapter.id}`}>
    <div className="convo-divider"><span>{view.label}</span><small>{dayLabel(view.chapter.at)}</small></div>
    {view.turns.map((turn, i) => {
      const before = i === 0 ? previousSpeaker : view.turns[i - 1].speaker
      return <Fragment key={i}>
        <div className={`bubble you${turn.speaker === 'Bridge' ? ' system' : ''}`} id={turnAnchor(turn)}><PromptText text={turn.prompt} /></div>
        {turn.speaker !== 'Bridge' && <SimilarPrompts prompt={turn.prompt} at={turn.at} pool={pastTurns} visible={view.turns} startOpen={false} jump={jump} renderPast={renderPast} />}
        {/* While the AI works, its progress sits right under the prompt and the reply streams in below it. */}
        {view.running && i === view.turns.length - 1 && footer}
        {turn.reply.trim() && <div className="bubble ai">{before !== turn.speaker && <span className="who">{turn.speaker}</span>}{renderReply(turn)}</div>}
      </Fragment>
    })}
    {!view.running && footer}
    {/* A chart the run saved but its reply doesn't show (for example when the reply was cut short) is shown here. */}
    {charts.length > 0 && last && <div className="bubble ai convo-chart">{renderReply({ ...last, reply: charts.map(path => `![${path.split('/').at(-1)}](${path})`).join('\n\n') })}</div>}
    {/* One quiet line: what changed and where it's saved. Next steps show only while pointing at this part. */}
    {!view.running && last?.commit && <div className="convo-changed">
      {!chartOnly && !!files?.length && <button type="button" className="change-files" aria-expanded={showDiff} title={`${files.map(f => f.path).join('\n')}\n\nShow what changed`} onClick={() => setShowDiff(v => !v)}>
        Changed {files.slice(0, 2).map(f => f.path.split('/').at(-1)).join(', ')}{files.length > 2 ? ` +${files.length - 2}` : ''}</button>}
      <DraftSync key={last.commit} view={view} />
    </div>}
    {showDiff && projectPath && view.range && <DiffView path={projectPath} range={view.range} close={() => setShowDiff(false)} workspace={view.thread.workspace} draft={view.thread.id} />}
    {changed && !chartOnly && view.node?.attachments.map(file => <Asset key={file.id} workspace={view.thread.workspace} file={file} />)}
    {!view.running && actions.some(action => action.run) && <div className="convo-actions">{actions.filter(action => action.run).map(action =>
      <button key={action.label} type="button" className="convo-action" title={action.detail} onClick={action.run}>{action.icon}{action.label}</button>)}</div>}
  </section>
}

export function ChatHistory({ graph, entries, thread, focus, select, projectPath, renderReply, revert, tryFrom, versionPrompts, current, branchedFrom, eras, history, pastTurns, bringBack }: {
  graph: Graph; entries: HistoryEntry[]; thread?: Thread; focus: string | null; select: (id: string) => void; projectPath?: string
  renderReply: (thread: Thread, turn: Turn & { running?: boolean }) => ReactNode; revert: (entry: HistoryEntry) => (() => void) | undefined; tryFrom: (entry: HistoryEntry) => (() => void) | undefined
  versionPrompts: (node: KnowledgeNode) => ReactNode; current?: ReactNode; branchedFrom?: { label: string; open: () => void }
  /** The project's eras from its repository: versions and groups are shown inside the era they belong to. */
  eras?: { list: Era[]; placement: Record<string, string>; isOpen: (era: Era) => boolean; toggle: (era: Era) => void; rules?: { id: string; text: string }[] }
  /** Every earlier prompt and reply in the project, for showing similar ones under each prompt. */
  pastTurns?: PastTurn[]
  /** The "bring back …" card, shown at the end of the conversation while it's open. */
  bringBack?: ReactNode
  /** Saving a part of the chat to the project's history, or proposing it for the repository's. */
  history?: (entry: HistoryEntry) => GroupAction[]
}) {
  useLocalModel()
  const lastChapter = [...entries].reverse().find(e => e.kind === 'chapter' && e.view.thread.id === thread?.id)?.id
  const render = (entry: HistoryEntry) => {
    const open = focus === entry.id
    return entry.kind === 'version'
      ? <VersionRow key={entry.id} graph={graph} node={entry.node} open={open} select={() => select(entry.id)} revert={revert(entry)} tryFrom={tryFrom(entry)} prompts={versionPrompts(entry.node)} />
      : <ChapterBlock key={entry.id} view={entry.view} open={open} current={entry.id === lastChapter} projectPath={projectPath} select={() => select(entry.id)}
        renderReply={turn => renderReply(entry.view.thread, turn)} revert={entry.id === lastChapter ? undefined : revert(entry)} tryFrom={tryFrom(entry)!}
        footer={entry.id === thread?.promptChapter && entry.view.thread.id === thread.id ? current : undefined} />
  }
  // The conversation: every part in order, oldest first, newest at the bottom by the box.
  // A part whose only message wasn't kept has nothing left to show, so it leaves no empty divider behind.
  const conversation = entries.filter((entry): entry is PromptChapterEntry => entry.kind === 'chapter' && (entry.view.turns.length > 0 || entry.view.running))
    .sort((a, b) => (a.view.chapter.at ?? '').localeCompare(b.view.chapter.at ?? ''))
  // Only actions that do something you can't do from the box: proposing a part for the repository's own history
  // (projects that keep one). Going back is "bring back …" in the box; memory is saved on its own.
  const actionsFor = (entry: PromptChapterEntry): GroupAction[] =>
    (history?.(entry) ?? []).filter(action => /repository|pull request/i.test(action.label))
  const versionEntries = entries.filter(entry => entry.kind === 'version')
  const earlier = eras?.list.length || versionEntries.length
  const earlierOpen = Boolean(focus && versionEntries.some(e => e.id === focus)) || Boolean(eras?.list.some(era => eras.isOpen(era)))
  const [showEarlier, setShowEarlier] = useState(false)
  // Links between prompts jump within the conversation; "Back" returns to where you were.
  const [back, setBack] = useState<number | null>(null)
  const scroller = () => document.querySelector<HTMLElement>('.bridge-chat-scroll .conversation-scroll, .bridge-chat-scroll [data-scroll], .bridge-chat-scroll')
  const scrollParent = (el: HTMLElement | null) => { let node = el?.parentElement; while (node && node.scrollHeight <= node.clientHeight + 1) node = node.parentElement; return node ?? scroller() }
  const jump = (anchor: string) => {
    const target = document.getElementById(anchor)
    if (!target) return
    const box = scrollParent(target)
    if (!box) return
    setBack(box.scrollTop)
    // An instant move: a smooth one starts near the bottom, where the chat still follows new messages and snaps back.
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3
    target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash')
  }
  const goBack = () => {
    const anchor = document.querySelector<HTMLElement>('.convo-part')
    const box = scrollParent(anchor)
    if (box && back !== null) box.scrollTop = back
    setBack(null)
  }
  const renderPast = (past: PastTurn) => past.thread && past.turn ? renderReply(past.thread, past.turn) : <div className="similar-plain">{past.reply}</div>
  const unplaced = eras ? versionEntries.filter(entry => !eras.placement[entry.id]) : versionEntries
  let lastDay = ''
  return <div className="chat-history">
    {branchedFrom && <button type="button" className="branch-note" onClick={branchedFrom.open}><GitBranch size={13} /> Tried from “{branchedFrom.label}”</button>}
    {earlier ? <details className="earlier-history" open={showEarlier || earlierOpen} onToggle={event => setShowEarlier((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>Earlier history · {eras?.list.length ? `${eras.list.length} eras` : `${versionEntries.length} versions`}</summary>
      {eras?.list.map(era => {
        const inside = versionEntries.filter(e => eras.placement[e.id] === era.id)
        return <EraSection key={era.id} era={era} open={eras.isOpen(era)} toggle={() => eras.toggle(era)}
          rules={era.status === 'current' ? eras.rules : undefined}>{inside.length ? inside.map(render) : null}</EraSection>
      })}
      {unplaced.map(entry => {
        const day = dayLabel(entry.at)
        const marker = day !== lastDay ? <div className="day-marker" key={`d-${entry.id}`}><span>{day}</span></div> : null
        lastDay = day
        return <Fragment key={entry.id}>{marker}{render(entry)}</Fragment>
      })}
    </details> : null}
    {conversation.map((entry, i) => <ConversationPart key={entry.id} view={entry.view} projectPath={projectPath} current={entry.id === lastChapter}
      renderReply={turn => renderReply(entry.view.thread, turn)} actions={actionsFor(entry)} footer={entry.id === thread?.promptChapter && entry.view.thread.id === thread.id ? current : undefined}
      previousSpeaker={conversation[i - 1]?.view.turns.at(-1)?.speaker} pastTurns={pastTurns} jump={jump} renderPast={renderPast} />)}
    {bringBack}
    {back !== null && <button type="button" className="jump-back" onClick={goBack}><CornerUpLeft size={13} /> Back to where you were</button>}
  </div>
}

/** A small line of one metric across checkpoints: the trend at a glance, last value labeled. */
function Sparkline({ name, points }: { name: string; points: Metric[] }) {
  const values = points.map(p => p.value)
  const min = Math.min(...values), max = Math.max(...values)
  const x = (i: number) => 6 + (i * 188) / Math.max(1, points.length - 1)
  const y = (v: number) => max === min ? 18 : 30 - ((v - min) / (max - min)) * 24
  const last = points.at(-1)!
  const first = points[0]
  const better = last.better === 'higher' ? last.value > first.value : last.better === 'lower' ? last.value < first.value : null
  return <div className="spark" title={points.map(p => formatMetric({ value: p.value, unit: p.unit ?? '' })).join(' → ')}>
    <div className="spark-head"><span>{name}</span><b className={better === null ? '' : better ? 'better' : 'worse'}>{formatMetric({ value: last.value, unit: last.unit ?? '' })}</b></div>
    <svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(' ')} />
      {points.map((p, i) => <circle key={i} cx={x(i)} cy={y(p.value)} r={i === points.length - 1 ? 2.6 : 1.6} />)}
    </svg>
  </div>
}

/** The side rail: headline metrics over time, then every chapter and version by day, branches indented. */
export function HistoryRail({ entries, activeThread, go, eraList, evidence }: { entries: HistoryEntry[]; activeThread?: string; go: (entry: HistoryEntry) => void; eraList?: ReactNode; evidence?: ReactNode }) {
  useLocalModel()
  // Trends for the metrics recorded most often, in the order checkpoints were made.
  const series = new Map<string, Metric[]>()
  for (const entry of entries) {
    const node = entry.kind === 'version' ? entry.node : entry.view.node
    for (const m of node?.metrics ?? []) if (!/trades|samples|count|setups/i.test(m.name)) series.set(m.name, [...(series.get(m.name) ?? []), m])
  }
  const trends = [...series].filter(([, points]) => points.length >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, 3)
  let lastDay = ''
  return <aside className="history-rail" aria-label="Project history">
    <h3>{eraList ? "Project eras" : "History"}</h3>
    {!eraList && trends.map(([name, points]) => <Sparkline key={name} name={name} points={points} />)}
    {evidence}
    {eraList ?? <ol>{[...entries].reverse().map(entry => {
      const day = dayLabel(entry.at)
      const marker = day !== lastDay ? <li className="rail-day" key={`d-${entry.id}`}>{day}</li> : null
      lastDay = day
      const label = entry.kind === 'version' ? entry.node.title : entry.view.label
      const depth = entry.kind === 'chapter' ? entry.depth : 0
      const here = entry.kind === 'chapter' && entry.view.thread.id === activeThread
      const dim = entry.kind === 'version' && entry.node.emphasis === 'dimmed'
      return <Fragment key={entry.id}>{marker}<li>
        <button type="button" className={`rail-item${here ? ' here' : ''}${dim ? ' dim' : ''}${entry.kind === 'chapter' && entry.view.running ? ' running' : ''}`}
          style={{ paddingLeft: 10 + depth * 12 }} onClick={() => go(entry)} title={entry.kind === 'chapter' ? entry.view.summary ?? label : entry.node.summary}>
          {depth > 0 && <GitBranch size={11} />}<span>{label}</span>
        </button>
      </li></Fragment>
    })}</ol>}
  </aside>
}
