import { SAMPLE_ID, sampleKept, sampleProjectMap } from './sampleProject'
import { ComponentHistory, ProjectOverview, componentItems, makeAsks, fileNewRecords, sameComponent, filedComponent, closestComponent, matchPromptComponent, makeProjectMap, mapMarkdown, unmapped, type ProjectMap, type OpenQuestion } from './Components'
import { keepByHand, shouldKeep, useRetention } from './retention'
import { evidenceMarkdown, readMemory, savedThread, threadMarkdown, writeMemory } from './memoryFiles'
import { ProjectsHome } from './ProjectsHome'
import { ProjectSearch, plain, relatedWork, topicWords, searchStatusWords, searchWhen, type Related, type SearchItem } from './Search'
import bridgeIcon from '../src-tauri/icons/icon.png'
import { Fragment, StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { listen } from '@tauri-apps/api/event'
import { createRoot } from 'react-dom/client'
import { BookOpen, BookPlus, ChevronsUpDown, Ellipsis, Github, Menu, Pin, Plus } from 'lucide-react'
import { Toaster, toast } from 'sonner'
import { parseReplay, ReplayDialog, ReplayReply, replayRule, replayTime, type ReplayResult, type ReplaySpec } from './BotReplay'
import { ChatReply, visualMime, type VisualSource } from './ChatReply'
import { recommendVersion, type HistoryVersion } from './VersionBuckets'
import type { ProgressRecord } from './Progress'
import { ConversationScroll } from './ConversationScroll'
import { formatMetric } from './Metrics'
import { UsageBars } from './UsageBars'
import { RunProgress, agentRun, completionNotices, dismissCompletion, listAgents, runningNodes, startRun, useRuns, type AgentInfo, type CompletionNotice , pendingApproval, clearApproval, alwaysAllowed, allowAlways} from './AgentPanel'
import { Composer, targetsFor, type AiModels, type Target } from './Composer'
import { PromptStack, currentLink, currentSetup, inCurrentSetup, type PromptCard } from './Experiment'
import { StartScreen } from './StartScreen'
import { api, id, makeNode, type Graph, type KnowledgeNode, type Project, type Workspace } from './model'
import { FormDialog, IconButton, type Form } from './ui'
import { buildMemoryInstruction, projectContext, versionMemory, type MemoryEntry } from './projectMemory'
import { embedNow, localJob, localModelReady, similarity, startLocalModel, useLocalModel } from './localModel'
import { LocalBusy } from './LocalSetup'
import { GitHubSetup } from './GitHubSetup'
import { ApprovalBar, approvalFor } from './Approvals'
import { SetupGate } from './SetupGate'
import { OutsideUpdate, type OutsideState, type OutsideTurn } from './OutsideUpdate'
import { BringBackCard, bringBackQuery } from './BringBack'
import { SidePane, openInPane, usePane } from './SidePane'
import { ChatHistory, PromptText, type GroupAction, GROUPING, chapterViews, continuesChapter, regroup, earlierVersions, loadActive, loadThreads, metricsIn, saveActive, saveThreads, threadNode, threadReplyKey, threadTurns, withoutSessionPrompt, type HistoryEntry, type Thread } from './Chat'
import '@fontsource-variable/inter'
import './style.css'
import { eraRange, placeInEras, resultChips, type Era, type HistoryDoc } from './Eras'

type MenuItem = { name: string; run: () => void; danger?: boolean; hint?: string; divider?: boolean }
type Popup = { x: number; y: number; items: MenuItem[] }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Conversations from before the chat, about one card each: shown inside the older versions they belong to. */
type OldConversation = { node: KnowledgeNode; target: Target; turns: { prompt: string; reply: string; speaker: string; commit?: string }[]; prompt: string; commit?: string }
const oldConversations = (): Record<string, OldConversation> => { try { return JSON.parse(localStorage.getItem('thoughtweb.local-conversations.v1') ?? 'null') ?? {} } catch { return {} } }
const oldReplyKey = (c: OldConversation) => `thoughtweb.local-conversations.v1/${c.node.id}/${c.turns.length}`

// Small per-Mac preferences.
const read = <T,>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback } catch { return fallback } }
const write = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* optional */ } }

