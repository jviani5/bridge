import { useSyncExternalStore } from 'react'

/**
 * What Bridge keeps: every exchange, except deployment chatter, which you can still keep by hand.
 */
const deployment = /\b(?:push|deploy|redeploy|publish|upload|restart|roll\s+out|start|stop|pause|resume)\b[^.?!\n]{0,100}\b(?:gcloud|google cloud|cloud run|scheduler|production|live bot|prod|streamer|server)\b|^\s*(?:gcloud|\/cloud)\b/i
const storage = 'bridge.kept-by-hand.v1'
const byHand = new Set<string>((() => { try { return JSON.parse(localStorage.getItem(storage) ?? '[]') as string[] } catch { return [] } })())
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

/**
 * Whether a finished run belongs in the project. Every reply is kept, so nothing said in a chat is lost;
 * the one exception is deployment chatter (pushing to the cloud, restarting servers), unless kept by hand.
 */
export function shouldKeep(runId: string, prompt: string, _reply: string, _commit?: string): boolean | undefined {
  if (byHand.has(runId)) return true
  return !deployment.test(prompt)
}
