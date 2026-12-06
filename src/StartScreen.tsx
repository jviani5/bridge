import thoughtWebIcon from '../src-tauri/icons/icon.png'
import { invoke } from '@tauri-apps/api/core'
import { open as pickFolder } from '@tauri-apps/plugin-dialog'
import { ArrowLeft, ArrowRight, Check, Copy, FolderGit2, FolderInput, FolderOpen, Plus } from 'lucide-react'
import { useEffect, useId, useState, type FormEvent } from 'react'
import { api, arrange, id, makeNode, type Graph, type Workspace } from './model'
import { cardSize } from './VersionPreview'
import { LocalSetup } from './LocalSetup'
import { SAMPLE_ID, keepSample, sampleKept } from './sampleProject'
import { SetupCheck } from './SetupCheck'
import { ago } from './ProjectsHome'

interface ProjectGit { exists: boolean; repository: boolean; head: string }
interface AgentRow { id: string; platform: string; on: boolean; installed: boolean | null; signedIn?: boolean | null; signingIn?: boolean; hint?: string }
export interface FoundTool { id: string; name: string; state: 'ready' | 'needs-agent' | 'detected'; found: string[]; hint: string }
// Claude and Codex are the two to start with. Other tools, like Cursor, appear once Bridge finds them on this Mac.
const starters = ['claude', 'codex']
const platforms: Record<string, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', qwen: 'Qwen Code', antigravity: 'Antigravity CLI' }
const agentRows: AgentRow[] = starters.map(id => ({ id, platform: platforms[id], on: id === 'claude', installed: null }))


interface Props {
  workspaces: Workspace[]
  initial?: { step: 'new' }
  current: string | null
  open: (workspace: string) => void
  created: (graph: Graph) => void
  close: () => void
  /** Opens the projects screen with every project. */
  allProjects?: () => void
  /** When each project was last active. */
  activity?: Record<string, number | undefined>
}

