import { invoke } from '@tauri-apps/api/core'
import { withoutSessionPrompt, type ChapterView, type Thread } from './Chat'
import type { ProgressRecord } from './Progress'
import type { ProjectMap } from './Components'

/**
 * A project's memory as text files in its workspace folder (memory/):
 *   chats/<id>.md    a readable account of one chat: its groups, their summaries, and the kept prompts and replies
 *   chats/<id>.json  the same chat for Bridge to load back
 *   evidence/<project>.json and .md   evidence filed into versions
 *   project.json and project.md   the overview and components the local AI mapped
 * Only what was kept is written; messages that didn't change the project never reach a file.
 */
type File = { path: string; content: string }

const day = (at?: string) => (at ? new Date(at) : undefined)?.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) ?? ''
const quote = (text: string) => text.trim().split('\n').map(line => `> ${line}`).join('\n')

/** The durable part of a chat: no unsaved message, no live run state. */
export function savedThread(thread: Thread): Thread {
  return withoutSessionPrompt(thread)
}

export function threadMarkdown(project: string, thread: Thread, views: ChapterView[]): string {
  const lines = [`# ${project}${thread.component ? ` · ${thread.component.name}` : ''} · chat from ${day(thread.created)}`, '',
    `Answered by ${[...new Set(thread.turns.map(t => t.speaker))].join(', ') || thread.target.label}. ${thread.from ? 'Tried as a new direction from an earlier group.' : ''}`.trim(), '']
  for (const view of views) {
    if (!view.turns.length) continue
    lines.push(`## ${view.label}`, '', `${day(view.chapter.at)}${view.node ? ` · saved as a version${view.node.git ? ` (${view.node.git})` : ''}` : ''}`, '')
    if (view.summary) lines.push(view.summary, '')
    if (view.chips.length) lines.push(view.chips.map(c => c.text).join(' · '), '')
    for (const turn of view.turns) {
      lines.push(`**You:** ${turn.prompt.trim()}`, '')
      if (turn.reply.trim()) lines.push(`**${turn.speaker}:**`, '', quote(turn.reply), '')
      if (turn.commit) lines.push(`Commit \`${turn.commit.slice(0, 12)}\``, '')
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n'
}

export function evidenceMarkdown(project: string, records: ProgressRecord[], versionName: (id?: string) => string): string {
  const lines = [`# ${project} · evidence`, '']
  for (const record of [...records].sort((a, b) => b.at.localeCompare(a.at))) {
    lines.push(`## ${record.title}`, '', [day(record.at), record.version ? `filed in ${versionName(record.version)}` : 'unfiled'].filter(Boolean).join(' · '), '')
    for (const text of [record.change, record.baseline && `Compared with: ${record.baseline}`, record.outcome && `Result: ${record.outcome}`, record.decision && `Decision: ${record.decision}`]) if (text) lines.push(text, '')
  }
  return lines.join('\n') + '\n'
}

const written = new Map<string, string>()
/** Writes the files that changed since the last write; unchanged ones are skipped here and on disk. */
export async function writeMemory(workspace: string, files: File[]) {
  for (const file of files) {
    const key = `${workspace}/${file.path}`
    if (written.get(key) === file.content) continue
    try {
      await invoke('memory_write', { workspace, path: file.path, content: file.content })
      written.set(key, file.content)
    } catch (error) { console.error('Could not save project memory', file.path, error) }
  }
}

/** The chats and evidence saved for a workspace, to merge with what this Mac has in its app storage. */
export async function readMemory(workspace: string): Promise<{ threads: Thread[]; evidence: Record<string, ProgressRecord[]>; project?: ProjectMap }> {
  const files = await invoke<File[]>('memory_read', { workspace }).catch(() => [] as File[])
  const threads: Thread[] = []
  const evidence: Record<string, ProgressRecord[]> = {}
  let project: ProjectMap | undefined
  for (const file of files) {
    written.set(`${workspace}/${file.path}`, file.content)
    if (!file.path.endsWith('.json')) continue
    try {
      const value = JSON.parse(file.content)
      if (file.path.startsWith('chats/') && value?.id && Array.isArray(value.turns)) threads.push(value as Thread)
      if (file.path === 'project.json' && typeof value?.overview === 'string' && Array.isArray(value.components)) project = { moves: {}, sources: [], ...value }
      if (file.path.startsWith('evidence/') && Array.isArray(value)) evidence[file.path.slice(9, -5)] = value as ProgressRecord[]
    } catch { /* a hand-edited file that isn't valid JSON is left alone */ }
  }
  return { threads, evidence, project }
}
