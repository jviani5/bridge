import { invoke } from '@tauri-apps/api/core'
import { Pin, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ProjectMap } from './Components'

type Row = { row: { id: string; name: string }; at?: number; working: boolean }

export const ago = (at?: number) => {
  if (!at) return ''
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'Active just now'
  if (minutes < 60) return `Active ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `Active ${hours} h ago`
  const days = Math.round(hours / 24)
  return days < 7 ? `Active ${days} day${days > 1 ? 's' : ''} ago` : `Active ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
}
/** Each project's saved map (its overview), read from memory/project.json. */
export function useProjectMaps(ids: string[]) {
  const [maps, setMaps] = useState<Record<string, ProjectMap>>({})
  const key = ids.join()
  useEffect(() => {
    let live = true
    void invoke<{ path: string; content: string }[]>('memory_project_maps', { workspaces: ids }).then(files => {
      if (!live) return
      const next: Record<string, ProjectMap> = {}
      for (const file of files) try { next[file.path] = JSON.parse(file.content) } catch { /* left out */ }
      setMaps(next)
    }).catch(() => undefined)
    return () => { live = false }
  }, [key])
  return maps
}
/** The overview's first sentence, for one line under a name. */
export const firstSentence = (overview: string) => {
  const text = paragraph(overview)
  const first = /^(.{30,200}?[.!?])(\s|$)/.exec(text)?.[1] ?? text.slice(0, 160)
  return first.length < text.length && !/[.!?]$/.test(first) ? `${first}…` : first
}

/** The overview paragraph, without its citations; the card shows as much as fits. */
const paragraph = (overview: string) => overview.replace(/\s*\[\d+\]/g, '').replace(/\s+([.,;:])/g, '$1').trim()

/** The screen outside any project: every project as a card with what it is, its parts, and what's open. */
export function ProjectsHome({ rows, pinned, open, newProject }: { rows: Row[]; pinned: string[]; open: (id: string) => void; newProject: () => void }) {
  const maps = useProjectMaps(rows.map(r => r.row.id))
  const ordered = [...rows].sort((a, b) => Number(pinned.includes(b.row.id)) - Number(pinned.includes(a.row.id)) || (b.at ?? 0) - (a.at ?? 0))

  return <section className="projects-home" aria-label="Your projects">
    <header>
      <div><h1>Your projects</h1><p>Pick up where you left off.</p></div>
      <button type="button" className="button primary" onClick={newProject}><Plus size={15} /> New project</button>
    </header>
    <div className="projects-grid">
      {ordered.map(({ row, at, working }) => {
        const map = maps[row.id]
        return <button key={row.id} type="button" className="project-card" onClick={() => open(row.id)}>
          <span className="project-card-top">
            <strong>{row.name}</strong>
            {pinned.includes(row.id) && <Pin size={12} aria-label="Pinned" />}
            <small className={working ? 'working' : ''}>{working ? 'AI working' : ago(at)}</small>
          </span>
          <span className="project-card-gist">{map?.overview ? paragraph(map.overview) : 'No overview yet. Open it and Bridge writes one from the project’s history.'}</span>
        </button>
      })}
      <button type="button" className="project-card new" onClick={newProject}><Plus size={18} /><strong>New project</strong><span>Link a folder and start a chat.</span></button>
    </div>
  </section>
}
