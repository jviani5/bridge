import { invoke } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'
import { localModelReady } from './localModel'

/**
 * What Bridge keeps: only exchanges that change the project or add knowledge it will need later.
 * Clear cases are decided by rules; the rest by the local model; and you can always keep one by hand.
 * Anything not kept stays visible for this session and is gone after the next message.
 */
const deployment = /\b(?:push|deploy|redeploy|publish|upload|restart|roll\s+out|start|stop|pause|resume)\b[^.?!\n]{0,100}\b(?:gcloud|google cloud|cloud run|scheduler|production|live bot|prod|streamer|server)\b|^\s*(?:gcloud|\/cloud)\b/i
const decision = /\b(?:let'?s (?:drop|keep|use|switch|go with|stop using|adopt)|going forward|from now on|we(?:'ll| will) (?:use|keep|drop)|decided|adopt(?:ed)?|ruled? out|record (?:this|that)|save (?:this|that))\b/i
const measured = /^\s*`?METRIC\s+[^=\n]+=[+-]?[\d.,]+(?:;|\s*$)/m

/** The rule-based answer: true or false when the case is clear, undefined when it needs judgment. */
export function clearCase(prompt: string, reply: string, commit?: string): boolean | undefined {
  if (deployment.test(prompt)) return false
  if (commit || measured.test(reply) || decision.test(prompt)) return true
  if (/!\[[^\]]*\]\([^)]+\.(?:png|jpe?g|svg|webp|gif)\)/i.test(reply)) return true
  return undefined
}

/** The older keyword rule, used when the local model isn't running. */
export function keepProjectTurn(prompt: string, reply: string, commit?: string) {
  const clear = clearCase(prompt, reply, commit)
  if (clear !== undefined) return clear
  const researchRequest = /\b(?:backtest|replay|compare|measure|validate|benchmark|investigate|test)\b/i.test(prompt)
  const reportedFinding = /\b(?:found|showed|measured|passed|failed|ruled out|outperformed|underperformed|supported|inconclusive)\b/i.test(reply)
  return researchRequest && reportedFinding
}

const storage = 'bridge.kept-by-hand.v1'
const byHand = new Set<string>((() => { try { return JSON.parse(localStorage.getItem(storage) ?? '[]') as string[] } catch { return [] } })())
const decided = new Map<string, boolean>()
const asking = new Set<string>()
let version = 0
const listeners = new Set<() => void>()
const changed = () => { version++; listeners.forEach(listener => listener()) }
/** Re-renders when a decision arrives. */
export const useRetention = () => useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => version)

/** Keeps a finished exchange by hand, even if the rules or the local model would drop it. */
export function keepByHand(runId: string) {
  byHand.add(runId)
  try { localStorage.setItem(storage, JSON.stringify([...byHand].slice(-500))) } catch { /* optional */ }
  changed()
}

/** Whether a finished run belongs in the project: true, false, or undefined while the local model decides. */
export function shouldKeep(runId: string, prompt: string, reply: string, commit?: string): boolean | undefined {
  if (byHand.has(runId)) return true
  const clear = clearCase(prompt, reply, commit)
  if (clear !== undefined) return clear
  if (decided.has(runId)) return decided.get(runId)
  if (localModelReady() !== true) return keepProjectTurn(prompt, reply, commit)
  if (!asking.has(runId)) {
    asking.add(runId)
    void invoke<boolean>('local_affects_project', { prompt, reply, changedCode: Boolean(commit) })
      .catch(() => keepProjectTurn(prompt, reply, commit))
      .then(keep => { decided.set(runId, keep); asking.delete(runId); changed() })
  }
  return undefined
}