/** Like Claude Code's session list: "now", "5m", "3h", "2d", then a date. */
function ago(at: number) {
  if (!at) return ''
  const minutes = Math.floor((Date.now() - at) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`
  if (minutes < 60 * 24 * 7) return `${Math.floor(minutes / 1440)}d`
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Messages that ask to see something get a chart, made from the project's own code and data. */
const wantsVisual = (text: string) => /\b(?:show|chart|plot|graph|visuali[sz]e|draw|picture|compare|replay)\b/i.test(text)
  && !/^\s*(?:what|why|how|which|is|are|does|do)\b[^?]*\?\s*$/i.test(text)
const visualBrief = [
  'This message asks for a visual. Make it from the project\'s own code and data, not from memory:',
  'write a short script, run it, and save one clear chart as a PNG under .bridge/visuals/ with a descriptive file name (an SVG is fine if PNG tools aren\'t available)',
  '(axes labeled with units, each version named in the legend, the date range in the title).',
  'To compare versions, run each version\'s code from Git (for example in a temporary worktree or with git show <commit>:<file>) on the same data.',
  '"Last week" means the most recent five trading days in the project\'s data.',
  'Embed the chart in your reply with Markdown image syntax and its relative path, say in one or two sentences what it shows, and verify that the file actually exists before linking it. Bridge saves the generated files.',
  'To show how a web page or interface looks, don\'t draw it: save the page itself as one self-contained HTML file under .bridge/visuals/ (CSS inlined, images inlined or left out) and link it as a normal Markdown link, like [Homepage](.bridge/visuals/homepage.html). Bridge shows it live in the chat.',
].join(' ')

/** "An interactive chart", "hover to see…", "a dashboard": a live page, not a picture. */
const wantsInteractive = (text: string) => /\b(?:interactive|hover(?:ing|able)?|zoom(?:able)?|tooltips?|clickable|explor(?:e|able)|dashboard|drill)\b/i.test(text)
const interactiveBrief = [
  'This message asks for an interactive visual. Make it from the project\'s own code and data, not from memory: run the code, then save one self-contained HTML page under .bridge/visuals/ with a descriptive file name.',
  'Put the data in the page itself (a JSON object in a script tag); the page can\'t fetch anything once it opens.',
  'A charting library may load from cdn.jsdelivr.net, unpkg.com or cdnjs.cloudflare.com (for example lightweight-charts for price candles, or Chart.js or Plotly), and fonts from Google Fonts; nothing else loads.',
  'Make it work in light and dark, with hover details, labeled axes with units and the date in the title. It opens in a side panel 400 to 900 pixels wide, so make the layout responsive (stack side columns under the chart when narrow).',
  'Link it in your reply as a normal Markdown link, like [Setups chart](.bridge/visuals/setups.html), say in one or two sentences what it shows, and verify the file exists before linking it. Bridge opens it beside the chat.',
].join(' ')

type CheckoutPush = { repository: string; branch: string; commit: string; base: string; count: number }

type SavedCheckpoint = {
  commit: string
  branch: string
  at: string
  summary: string
  component: string
  files: string[]
  backed_up: boolean
}

function checkpointEntry(record: SavedCheckpoint): Extract<HistoryEntry, { kind: 'version' }> {
  const node = makeNode('version', record.summary, record.files.join(', '), 0, 0)
  return { kind: 'version', id: record.commit, at: record.at, node: { ...node, id: record.commit, created: record.at, git: `${record.branch}@${record.commit}` } }
}

/** The local AI's guesses shouldn't hold up a message: if it's busy (writing an overview, say), go with the fallback. */
const within = <T,>(ms: number, work: Promise<T>, fallback: T) =>
  Promise.race([work.catch(() => fallback), new Promise<T>(done => window.setTimeout(() => done(fallback), ms))])

function App() {
  const [replayReply, setReplayReply] = useState<{ workspace: string; project: string; prompt: string; thread?: string; spec?: ReplaySpec; result?: ReplayResult; error?: string }>()
  const [replayPage, setReplayPage] = useState<{ url: string; day: string; title?: string; image?: boolean }>()
  const [replaying, setReplaying] = useState(false)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  // Open straight into the last project; the start screen is for the first launch and new projects.
  const [start, setStart] = useState<{ step?: 'new' } | null>(() => localStorage.getItem('thoughtweb.workspace') ? null : {})
  const [workspace, setWorkspace] = useState<string | null>(() => localStorage.getItem('thoughtweb.workspace'))
  const [overviewVisible, setOverviewVisible] = useState(true)
  const [component, setComponent] = useState<string | null>(null)
  const [graph, setGraph] = useState<Graph | null>(null)
  // Each project's map (overview + components), saved in its memory/project.json.
  const [maps, setMaps] = useState<Record<string, ProjectMap>>({})
  const [mapping, setMapping] = useState<string | null>(null)
  const [mapError, setMapError] = useState('')
  const demo = graph?.sample && graph.id === SAMPLE_ID
  const paneItem = usePane()
  const paneOpen = useRef(false)
  paneOpen.current = Boolean(paneItem)
  const demoMap: ProjectMap | undefined = demo ? sampleProjectMap : undefined
  const projectMap = graph ? maps[graph.id] ?? demoMap : undefined
  // When each project was last opened: the overview lists what was saved since the previous visit.
  const [since, setSince] = useState<{ workspace: string; at?: string }>()
  const visiting = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!graph?.id) { visiting.current = undefined; return }
    if (visiting.current === graph.id) return
    visiting.current = graph.id
    const visits = read<Record<string, string>>('bridge.last-visit.v1', {})
    setSince({ workspace: graph.id, at: visits[graph.id] })
    write('bridge.last-visit.v1', { ...visits, [graph.id]: new Date().toISOString() })
  }, [graph?.id])
  // A question from the overview, put in the box below for the AI.
  const [prefill, setPrefill] = useState<{ text: string; n: number; question?: OpenQuestion; workspace?: string }>()
  const [questionRuns, setQuestionRuns] = useState<Record<string, { workspace: string; name: string; question: OpenQuestion; storageKey: string; chapter: string }>>({})

  const [sidebar, setSidebar] = useState(false)
  // Inside a project the sidebar shows only that project; "All projects" switches it to the project list.
  const [browsing, setBrowsing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [syncError, setSyncError] = useState('')
  const [form, setForm] = useState<Form | null>(null)
  const [popup, setPopup] = useState<Popup | null>(null)
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const active = useRef(workspace)
  const snapshot = useRef<Graph | null>(null)
  const writing = useRef(false)
  const generation = useRef(0)
  const report = (error: unknown) => toast.error(message(error))

  // Sidebar order: pinned first, then by last activity, like sessions in Claude Code.
  const [pinned, setPinned] = useState<string[]>(() => read('bridge.pinned-workspaces.v1', []))
  const [activity, setActivity] = useState<Record<string, number>>(() => read('bridge.workspace-activity.v2', {}))
  function touch(workspaceId: string) {
    setActivity(current => { const next = { ...current, [workspaceId]: Date.now() }; write('bridge.workspace-activity.v2', next); return next })
  }
  function togglePin(workspaceId: string) {
    setPinned(current => { const next = current.includes(workspaceId) ? current.filter(w => w !== workspaceId) : [...current, workspaceId]; write('bridge.pinned-workspaces.v1', next); return next })
  }

  function adopt(value: Graph) { snapshot.current = value; setGraph(value) }
  function switchWorkspace(next: string | null) {
    if (active.current === next) return
    setComponent(null)
    setPrefill(undefined)
    setOverviewVisible(true)
    setAsked('')
    setBrowsing(false)
    generation.current++
    active.current = next
    snapshot.current = null
    setGraph(null)
    setSidebar(false)
    setSyncError('')
    setFocusState(null)
    setWorkspace(next)
    // Only messages, reverts and new projects count as activity, so opening a project doesn't reorder the sidebar.
    if (next) localStorage.setItem('thoughtweb.workspace', next); else localStorage.removeItem('thoughtweb.workspace')
  }

  // Keep the open workspace in step with its files: the CLI, other apps and runs can change it.
  useEffect(() => {
    let canceled = false
    let timer: ReturnType<typeof setTimeout>
    let running = false
    let queued = false
    function schedule(delay: number) { clearTimeout(timer); if (!canceled) timer = setTimeout(tick, delay) }
    async function tick() {
      if (running) { queued = true; return }
      running = true
      const epoch = generation.current
      try {
        if (writing.current) { queued = true; return }
        const list = await api.list()
        if (canceled || generation.current !== epoch || writing.current) return
        setWorkspaces(list)
        const row = list.find(item => item.id === active.current)
        // Never fall back to a fictional sample: open one of your own projects, or stay on the start screen.
        const own = list.find(item => !item.sample && !item.error)
        if (!row) { if (own) switchWorkspace(own.id); else if (active.current) { switchWorkspace(null); setStart({}) } return }
        if (row.error) { setSyncError(row.error); return }
        if (!snapshot.current || snapshot.current.revision !== row.revision) {
          const fresh = await api.load(row.id)
          if (canceled || generation.current !== epoch || writing.current) return
          adopt(fresh)
        }
        setSyncError('')
      } catch (error) { if (!canceled && generation.current === epoch) setSyncError(message(error)) }
      finally {
        running = false
        if (!canceled) { setLoaded(true); schedule(queued ? 160 : 3500); queued = false }
      }
    }
    const subscription = listen('knowledge-changed', () => schedule(160)).catch(() => undefined)
    void tick()
    return () => { canceled = true; clearTimeout(timer); void subscription.then(unlisten => unlisten?.()) }
  }, [workspace])

  async function commit(next: Graph, reason: string) {
    const previous = snapshot.current
    if (!previous || previous.id !== next.id || previous.revision !== next.revision || writing.current) throw new Error('The workspace changed. Try again.')
    writing.current = true
    generation.current++
    setBusy(true)
    try {
      const saved = await api.save(next, reason)
      if (active.current === saved.id) adopt(saved)
      return saved
    } finally { writing.current = false; setBusy(false) }
  }

  function renameWorkspace(base: Graph) {
    setForm({ title: 'Rename project', action: 'Save name', fields: [{ key: 'name', label: 'Name', value: base.name, max: 100 }],
      submit: ({ name }) => commit({ ...base, name }, 'Renamed workspace') })
  }
  // Starting your own project without opening the sample removes it: it was offered for the first open only.
  function dropUnchosenSample() {
    const row = workspaces.find(w => w.id === SAMPLE_ID && w.sample)
    if (!row || sampleKept()) return
    void api.load(row.id).then(sample => api.archive(sample)).then(() => setWorkspaces(current => current.filter(w => w.id !== row.id))).catch(() => undefined)
  }
  function archiveWorkspace(base: Graph) {
    const project = base.projects[0]
    setForm({ title: `Remove ${base.name}?`, action: 'Remove project', danger: true,
      description: `It leaves the sidebar and moves to Bridge's archive on this Mac, where it can be restored.${project ? ` Your code in ${project.path.split('/').pop()} isn't touched.` : ''}`,
      submit: async () => {
        await api.archive(base)
        const rest = workspaces.filter(row => row.id !== base.id)
        setWorkspaces(rest)
        const next = rest.find(row => !row.sample)
        if (workspace === base.id) { if (next) switchWorkspace(next.id); else { switchWorkspace(null); setStart({}) } }
        toast.success(`${base.name} removed`, { description: 'Restore it with: bridge restore-archive' })
      } })
  }
  async function removeWorkspace(workspaceId: string) {
    try { archiveWorkspace(graph?.id === workspaceId ? graph : await api.load(workspaceId)) } catch (error) { report(error) }
  }
  function projectDialog(base: Graph, project?: Project) {
    setForm({ title: project ? 'Change project folder' : 'Link a project folder', action: project ? 'Save folder' : 'Link folder',
      description: 'The folder with this project’s code on this Mac. Its files stay where they are.',
      fields: [
        { key: 'name', label: 'Project name', value: project?.name, max: 120, placeholder: 'Project name' },
        { key: 'path', label: 'Absolute folder path', value: project?.path, placeholder: '/Users/you/Projects/my-project' },
        { key: 'repository', label: 'Repository (optional)', value: project?.repository, optional: true },
        { key: 'capabilities', label: 'Optional project capabilities', optional: true, choices: [
          { value: 'files', label: 'Search committed files with the local AI', checked: project?.index_files },
          { value: 'chat', label: 'Include summaries of past chats in AI prompts', checked: project?.share_chat_context },
          { value: 'replay', label: 'Enable the linked folder’s local replay adapter', checked: project?.local_replay,
            hint: 'Runs live/bridge_replay.py with this workspace’s saved snapshots.' },
        ] },
      ],
      submit: async ({ name, path, repository, capabilities }) => {
        if (!await api.folderExists(path)) throw new Error('Enter an absolute path to an existing folder.')
        const enabled = new Set(capabilities?.split('\n'))
        const next = { id: project?.id ?? id(), name, path, repository,
          index_files: enabled.has('files'), share_chat_context: enabled.has('chat'), local_replay: enabled.has('replay') }
        await commit({ ...base, projects: [...base.projects.filter(item => item.id !== next.id), next] }, project ? 'Updated external project' : 'Linked external project')
      },
    })
  }
  async function shareWorkspace(workspaceId: string) {
    const [path, cliPath] = await Promise.all([api.dataPath(), api.cliPath()])
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
    const command = `${cliPath ? quote(cliPath) : 'bridge'} --data-dir ${quote(path)}`
    const prompt = [
      'Use the Bridge workspace below as the publishing destination for this chat. Wait until I explicitly say "push to bridge" before writing anything to it.',
      'When I say "push to bridge", publish the important decisions, findings, and open questions since the last push.',
      'First read the workspace with this command, using only access I have approved:',
      `  ${command} read --workspace ${quote(workspaceId)}`,
      'Update existing nodes where possible. Link related work and distinguish verified findings from proposals. Leave out secrets and private financial details.',
      'In the project folder, keep every secret (API keys, tokens, passwords) in .bridge/secrets.env. It is never committed or pushed; everything else is backed up to GitHub automatically.',
      'Use the CLI for edits. If the workspace changed, reread it and reconcile before retrying. If access is restricted, ask me for the required access.',
      'After saving, verify with the command below and tell me what you published.',
      `  ${command} validate --workspace ${quote(workspaceId)}`,
    ].join('\n\n')
    setForm({ title: 'AI handoff', description: 'Paste this prompt into your Codex or Claude chat. Say “push to bridge” when you want it to publish.', preview: prompt, action: 'Copy prompt', workingLabel: 'Copying…',
      submit: async () => {
        try { await navigator.clipboard.writeText(prompt) } catch { throw new Error('Select the prompt and press ⌘C to copy it.') }
        toast.success('Prompt copied')
      } })
  }
  function menu(x: number, y: number, items: MenuItem[]) {
    setPopup({ x: Math.max(8, Math.min(x, window.innerWidth - 308)), y: Math.max(8, Math.min(y, window.innerHeight - items.length * 37 - 16)), items })
  }

  // The AIs, and which one answers in each workspace.
  const [agents, setAgents] = useState<AgentInfo[]>([])
  useEffect(() => { listAgents().then(setAgents).catch(() => {}) }, [])
  useEffect(() => { startLocalModel() }, [])
  // Models come from the catalogs Claude Code and Codex keep, re-read when Bridge comes back to the front.
  const [aiModels, setAiModels] = useState<AiModels>()
  useEffect(() => {
    const load = () => void invoke<AiModels>('ai_models').then(setAiModels).catch(() => undefined)
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  const options = targetsFor(agents, aiModels)
  const [aiByWorkspace, setAiByWorkspace] = useState<Record<string, string>>(() => read('bridge.ai-by-workspace.v1', {}))
  function chooseAi(chosen: Target) {
    if (!graph) return
    setAiByWorkspace(current => { const next = { ...current, [graph.id]: chosen.key }; write('bridge.ai-by-workspace.v1', next); return next })
    write('thoughtweb.ais', [chosen.key])
  }

  useRuns()
  // The project chat: threads of prompts filed into groups. A branch is a thread tried from an earlier group.
  const [threads, setThreads] = useState(loadThreads)
  const threadsRef = useRef(threads)
  function storeThreads(next: Record<string, Thread>) { saveThreads(next); threadsRef.current = next; setThreads(next) }
  const [activeThreads, setActiveThreads] = useState(loadActive)
  const workspaceThreads = graph ? Object.values(threads).filter(t => t.workspace === graph.id).sort((a, b) => a.created.localeCompare(b.created)) : []
  const components = [...(projectMap?.components ?? [])]
  for (const chat of workspaceThreads) {
    if (chat.component && !components.some(part => part.id === chat.component?.id) && !(graph && sameComponent(chat.component.name, graph.name))) components.push({ ...chat.component, summary: '', items: [] })
  }
  // A chat filed under a part that a refresh renamed ("Exam data" → "Exams Data") moves to the part it matches,
  // instead of showing as an empty duplicate in the sidebar.
  useEffect(() => {
    if (!projectMap) return
    const parts = projectMap.components
    let moved = false
    const next = { ...threadsRef.current }
    for (const chat of Object.values(next)) {
      if (chat.workspace !== graph?.id || !chat.component || parts.some(p => p.id === chat.component!.id)) continue
      const match = parts.find(p => sameComponent(p.name, chat.component!.name))
      if (match) { next[chat.id] = { ...chat, component: { id: match.id, name: match.name } }; moved = true }
    }
    if (moved) storeThreads(next)
  }, [projectMap, graph?.id])
  const scopeKey = (workspaceId: string, part?: string | null) => part ? `${workspaceId}/component/${part}` : workspaceId
  function activate(workspaceId: string, threadId: string) {
    const key = scopeKey(workspaceId, threadsRef.current[threadId]?.component?.id)
    setActiveThreads(current => { const next = { ...current, [key]: threadId }; saveActive(next); return next })
  }
  function threadFor(part?: string | null, project?: string) {
    if (!graph) return undefined
    const candidates = Object.values(threadsRef.current).filter(t => t.workspace === graph.id && (t.component?.id ?? null) === (part ?? null) && (!project || t.project === project))
    return candidates.find(t => t.id === activeThreads[scopeKey(graph.id, part)]) ??
      candidates.filter(t => !t.from).sort((a, b) => a.created.localeCompare(b.created)).at(-1)
  }
  // One shared line of code: every prompt goes to the project's one chat; components are views over its parts.
  const thread = threadFor(null)
  const selectedPart = components.find(part => part.id === component)
  // Older saved choices: "codex", and "claude-opus"-style keys from before the catalogs, mean the newest of that kind.
  const modelOption = (key?: string) => options.find(option => option.key === key)
    ?? (key === 'codex' ? options.find(option => option.agent === 'codex') : undefined)
    ?? (key?.startsWith('claude-') ? options.find(option => option.agent === 'claude' && !option.older && option.model?.includes(key.split('-')[1])) : undefined)
  const savedAi = graph ? modelOption(aiByWorkspace[graph.id]) : undefined
  const target = savedAi ?? modelOption(thread?.target.key)
    ?? read<string[]>('thoughtweb.ais', []).map(modelOption).find(Boolean) ?? options[0]
  function liveTurns(t: Thread) {
    const run = t.prompt ? agentRun(t.workspace, t.id, threadReplyKey(t)) : undefined
    return threadTurns(t, run ? { reply: run.reply, commit: run.commit, running: run.running } : undefined)
  }
  const threadRunning = Boolean(thread?.prompt && agentRun(thread.workspace, thread.id, threadReplyKey(thread))?.running)
  const depthOf = (t?: Thread, seen = 0): number => !t?.from || seen > 20 ? 0 : 1 + depthOf(threads[t.from.thread], seen + 1)
  const historyEntries: HistoryEntry[] = graph ? [
    ...earlierVersions(graph, workspaceThreads).map(node => ({ kind: 'version' as const, id: node.id, at: node.created, node })),
    ...workspaceThreads.flatMap(t => chapterViews(graph, t, liveTurns(t)).map(view => ({ kind: 'chapter' as const, id: view.chapter.id, at: view.chapter.at, view, depth: depthOf(t) }))),
  ].sort((a, b) => (a.at || '').localeCompare(b.at || '')) : []
  const [inferredChats, setInferredChats] = useState<Record<string, Record<string, string>>>({})
  const legacyChats = historyEntries.flatMap(entry => {
    if (entry.kind !== 'chapter' || entry.view.thread.component || entry.view.chapter.component) return []
    const { view } = entry
    const saved = view.thread.sessionPrompt && view.thread.promptChapter === entry.id ? view.turns.slice(0, -1) : view.turns
    if (!saved.length) return []
    return [{ id: `chat:${entry.id}`, text: `${view.label}. ${saved.map(turn => turn.prompt).join(' ').slice(0, 1200)}` }]
  })
  const legacyKey = JSON.stringify(legacyChats.filter(item => projectMap && filedComponent(projectMap, item.id) === undefined))
  const partKey = JSON.stringify(projectMap?.components.map(({ id, name, summary }) => ({ id, name, summary, items: [] })) ?? [])
  const localReady = localModelReady()
  useEffect(() => {
    if (!graph || localReady !== true) return
    const parts = JSON.parse(partKey) as NonNullable<ProjectMap['components']>
    const chapters = JSON.parse(legacyKey) as { id: string; text: string }[]
    if (!parts.length || !chapters.length) return
    const workspaceId = graph.id
    let live = true
    void (async () => {
      const heads = await embedNow(parts.map(part => `search_document: ${part.name}. ${part.summary}`), 60000)
      if (!heads) return
      const assigned: Record<string, string> = {}
      for (let offset = 0; live && offset < chapters.length; offset += 24) {
        const batch = chapters.slice(offset, offset + 24)
        const vectors = await embedNow(batch.map(item => `search_query: ${item.text}`), 60000)
        if (!vectors || !live) return
        for (const [index, item] of batch.entries()) {
          const part = closestComponent(parts, heads.map(head => similarity(vectors[index], head)))
          if (part) assigned[item.id] = part.id
        }
      }
      if (live) setInferredChats(current => ({ ...current, [workspaceId]: assigned }))
    })().catch(() => undefined)
    return () => { live = false }
  }, [graph?.id, localReady, legacyKey, partKey])
  // Which component a part of the chat belongs to: tagged when sent, else its old component chat, else where the
  // local AI filed it. Untagged and unfiled parts are "General".
  const chapterPart = (entry: HistoryEntry): string | null => {
    if (entry.kind !== 'chapter') return null
    const record = `chat:${entry.id}`
    const tagged = entry.view.chapter.component ?? entry.view.thread.component?.id
    if (tagged && components.some(part => part.id === tagged)) return tagged
    return (projectMap ? filedComponent(projectMap, record) || undefined : undefined) ?? (graph ? inferredChats[graph.id]?.[record] : undefined) ?? null
  }
  // The message you just sent, once the local AI files it into a component, takes the view with it (once per message).
  const followed = useRef(new Set<string>())
  const latestPart = [...historyEntries].reverse().find(entry => entry.kind === 'chapter' && entry.view.thread.id === thread?.id)
  const latestPartComponent = latestPart ? chapterPart(latestPart) : null
  useEffect(() => {
    if (!latestPart || latestPart.kind !== 'chapter' || searching || overviewVisible || thread?.from) return
    const recent = Date.now() - new Date(latestPart.view.chapter.at ?? 0).getTime() < 10 * 60_000
    if (!recent || latestPartComponent === (component ?? null) || followed.current.has(latestPart.id) || !latestPartComponent) return
    followed.current.add(latestPart.id)
    setComponent(latestPartComponent)
  }, [latestPart?.id, latestPartComponent])
  const shownEntries = historyEntries.flatMap((entry): HistoryEntry[] => {
    if (thread?.from) return entry.kind === 'chapter' && entry.view.thread.id === thread.id ? [entry] : []
    if (entry.kind === 'version') return !component ? [entry] : []
    if (chapterPart(entry) !== (component ?? null)) return []
    if (entry.view.thread.id === thread?.id) return [entry]
    const saved = entry.view.thread.sessionPrompt && entry.view.thread.promptChapter === entry.id ? entry.view.turns.slice(0, -1) : entry.view.turns
    return saved.length ? [{ ...entry, view: { ...entry.view, turns: saved, range: undefined, running: false } }] : []
  })
  const visiblePrompt = thread?.prompt && shownEntries.some(entry => entry.kind === 'chapter'
    && entry.view.thread.id === thread.id && entry.id === thread.promptChapter)
    ? thread : undefined
  // The chat's latest run, for the side panel: its progress while the panel covers the chat, and a refresh when it ends.
  const paneRun = graph && visiblePrompt ? agentRun(graph.id, visiblePrompt.id, threadReplyKey(visiblePrompt)) : undefined
  const generalParts = historyEntries.filter(entry => entry.kind === 'chapter' && entry.view.turns.length && chapterPart(entry) === null).length

  // The project's eras, from docs/history/timeline.json in its repository (GitHub's copy when there is one).
  const historyPath = graph?.projects.find(p => p.id === thread?.project)?.path ?? graph?.projects[0]?.path
  const [historyDoc, setHistoryDoc] = useState<{ path: string; doc: HistoryDoc; source: string } | null>(null)
  // Which project folder's history has been checked, so the rail waits for it instead of flashing the wrong versions.
  const [historyChecked, setHistoryChecked] = useState('')
  useEffect(() => {
    if (!historyPath) { setHistoryDoc(null); return }
    let live = true
    const load = () => void invoke<{ doc: HistoryDoc; source: string } | null>('project_history', { path: historyPath })
      .then(found => { if (live) setHistoryDoc(found ? { path: historyPath, ...found } : null) }).catch(() => undefined)
      .finally(() => { if (live) setHistoryChecked(historyPath) })
    load()
    const timer = window.setInterval(load, 10 * 60_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [historyPath])
  const eras: Era[] = historyDoc?.path === historyPath && !thread?.from
    ? [...(historyDoc?.doc.timeline ?? [])].filter(e => e && e.id && e.name && e.start).sort((a, b) => eraRange(a)[0].localeCompare(eraRange(b)[0]))
    : []
  const [reviewedProgress, setReviewedProgress] = useState<Record<string, ProgressRecord[]>>(() => read('bridge.progress.v1', {}))
  const [, setProgressSelection] = useState<string>()
  const [chatEvidence, setChatEvidence] = useState<{ key: string; record: ProgressRecord }>()
  const progressKey = graph ? `${graph.id}/${thread?.project ?? graph.projects[0]?.id ?? ''}` : ''
  const evidence = chatEvidence?.key === progressKey ? chatEvidence?.record : undefined
  const timeline = historyDoc?.path === historyPath ? historyDoc?.doc.timeline ?? [] : []
  const historyVersions: HistoryVersion[] = timeline.filter(era => era.id && era.name && era.status !== 'info').map(era => ({
    id: `era:${era.id}`, title: era.name, at: era.end ?? era.start, summary: era.summary ?? '', source: `era:${era.id}`, status: era.status,
    about: [era.summary, era.carried_forward && `Carried forward: ${era.carried_forward}`].filter(Boolean).join(' '),
    metrics: Object.entries(era.result ?? {}).flatMap(([name, value]) => typeof value === 'number' && Number.isFinite(value)
      ? [{ name: name.replace(/_/g, ' '), value, unit: name === 'per_trade' ? '$/trade' : '' }] : []),
  }))
  const old = oldConversations()
  const nodeVersions = new Map<string, string>()
  const checkpointVersions = new Map<string, string>()
  const existingEvidence: ProgressRecord[] = []
  // The version cards show each era's summary and numbers themselves, so they aren't repeated as evidence.
  // When the repository records eras, those are the project's versions: older saved versions and versions made in
  // the chat go inside the era whose dates contain them, as evidence. Without eras, each saved version is a card.
  const versionEras = timeline.filter(era => era.id && era.name && era.start && era.status !== 'info')
  const eraForDay = (at?: string) => {
    const d = at ? new Date(at) : undefined
    if (!d || Number.isNaN(d.getTime())) return ''
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const ranges = versionEras.map(era => ({ era, range: eraRange(era) }))
    const inside = ranges.filter(({ range }) => range[0] <= day && day <= range[1])
      .sort((a, b) => (Date.parse(a.range[1]) - Date.parse(a.range[0])) - (Date.parse(b.range[1]) - Date.parse(b.range[0])))
    return inside[0] ? `era:${inside[0].era.id}` : ''
  }
  for (const node of [...(graph?.nodes ?? [])].reverse()) {
    if (node.kind !== 'version') continue
    const source = `version:${node.id}`
    const checkpoint = node.git.trim().split('@').at(-1) || undefined
    const namedEra = historyVersions.find(version => version.title.trim().toLowerCase() === node.title.trim().toLowerCase())
    const version = namedEra?.id ?? (checkpoint ? checkpointVersions.get(checkpoint) : undefined) ?? (versionEras.length ? eraForDay(node.created) : source)
    nodeVersions.set(node.id, version)
    if (checkpoint) checkpointVersions.set(checkpoint, version)
    if (version === source) historyVersions.push({
      id: source, title: node.title, at: node.created, summary: node.summary, checkpoint, source, status: 'version',
      metrics: (node.metrics ?? []).map(metric => ({ ...metric, unit: metric.unit ?? '' })),
    })
    const base = { status: 'info', at: node.updated || node.created, source, version }
    if (versionEras.length && !namedEra) existingEvidence.push({ ...base, id: `existing-version-${node.id}`, title: node.title, change: node.summary,
      outcome: (node.metrics ?? []).slice(0, 4).map(metric => `${metric.name}: ${formatMetric({ value: metric.value, unit: metric.unit ?? '' })}`).join(' · ') })
    const saved = graph ? old[`${graph.id}/${node.id}`] : undefined
    const promptCount = saved ? saved.turns.filter(turn => turn.prompt.trim()).length + Number(Boolean(saved.prompt.trim())) : 0
    if (promptCount) existingEvidence.push({ ...base, id: `existing-prompts-${node.id}`, title: `Saved conversation · ${promptCount} ${promptCount === 1 ? 'prompt' : 'prompts'}`, change: node.summary })
    for (const [index, file] of (node.attachments ?? []).entries()) {
      existingEvidence.push({ ...base, id: `existing-file-${node.id}-${index}`, title: file.name,
        change: 'Attached to the original version.', source: `attachment:${node.id}:${index}` })
    }
  }
  // The current version first, then newest to oldest.
  // Research notes (from the chat, or written by Claude or Codex with the bridge command) are evidence too. They arrive
  // in Unfiled, suggested for the version they're linked to, else the one whose dates contain them.
  for (const node of graph?.nodes ?? []) {
    if (node.kind !== 'note' && node.kind !== 'research') continue
    const linked = graph?.edges.filter(e => e.source === node.id || e.target === node.id).map(e => nodeVersions.get(e.source === node.id ? e.target : e.source)).find(Boolean)
    existingEvidence.push({ id: `existing-note-${node.id}`, title: node.title, status: 'info', at: node.updated || node.created, change: node.summary,
      source: `note:${node.id}`, suggested: linked || (versionEras.length ? eraForDay(node.created) : undefined) })
  }
  // Newest to oldest; on the same day, the current version first.
  const dayOf = (at: string) => { const d = new Date(/^\d{4}-\d{2}(-\d{2})?$/.test(at) ? `${at.length === 7 ? `${at}-01` : at}T12:00:00` : at); return Number.isNaN(d.getTime()) ? at : d.toISOString().slice(0, 10) }
  historyVersions.sort((a, b) => dayOf(b.at).localeCompare(dayOf(a.at)) || Number(b.status === 'current') - Number(a.status === 'current'))
  const savedRecords = reviewedProgress[progressKey] ?? []
  for (const entry of historyEntries) {
    if (entry.kind !== 'chapter' || entry.view.running || !entry.view.turns.length || entry.view.thread.project !== (thread?.project ?? graph?.projects[0]?.id)) continue
    const { view } = entry
    const source = `chapter:${entry.id}`
    if (savedRecords.some(record => record.source === source)) continue
    const turns = view.thread.sessionPrompt && view.thread.promptChapter === entry.id ? view.turns.slice(0, -1) : view.turns
    if (!turns.length) continue
    const last = turns.at(-1)
    const version = nodeVersions.get(view.chapter.node ?? '') || recommendVersion(historyVersions, turns.map(turn => turn.prompt).join(' '), last?.commit || view.thread.base)
      || nodeVersions.get(view.thread.parentNode ?? '')
    if (version) existingEvidence.push({
      id: `existing-chapter-${entry.id}`, title: view.label, status: 'info', at: entry.at ?? '', source, version,
      change: view.summary ?? '', outcome: view.chips.map(chip => chip.text).join(' · '),
    })
  }
  const byId = new Map<string, ProgressRecord>()
  for (const era of timeline.filter(item => item?.id && item.name && item.start)) {
    byId.set(`era-${era.id}`, { id: `era-${era.id}`, title: era.name, status: era.status, at: era.end ?? era.start,
      change: era.summary ?? '', decision: era.carried_forward, source: `era:${era.id}` })
  }
  for (const record of existingEvidence) byId.set(record.id, record)
  for (const record of savedRecords) byId.set(record.id, record)
  const progressRecords = [...byId.values()].sort((a, b) => b.at.localeCompare(a.at))
  const currentEraRecord = progressRecords.find(entry => entry.source?.startsWith('era:') && entry.status === 'current')
  const currentStrategy = currentEraRecord ? {
    ...currentEraRecord, title: historyDoc?.doc.current_strategy?.name ?? currentEraRecord.title,
  } : undefined

  function versionField(suggested: string) {
    return historyVersions.length ? [{ key: 'version', label: suggested ? 'Suggested version' : 'Version', value: suggested, optional: true,
      options: [{ value: '', label: 'Unassigned' }, ...historyVersions.map(version => ({ value: version.id, label: version.title }))] }] : []
  }


  async function getReplay(workspace: string, project: string, spec: ReplaySpec): Promise<ReplayResult> {
    return invoke<ReplayResult>('bot_replay', { workspace, project, day: spec.day, percent: spec.percent, compare: spec.compare })
  }

  useEffect(() => {
    if (replayPage?.image) return () => URL.revokeObjectURL(replayPage.url)
  }, [replayPage])

  function openProjectVisual(workspace: string, file: VisualSource) {
    const read = () => invoke<string>('draft_visual_preview', { workspace, draft: file.draft, path: file.path })
    void read().then(url => openInPane({ kind: 'html', url, title: file.name, reload: read })).catch(report)
  }

  /** The version a chart or finding most likely belongs to: named in the prompt, from its checkpoint, else the current one. */
  function suggestedVersion(prompt: string, checkpoint?: string) {
    const id = recommendVersion(historyVersions, prompt, checkpoint, activeEra)
      || historyVersions.find(v => v.id === `era:${timeline.find(era => era.status === 'current')?.id}`)?.id || historyVersions[0]?.id
    const version = historyVersions.find(v => v.id === id)
    return version ? { id: version.id, title: version.title } : undefined
  }
  function saveProjectVisual(workspace: string, file: VisualSource, checkpoint?: string, prompt = '', chosen?: string) {
    const key = progressKey
    if (!key) return
    // Filed straight into a version: saved with what the chat already knows, no form.
    if (chosen !== undefined) {
      void invoke<string>('save_visual_evidence', { workspace, draft: file.draft, path: file.path, html: file.html }).then(asset => {
        const title = file.name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase())
        const record: ProgressRecord = { id: asset, title, change: prompt.slice(0, 400), status: 'info', at: today(), version: chosen,
          visual: { id: asset, name: file.name, html: file.html, checkpoint } }
        const all = read<Record<string, ProgressRecord[]>>('bridge.progress.v1', {})
        const next = { ...all, [key]: [...(all[key] ?? []).filter(item => item.id !== asset), record] }
        localStorage.setItem('bridge.progress.v1', JSON.stringify(next))
        setReviewedProgress(next)
        setProgressSelection(record.id)
        toast.success(`Filed in ${historyVersions.find(v => v.id === chosen)?.title ?? 'the project'}`)
      }).catch(report)
      return
    }
    const suggested = recommendVersion(historyVersions, prompt, checkpoint, activeEra)
    setForm({
      title: 'Save visual as evidence',
      description: 'Save a copy on this Mac with the context needed to interpret it later.',
      action: 'Save evidence',
      fields: [
        { key: 'title', label: 'Name', value: file.name, max: 140 },
        { key: 'change', label: 'What it shows', multiline: true, max: 600 },
        { key: 'baseline', label: 'Versions or data compared', optional: true, max: 240 },
        ...versionField(suggested),
      ],
      submit: async ({ title, change, baseline, version }) => {
        const asset = await invoke<string>('save_visual_evidence', { workspace, draft: file.draft, path: file.path, html: file.html })
        const record: ProgressRecord = { id: asset, title, change, baseline, status: 'info', at: today(), version,
          visual: { id: asset, name: file.name, html: file.html, checkpoint } }
        const all = read<Record<string, ProgressRecord[]>>('bridge.progress.v1', {})
        const next = { ...all, [key]: [...(all[key] ?? []), record] }
        localStorage.setItem('bridge.progress.v1', JSON.stringify(next))
        setReviewedProgress(next)
        setProgressSelection(record.id)
      },
    })
  }

  function openProgress(reference: string) {
    if (reference.startsWith('file:')) {
      const file = projectFiles?.files.find(f => `file:${f.path}` === reference)
      if (file) setForm({ title: file.path, description: 'As it is in the code this chat works from.', preview: file.content, previewLabel: 'File', action: 'Done', submit: () => undefined })
      return
    }
    setOverviewVisible(false)
    setComponent(null)
    if (reference.startsWith('attachment:') && graph) {
      const [, nodeId, index] = reference.split(':')
      const file = graph.nodes.find(node => node.id === nodeId)?.attachments[Number(index)]
      if (!file) { toast.error('That attachment is unavailable.'); return }
      const mime = visualMime(file.name)
      if (mime === 'application/octet-stream') { openProgress(`version:${nodeId}`); return }
      void api.asset(graph.id, file.id).then(bytes => {
        setReplayPage({ url: URL.createObjectURL(new Blob([bytes], { type: mime })), day: '', title: file.name, image: true })
      }).catch(report)
      return
    }
    if (reference.startsWith('note:') && graph) {
      const note = graph.nodes.find(node => node.id === reference.slice(5))
      if (!note) { toast.error('That note is no longer in the project.'); return }
      setForm({ title: note.title, description: note.summary, preview: note.body.trim() || note.summary, previewLabel: 'Note', action: 'Done', submit: () => undefined })
      return
    }
    if (reference.startsWith('checkout:')) {
      const record = checkoutHistory.find(item => item.commit === reference.slice(9))
      if (!record) return
      setForm({ title: record.summary, description: `Local commit ${record.commit.slice(0, 8)} · ${record.branch}`,
        preview: record.files.join('\n'), previewLabel: 'Changed files', action: 'Done', submit: () => undefined })
      return
    }
    if (reference.startsWith('checkpoint:')) {
      const record = checkpoints.find(item => item.commit === reference.slice(11))
      if (!record) return
      setForm({ title: record.summary, description: record.component || 'Saved checkpoint',
        preview: record.files.join('\n'), previewLabel: 'Changed files', action: 'Restore checkpoint',
        submit: () => revertTo(checkpointEntry(record)) })
      return
    }
    if (reference.startsWith('version:')) {
      const entry = historyEntries.find(item => item.kind === 'version' && item.id === reference.slice(8))
      if (entry) { goToEntry(entry); return }
      const checkpoint = reference.slice(8)
      const group = historyEntries.find(item => item.kind === 'chapter' && item.view.chapter.node === checkpoint)
      if (group) { goToEntry(group); return }
      toast.error('That version is unavailable.')
      return
    }
    if (reference.startsWith('visual:')) {
      const record = progressRecords.find(entry => entry.id === reference.slice(7))
      const file = record?.visual
      if (!graph || !file) { toast.error('That saved visual is unavailable.'); return }
      void invoke<ArrayBuffer>('open_visual_evidence', { workspace: graph.id, id: file.id, html: file.html })
        .then(bytes => {
          const url = file.html ? JSON.parse(new TextDecoder().decode(bytes)) as string
            : URL.createObjectURL(new Blob([bytes], { type: visualMime(file.name) }))
          setReplayPage({ url, title: record.title, day: '', image: !file.html })
        }).catch(report)
      return
    }
    if (reference.startsWith('replay:')) {
      const spec = progressRecords.find(entry => entry.id === reference.slice(7))?.replay
      const linked = graph?.projects.find(project => project.id === (thread?.project ?? graph?.projects[0]?.id))
      if (!spec || !graph || !linked?.local_replay) { toast.error('That replay record is unavailable for the linked project.'); return }
      void getReplay(graph.id, linked.id, spec).then(result => {
        if (result.fingerprint !== spec.fingerprint) throw new Error('The local snapshot or replay result differs from the saved evidence.')
        setReplayPage({ url: result.url, day: spec.day })
      }).catch(report)
      return
    }
    if (reference.startsWith('era:')) {
      const era = timeline.find(item => item.id === reference.slice(4))
      if (era && eras.some(item => item.id === era.id)) { goToEra(era); return }
      reference = `era-${reference.slice(4)}`
    } else if (reference.startsWith('chapter:')) {
      const entry = historyEntries.find(item => item.id === reference.slice(8) && item.kind === 'chapter')
      if (entry) { goToEntry(entry); return }
    }
    if (!progressRecords.some(entry => entry.id === reference)) { toast.error('That history entry is no longer available.'); return }
    setProgressSelection(reference)
    requestAnimationFrame(() => document.getElementById(`progress-${reference}`)?.scrollIntoView({ block: 'nearest' }))
  }

  function recordProgress(entry?: HistoryEntry, replay?: { spec: ReplaySpec; result: ReplayResult }, edit = false) {
    const key = progressKey
    if (!key) return
    const chapter = entry?.kind === 'chapter' ? entry.view : undefined
    const saved = reviewedProgress[key]?.find(record => chapter && record.source === `chapter:${chapter.chapter.id}`)
    const last = chapter?.turns.at(-1)
    const suggested = saved?.version ?? recommendVersion(historyVersions, last?.prompt ?? '', last?.commit ?? chapter?.thread.base, activeEra)
    const options = ['Proposed', 'Tested', 'Adopted', 'Ruled out'].map(value => ({ value, label: value }))
    // A part of the chat saves in one click from what it already says; the form is only for editing afterwards.
    if (chapter && !replay && !edit) {
      const record: ProgressRecord = { id: saved?.id ?? id(), at: saved?.at ?? today(), title: saved?.title ?? chapter.label,
        status: saved?.status ?? (last?.commit ? 'Tested' : 'Proposed'),
        change: saved?.change ?? chapter.summary ?? plain(last?.reply ?? '').slice(0, 600),
        outcome: saved?.outcome ?? (chapter.chips.map(c => c.text).join(' · ') || undefined),
        decision: saved?.decision, baseline: saved?.baseline, version: saved?.version ?? (suggested || undefined), source: `chapter:${chapter.chapter.id}` }
      const before = reviewedProgress
      const next = { ...reviewedProgress, [key]: [...(reviewedProgress[key] ?? []).filter(item => item.id !== record.id), record] }
      localStorage.setItem('bridge.progress.v1', JSON.stringify(next))
      setReviewedProgress(next)
      toast.success(`Saved as a finding: ${record.title}`, { description: 'Search, the overview and future prompts will use it.', action: { label: 'Edit', onClick: () => recordProgress(entry, undefined, true) },
        cancel: { label: 'Undo', onClick: () => { localStorage.setItem('bridge.progress.v1', JSON.stringify(before)); setReviewedProgress(before) } } })
      return
    }
    setForm({
      title: saved ? 'Edit finding' : 'Save a finding',
      description: 'What this part of the project found. Search, the overview and future prompts use it.',
      action: 'Save',
      fields: [
        ...versionField(suggested),
        { key: 'title', label: 'Name', value: saved?.title ?? chapter?.label ?? (replay ? `Bot replay · ${replay.spec.day}` : undefined), max: 140 },
        { key: 'status', label: 'Status', value: saved?.status ?? 'Proposed', options },
        { key: 'change', label: 'What changed', value: saved?.change ?? chapter?.summary ?? (replay ? replayRule(replay.spec) : last?.reply.trim().slice(0, 600) ?? ''), multiline: true, max: 600 },
        { key: 'baseline', label: 'Compared with', value: saved?.baseline ?? (replay?.spec.compare != null ? `Close pullback ${replay.spec.compare}% of body; wick pullback $0.40` : ''), optional: true, max: 240 },
        { key: 'outcome', label: 'Result', value: saved?.outcome ?? (replay ? `${replay.spec.day} through ${replayTime(replay.result.latest)} · ${replay.result.flagged} flags${replay.spec.compare != null ? ` · ${replay.result.added} added, ${replay.result.removed} removed` : ''}` : ''), optional: true, multiline: true, max: 600 },
        { key: 'decision', label: replay ? 'Why this finding matters' : 'What we kept or why we ruled it out', value: saved?.decision ?? '', optional: !replay, multiline: true, max: 600 },
      ],
      submit: ({ title, status, change, baseline, outcome, decision, version }) => {
        const record: ProgressRecord = { id: saved?.id ?? id(), at: saved?.at ?? today(), title, status, change, baseline, outcome, decision, version,
          source: chapter ? `chapter:${chapter.chapter.id}` : undefined,
          replay: replay ? { ...replay.spec, fingerprint: replay.result.fingerprint } : saved?.replay }
        const next = { ...reviewedProgress, [key]: [...(reviewedProgress[key] ?? []).filter(item => item.id !== record.id), record] }
        localStorage.setItem('bridge.progress.v1', JSON.stringify(next))
        setReviewedProgress(next)
        setProgressSelection(record.id)
      },
    })
  }
  // Each version and chat group goes in the era it belongs to: by date, and by meaning when eras overlap.
  const [placement, setPlacement] = useState<{ key: string; map: Record<string, string> }>({ key: '', map: {} })
  const placementKey = eras.length ? `${eras.map(e => e.id).join(',')}|${shownEntries.map(e => `${e.id}@${e.at}`).join(',')}` : ''
  useEffect(() => {
    if (!placementKey || placement.key === placementKey) return
    let live = true
    void placeInEras(eras, shownEntries.map(e => ({ id: e.id, at: e.at, text: e.kind === 'version' ? `${e.node.title}. ${e.node.summary}` : `${e.view.label}. ${e.view.summary ?? ''}` })))
      .then(map => { if (live) setPlacement({ key: placementKey, map }) })
    return () => { live = false }
  }, [placementKey, localModelReady()])
  const eraOf = (entryId?: string | null) => entryId && placement.key === placementKey ? placement.map[entryId] : undefined
  const [eraOpen, setEraOpen] = useState<{ workspace: string; open: Record<string, boolean> } | null>(null)
  const eraOverrides = eraOpen && eraOpen.workspace === graph?.id ? eraOpen.open : {}
  function setEras(change: Record<string, boolean>, reset = false) {
    if (!graph) return
    setEraOpen(current => ({ workspace: graph.id, open: { ...(reset || current?.workspace !== graph.id ? {} : current.open), ...change } }))
  }

  // One group is open at a time. By default that's the newest; Esc or "All changes" folds them all.
  const [focusState, setFocusState] = useState<{ workspace: string; id: string | null } | null>(null)
  const newestChapter = [...shownEntries].reverse().find(e => e.kind === 'chapter')
  const newest = newestChapter?.id ?? null
  const focus = focusState && focusState.workspace === graph?.id ? focusState.id : newest
  const [browsingEra, setBrowsingEra] = useState<{ workspace: string; id: string } | null>(null)
  const activeEra = browsingEra?.workspace === graph?.id ? browsingEra?.id : undefined
  const eraIsOpen = (era: Era) => eraOverrides[era.id] ?? false
  function select(entryId: string | null, scroll = true) {
    if (!graph) return
    setFocusState({ workspace: graph.id, id: entryId })
    const era = eraOf(entryId)
    if (era && shownEntries.some(entry => entry.kind === 'version' && entry.id === entryId)) setEras({ [era]: true })
    if (scroll && entryId) setTimeout(() => document.getElementById(`chapter-${entryId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60)
  }
  function overview() {
    const was = focus
    select(null, false)
    // With eras, the overview is the eras themselves, each folded to its headline.
    if (eras.length) setEras(Object.fromEntries(eras.map(e => [e.id, false])), true)
    const anchor = eras.length ? `era-${eraOf(was) ?? eras.at(-1)!.id}` : was ? `chapter-${was}` : ''
    if (anchor) setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60)
  }
  function goToEntry(entry: HistoryEntry) {
    setOverviewVisible(false)
    setComponent(chapterPart(entry))
    if (!graph) return
    if (entry.kind === 'chapter' && entry.view.thread.id !== thread?.id) activate(graph.id, entry.view.thread.id)
    select(entry.id)
  }
  function goToEra(era: Era) {
    setOverviewVisible(false)
    setComponent(null)
    if (!graph) return
    setBrowsingEra({ workspace: graph.id, id: era.id })
    setEras({ [era.id]: true })
    setTimeout(() => document.getElementById(`era-${era.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60)
  }

  /** A new thread, continuing from the newest checkpoint (one in the current setup first) unless told where to start. */
  function makeThread(g: Graph, project: string, t: Target, startAt?: { base?: string; parentNode?: string; from?: Thread['from'] }): Thread {
    const versions = g.nodes.filter(n => n.kind === 'version' && n.git.trim()).sort((a, b) => (a.created || '').localeCompare(b.created || ''))
    const latest = versions.filter(n => inCurrentSetup(g, n)).at(-1) ?? versions.at(-1)
    // A project whose repository keeps its history starts new chats from its latest code on GitHub, not an old saved version.
    const base = startAt ? startAt.base : eras.length ? undefined : latest?.git.trim().split('@').pop()
    return { id: id(), workspace: g.id, project, target: t, base, parentNode: startAt ? startAt.parentNode : latest?.id,
      from: startAt?.from, turns: [], prompt: '', chapters: [], created: new Date().toISOString(), grouping: GROUPING }
  }
  /** Moves a finished reply into the thread's turns, ready for the next message or a revert. */
  function settle(g: Graph, t: Thread) {
    const run = t.prompt ? agentRun(g.id, t.id, threadReplyKey(t)) : undefined
    const turns = t.prompt && !t.sessionPrompt ? [...t.turns, { prompt: t.prompt, reply: run?.reply ?? '', speaker: t.target.label, commit: run?.commit, at: t.promptAt, chapter: t.promptChapter }] : t.turns
    return { run, turns, commit: run?.commit ?? t.commit }
  }
  /** Sends a message, filing it into the current group or starting a new one. */
  async function sendToThread(idea: string, chosen: Target, related: Related[] = [], approval?: { allow?: string[]; grant?: 'network' | 'full' }, fresh = false): Promise<boolean> {
    const g = snapshot.current
    if (!g || g.id !== graph?.id) return false
    const project = thread?.project ?? g.projects[0]?.id
    const linked = g.projects.find(item => item.id === project)
    if (linked?.local_replay) {
      const spec = parseReplay(idea, replayReply?.workspace === g.id && replayReply.project === linked.id && replayReply.thread === thread?.id ? replayReply.spec : undefined)
      if (spec !== null) {
        if (replaying) return false
        const threadId = thread?.id
        setReplaying(true)
        try {
          if (typeof spec === 'string') throw new Error(spec)
          const result = await getReplay(g.id, linked.id, spec)
          setReplayReply({ workspace: g.id, project: linked.id, prompt: idea, thread: threadId, spec, result })
        } catch (error) {
          setReplayReply({ workspace: g.id, project: linked.id, prompt: idea, thread: threadId, error: message(error) })
        } finally { setReplaying(false) }
        return true
      }
    }
    if (!project) { toast.error('Link a project folder first, from the project name menu at the top.'); return false }
    const question = prefill?.workspace === g.id && prefill.text.trim() === idea.trim() ? prefill.question : undefined
    const questionPart = question?.component ? components.find(part => part.id === question.component) : undefined
    const part = selectedPart ?? questionPart ?? (thread?.from ? undefined : await within(4000, matchPromptComponent(projectMap, idea, related.map(item => item.id)), undefined))
    if (active.current !== g.id) return false
    let original = thread ?? makeThread(g, project, chosen)
    const previous = original.sessionPrompt ? agentRun(g.id, original.id, threadReplyKey(original)) : undefined
    if (previous?.running) { toast.error('This chat already has a reply in progress.'); return false }
    // A finished reply that's kept (or still being judged, to be safe) joins the saved chat before the next message.
    if (previous?.succeeded && shouldKeep(previous.id, original.prompt, previous.reply, previous.commit) !== false) {
      original = promote(original, previous)
      storeThreads({ ...threadsRef.current, [original.id]: original })
    } else if (previous && !previous.succeeded && original.prompt.trim()) {
      // A request you stopped (or that failed) stays in the chat, like in a terminal session, so "never mind, shorter"
      // still has something to refer to. The note tells the AI it didn't finish.
      const reason = previous.status.replace(/^Exited with .*?\.\s*/, '').trim()
      const note = /^Stopped\.?$/.test(reason) ? '_(Stopped by you before it finished.)_' : `_(Didn’t finish${reason ? `: ${reason.slice(0, 200)}` : ''})_`
      original = promote(original, { reply: [previous.reply.trim(), note].filter(Boolean).join('\n\n'), commit: previous.commit })
      storeThreads({ ...threadsRef.current, [original.id]: original })
    }
    const { run, turns, commit: lastCommit } = settle(g, original)
    if (run?.running) return false
    const t = withoutSessionPrompt(original)
    const last = t.chapters.at(-1)
    const lastTurns = last ? turns.filter(x => x.chapter === last.id) : []
    const lastView = last ? chapterViews(g, { ...t, turns }, turns).find(v => v.chapter.id === last.id) : undefined
    // A prompt for another component starts its own part of the chat, so each part belongs to one component.
    const same = last && (last.component ?? null) === (part?.id ?? null) ? await within(3000, continuesChapter(idea, { label: lastView?.label ?? '', summary: lastView?.summary, prompts: lastTurns.map(x => x.prompt), system: lastTurns.every(x => x.speaker === 'Bridge') }), true) : false
    const at = new Date().toISOString()
    const chapter = same && last ? last : { id: id(), at, ...(part ? { component: part.id } : {}) }
    const next: Thread = { ...t, target: chosen, turns, prompt: idea, sessionPrompt: true, promptAt: at, promptChapter: chapter.id, chapters: same ? t.chapters : [...t.chapters, chapter], commit: lastCommit }
    try {
      const setup = currentSetup(g)
      const current = setup ? g.edges.filter(edge => edge.source === setup.id && edge.label === currentLink)
        .flatMap(edge => g.nodes.filter(node => node.id === edge.target)) : []
      const baseline = g.nodes.find(node => node.id === next.parentNode)
      if (baseline && !current.some(node => node.id === baseline.id)) current.unshift(baseline)
      const records: MemoryEntry[] = g.nodes.filter(node => node.id !== setup?.id).map(versionMemory)
      for (const entry of historyEntries) {
        if (entry.kind !== 'chapter') continue
        const view = entry.view
        if (view.thread.sessionPrompt && view.chapter.id === view.thread.promptChapter) continue
        if (view.thread.project !== project || view.running || view.node || view.chapter.id === chapter.id || !view.summary) continue
        // Include cross-chat summaries only when the linked project enables them.
        if (!linked?.share_chat_context) continue
        records.push({ title: view.label, summary: view.summary, at: entry.at, ref: `chat group ${entry.id}` })
      }
      const from = next.from
      const fromEntry = from ? historyEntries.find(entry => entry.kind === 'chapter' && entry.view.thread.id === from.thread && entry.id === from.chapter) : undefined
      const sharedProgress = progressRecords.filter(record => !record.id.startsWith('existing-') && (!record.source?.startsWith('era:') || record.status === 'current'))
      for (const entry of sharedProgress) records.push({
        title: entry.title, at: entry.at, ref: `#bridge-history-${entry.id}`,
        rejected: /^(?:rejected|ruled out)$/i.test(entry.status),
        summary: [entry.change, entry.outcome, entry.decision].filter(Boolean).join(' '),
      })
      const context = projectContext(g, idea, records, current, lastCommit ?? next.base)
      // What Bridge remembers that matters for this message, ahead of the general history: earlier work that looks
      // like it, the history of the components that work belongs to, and the project's overview.
      const map = maps[g.id]
      const sources = searchItems.filter(item => item.kind !== 'chat' || linked?.share_chat_context)
      const tried = related.filter(item => sources.some(s => s.id === item.id))
      const memory: string[] = []
      if (tried.length) memory.push('Tried before in this project (closest in meaning to this message). Build on these results and don\'t repeat what was replaced or ruled out without saying why:\n' +
        tried.map(item => `- ${searchWhen(item.at)} · ${item.kind}${item.status ? ` · ${searchStatusWords[item.status] ?? item.status}` : ''} · ${item.title}: ${plain(item.text).slice(0, 600)}`).join('\n'))
      for (const contextPart of map && linked?.share_chat_context ? map.components.filter(c => c.id === part?.id || tried.some(item => componentItems(map, c.id, sources).some(x => x.id === item.id))).slice(0, 2) : []) {
        memory.push(`Component "${contextPart.name}": ${contextPart.summary}\nIts history, newest first:\n` + componentItems(map!, contextPart.id, sources).slice(0, 10)
          .map(item => `- ${searchWhen(item.at)} · ${item.title}${item.status ? ` (${searchStatusWords[item.status] ?? item.status})` : ''}`).join('\n'))
      }
      if (linked?.share_chat_context && map?.overview) memory.push(`Project overview, written by Bridge from the saved history:\n${map.overview.replace(/\s*\[\d+\]/g, '')}`)
      context.splice(1, 0, ...memory)
      if (evidence) context.unshift(`History attached by the user: ${evidence.title} (#bridge-history-${evidence.id}). ${[evidence.change, evidence.outcome, evidence.decision].filter(Boolean).join(' ')}`)
      if (currentStrategy && sharedProgress.length) context.splice(1, 0, `Current recorded strategy: ${currentStrategy.title}. ${currentStrategy.change} (#bridge-history-${currentStrategy.id})`)
      const historyIndex = sharedProgress.length ? JSON.stringify(sharedProgress.slice(0, 80)) : undefined
      if (fromEntry?.kind === 'chapter') context.splice(1, 0, `This chat branches from group ${fromEntry.id}; its current checkpoint takes precedence over other project history.`)
      const recent = next.turns.filter(turn => turn.chapter === chapter.id).slice(-2).map(turn =>
        `Recent exchange:\nUser: ${turn.prompt.slice(0, 1000)}\n${turn.speaker}: ${turn.reply.slice(0, 1400)}`)
      // "No history": a quick one-off goes without the project's memory, only the rules for working in it.
      const instruction = buildMemoryInstruction(idea, [
        ...(fresh ? [] : context),
        'If you measure results, print each as METRIC Name=value;unit;higher (or ;lower), reusing existing metric names.',
        'Bridge commits your changes itself when you finish, so you do not need to commit, and do not mention commit, push or Git index-lock errors in your reply.',
        'Keep every secret (API keys, tokens, passwords) in .bridge/secrets.env and read it from there. That file is never committed or pushed; everything else is backed up to GitHub automatically, so never put a secret anywhere else or print one in a reply.',
        ...(wantsVisual(idea) || wantsInteractive(idea) ? [wantsInteractive(idea) ? interactiveBrief : visualBrief] : []),
      ], fresh ? [] : recent)
      if (active.current !== g.id) return false
      storeThreads({ ...threadsRef.current, [next.id]: next })
      setComponent(part?.id ?? null)
      activate(g.id, next.id)
      touch(g.id)
      setFocusState({ workspace: g.id, id: chapter.id })
      if (t.prompt) localStorage.removeItem(threadReplyKey(t))
      if (question) {
        setQuestionRuns(current => ({ ...current, [next.id]: { workspace: g.id, name: g.name, question, storageKey: threadReplyKey(next), chapter: chapter.id } }))
      }
      // Claude also gets the commands you've allowed for good in this project.
      const allow = chosen.agent === 'claude' ? [...alwaysAllowed(g.id), ...(approval?.allow ?? [])] : []
      await startRun({ allow, grant: approval?.grant, workspace: g.id, node: threadNode(next), agent: chosen.agent, model: chosen.model, historyIndex: fresh ? undefined : historyIndex, project, branch: `draft/${next.id}`, instruction, base: next.base, draft: true,
        sessionOnly: true, storageKey: threadReplyKey(next), destination: { node: null, title: g.name, agent: chosen.label, scope: `thread:${next.id}`, component: part?.id ?? null, chapter: chapter.id } })
      if (evidence) setChatEvidence(current => current?.record === evidence ? undefined : current)
      if (question) setPrefill(undefined)
      return true
    } catch (error) {
      setQuestionRuns(current => {
        if (current[next.id]?.storageKey !== threadReplyKey(next)) return current
        const remaining = { ...current }; delete remaining[next.id]; return remaining
      })
      report(error)
      return false
    }
  }

  /** The code at the end of a group or older version: its last commit. */
  function commitOf(entry: HistoryEntry) {
    if (entry.kind === 'version') {
      const sha = entry.node.git.trim().split('@').pop() ?? ''
      return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined
    }
    const t = entry.view.thread
    const turns = liveTurns(t)
    const end = turns.map(x => x.chapter).lastIndexOf(entry.view.chapter.id)
    return [...turns.slice(0, end + 1)].reverse().find(x => x.commit)?.commit ?? t.base
  }
  const labelOf = (entry: HistoryEntry) => entry.kind === 'version' ? entry.node.title : entry.view.label
  /** Puts the code back to an earlier group's as a new step in the chat, so nothing after it is lost. */
  async function revertTo(entry: HistoryEntry, files?: string[], undoes?: { entry: HistoryEntry; title: string }) {
    const g = snapshot.current
    const sha = commitOf(entry)
    if (!g || !sha) return
    const label = labelOf(entry)
    const project = thread?.project ?? g.projects[0]?.id
    if (!project) { toast.error('Link a project folder first.'); return }
    const indexed = checkpoints.find(record => record.commit === sha && entry.id === record.commit)
    if (indexed) {
      try { await invoke('fetch_checkpoint', { workspace: g.id, project, branch: indexed.branch, commit: sha }) }
      catch (error) { report(error); return }
      if (snapshot.current?.id !== g.id) return
    }
    const t = thread
    if (!t || (!t.turns.length && !t.prompt)) {
      // Nothing to undo in this chat yet: start it from that version instead.
      const fresh = makeThread(g, project, target ?? options[0], { base: sha, parentNode: entry.kind === 'version' ? entry.node.id : entry.view.chapter.node })
      storeThreads({ ...threadsRef.current, ...(t ? { [t.id]: { ...t, base: sha } } : { [fresh.id]: fresh }) })
      if (!t) activate(g.id, fresh.id)
      toast.success(`Your next message continues from “${label}”`)
      composerInput.current?.focus()
      return
    }
    const { run, turns, commit: lastCommit } = settle(g, t)
    if (run?.running) { toast.error('Wait for the AI to finish first.'); return }
    const some = Boolean(files?.length)
    const toastId = toast.loading(some ? `Bringing back ${files!.length === 1 ? files![0] : `${files!.length} files`} from “${label}”…` : `Reverting to “${label}”…`)
    try {
      const result = some
        ? await invoke<{ commit: string; note: string }>('restore_files', { workspace: g.id, project: t.project, branch: `draft/${t.id}`, base: t.base ?? null, from: sha, files, label: `${files!.join(', ')} ${undoes ? `from before “${undoes.title}”` : `from “${label}”`}` })
        : await invoke<{ commit: string; note: string }>('revert_to', { workspace: g.id, project: t.project, branch: `draft/${t.id}`, base: t.base ?? null, to: sha, label })
      const at = new Date().toISOString()
      // The step goes in the component the restored work belongs to (or the one open now), not in General.
      // "Before X" belongs with X: undoing the intro change is Pages work, though it returns to the font change's code.
      const part = (undoes ? chapterPart(undoes.entry) : null) ?? chapterPart(entry) ?? component ?? undefined
      const from = undoes ? `from before “${undoes.title}”` : `from “${label}”`
      const chapter = { id: id(), at, ...(part ? { component: part } : {}) }
      const turn = some
        ? { prompt: `Bring back ${files!.join(', ')} ${from}`, reply: `Brought back ${files!.map(f => `\`${f}\``).join(', ')} as they were ${undoes ? `before “${undoes.title}”` : `after “${label}”`} (${sha.slice(0, 7)}). Everything else stays as it is now, and the history above is kept.${result.note ? ` ${result.note}` : ''}`,
          speaker: 'Bridge', commit: result.commit === lastCommit ? undefined : result.commit, at, chapter: chapter.id }
        : { prompt: `Revert to “${label}”`, reply: `Restored the code to how it was after “${label}” (${sha.slice(0, 7)}). Everything after it stays in the history above.${result.note ? ` ${result.note}` : ''}`,
        speaker: 'Bridge', commit: result.commit === lastCommit ? undefined : result.commit, at, chapter: chapter.id }
      const latest = threadsRef.current[t.id] ?? t
      storeThreads({ ...threadsRef.current, [t.id]: { ...latest, turns: [...turns, turn], prompt: '', promptAt: undefined, promptChapter: undefined, chapters: [...latest.chapters, chapter], commit: result.commit } })
      if (t.prompt) localStorage.removeItem(threadReplyKey(t))
      setFocusState({ workspace: g.id, id: chapter.id })
      touch(g.id)
      toast.success(some ? `Brought back ${files!.length === 1 ? files![0] : `${files!.length} files`} from “${label}”` : `Reverted to “${label}”`, { id: toastId })
    } catch (error) { toast.error(message(error), { id: toastId }) }
  }
  /** Starts a branch from the end of a group: the next message runs from that code, the current line stays. */
  function tryFrom(entry: HistoryEntry) {
    const g = snapshot.current
    const sha = commitOf(entry)
    if (!g || !sha) return
    const source = entry.kind === 'chapter' ? entry.view.thread : thread
    const project = source?.project ?? g.projects[0]?.id
    if (!project) return
    const parentNode = entry.kind === 'version' ? entry.node.id : entry.view.chapter.node ?? source?.parentNode
    const branch = makeThread(g, project, target ?? options[0], { base: sha, parentNode, from: entry.kind === 'chapter' ? { thread: entry.view.thread.id, chapter: entry.view.chapter.id } : undefined })
    branch.component = source?.component
    setComponent(branch.component?.id ?? null)
    storeThreads({ ...threadsRef.current, [branch.id]: branch })
    activate(g.id, branch.id)
    toast.success(`Trying a new direction from “${labelOf(entry)}”`, { description: 'Your next message starts it. The original stays in the history.' })
    requestAnimationFrame(() => composerInput.current?.focus())
  }
  function newChat() {
    setOverviewVisible(false)
    const g = snapshot.current
    const project = thread?.project ?? g?.projects[0]?.id
    if (!g || !project || !target) return
    const fresh = makeThread(g, project, target)
    if (selectedPart) fresh.component = { id: selectedPart.id, name: selectedPart.name }
    storeThreads({ ...threadsRef.current, [fresh.id]: fresh })
    activate(g.id, fresh.id)
    requestAnimationFrame(() => composerInput.current?.focus())
  }

  // When the grouping rules improve, earlier chats are regrouped once, with the local model.
  useLocalModel()
  const regrouping = useRef(new Set<string>())
  useEffect(() => {
    if (!graph || localModelReady() !== true) return
    for (const t of workspaceThreads) {
      if (t.sessionPrompt || (t.grouping ?? 0) >= GROUPING || regrouping.current.has(t.id) || t.chapters.length < 2) continue
      if (t.prompt && agentRun(t.workspace, t.id, threadReplyKey(t))?.running) continue
      regrouping.current.add(t.id)
      const g = graph
      void regroup(t, (chapter, turns) => chapterViews(g, { ...t, turns, prompt: '' }, turns).find(v => v.chapter.id === chapter.id)?.label ?? '')
        .then(next => {
          const latest = threadsRef.current[t.id]
          // Only apply if nothing was sent meanwhile.
          if (latest && latest.turns.length === t.turns.length && latest.prompt === t.prompt) storeThreads({ ...threadsRef.current, [t.id]: next })
        })
        .catch(() => undefined)
        .finally(() => regrouping.current.delete(t.id))
    }
  })

  useRetention()
  /** Moves a finished session message into the saved chat. */
  function promote(t: Thread, run: { reply: string; commit?: string }): Thread {
    const saved = { ...t, sessionPrompt: undefined }
    return { ...saved, turns: threadTurns(saved, { reply: run.reply, commit: run.commit }), prompt: '', promptAt: undefined, promptChapter: undefined, commit: run.commit ?? t.commit }
  }
  /** Under a finished reply that isn't kept: say so, and offer to keep it. */
  function retentionNote(t: Thread) {
    if (!t.sessionPrompt) return null
    const run = agentRun(t.workspace, t.id, threadReplyKey(t))
    if (!run?.succeeded) return null
    const keep = shouldKeep(run.id, t.prompt, run.reply, run.commit)
    if (keep === true) return null
    return <div className="retention-note">
      {keep === undefined ? <span>Checking whether this belongs in the project…</span>
        : <><span className="not-saved">Not saved</span><span>Doesn’t change the project, so it goes when you send the next message.</span>
          <button type="button" className="button subtle" onClick={() => keepByHand(run.id)}>Keep</button></>}
    </div>
  }
  // A live message stays in memory until its completed result earns a place in the project.
  useEffect(() => {
    const next = { ...threadsRef.current }
    let changed = false
    for (const t of Object.values(next)) {
      if (!t.sessionPrompt) continue
      const run = agentRun(t.workspace, t.id, threadReplyKey(t))
      if (!run?.succeeded) continue
      const reviewedQuestion = questionRuns[t.id]?.storageKey === threadReplyKey(t) && Boolean(run.reply.trim())
      if (!reviewedQuestion && shouldKeep(run.id, t.prompt, run.reply, run.commit) !== true) continue
      next[t.id] = promote(t, run)
      changed = true
    }
    if (changed) storeThreads(next)
  })

  // The project's memory lives in text files (memory/ in its workspace folder): kept chats with their summaries, and
  // filed evidence. Opening a project merges in what the files have that this Mac's app storage doesn't; after that,
  // every change is written back a moment later. Files are the record; app storage is only a working copy.
  const memoryLoaded = useRef(new Set<string>())
  const memoryLoading = useRef(new Set<string>())
  useEffect(() => {
    if (!graph || memoryLoaded.current.has(graph.id) || memoryLoading.current.has(graph.id)) return
    const workspaceId = graph.id
    memoryLoading.current.add(workspaceId)
    void readMemory(workspaceId).then(({ threads: saved, evidence, project }) => {
      if (project) setMaps(current => ({ ...current, [workspaceId]: project }))
      const next = { ...threadsRef.current }
      let changedThreads = false
      for (const file of saved) {
        const local = next[file.id]
        if (local && local.turns.length >= file.turns.length) continue
        // Keep a message still in progress on this Mac on top of the saved chat.
        next[file.id] = local?.sessionPrompt ? { ...file, prompt: local.prompt, promptAt: local.promptAt, promptChapter: local.promptChapter, sessionPrompt: true } : file
        changedThreads = true
      }
      if (changedThreads) storeThreads(next)
      const all = read<Record<string, ProgressRecord[]>>('bridge.progress.v1', {})
      let changedEvidence = false
      for (const [projectId, records] of Object.entries(evidence)) {
        const key = `${workspaceId}/${projectId}`
        const have = new Set((all[key] ?? []).map(record => record.id))
        const missing = records.filter(record => !have.has(record.id))
        if (missing.length) { all[key] = [...(all[key] ?? []), ...missing]; changedEvidence = true }
      }
      if (changedEvidence) { write('bridge.progress.v1', all); setReviewedProgress(all) }
      memoryLoaded.current.add(workspaceId)
    }).finally(() => memoryLoading.current.delete(workspaceId))
  }, [graph?.id])
  const memoryTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!graph || !memoryLoaded.current.has(graph.id)) return
    const g = graph
    const names = new Map(historyVersions.map(v => [v.id, v.title]))
    window.clearTimeout(memoryTimer.current)
    memoryTimer.current = window.setTimeout(() => {
      const files: { path: string; content: string }[] = []
      for (const t of Object.values(threadsRef.current).filter(t => t.workspace === g.id)) {
        const saved = savedThread(t)
        if (!saved.turns.length) continue
        files.push({ path: `chats/${t.id}.json`, content: JSON.stringify(saved, null, 2) })
        files.push({ path: `chats/${t.id}.md`, content: threadMarkdown(g.name, saved, chapterViews(g, saved, saved.turns)) })
      }
      for (const [key, records] of Object.entries(read<Record<string, ProgressRecord[]>>('bridge.progress.v1', {}))) {
        if (!key.startsWith(`${g.id}/`) || !records.length) continue
        const projectId = key.slice(g.id.length + 1)
        files.push({ path: `evidence/${projectId}.json`, content: JSON.stringify(records, null, 2) })
        files.push({ path: `evidence/${projectId}.md`, content: evidenceMarkdown(g.name, records, id => (id && names.get(id)) || 'a version') })
      }
      void writeMemory(g.id, files)
    }, 1500)
  })

  // Groups that changed code become saved versions in the workspace, one write at a time, kept in step as they grow.
  const checkpointing = useRef(false)
  useEffect(() => {
    const g = snapshot.current
    if (!g || checkpointing.current || writing.current || busy) return
    for (const t of Object.values(threadsRef.current).filter(t => t.workspace === g.id)) {
      let previous = t.parentNode
      for (const v of chapterViews(g, withoutSessionPrompt(t), t.sessionPrompt ? t.turns : liveTurns(t))) {
        const commitSha = [...v.turns].reverse().find(x => x.commit && !x.running)?.commit
        const existing = v.chapter.node ? g.nodes.find(n => n.id === v.chapter.node) : undefined
        // A group that only made charts is evidence, not a new version of the project.
        const chartsOnly = v.turns.every(x => wantsVisual(x.prompt)) && v.turns.some(x => /!\[[^\]]*\]\([^)]+\.(?:png|svg|jpe?g|webp)\)/i.test(x.reply))
        if (v.running || !commitSha || (v.chapter.node && !existing) || (chartsOnly && !existing)) { if (existing) previous = existing.id; continue }
        const metrics = metricsIn(v.turns.map(x => x.reply).join('\n'))
        const fields = { title: v.label.slice(0, 120), summary: v.summary ?? v.label, git: `draft/${t.id}@${commitSha}`, metrics,
          body: `## Chapter\n\nFrom the Bridge chat with ${[...new Set(v.turns.map(x => x.speaker))].join(', ')}.\n\n${v.turns.map(x => `- ${x.prompt.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')}\n` }
        const sync = JSON.stringify(fields)
        if (existing && v.chapter.synced === sync) { previous = existing.id; continue }
        checkpointing.current = true
        const mark = (nodeId: string | undefined, synced?: string) => {
          const current = threadsRef.current[t.id]
          if (current) storeThreads({ ...threadsRef.current, [t.id]: { ...current, chapters: current.chapters.map(c => c.id === v.chapter.id ? { ...c, node: nodeId, synced } : c) } })
        }
        let next: Graph
        if (existing) next = { ...g, nodes: g.nodes.map(n => n.id === existing.id ? { ...n, ...fields } : n) }
        else {
          const parent = g.nodes.find(n => n.id === previous)
          const node = { ...makeNode('version', fields.title, fields.summary, (parent?.x ?? 0) + 265, parent?.y ?? 0), ...fields }
          mark(node.id)
          next = { ...g, nodes: [...g.nodes, node], edges: parent ? [...g.edges, { id: id(), source: parent.id, target: node.id, label: 'evolves into' }] : g.edges }
        }
        const nodeId = existing?.id ?? next.nodes.at(-1)!.id
        void commit(next, existing ? `Updated checkpoint ${fields.title}` : `Checkpoint: ${fields.title}`)
          .then(() => { mark(nodeId, sync); if (!existing) addToHistory(t.id, v.chapter.id, v.label, v.summary ?? v.label, metrics, v.chapter.at) }).catch(() => { if (!existing) mark(undefined) })
          .finally(() => { checkpointing.current = false })
        return
      }
    }
  })

  // Writing back: a group that saved a version can be added to the project's history in its repository,
  // as a pull request to review. Merged, it shows up as its own era.
  const slug = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'entry'
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  function historyAction(entry: HistoryEntry): GroupAction[] {
    if (entry.kind !== 'chapter' || entry.view.running) return []
    const chapter = entry.view.chapter
    const proposal = chapter.proposed
    const actions: GroupAction[] = []
    if (entry.view.turns.some(turn => turn.reply.trim())) actions.push({ label: 'Save to memory', icon: <BookPlus size={14} />, run: () => recordProgress(entry),
      detail: 'Keeps this result in the project’s memory, so search, the overview and later prompts can use it.' })
    if (proposal && eras.some(e => e.id === proposal.id)) actions.push({ label: 'In the repository’s history', icon: <Github size={14} />, detail: 'This was merged into docs/history in the project’s repository.' })
    else if (proposal?.url) actions.push({ label: 'Open the pull request', icon: <Github size={14} />, run: () => void openUrl(proposal.url!).catch(report),
      detail: 'This is waiting for your review on GitHub.' })
    return actions
  }
  /** A newly saved part of the chat goes into the repository's history by itself, as a finding, straight to main
   *  (a pull request only when main has workflows that may deploy). */
  function addToHistory(threadId: string, chapterId: string, label: string, summary: string, metrics: { name: string; value: number }[], at?: string) {
    const g = snapshot.current
    const t = threadsRef.current[threadId]
    if (!g || !t?.project || !eras.length) return
    const date = (() => { const d = at ? new Date(at) : new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` })()
    const result = Object.fromEntries(metrics.map(m => [slug(m.name).replace(/-/g, '_'), m.value]))
    const name = label.slice(0, 140)
    const id = `${slug(name)}-${date}`
    const entryDoc = { id, name, start: date, end: date, status: 'info', summary: summary.slice(0, 600), carried_forward: '', result: Object.keys(result).length ? result : null }
    void invoke<{ branch: string; url?: string; note: string; merged: boolean }>('history_propose', { workspace: g.id, project: t.project, entry: entryDoc, from: label })
      .then(proposal => {
        const current = threadsRef.current[threadId]
        if (current) storeThreads({ ...threadsRef.current, [threadId]: { ...current, chapters: current.chapters.map(c => c.id === chapterId ? { ...c, proposed: { id, branch: proposal.branch, url: proposal.url, merged: proposal.merged } } : c) } })
      }).catch(() => undefined)
  }
  // Older versions keep the per-card conversations they were made in.
  function versionPrompts(node: KnowledgeNode) {
    if (!graph) return null
    const saved = old[`${graph.id}/${node.id}`]
    if (!saved) return null
    const run = agentRun(graph.id, saved.node.id, oldReplyKey(saved))
    const cards: PromptCard[] = [...saved.turns, { prompt: saved.prompt, reply: run?.reply ?? '', speaker: saved.target.label, commit: run?.commit ?? saved.commit }]
    return <PromptStack cards={cards} render={card => <ChatReply workspace={graph.id} draft={saved.node.id} text={card.reply} openVisual={file => openProjectVisual(graph.id, file)}
      saveVisual={(file, version) => saveProjectVisual(graph.id, file, card.commit, card.prompt, version)} suggestVersion={() => suggestedVersion(card.prompt, card.commit)} />} />
  }

  // Notices stay unread until the user opens the conversation from the sidebar.
  const notices = completionNotices()
  const unread = (workspaceId: string) => notices.filter(n => n.workspace === workspaceId)
  const noticeThread = (notice: CompletionNotice) => notice.scope?.startsWith('thread:') ? threadsRef.current[notice.scope.slice(7)] : undefined
  const noticeComponent = (notice: CompletionNotice) => {
    if (notice.chapter) {
      const exact = historyEntries.find(item => item.kind === 'chapter' && item.id === notice.chapter && item.view.thread.id === noticeThread(notice)?.id)
      if (exact) return chapterPart(exact)
      if (notice.component === null) return null
    }
    if (notice.component && components.some(item => item.id === notice.component)) return notice.component
    const chat = noticeThread(notice)
    const entry = chat && historyEntries.find(item => item.kind === 'chapter' && item.view.thread.id === chat.id
      && item.id === (chat.promptChapter ?? chat.chapters.at(-1)?.id))
    return entry ? chapterPart(entry) : chat?.component?.id ?? null
  }
  const componentNotices = (part: string | null) => notices.filter(notice =>
    notice.workspace === graph?.id && notice.scope?.startsWith('thread:') && noticeComponent(notice) === part)
  const [openNotice, setOpenNotice] = useState<CompletionNotice | null>(null)
  function openComponentChat(part: string | null) {
    setAsked(''); setOverviewVisible(false); setComponent(part); setSidebar(false); setFocusState(null)
    const pending = componentNotices(part)
    const latest = pending.at(-1)
    const chat = latest && noticeThread(latest)
    if (graph && chat) activate(graph.id, chat.id)
    pending.forEach(notice => dismissCompletion(notice.id))
  }
  useEffect(() => {
    if (!graph || openNotice?.workspace !== graph.id) return
    if (openNotice.scope?.startsWith('thread:')) openComponentChat(noticeComponent(openNotice))
    else dismissCompletion(openNotice.id)
    setOpenNotice(null)
  }, [graph, openNotice])

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (form || start) return
      const command = event.metaKey || event.ctrlKey
      if (command && /^[1-9]$/.test(event.key) && options[Number(event.key) - 1]) { event.preventDefault(); chooseAi(options[Number(event.key) - 1]); return }
      // "/" jumps to search, like most apps; it's ignored while typing somewhere.
      if (event.key === '/' && !command && !(event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) { event.preventDefault(); composerInput.current?.focus(); return }
      if (command && event.key.toLowerCase() === 'k') { event.preventDefault(); composerInput.current?.focus(); return }
      if (command && event.key.toLowerCase() === 'n' && !event.shiftKey) { event.preventDefault(); newChat(); return }
      if (event.key === 'Escape' && asked && !(event.target as HTMLElement | null)?.closest('textarea, input')) { setAsked(''); return }
      // With the side panel open, Esc closes it (in SidePane) and leaves the chat where it is.
      if (event.key === 'Escape') { setPopup(null); if (!paneOpen.current && !(event.target as HTMLElement | null)?.closest('textarea, input') && focus) overview(); return }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  // The sidebar, sorted like Claude Code's sessions: pinned, then most recent activity.
  const lastActivity = (workspaceId: string) => Math.max(activity[workspaceId] ?? 0,
    ...Object.values(threads).filter(t => t.workspace === workspaceId).map(t => Date.parse(t.promptAt ?? t.chapters.at(-1)?.at ?? t.created) || 0))
  // Fictional samples aren't your projects: they stay out of the lists unless one is open (via "Try a sample project").
  const rows = workspaces.filter(row => !row.sample || row.id === graph?.id || (row.id === SAMPLE_ID && sampleKept())).map(row => ({ row, at: lastActivity(row.id), working: runningNodes(row.id).size > 0 }))
    .sort((a, b) => b.at - a.at || a.row.name.localeCompare(b.row.name))
  const pinnedRows = rows.filter(r => pinned.includes(r.row.id))
  const recentRows = rows.filter(r => !pinned.includes(r.row.id))
  function workspaceMenu(x: number, y: number, workspaceId: string) {
    menu(x, y, [
      { name: pinned.includes(workspaceId) ? 'Unpin' : 'Pin to top', run: () => togglePin(workspaceId) },
      ...(workspace === workspaceId && graph ? [{ name: 'Rename', run: () => renameWorkspace(graph) }] : []),
      { name: 'Remove project…', danger: true, divider: true, run: () => void removeWorkspace(workspaceId) },
    ])
  }
  // The project card at the top of the sidebar: switch to another project, or open and manage this one.
  function projectMenu(x: number, y: number) {
    if (!graph) return
    const others = rows.filter(r => r.row.id !== graph.id).slice(0, 5)
    menu(x, y, [
      ...others.map(({ row }) => ({ name: row.name, run: () => { setStart(null); setBrowsing(false); switchWorkspace(row.id) } })),
      { name: 'All projects', divider: others.length > 0, run: () => setBrowsing(true) },
      { name: 'New project…', run: () => setStart({ step: 'new' }) },
      ...(graph.projects[0] ? [{ name: 'Open code folder', divider: true, run: () => void api.revealProject(graph.id).catch(report) }] : []),
      { name: 'Open memory folder', divider: !graph.projects[0], run: () => void api.revealWorkspace(graph.id).catch(report) },
      graph.projects[0] ? { name: 'Change code folder…', run: () => projectDialog(graph, graph.projects[0]) }
        : { name: 'Link a code folder…', run: () => projectDialog(graph) },
      { name: 'Copy prompt for another AI', run: () => void shareWorkspace(graph.id).catch(report) },
      { name: 'Rename…', divider: true, run: () => renameWorkspace(graph) },
      { name: pinned.includes(graph.id) ? 'Unpin' : 'Pin to top', run: () => togglePin(graph.id) },
      { name: 'Remove project…', danger: true, divider: true, run: () => archiveWorkspace(graph) },
    ])
  }
  const sidebarRow = ({ row, at, working }: typeof rows[number]) => {
    const fresh = unread(row.id)
    return <div key={row.id} className="workspace-row">
    <button className={`workspace-link${workspace === row.id ? ' current' : ''}${fresh.length ? ' unread' : ''}`} aria-current={workspace === row.id ? 'page' : undefined}
      title={fresh.length ? `${fresh.at(-1)!.agent} finished${fresh.length > 1 ? ` (${fresh.length} replies)` : ''}` : undefined}
      onClick={() => { setStart(null); setBrowsing(false); if (fresh.length) setOpenNotice(fresh.at(-1)!); switchWorkspace(row.id) }}
      onContextMenu={event => { event.preventDefault(); workspaceMenu(event.clientX, event.clientY, row.id) }}>
      <span className="workspace-name">{row.name}</span>
      {working ? <i className="workspace-working" title="An AI is working here" /> : fresh.length ? <i className="workspace-unread" aria-label="New reply" /> : <small className="workspace-ago">{ago(at)}</small>}
    </button>
    <button className="workspace-more" aria-label={`More for ${row.name}`} title="Pin, rename or remove" onClick={event => { const r = event.currentTarget.getBoundingClientRect(); workspaceMenu(r.left, r.bottom + 4, row.id) }}><Ellipsis size={15} /></button>
  </div>
  }

  // The project's GitHub repo, shown in the bottom-right corner: where every finished run is backed up.
  const projectPath = graph?.projects.find(p => p.id === thread?.project)?.path ?? graph?.projects[0]?.path
  const checkpointWorkspace = graph?.id
  const checkpointProject = thread?.project ?? graph?.projects[0]?.id
  const [checkpointsChecked, setCheckpointsChecked] = useState('')
  const [checkpointIndex, setCheckpointIndex] = useState<{ workspace: string; project: string; items: SavedCheckpoint[] }>()
  const checkpoints = checkpointIndex?.workspace === checkpointWorkspace && checkpointIndex?.project === checkpointProject
    ? checkpointIndex?.items ?? [] : []
  useEffect(() => {
    if (!checkpointWorkspace || !checkpointProject || demo) return
    let live = true
    const refresh = () => void invoke<SavedCheckpoint[]>('project_checkpoints', { workspace: checkpointWorkspace, project: checkpointProject })
      .then(items => { if (live) setCheckpointIndex({ workspace: checkpointWorkspace, project: checkpointProject, items }) })
      .catch(() => undefined).finally(() => { if (live) setCheckpointsChecked(`${checkpointWorkspace}/${checkpointProject}`) })
    refresh()
    const timer = window.setInterval(refresh, 60_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [checkpointWorkspace, checkpointProject, thread?.commit, demo])

  const [checkout, setCheckout] = useState<{ key: string; items: SavedCheckpoint[] }>()
  const [, setPendingCheckoutPush] = useState<{ key: string; plan: CheckoutPush | null }>()
  const checkoutKey = checkpointWorkspace && checkpointProject ? `${checkpointWorkspace}/${checkpointProject}` : ''
  const checkoutHistory = checkout?.key === checkoutKey ? checkout.items : []
  // The project's saved history comes from git; until it's in, counts would come out too low.
  const projectLoading = Boolean(graph) && !demo && ((Boolean(historyPath) && historyChecked !== historyPath) || (Boolean(checkoutKey) && checkpointsChecked !== checkoutKey))
  useEffect(() => {
    if (!checkpointWorkspace || !checkpointProject || demo) return
    let active = true
    let pending = false
    const refresh = async () => {
      if (pending) return
      pending = true
      try {
        const [history, push] = await Promise.allSettled([
          invoke<SavedCheckpoint[]>('project_checkout_history', { workspace: checkpointWorkspace, project: checkpointProject }),
          invoke<CheckoutPush | null>('checkout_pending_push', { workspace: checkpointWorkspace, project: checkpointProject }),
        ])
        if (active && history.status === 'fulfilled') setCheckout({ key: checkoutKey, items: history.value })
        if (active) setPendingCheckoutPush({ key: checkoutKey, plan: push.status === 'fulfilled' ? push.value : null })
      } finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 20_000)
    window.addEventListener('focus', refresh)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [checkpointWorkspace, checkpointProject, checkoutKey, demo])

  // Until git answers for this folder (after launch, or while macOS asks for folder access) the sidebar says it's checking.
  const [remote, setRemote] = useState<{ path: string; name?: string; url?: string } | null>(null)
  const [githubSetup, setGithubSetup] = useState(false)
  const [remoteCheck, setRemoteCheck] = useState(0)
  // A project with a folder but no GitHub repository is offered the GitHub setup once, when it's first opened.
  useEffect(() => {
    if (!graph || graph.sample || !projectPath || remote?.path !== projectPath || remote.url) return
    const offered = read<string[]>('bridge.github-offered.v1', [])
    if (offered.includes(graph.id)) return
    write('bridge.github-offered.v1', [...offered, graph.id])
    setGithubSetup(true)
  }, [graph?.id, projectPath, remote])
  useEffect(() => {
    if (!projectPath) { setRemote(null); return }
    let live = true
    void invoke<{ name: string; url: string } | null>('project_remote', { path: projectPath })
      .then(r => { if (live) setRemote({ path: projectPath, ...r }) }).catch(() => { if (live) setRemote({ path: projectPath }) })
    return () => { live = false }
  }, [projectPath, remoteCheck])
  // Where a new chat starts: the newest version in the current setup, else the newest version.
  const startingPoint = (() => {
    if (!graph) return ''
    const now = eras.find(e => e.status === 'current')
    if (eras.length) return `the latest code on GitHub${now ? ` (${now.name})` : ''}`
    const versions = graph.nodes.filter(n => n.kind === 'version' && n.git.trim()).sort((a, b) => (a.created || '').localeCompare(b.created || ''))
    return (versions.filter(n => inCurrentSetup(graph, n)).at(-1) ?? versions.at(-1))?.title ?? 'the project as it is'
  })()
  // Everything the project remembers, for search: eras, chat groups, saved versions, notes, and filed evidence.
  // A question asked in the bottom bar, answered from the project's saved history in place of the current view.
  const [asked, setAsked] = useState('')
  const searching = Boolean(asked)
  const searchSource: SearchItem[] = graph ? [
    // Bridge's own setup commit isn't project work.
    ...checkoutHistory.filter(record => !checkpoints.some(item => item.commit === record.commit) && !record.summary.startsWith('Set up Bridge:')).map(record => ({
      id: `checkout:${record.commit}`, kind: 'version' as const, title: record.summary, at: record.at,
      ref: `checkout:${record.commit}`, text: [record.branch, ...record.files].join(' '),
    })),
    ...checkpoints.map(record => ({ id: `checkpoint:${record.commit}`, kind: 'version' as const, title: record.summary,
      at: record.at, ref: `checkpoint:${record.commit}`, text: [record.component, ...record.files].join(' ').replace(/[_-]/g, ' ') })),
    ...timeline.filter(era => era?.id && era.name).map(era => ({ id: `era:${era.id}`, kind: 'era' as const, title: era.name, at: era.end ?? era.start, status: era.status, ref: `era:${era.id}`,
      text: [era.summary, era.carried_forward && `Carried forward: ${era.carried_forward}`, resultChips(era.result).join(', ')].filter(Boolean).join(' ') })),
    ...historyEntries.flatMap(entry => {
      if (entry.kind !== 'chapter') return []
      const { view } = entry
      const turns = view.thread.sessionPrompt && view.thread.promptChapter === entry.id ? view.turns.slice(0, -1) : view.turns
      return turns.length ? [{ id: `chat:${entry.id}`, kind: 'chat' as const, title: view.label, at: entry.at ?? '', ref: `chapter:${entry.id}`,
        text: [view.summary, view.chips.map(c => c.text).join(', '), ...turns.map(t => t.prompt), turns.at(-1)?.reply.slice(-1200)].filter(Boolean).join(' ') }] : []
    }),
    ...graph.nodes.filter(n => n.kind === 'version').map(n => ({ id: `version:${n.id}`, kind: 'version' as const, title: n.title, at: n.created, ref: `version:${n.id}`,
      text: [n.summary, (n.metrics ?? []).map(m => `${m.name} ${formatMetric({ value: m.value, unit: m.unit ?? '' })}`).join(', '), n.body.slice(0, 1200)].filter(Boolean).join(' ') })),
    ...graph.nodes.filter(n => n.kind === 'note' || n.kind === 'research').map(n => ({ id: `note:${n.id}`, kind: 'note' as const, title: n.title, at: n.updated || n.created, ref: `note:${n.id}`,
      text: [n.summary, n.body.slice(0, 1500)].filter(Boolean).join(' ') })),
    ...savedRecords.filter(r => !r.id.startsWith('existing-')).map(r => ({ id: `evidence:${r.id}`, kind: 'evidence' as const, title: r.title, at: r.at, ref: r.visual ? `visual:${r.id}` : r.replay ? `replay:${r.id}` : r.id,
      text: [r.change, r.baseline, r.outcome, r.decision].filter(Boolean).join(' ') })),
  ] : []
  // Same content, same list: the search only re-runs when what it searches actually changes.
  const searchKey = JSON.stringify(searchSource)
  const searchItems = useMemo(() => JSON.parse(searchKey) as SearchItem[], [searchKey])

  // The project map: written by the local AI when a project has history but no map, or has gained a lot since.
  const mapsRef = useRef(maps)
  mapsRef.current = maps
  const refreshLocks = useRef(new Set<string>())
  function saveMap(workspaceId: string, name: string, map: ProjectMap, sources = graph?.id === workspaceId ? searchItems : []) {
    mapsRef.current = { ...mapsRef.current, [workspaceId]: map }
    setMaps(mapsRef.current)
    void writeMemory(workspaceId, [{ path: 'project.json', content: JSON.stringify(map, null, 2) }, { path: 'project.md', content: mapMarkdown(name, map, sources) }])
  }
  async function mapProject(workspaceId: string, name: string) {
    // The sample's written overview stays until the sample's code is changed here; then it catches up like any project.
    if (demo && !unmapped(mapsRef.current[workspaceId] ?? demoMap, searchItems).some(item => item.kind === 'version')) return
    if (refreshLocks.current.has(workspaceId)) return
    refreshLocks.current.add(workspaceId)
    setMapping(workspaceId); setMapError('')
    try {
      const before = mapsRef.current[workspaceId] ?? (demo ? demoMap : undefined)
      const updated = await localJob(`Updating the ${name} overview`, step => makeProjectMap(name, searchItems, before, step))
      const latest = mapsRef.current[workspaceId]
      const reviewed = latest?.questions?.filter(question => question.by === 'run') ?? []
      const reviewedIds = new Set(reviewed.map(question => question.id))
      saveMap(workspaceId, name, { ...updated, moves: { ...updated.moves, ...latest?.moves },
        questions: [...(updated.questions ?? []).filter(question => !reviewedIds.has(question.id)), ...reviewed] }, searchItems)
    } catch (error) { setMapError(message(error)) }
    finally {
      refreshLocks.current.delete(workspaceId)
      setMapping(current => current === workspaceId ? null : current)
    }
  }
  const ready = localModelReady()
  // Overviews written before "Try asking" existed get their questions once, without rewriting the overview.
  const askedFor = useRef(new Set<string>())
  useEffect(() => {
    if (!graph || demo || ready !== true || mapping || !projectMap || projectMap.asks || askedFor.current.has(graph.id) || searchItems.length < 3) return
    askedFor.current.add(graph.id)
    const { id, name } = graph
    void localJob(`Writing questions to try for ${name}`, makeAsks(name, searchItems)).then(asks => {
      const latest = mapsRef.current[id]
      if (latest && !latest.asks) saveMap(id, name, { ...latest, asks })
    }).catch(() => undefined)
  }, [graph?.id, demo, ready, mapping, projectMap, searchItems])
  // Small text files from the code the chat works from (exams.csv, planner.py…), so questions about the current
  // data can be answered from memory too. Read on this Mac only; secret-looking files are skipped.
  const [projectFiles, setProjectFiles] = useState<{ key: string; files: { path: string; content: string }[] }>()
  const filesKey = graph && thread?.project ? `${graph.id}|${thread.project}|${thread.commit ?? thread.base ?? 'HEAD'}` : ''
  useEffect(() => {
    if (!filesKey || !searching || projectFiles?.key === filesKey) return
    const [workspaceId, project, at] = filesKey.split('|')
    let live = true
    void invoke<{ path: string; content: string }[]>('project_text_files', { workspace: workspaceId, project, at: at === 'HEAD' ? null : at })
      .then(files => { if (live) setProjectFiles({ key: filesKey, files }) }).catch(() => undefined)
    return () => { live = false }
  }, [filesKey, searching])
  const fileItems: SearchItem[] = useMemo(() => projectFiles?.key === filesKey ? projectFiles.files.map(f => ({
    id: `file:${f.path}`, kind: 'file' as const, title: f.path, at: new Date().toISOString().slice(0, 10), ref: `file:${f.path}`, text: f.content.slice(0, 4000),
  })) : [], [projectFiles, filesKey])
  // One stable list for answering: a new array each render made the search start over and the answer flash.
  const answerItems = useMemo(() => [...searchItems, ...fileItems], [searchItems, fileItems])
  // Every earlier prompt and reply in this project, across its chats, for "asked something like this before".
  const pastTurns = useMemo(() => workspaceThreads.flatMap(t => savedThread(t).turns
    .filter(turn => turn.speaker !== 'Bridge').map(turn => ({ prompt: turn.prompt, reply: turn.reply, at: turn.at, speaker: turn.speaker, thread: t, turn }))), [threads, graph?.id])
  // Earlier work like the prompt being typed. Unpublished Bot chats stay out, as they do from the AI's context.
  const findRelated = useCallback((text: string) => relatedWork(searchItems.filter(item => item.kind !== 'chat' || graph?.projects.find(item => item.id === checkpointProject)?.share_chat_context), text), [searchItems, graph, checkpointProject])
  const matchDraftComponent = useCallback(async (text: string, related: Related[]) => {
    if (component || thread?.from || !projectMap || bringBackQuery(text)) return undefined
    const questionPart = prefill?.workspace === graph?.id && prefill?.text.trim() === text ? prefill.question?.component : undefined
    return questionPart ?? (await matchPromptComponent(projectMap, text, related.map(item => item.id)))?.id
  }, [component, graph?.id, thread?.from, projectMap, prefill])
  const routeDraftComponent = useCallback((part: string) => {
    setComponent(part); setAsked(''); setOverviewVisible(false); setFocusState(null)
  }, [])

  // "Bring back …": earlier work with saved code, ranked against what was asked; shown as a card to confirm.
  const [bringBack, setBringBack] = useState<{ query: string; options: { entry: HistoryEntry; title: string; at?: string; about: string; files?: string[]; undoes?: { entry: HistoryEntry; title: string } }[]; pick: number; searching: boolean } | null>(null)
  async function findBringBack(query: string) {
    setBringBack({ query, options: [], pick: 0, searching: true })
    const asksBefore = /\b(?:before|prior to)\b/i.test(query)
    // The newest part is where you are now, so it isn't offered back, except as the change to go back before.
    const latest = asksBefore ? undefined : [...historyEntries].reverse().find(e => e.kind === 'chapter')?.id
    const candidates = historyEntries.filter(e => e.id !== latest && commitOf(e)).map(entry => entry.kind === 'version'
      ? { entry, title: entry.node.title, at: entry.node.created, about: [entry.node.summary, entry.node.body.slice(0, 600)].filter(Boolean).join(' ') }
      : { entry, title: entry.view.label, at: entry.view.chapter.at, about: [entry.view.summary, ...entry.view.turns.map(t => t.prompt), entry.view.turns.at(-1)?.reply.slice(-800)].filter(Boolean).join(' ') })
    for (const record of checkpoints) {
      if (candidates.some(candidate => commitOf(candidate.entry) === record.commit)) continue
      candidates.push({ entry: checkpointEntry(record), title: record.summary, at: record.at,
        about: [record.component, ...record.files].join(' ').replace(/[_-]/g, ' ') })
    }
    // "From before we added X": find X, then offer the version just before it.
    const before = /\b(?:from\s+)?(?:before|prior to)\s+(?:we\s+|I\s+|the\s+AI\s+)?(?:added|changed|made|tried|did|introduced|switched to)?\s*(.+)$/i.exec(query)?.[1]?.trim()
    const topic = before || query
    const terms = topicWords(topic)
    const keyword = (text: string) => terms.length ? terms.filter(t => text.toLowerCase().includes(t)).length / terms.length : 0
    const vectors = await embedNow([`search_query: ${topic}`, ...candidates.map(c => `search_document: ${c.title}. ${c.about.slice(0, 1500)}`)])
    // A title naming the change counts most: "Add exam days left" over a note that mentions days left in passing.
    const ranked = candidates.map((c, i) => ({ c, score: keyword(`${c.title} ${c.about}`) * 0.5 + keyword(c.title) * 0.4 + (vectors ? similarity(vectors[0], vectors[i + 1]) : 0) }))
      .sort((a, b) => b.score - a.score).filter(x => x.score > (vectors ? 0.5 : 0.2)).map(x => x.c)
    const time = (at: string) => new Date(at).getTime() || 0
    const anchor = before ? ranked[0] : undefined
    const earlier = anchor ? candidates.filter(c => time(c.at) < time(anchor.at)).sort((a, b) => time(b.at) - time(a.at))[0] : undefined
    const scored = earlier && anchor ? [earlier, ...ranked.filter(c => c !== earlier).slice(0, 3)] : ranked.slice(0, 4)
    // The files each one changed, so it can come back on its own without undoing later work elsewhere.
    const path = graph?.projects.find(p => p.id === thread?.project)?.path ?? graph?.projects[0]?.path
    const changedBy = async (option: typeof candidates[number]) => {
      const indexed = checkpoints.find(record => record.commit === option.entry.id)
      if (indexed) return { ...option, files: indexed.files.filter(file => !file.startsWith('.bridge/')) }
      const sha = commitOf(option.entry)
      const range = option.entry.kind === 'chapter' && option.entry.view.range ? option.entry.view.range : sha ? { from: `${sha}^`, to: sha } : undefined
      const files = path && range ? await invoke<{ status: string; path: string }[]>('project_changes', { path, from: range.from, to: range.to }).catch(() => []) : []
      return { ...option, files: [...new Set(files.map(f => f.path).filter(f => !f.startsWith('.bridge/')))] }
    }
    const withFiles: { entry: HistoryEntry; title: string; at?: string; about: string; files?: string[]; undoes?: { entry: HistoryEntry; title: string } }[] = await Promise.all(scored.map(changedBy))
    // The version before X brings back what X changed, as it was then; nothing else it touched.
    if (earlier && anchor && withFiles[0]) {
      const undone = (await changedBy(anchor)).files ?? []
      if (undone.length) withFiles[0] = { ...withFiles[0], files: undone, title: `Before “${anchor.title}”`, about: `As it was after “${withFiles[0].title}”. ${withFiles[0].about}`, undoes: { entry: anchor.entry, title: anchor.title } }
    }
    setBringBack({ query, options: withFiles, pick: 0, searching: false })
  }
  const reviewedRuns = useRef(new Set<string>())
  useEffect(() => {
    for (const [threadId, pending] of Object.entries(questionRuns)) {
      const run = agentRun(pending.workspace, threadId, pending.storageKey)
      if (!run || run.running || reviewedRuns.current.has(run.id)) continue
      reviewedRuns.current.add(run.id)
      const map = mapsRef.current[pending.workspace]
      if (map && run.succeeded && run.reply.trim()) {
        const question: OpenQuestion = { ...pending.question, status: 'answered', by: 'run',
          answer: plain(run.reply).slice(0, 360), ref: `chapter:${pending.chapter}` }
        saveMap(pending.workspace, pending.name, { ...map,
          questions: [...(map.questions ?? []).filter(item => item.id !== question.id), question] })
      }
      setQuestionRuns(current => {
        if (current[threadId]?.storageKey !== pending.storageKey) return current
        const remaining = { ...current }; delete remaining[threadId]; return remaining
      })
    }
  })
  // Work done outside Bridge (Claude Code, Codex, or by hand in the project folder): when Bridge comes back to the
  // front, it checks the folder and offers to take the work in.
  const [outside, setOutside] = useState<{ key: string; state: OutsideState }>()
  // "Not now" holds until something new changes, across restarts too.
  const [outsideLaterAll, setOutsideLaterAll] = useState<Record<string, string>>(() => read('bridge.outside-later.v1', {}))
  const [outsideBusy, setOutsideBusy] = useState(false)
  const outsideKey = graph && thread?.project ? `${graph.id}|${thread.project}` : graph?.projects[0] ? `${graph.id}|${graph.projects[0].id}` : ''
  useEffect(() => {
    if (!outsideKey) return
    const [workspaceId, project] = outsideKey.split('|')
    let live = true
    const own = new Set(['.gitignore', 'AGENTS.md', 'CLAUDE.md'])
    const check = () => void invoke<OutsideState>('outside_state', { workspace: workspaceId, project }).then(state => {
      if (!live) return
      // Bridge's own setup (secrets file line, the note for the AIs) is saved and backed up quietly; only real outside work asks.
      if (state.files.length && state.files.every(f => own.has(f)) && !state.commits && !state.turns.length) {
        void invoke('update_from_outside', { workspace: workspaceId, project, shared: null }).catch(() => undefined)
        return
      }
      setOutside({ key: outsideKey, state })
    }).catch(() => undefined)
    // The secrets file and the note for the AIs are in place before anyone works on the project outside Bridge.
    void invoke('ensure_project_conventions', { workspace: workspaceId, project }).catch(() => undefined).finally(check)
    window.addEventListener('focus', check)
    return () => { live = false; window.removeEventListener('focus', check) }
  }, [outsideKey])
  const outsideState = outside?.key === outsideKey ? outside.state : undefined
  const outsideFingerprint = outsideState ? JSON.stringify([outsideState.files, outsideState.commits, outsideState.turns.length, outsideState.turns.at(-1)?.at]) : ''
  const outsidePending = outsideState && !threadRunning && (outsideState.files.length || outsideState.commits || outsideState.turns.length) && outsideLaterAll[outsideKey] !== outsideFingerprint
    ? { state: outsideState, fingerprint: outsideFingerprint } : undefined
  async function takeInOutsideWork() {
    const g = snapshot.current
    if (!g || !outsideKey || outsideBusy) return
    const [workspaceId, project] = outsideKey.split('|')
    setOutsideBusy(true)
    try {
      const shared = thread && !thread.from ? `draft/${thread.id}` : null
      const result = await invoke<{ commit: string; pushed: boolean; merged: boolean; note: string; turns: OutsideTurn[]; draft_tip: string | null }>('update_from_outside', { workspace: workspaceId, project, shared })
      // The outside conversations join the project's one line of work: when the work was merged into the open chat,
      // they become its newest parts; otherwise a chat of their own. Either way they're sorted into components.
      if (result.turns.length) {
        const imported = makeThread(g, project, target ?? options[0])
        const joining = result.merged && thread && !thread.from ? threadsRef.current[thread.id] : undefined
        const chapters: { id: string; at: string }[] = []
        const turns = result.turns.map((t, i) => {
          const previous = result.turns[i - 1]
          const gap = previous ? new Date(t.at).getTime() - new Date(previous.at).getTime() : Infinity
          if (!previous || previous.source !== t.source || gap > 30 * 60 * 1000) chapters.push({ id: id(), at: t.at })
          return { prompt: t.prompt, reply: t.reply, speaker: t.source, at: t.at, chapter: chapters.at(-1)!.id,
            ...(i === result.turns.length - 1 ? { commit: joining && result.draft_tip ? result.draft_tip : result.commit } : {}) }
        })
        storeThreads(joining
          ? { ...threadsRef.current, [joining.id]: { ...joining, turns: [...joining.turns, ...turns], chapters: [...(joining.chapters ?? []), ...chapters], commit: result.draft_tip ?? joining.commit } }
          : { ...threadsRef.current, [imported.id]: { ...imported, turns, chapters, base: result.commit, created: result.turns[0].at } })
      }
      setOutside(current => current && current.key === outsideKey ? { ...current, state: { ...current.state, files: [], commits: 0, turns: [] } } : current)
      const parts = [result.turns.length ? `${result.turns.length} ${result.turns.length === 1 ? 'prompt' : 'prompts'} sorted into components` : '',
        result.pushed ? 'backed up to GitHub' : '', result.merged ? 'Bridge’s chat continues from this work' : ''].filter(Boolean)
      toast.success('Bridge is up to date with your outside work', { description: [parts.join(' · '), result.note].filter(Boolean).join(' ') })
      // The overview catches up with the new work.
      void mapProject(g.id, g.name)
    } catch (error) { toast.error(message(error)) }
    finally { setOutsideBusy(false) }
  }
  const attemptedRefresh = useRef(new Map<string, string>())
  const refreshKey = JSON.stringify(searchItems.map(item => [item.id, item.at, item.title, item.text, item.status]))
  useEffect(() => {
    if (!graph || ready !== true || mapping || !memoryLoaded.current.has(graph.id) || !searchItems.length) return
    const loaded = maps[graph.id] ?? demoMap
    // A component named after the project isn't a part of it: remove it, and its records are re-filed by meaning.
    const named = loaded?.components.filter(part => sameComponent(part.name, graph.name)) ?? []
    if (loaded && named.length) {
      const ids = new Set(named.flatMap(part => part.items))
      saveMap(graph.id, graph.name, { ...loaded, components: loaded.components.filter(part => !named.includes(part)), sources: loaded.sources.filter(id => !ids.has(id)) }, searchItems)
      return
    }
    const map = loaded
    const reviewKey = (map?.questions ?? []).filter(question => question.by === 'run').map(question => question.id).join(',')
    // Rewriting the overview takes the local AI minutes, so it waits until the overview is on screen and no AI is
    // working on the project. Until then new records are filed into components by meaning, which takes a moment.
    const idle = overviewVisible && runningNodes(graph.id).size === 0
    const key = `${refreshKey}|${reviewKey}|${idle}`
    if (attemptedRefresh.current.get(graph.id) === key) return
    const newItems = unmapped(map, searchItems)
    const changedCode = newItems.some(item => item.kind === 'version')
    const fresh = newItems.length
    const lastReview = attemptedRefresh.current.get(`${graph.id}|review`) ?? reviewKey
    const rewrite = !map?.questions || (idle && (changedCode || map.staleCode || reviewKey !== lastReview || (map.filedSinceRewrite ?? 0) + fresh >= 15))
    if (!rewrite) {
      attemptedRefresh.current.set(graph.id, key)
      if (fresh > 0 && map) {
        const { id, name } = graph
        void fileNewRecords(map, searchItems).then(next => { if (next && mapsRef.current[id] === map) saveMap(id, name, changedCode ? { ...next, staleCode: true } : next, searchItems) })
      }
      return
    }
    attemptedRefresh.current.set(`${graph.id}|review`, reviewKey)
    const { id, name } = graph
    const timer = window.setTimeout(() => {
      attemptedRefresh.current.set(id, key)
      void mapProject(id, name)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [graph?.id, ready, mapping, refreshKey, maps, overviewVisible, runningNodes(graph?.id ?? '').size])
  const branchedFrom = (() => {
    const from = thread?.from && historyEntries.find(e => e.id === thread.from!.chapter)
    return from && from.kind === 'chapter' ? { label: from.view.label, open: () => goToEntry(from) } : undefined
  })()

  return <div className="app-shell">
    <ReplayDialog replay={replayPage} close={() => setReplayPage(undefined)} />
    <aside className={`sidebar${sidebar ? ' sidebar-open' : ''}`} aria-label="Projects">
      <div className="titlebar-space" data-tauri-drag-region />
      {!(graph && !browsing) && <div className="brand" data-tauri-drag-region><button type="button" className="brand-home" aria-label="Show the start screen" title="Start screen" onClick={() => setStart({})} /><div className="brand-mark"><img src={bridgeIcon} alt="" /></div><strong>Bridge</strong></div>}
      {graph && !browsing && <button type="button" className="project-switch" aria-label={`${graph.name}: switch project or manage it`} title="Switch project, or open and manage this one"
        onClick={event => { const r = event.currentTarget.getBoundingClientRect(); projectMenu(r.left, r.bottom + 6) }}>
        <span className="project-switch-text"><strong>{graph.name}</strong><small>{graph.sample ? 'Sample project' : projectPath ? projectPath.split('/').filter(Boolean).at(-1) : 'No code folder yet'}</small></span>
        <ChevronsUpDown size={14} />
      </button>}
      <div className="sidebar-content">
        {graph && !browsing ? <>
          <nav className="component-nav" aria-label="Project navigation">
            <button type="button" aria-pressed={!searching && overviewVisible} onClick={() => { setAsked(''); setOverviewVisible(true); setComponent(null); setSidebar(false) }}><BookOpen size={15} /><span>Overview</span></button>
            {components.length > 0 && <div className="component-label">Components</div>}
            {components.map(item => {
              const fresh = componentNotices(item.id).length > 0
              return <button key={item.id} type="button" className={`component-link${fresh ? ' unread' : ''}`} aria-pressed={!searching && !overviewVisible && component === item.id}
                aria-label={fresh ? `${item.name}, new reply` : undefined} title={fresh ? 'New reply' : item.summary || `Open ${item.name} chat`}
                onClick={() => openComponentChat(item.id)}>
                <i aria-hidden="true" /><span>{item.name}</span><small>{projectMap && !projectLoading ? componentItems(projectMap, item.id, searchItems).length : ''}</small></button>
            })}
            {(generalParts > 0 || (!searching && !overviewVisible && component === null) || componentNotices(null).length > 0) && <button type="button" className={`component-link general${componentNotices(null).length ? ' unread' : ''}`}
              aria-pressed={!searching && !overviewVisible && component === null} aria-label={componentNotices(null).length ? 'General, new reply' : undefined}
              title="Parts of the chat that don't belong to one component" onClick={() => openComponentChat(null)}>
              <i aria-hidden="true" /><span>General</span><small>{projectLoading || !generalParts ? '' : generalParts}</small></button>}
          </nav>
        </> : <>
          <button type="button" className="new-project" onClick={() => setStart({ step: 'new' })}><Plus size={16} /> New project</button>
          {pinnedRows.length > 0 && <><div className="nav-heading"><span><Pin size={11} /> Pinned</span></div><nav>{pinnedRows.map(sidebarRow)}</nav></>}
          <div className="nav-heading"><span>Projects</span></div>
          <nav>{recentRows.map(sidebarRow)}</nav>
        </>}
      </div>
      <div className="sidebar-foot"><LocalBusy /><UsageBars />
        {graph && !browsing && projectPath && (remote?.path !== projectPath
          ? <span className="github-badge off" title="Bridge is reading this project's folder."><Github size={14} /><span>Checking GitHub…</span></span>
          : remote.url && remote.name ? <button type="button" className="github-badge" title={`Connected to GitHub. Every finished run is backed up to ${remote.name}. Click to open it.`}
            onClick={() => void openUrl(remote.url!).catch(report)}><Github size={14} /><span>{remote.name}</span><i /></button>
          : <button type="button" className="github-badge off" title="Not backed up to GitHub yet. Click to connect it." onClick={() => setGithubSetup(true)}><Github size={14} /><span>Not on GitHub</span></button>)}
      </div>
    </aside>
    {sidebar && <button className="sidebar-shade" aria-label="Close the sidebar" onClick={() => setSidebar(false)} />}
    <main className="main">
      <header className="topbar" data-tauri-drag-region>
        <div className="breadcrumb">
          <span className="narrow-menu"><IconButton label="Toggle the sidebar" onClick={() => setSidebar(value => !value)}><Menu size={19} /></IconButton></span>
          {browsing || !graph ? <span className="crumb-current">{browsing ? 'Projects' : 'Bridge'}</span> : <>
            <button type="button" className="crumb-project" title="Project overview" onClick={() => { setAsked(''); setOverviewVisible(true); setComponent(null) }}>{graph.name}</button>
            <span className="crumb-divider" aria-hidden="true">/</span>
            <span className="crumb-current">{searching ? 'Ask' : overviewVisible ? 'Overview' : selectedPart?.name ?? 'General'}</span>
          </>}
        </div>
        <div className="top-actions" hidden={browsing}>
          {newest && focus !== newest && <button type="button" className="button subtle" onClick={() => select(newest)}>Latest chat</button>}
        </div>
      </header>
      <div className="work-area">
        {browsing ? <ProjectsHome rows={rows} pinned={pinned} newProject={() => setStart({ step: 'new' })}
          open={id => { setBrowsing(false); setStart(null); if (id !== workspace) switchWorkspace(id) }} />
        : graph ? <section className="bridge-chat" aria-label="Project chat">
          <div className="bridge-chat-body">
            <div className="chat-column">
              {outsidePending && <OutsideUpdate state={outsidePending.state} busy={outsideBusy} name={graph.name}
                update={() => void takeInOutsideWork()} later={() => setOutsideLaterAll(all => { const next = { ...all, [outsideKey]: outsidePending.fingerprint }; write('bridge.outside-later.v1', next); return next })} />}
              {searching && <div className="bridge-chat-scroll"><ProjectSearch key={graph.id} query={asked} items={answerItems} overview={projectMap?.overview ? { text: projectMap.overview, at: projectMap.at } : undefined} close={() => setAsked('')}
                open={reference => { setAsked(''); setComponent(null); setOverviewVisible(false); openProgress(reference) }}
                escalateTo={target?.label} escalate={question => { if (!target) return; setAsked(''); setOverviewVisible(false); setComponent(null); void sendToThread(question, target) }} /></div>}
              {!searching && overviewVisible && <div className="bridge-chat-scroll">
                <ProjectOverview name={graph.name} map={projectMap} items={searchItems} mapping={mapping === graph.id} error={mapError}
                  refresh={ready === true && !demo ? () => void mapProject(graph.id, graph.name) : undefined}
                  openComponent={next => { setComponent(next); setOverviewVisible(false) }}
                  open={reference => {
                    if (!reference.startsWith('checkout:') && !reference.startsWith('checkpoint:')) setOverviewVisible(false)
                    openProgress(reference)
                  }}
                  ask={question => setAsked(question)}
                  since={since?.workspace === graph.id ? since.at : undefined} />
              </div>}
              {!searching && !overviewVisible && <div className="bridge-chat-scroll" key={JSON.stringify([graph.id, thread?.id, component])}>
                <ConversationScroll followOnOpen settleOnOpen={Boolean(component)} streaming={Boolean(visiblePrompt) && threadRunning}>
                  {selectedPart && <section className="component-chat-heading">
                    <h2>{selectedPart.name}</h2>
                    {selectedPart.summary && <p className="component-summary">{selectedPart.summary}</p>}
                    {projectMap?.components.some(part => part.id === selectedPart.id) && <details><summary>Saved history · {componentItems(projectMap, selectedPart.id, searchItems).length}</summary>
                      <ComponentHistory key={component} map={projectMap} component={selectedPart.id} items={searchItems}
                        move={(item, to) => saveMap(graph.id, graph.name, { ...projectMap, moves: { ...projectMap.moves, [item]: to } })}
                        open={openProgress} />
                    </details>}
                    {!shownEntries.length && <p className="muted">Nothing asked about {selectedPart.name} yet. Ask below and it's filed here.</p>}
                  </section>}
                  {!selectedPart && !component && <section className="component-chat-heading"><h2>General</h2><p className="component-summary">Parts of the chat that don't belong to one component.</p></section>}
                  {(shownEntries.length || thread?.from) ? <>
                    <ChatHistory graph={graph} entries={shownEntries} thread={thread} focus={focus} select={entryId => select(entryId === focus ? null : entryId)}
                      projectPath={graph.projects.find(p => p.id === thread?.project)?.path ?? graph.projects[0]?.path}
                      renderReply={(t, turn) => <ChatReply workspace={graph.id} draft={t.id} text={turn.reply} streaming={turn.running} openHistory={openProgress}
                        openVisual={file => openProjectVisual(graph.id, file)}
                        saveVisual={(file, version) => saveProjectVisual(graph.id, file, turn.commit ?? t.base, turn.prompt, version)} suggestVersion={() => suggestedVersion(turn.prompt, turn.commit ?? t.base)} />}
                      revert={entry => entry.kind === 'chapter' && component && entry.view.thread.id !== thread?.id ? undefined : commitOf(entry) ? () => void revertTo(entry) : undefined}
                      tryFrom={entry => commitOf(entry) ? () => tryFrom(entry) : undefined}
                      versionPrompts={versionPrompts}
                      current={visiblePrompt ? <><RunProgress graph={graph} node={threadNode(visiblePrompt)} storageKey={threadReplyKey(visiblePrompt)} />{retentionNote(visiblePrompt)}</> : undefined}
                      branchedFrom={branchedFrom} history={historyAction} pastTurns={pastTurns}
                      bringBack={bringBack && <BringBackCard state={bringBack} choose={pick => setBringBack({ ...bringBack, pick })} cancel={() => setBringBack(null)}
                        confirm={whole => { const option = bringBack.options[bringBack.pick]; setBringBack(null); if (option) void revertTo(option.entry, whole ? undefined : option.files, option.undoes) }} />}
                      eras={!component && eras.length ? { list: eras, placement: placement.key === placementKey ? placement.map : {}, isOpen: eraIsOpen,
                        toggle: era => setEras({ [era.id]: !eraIsOpen(era) }), rules: historyDoc?.doc.current_strategy?.rules } : undefined} />
                    {!thread?.chapters.length && !thread?.from && <p className="chat-start-hint">Ask a question or describe a change below. It continues from <b>{startingPoint}</b>.</p>}
                  </> : <div className="bridge-chat-empty"><h2>What are you working on?</h2><p>Messages about the same task are grouped together with a short summary, so the history stays easy to read and easy to revert.</p></div>}
                  {graph.projects.some(project => project.id === checkpointProject && project.local_replay) && replayReply?.workspace === graph.id && replayReply.project === checkpointProject && replayReply.thread === thread?.id && <div className="bot-replay-exchange" aria-live="polite">
                    <div className="bubble you"><PromptText text={replayReply.prompt} /></div>
                    {replayReply.spec && replayReply.result
                      ? <ReplayReply spec={replayReply.spec} result={replayReply.result}
                          open={() => setReplayPage({ url: replayReply.result!.url, day: replayReply.spec!.day })}
                          save={() => recordProgress(undefined, { spec: replayReply.spec!, result: replayReply.result! })} />
                      : <div className="bubble ai">{replayReply.error}</div>}
                  </div>}
                </ConversationScroll>
              </div>}
              <div className="bridge-chat-composer">
                {thread && !searching && !overviewVisible && pendingApproval(`thread:${thread.id}`) && <ApprovalBar approval={pendingApproval(`thread:${thread.id}`)!}
                  approve={how => {
                    const waiting = pendingApproval(`thread:${thread.id}`)!
                    clearApproval(`thread:${thread.id}`)
                    if (how === 'always' || how === 'remember') allowAlways(graph.id, approvalFor(waiting, 'always').allow ?? [])
                    if (how === 'remember') { toast.success('Allowed in this project from now on'); return }
                    const runner = options.find(o => o.agent === waiting.agent && o.key === target?.key) ?? options.find(o => o.agent === waiting.agent) ?? target
                    if (runner) void sendToThread(waiting.prompt || 'Go ahead with what you were refused.', runner, [], approvalFor(waiting, how))
                  }}
                  dismiss={() => clearApproval(`thread:${thread.id}`)} />}
                <div className="working-version" hidden={searching || overviewVisible}>Working from <strong title={thread?.commit ?? thread?.base}>{thread?.commit ? `Local draft · ${thread.commit.slice(0, 8)}` : thread?.base ? `Checkpoint ${thread.base.slice(0, 8)}` : startingPoint}</strong>
                  {evidence && <button type="button" className="button subtle" onClick={() => setChatEvidence(undefined)} aria-label={`Remove attached history: ${evidence.title}`}>{evidence.title} ×</button>}
                </div>
                <Composer ref={composerInput} options={options} target={target} choose={chooseAi} hasConversation={Boolean(thread?.chapters.length)} busy={busy || threadRunning || replaying}
                  queueKey={`${workspace}:${thread?.id ?? ''}`} stop={threadRunning && thread ? () => { const run = agentRun(thread.workspace, thread.id, threadReplyKey(thread)); if (run) void invoke('agent_stop', { run: run.id }).catch(() => undefined) } : undefined}
                  ask={question => setAsked(question)} prefill={prefill}
                  findRelated={findRelated} matchComponent={matchDraftComponent} routeComponent={routeDraftComponent} openRelated={reference => { setAsked(''); setComponent(null); setOverviewVisible(false); openProgress(reference) }}
                  submit={async (idea, chosen, related, fresh) => {
                    setAsked(''); setOverviewVisible(false)
                    // "Bring back what we tried about …" restores earlier code instead of going to the AI.
                    const wanted = bringBackQuery(idea)
                    if (wanted) { await findBringBack(wanted); return true }
                    // "Yes, approved" (or similar) right after a refusal approves exactly what was refused, for this run.
                    const waiting = thread ? pendingApproval(`thread:${thread.id}`) : undefined
                    if (waiting && thread && /^\s*(?:yes|yep|ok(?:ay)?|sure|approved?|allow(?:ed)?|go ahead|do it|you have (?:my )?(?:permission|approval))\b/i.test(idea)) {
                      clearApproval(`thread:${thread.id}`)
                      return sendToThread(idea, chosen, related, approvalFor(waiting, 'once'), fresh)
                    }
                    // A new message moves on: what the last one was refused no longer applies.
                    if (waiting && thread) clearApproval(`thread:${thread.id}`)
                    return sendToThread(idea, chosen, related, undefined, fresh)
                  }} />
              </div>
            </div>
          </div>
        </section> : <div className="empty-workspace"><h1>{syncError ? 'Project unavailable' : loaded ? 'Start a project' : 'Opening Bridge…'}</h1>
          {syncError ? <p role="alert">{syncError}</p> : loaded && <button className="button primary" onClick={() => setStart({ step: 'new' })}><Plus size={16} /> New project</button>}</div>}
        {syncError && graph && <div className="sync-warning" role="alert">Showing the last valid version. {syncError}</div>}
      </div>
    </main>
    <SidePane running={threadRunning} status={visiblePrompt && graph && paneRun ? <RunProgress graph={graph} node={threadNode(visiblePrompt)} storageKey={threadReplyKey(visiblePrompt)} /> : undefined} />
    {popup && <><button className="popup-shade" aria-label="Dismiss menu" onClick={() => setPopup(null)} /><div className="popup" role="menu" style={{ left: popup.x, top: popup.y }}>
      {popup.items.map(item => <Fragment key={item.name}>{item.divider && <hr className="popup-divider" />}<button role="menuitem" className={item.danger ? 'danger-text' : ''} onClick={() => { setPopup(null); item.run() }}><span>{item.name}</span>{item.hint && <kbd>{item.hint}</kbd>}</button></Fragment>)}
    </div></>}
    {start && <StartScreen workspaces={[...[...rows].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map(r => r.row), ...workspaces.filter(w => w.id === SAMPLE_ID && w.sample && !rows.some(r => r.row.id === w.id))]} current={graph ? workspace : null}
      allProjects={() => { setStart(null); setBrowsing(true) }} activity={Object.fromEntries(rows.map(r => [r.row.id, r.at]))} initial={start.step ? { step: start.step } : undefined}
      open={workspaceId => { setStart(null); if (workspaceId !== workspace) switchWorkspace(workspaceId) }} close={() => setStart(null)}
      created={created => { void listAgents().then(setAgents).catch(() => undefined); touch(created.id); dropUnchosenSample(); setWorkspaces(current => current.some(row => row.id === created.id) ? current : [...current, { id: created.id, name: created.name, sample: false, revision: created.revision, error: null }]) }} />}
    {githubSetup && graph && (thread?.project ?? graph.projects[0]?.id) && <GitHubSetup workspace={graph.id} project={(thread?.project ?? graph.projects[0]?.id)!} close={() => setGithubSetup(false)}
      connected={name => { setGithubSetup(false); setRemoteCheck(n => n + 1); toast.success(`Connected to ${name}`, { description: 'Every change is backed up there from now on.' }) }} />}
    {form && <FormDialog key={form.title} form={form} close={() => setForm(null)} />}
    <SetupGate />
  </div>
}

/** Notices sit bottom-right, except while the side panel is open: a web page there is drawn above everything. */
function Notices() {
  const pane = usePane()
  return <Toaster theme="dark" position={pane ? 'top-center' : 'bottom-right'} />
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /><Notices /></StrictMode>)