export function StartScreen({ workspaces, initial, current, open, created, close, allProjects, activity = {} }: Props) {
  const [step, setStep] = useState<'home' | 'new' | 'open' | 'import'>(initial?.step ?? 'home')
  // A brand-new project gets its own folder; you can also start from a folder you already have.
  const [location, setLocation] = useState<'new' | 'existing'>('new')
  const importing = step === 'import'
  const where = importing ? 'existing' : location
  const [parent, setParent] = useState('')
  const [about, setAbout] = useState('')
  useEffect(() => { invoke<string>('project_default_parent').then(setParent).catch(() => {}) }, [])
  // Esc steps back to the start, then closes this screen when a project is open behind it.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || working) return
      if ((event.target as HTMLElement | null)?.closest('textarea, input') && (event.target as HTMLInputElement).value) return
      event.preventDefault()
      if (step !== 'home' && !initial?.step) setStep('home')
      else if (current) close()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const [name, setName] = useState('')
  const [folder, setFolder] = useState('')
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project'
  const [git, setGit] = useState<ProjectGit | null>(null)
  const [agents, setAgents] = useState(agentRows)
  const [others, setOthers] = useState<FoundTool[]>([])
  const [showHint, setShowHint] = useState('')
  const [cliNote, setCliNote] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)

  const pickerId = useId()
  const [scanVersion, setScanVersion] = useState(0)
  const [scanning, setScanning] = useState(false)
  const [scanFailed, setScanFailed] = useState(false)
  useEffect(() => {
    if (step !== 'new' && step !== 'import') return
    let active = true
    setScanning(true)
    setScanFailed(false)
    void invoke<FoundTool[]>('agent_scan').then(found => {
      if (!active) return
      setOthers(found.filter(tool => tool.state === 'detected'))
      setAgents(rows => {
        const byId = new Map(found.map(tool => [tool.id, tool]))
        const ids = [...new Set([...starters, ...found.filter(tool => tool.state !== 'detected').map(tool => tool.id)])]
        const next = ids.map(id => {
          const tool = byId.get(id)
          const previous = rows.find(row => row.id === id)
          const installed = tool?.state === 'ready'
          return { ...previous, id, platform: platforms[id] ?? tool?.name ?? id,
            installed, on: installed && Boolean(previous?.on), hint: tool?.hint || undefined }
        })
        if (!rows.some(row => row.installed !== null) && !next.some(row => row.on)) {
          const first = next.find(row => row.installed)
          if (first) first.on = true
        }
        return next
      })
      for (const tool of found.filter(tool => tool.state === 'ready' && starters.includes(tool.id))) {
        void invoke<{ signed_in: boolean | null }>('agent_status', { agent: tool.id })
          .then(status => { if (active) setAgents(rows => rows.map(row => row.id === tool.id ? { ...row, signedIn: status.signed_in } : row)) })
          .catch(() => undefined)
      }
    }).catch(() => { if (active) setScanFailed(true) })
      .finally(() => { if (active) setScanning(false) })
    return () => { active = false }
  }, [step, scanVersion])
  async function signIn(id: string) {
    setAgents(rows => rows.map(r => r.id === id ? { ...r, signingIn: true } : r))
    try {
      const ok = await invoke<boolean>('agent_login', { agent: id })
      setAgents(rows => rows.map(r => r.id === id ? { ...r, signedIn: ok, signingIn: false } : r))
    } catch (e) {
      setError(String(e))
      setAgents(rows => rows.map(r => r.id === id ? { ...r, signingIn: false } : r))
    }
  }
  // Check the folder once typing pauses, so partial paths don't each touch the disk.
  useEffect(() => {
    setGit(null)
    if (!folder.startsWith('/')) return
    const timer = setTimeout(() => invoke<ProjectGit>('project_git', { path: folder }).then(setGit).catch(() => setGit(null)), 450)
    return () => clearTimeout(timer)
  }, [folder])

  async function choose() {
    const picked = await pickFolder({ directory: true, title: 'Choose the project folder' })
    if (typeof picked === 'string') {
      setFolder(picked)
      if (!name.trim()) setName(picked.split('/').filter(Boolean).pop()?.replace(/[-_]+/g, ' ') ?? '')
    }
  }
  async function create(event: FormEvent) {
    event.preventDefault()
    const chosen = agents.filter(a => a.on && a.installed)
    if (!name.trim() || (where === 'existing' && !folder) || !chosen.length) { setError(where === 'existing' ? 'Add a name, a folder, and at least one AI.' : 'Add a name and at least one AI.'); return }
    setWorking(true)
    setError('')
    try {
      const projectFolder = where === 'new' ? await invoke<string>('project_create_folder', { parent, name: name.trim(), about }) : folder
      if (where === 'new') setFolder(projectFolder)
      const existing = importing ? await invoke<ProjectGit>('project_git', { path: projectFolder }) : null
      const state = existing?.head ? existing : await invoke<ProjectGit>('project_baseline', { path: projectFolder })
      const blank = await api.create(name.trim())
      const base = makeNode('version', `${name.trim()} v1`, (about.trim().split(/(?<=[.!?])\s/)[0] || 'The starting version').slice(0, 180), 0, 0)
      base.git = state.head
      // The first AI you chose runs ideas from the bar; you can switch it there any time.
      try { localStorage.setItem('thoughtweb.ais', JSON.stringify(chosen.map(a => a.id === 'claude' ? 'claude-opus' : a.id))) } catch { /* optional */ }
      let next: Graph = {
        ...blank, layout: 'timeline',
        nodes: [base],
        edges: [],
        projects: [{ id: id(), name: name.trim(), path: projectFolder, repository: '' }],
      }
      next = { ...arrange(next, 'hierarchical', cardSize(next)), layout: 'timeline' }
      const saved = await api.save(next, 'Started the project')
      // A new project starts clean, even if an earlier one with the same name remembered its compare runs.
      try { localStorage.removeItem(`thoughtweb.compare.${saved.id}`) } catch { /* optional */ }
      created(saved)
      // Straight to the map.
      open(saved.id)
    } catch (e) { setError(String(e)) } finally { setWorking(false) }
  }
  // The sample is offered on first open only. Opened, it becomes a project like yours; skipped, it's removed.
  const kept = sampleKept()
  const projects = workspaces.filter(w => !w.error && (!w.sample || (kept && w.id === SAMPLE_ID)))
  // The sample gets a small real website of its own, so prompts, charts and previews work as in your projects.
  async function startSample(sampleId: string) {
    setWorking(true); setError('')
    try {
      const graph = await api.load(sampleId)
      if (!graph.projects.length) {
        const path = await invoke<string>('sample_project_folder')
        await api.save({ ...graph, projects: [{ id: id(), name: 'Personal Website', path, repository: '' }] }, 'Linked the sample website')
      }
      keepSample()
      open(sampleId)
    } catch (e) { setError(String(e)) } finally { setWorking(false) }
  }
  const sample = kept ? undefined : workspaces.find(w => w.id === SAMPLE_ID && w.sample && !w.error)
  return <div className="start-screen">
    <div className="start-drag" data-tauri-drag-region />
    <div className="start-glow" aria-hidden />
    {step === 'home' && <section className="start-home">
      <div className="start-mark"><img src={thoughtWebIcon} alt="" /></div>
      <h1>Bridge</h1>
      <p className="start-tagline">Memory for big AI projects. Bridge remembers what you tried and what came of it, so you can pick up where you left off.</p>
      <div className="start-choices">
        {projects.length > 0 && <section className="start-projects" aria-label="Your projects">
          {projects.slice(0, 4).map((w, i) => <button key={w.id} type="button" className={`start-project${i === 0 ? ' first' : ''}`} onClick={() => open(w.id)}>
            <span className="start-project-text">
              <strong>{w.name}{i === 0 && <em>Continue</em>}</strong>
            </span>
            <span className="start-project-when">{ago(activity[w.id]).replace('Active ', '')}</span>
            <ArrowRight size={16} />
          </button>)}
          {projects.length > 4 || allProjects ? <button type="button" className="start-all" onClick={() => allProjects ? allProjects() : setStep('open')}>All {projects.length} projects <ArrowRight size={12} /></button> : null}
        </section>}
        {sample && <button type="button" className="start-card" disabled={working} onClick={() => void startSample(sample.id)}>
          <span className="start-card-icon"><FolderOpen size={18} /></span>
          <span><strong>Start with a sample: Personal Website</strong><small>A made-up project to explore first. Start your own instead and it goes away.</small></span>
          <ArrowRight size={16} />
        </button>}
        <div className="start-pair">
          <button className="start-card" onClick={() => setStep('new')}>
            <span className="start-card-icon"><Plus size={18} /></span>
            <span><strong>New project</strong><small>Describe the idea; Bridge makes the folder.</small></span>
          </button>
          <button className="start-card" onClick={() => { setError(''); setStep('import') }}>
            <span className="start-card-icon"><FolderInput size={18} /></span>
            <span><strong>Import a project</strong><small>A folder from Claude Code, Codex or Cursor.</small></span>
          </button>
        </div>
      </div>
      {error && step === 'home' && <p className="error" role="alert">{error}</p>}
      <SetupCheck />
      <LocalSetup />
      <div className="start-links">
        <button className="start-skip" onClick={() => void invoke<string>('install_cli').then(path => setCliNote(`Installed at ${path}. AI agents can now run \`bridge\`.`)).catch(e => setCliNote(String(e)))}>Install the bridge command</button>
      </div>
      {cliNote && <p className="start-note-small">{cliNote}</p>}
    </section>}

    {step === 'open' && <section className="start-panel">
      <button className="start-back" onClick={() => setStep('home')}><ArrowLeft size={15} /> Back</button>
      <h2>Open a project</h2>
      <div className="start-list">{workspaces.filter(w => !w.error).map(w => <button key={w.id} className="start-row" onClick={() => open(w.id)}>
        <span className="start-row-icon"><FolderGit2 size={17} /></span>
        <span><strong>{w.name}</strong>{w.sample && <small>Sample</small>}</span>
        {w.id === current && <em>Open now</em>}
        <ArrowRight size={16} />
      </button>)}</div>
    </section>}

    {(step === 'new' || importing) && <form className="start-panel" onSubmit={create}>
      <button type="button" className="start-back" onClick={() => { setError(''); setStep('home') }}><ArrowLeft size={15} /> Back</button>
      <h2>{importing ? 'Import an AI project' : 'Start a new project'}</h2>
      <p className="start-lead">{importing
        ? 'Choose your existing project folder. Bridge starts from the latest local commit. Uncommitted edits stay in your folder. Chats from other apps stay there.'
        : 'Bridge saves the project as version 1. Each AI then builds its own proposal on its own branch.'}</p>
      <label className="field">Project name<input value={name} onChange={e => setName(e.target.value)} maxLength={80} placeholder="Study planner" autoFocus /></label>
      {where === 'new' && <label className="field">What are you building? <span className="field-hint">Becomes the project's README, so every AI starts from the same idea.</span>
        <textarea value={about} onChange={e => setAbout(e.target.value)} rows={3} maxLength={4000} placeholder="A command-line tool that turns a list of exams into a day-by-day study plan." /></label>}
      <div className="field">
        {!importing && <div className="where-switch" role="radiogroup" aria-label="Project folder">
          <button type="button" role="radio" aria-checked={where === 'new'} onClick={() => setLocation('new')}>New folder</button>
          <button type="button" role="radio" aria-checked={where === 'existing'} onClick={() => setLocation('existing')}>Existing folder</button>
        </div>}
        {where === 'new' ? <div className="new-folder">
          <span title={`${parent}/${slug}`}>Creates <code>{parent.replace(/^\/Users\/[^/]+/, '~')}/{slug}</code></span>
          <button type="button" className="link-button" onClick={() => void pickFolder({ directory: true, title: 'Choose where to create the project' }).then(p => { if (typeof p === 'string') setParent(p) })}>Change location</button>
        </div> : <>
          <div className="folder-pick">
            <button type="button" className="button subtle" onClick={() => void choose()}><FolderOpen size={15} /> {folder ? 'Change…' : 'Choose folder…'}</button>
            <input className="folder-path" value={folder} onChange={e => setFolder(e.target.value.trim())} placeholder="or paste a folder path" aria-label="Project folder path" spellCheck={false} />
          </div>
          {git && <span className="field-hint">{!git.exists ? 'No folder at that path.' : git.repository && git.head ? `Git repository · version 1 will be ${git.head}` : 'Bridge will save the current files in a local Git commit for version 1.'}</span>}
        </>}
      </div>
      <fieldset className="field choice-list"><legend>Your AIs</legend>
        <div className="agent-scan-row">
          <span className="field-hint" role="status">{scanning ? 'Looking for AI tools on this Mac…' : scanFailed ? 'Couldn’t scan for AI tools.' : 'Choose which installed AIs to add.'}</span>
          <button type="button" className="link-button" disabled={scanning} onClick={() => setScanVersion(version => version + 1)}>Scan again</button>
        </div>
        {agents.map(a => {
          const inputId = `${pickerId}-${a.id}`
          return <div key={a.id} className={`choice agent-choice${a.on ? '' : ' off'}${a.installed ? ' selectable' : ''}`}>
            <input id={inputId} type="checkbox" checked={a.on && a.installed === true} disabled={!a.installed} aria-label={`Use ${a.platform}`}
              onChange={event => { const on = event.currentTarget.checked; setAgents(list => list.map(row => row.id === a.id ? { ...row, on } : row)) }} />
            <label className="agent-platform" htmlFor={inputId}>{a.platform}</label>
            {a.installed === false && a.hint ? <button type="button" className="button subtle agent-signin" aria-expanded={showHint === a.id} onClick={() => setShowHint(v => v === a.id ? '' : a.id)}>Get CLI</button>
              : a.installed === false ? <small className="agent-missing">Not found on this Mac</small>
              : a.signingIn ? <small className="agent-found">Finish signing in in your browser…</small>
              : a.signedIn === false ? <button type="button" className="button subtle agent-signin" onClick={() => void signIn(a.id)}>Sign in</button>
              : a.signedIn ? <small className="agent-ready"><Check size={12} /> Ready</small>
              : a.installed && <small className="agent-found">CLI found</small>}
            {showHint === a.id && a.hint && <AgentHint text={a.hint} />}
          </div>
        })}
        {others.length > 0 && <p className="agent-others">Also on this Mac: {others.map(o => o.name).join(', ')}. Bridge can't run {others.length === 1 ? 'it' : 'these'} yet.</p>}
      </fieldset>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="button primary" disabled={working}>{working ? (importing ? 'Importing…' : 'Creating…') : <>{importing ? 'Import project' : 'Create project'} <ArrowRight size={15} /></>}</button></div>
    </form>}

  </div>
}

/** An install step for a tool's command-line agent, with the command ready to copy. */
function AgentHint({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const command = /:\s*((?:curl|npm|brew)\s.+)$/.exec(text)?.[1]
  return <div className="agent-hint">
    <span>{command ? text.slice(0, text.lastIndexOf(command)).replace(/:\s*$/, '.') : text}</span>
    {command && <span className="agent-hint-command"><code>{command}</code>
      <button type="button" className="button subtle" onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true))}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? 'Copied' : 'Copy'}</button></span>}
  </div>
}
