import { invoke } from '@tauri-apps/api/core'
import dagre from '@dagrejs/dagre'

export const kinds = ['project', 'version', 'research', 'decision', 'note', 'entity'] as const
export type Kind = typeof kinds[number]
export interface Attachment { id: string; name: string }
export interface Metric { name: string; value: number; unit?: string; better?: '' | 'higher' | 'lower' }
export interface KnowledgeNode {
  id: string
  kind: Kind
  title: string
  summary: string
  body: string
  markdown: string
  x: number
  y: number
  refs: string[]
  attachments: Attachment[]
  created: string
  updated: string
  history: { at: string; reason: string }[]
  git: string
  emphasis?: "" | "highlighted" | "dimmed"
  dim_reason?: string
  sticky_note?: string
  metrics?: Metric[]
}
export interface Relationship { id: string; source: string; target: string; label: string; bend?: { x: number; y: number } }
export interface Project { id: string; name: string; path: string; repository: string; index_files?: boolean; share_chat_context?: boolean; local_replay?: boolean }
export type Layout = 'hierarchical' | 'network' | 'timeline'
export interface Graph {
  id: string
  name: string
  version: number
  revision: string
  sample: boolean
  layout: Layout
  nodes: KnowledgeNode[]
  edges: Relationship[]
  projects: Project[]
}
export interface Workspace { id: string; name: string; sample: boolean; revision: string; error: string | null }

export const api = {
  list: () => invoke<Workspace[]>('list'),
  load: (workspace: string) => invoke<Graph>('load', { workspace }),
  save: (graph: Graph, reason: string) => invoke<Graph>('save', { graph, reason }),
  create: (name: string) => invoke<Graph>('create', { name }),
  archive: (graph: Graph) => invoke<void>('archive', { workspace: graph.id, revision: graph.revision }),
  attach: async (workspace: string, file: File) => {
    if (file.size > 25 * 1024 * 1024) throw new Error('Attachments may be at most 25 MB.')
    return invoke<Attachment>('attach', { workspace, name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) })
  },
  asset: (workspace: string, asset: string) => invoke<ArrayBuffer>('asset', { workspace, asset }),
  folderExists: (path: string) => invoke<boolean>('folder_exists', { path }),
  revealWorkspace: (workspace: string) => invoke<void>('reveal_workspace', { workspace }),
  revealProject: (workspace: string) => invoke<void>('reveal_project', { workspace }),
  cliPath: () => invoke<string | null>('cli_path'),
  dataPath: () => invoke<string>('data_path'),
}
export async function storeAttachments(workspace: string, files: File[]): Promise<Attachment[]> {
  const attachments: Attachment[] = []
  for (const file of files) {
    const stored = await api.attach(workspace, file)
    attachments.push(stored)
  }
  return attachments
}

export function mergeAttachments(existing: Attachment[], added: Attachment[]): Attachment[] {
  const merged = new Map(existing.map(file => [JSON.stringify([file.id, file.name]), file]))
  for (const file of added) merged.set(JSON.stringify([file.id, file.name]), file)
  return [...merged.values()]
}

export const id = () => crypto.randomUUID()
export const label = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1)
export const nodeWidth = 213
export const nodeHeight = 104
export const makeNode = (kind: Kind, title: string, summary: string, x: number, y: number): KnowledgeNode =>
  ({ id: id(), kind, title, summary, x, y, body: '', markdown: '', refs: [], attachments: [], created: '', updated: '', history: [], git: '' })

export type CardSize = (node: KnowledgeNode) => { width: number; height: number }
const defaultSize: CardSize = () => ({ width: nodeWidth, height: nodeHeight })

/** Pairs of cards whose boxes overlap, for example after cards grew to show a thumbnail. */
export function overlaps(graph: Graph, size: CardSize = defaultSize) {
  return graph.nodes.some((a, i) => graph.nodes.slice(i + 1).some(b => {
    const [sa, sb] = [size(a), size(b)]
    return a.x < b.x + sb.width && b.x < a.x + sa.width && a.y < b.y + sb.height && b.y < a.y + sa.height
  }))
}

export function arrange(graph: Graph, layout: Layout, size: CardSize = defaultSize): Graph {
  if (layout === 'network') {
    const ranked = [...graph.nodes].sort((a, b) => degree(graph, b.id) - degree(graph, a.id))
    const radius = Math.max(245, ranked.length * 45, ...ranked.map(n => size(n).height * ranked.length / 4))
    const positions = new Map(ranked.map((node, index) => {
      const angle = (index - 1) * 2 * Math.PI / Math.max(1, ranked.length - 1) - Math.PI / 2
      return [node.id, index === 0 ? { x: 0, y: 0 } : { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }]
    }))
    return { ...graph, layout, nodes: graph.nodes.map(node => ({ ...node, ...positions.get(node.id) })) }
  }
  const engine = new dagre.graphlib.Graph({ multigraph: true }).setGraph({ rankdir: 'LR', nodesep: 55, ranksep: 105, marginx: 20, marginy: 20 })
  engine.setDefaultEdgeLabel(() => ({}))
  // Dagre writes positions onto the label object, so each node needs its own copy.
  graph.nodes.forEach(node => engine.setNode(node.id, { ...size(node) }))
  graph.edges.forEach(edge => engine.setEdge(edge.source, edge.target, { minlen: 1, weight: edge.label === 'evolves into' ? 5 : 1 }, edge.id))
  dagre.layout(engine)
  return { ...graph, layout, nodes: graph.nodes.map(node => {
    const point = engine.node(node.id)
    const { width, height } = size(node)
    return { ...node, x: point.x - width / 2, y: point.y - height / 2 }
  }) }
}
function degree(graph: Graph, node: string) {
  return graph.edges.filter(edge => edge.source === node || edge.target === node).length
}

export function visibleNodes(graph: Graph, collapsed: ReadonlySet<string>): Set<string> {
  const hidden = new Set<string>()
  const queue = [...collapsed]
  const visited = new Set(queue)
  while (queue.length) {
    const source = queue.shift()!
    for (const edge of graph.edges) {
      if (edge.source !== source || visited.has(edge.target)) continue
      visited.add(edge.target)
      hidden.add(edge.target)
      queue.push(edge.target)
    }
  }
  // A shared descendant stays visible when another visible parent still leads to it.
  let expanded = true
  while (expanded) {
    expanded = false
    for (const edge of graph.edges) {
      if (!hidden.has(edge.source) && !collapsed.has(edge.source) && hidden.delete(edge.target)) expanded = true
    }
  }
  return new Set(graph.nodes.filter(node => !hidden.has(node.id)).map(node => node.id))
}
