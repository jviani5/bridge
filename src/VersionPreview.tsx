import { invoke } from '@tauri-apps/api/core'
import { nodeHeight, nodeWidth, type Graph, type KnowledgeNode, type Metric } from './model'

/** What one of an experiment's recorded runs printed when it was built. */
export interface RunOutput { name: string; command: string; output: string | null; metrics: Metric[] }
/** How an experiment runs: its settings, its commands and their saved output, and how long a run may take. */
export interface RunRecord { setup: [string, string][]; runs: RunOutput[]; limit: number }
/** An experiment's exact code, served read-only: its run record and the charts it saved. */
export interface VersionInfo { url: string; site: boolean; readme: string | null; files: string[]; run?: RunRecord | null; charts?: string[] }

const infos = new Map<string, Promise<VersionInfo>>()
/** Opens an experiment's commit read-only, cached per Git reference. */
export function versionInfo(graph: Graph, node: KnowledgeNode): Promise<VersionInfo> {
  if (!(node.git.trim() && graph.projects.length)) return Promise.reject(new Error('This experiment has no code version yet.'))
  const key = `${graph.id}/${node.id}/${node.git}`
  if (!infos.has(key)) {
    infos.set(key, invoke<VersionInfo>('version_preview', { workspace: graph.id, node: node.id }).catch(error => {
      infos.delete(key)
      throw error
    }))
  }
  return infos.get(key)!
}

/** Card sizes for layout: experiments with numbers are a little taller. */
export const cardSize = (_graph: Graph) => (node: KnowledgeNode) =>
  ({ width: nodeWidth, height: node.kind === 'version' && node.metrics?.length ? nodeHeight + 30 : nodeHeight })
