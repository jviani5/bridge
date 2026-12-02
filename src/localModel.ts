import { invoke } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'

/**
 * Labels and similarity for prompts from a small model on this Mac (Ollama: qwen3:4b and nomic-embed-text).
 * Everything here is optional: until a label arrives, or when Ollama isn't running, callers use their own fallback.
 */
// v2: labels now ignore run-and-report instructions, so v1 labels are left behind.
const LABELS = 'bridge.prompt-labels.v2'
const SUMMARIES = 'bridge.chapter-summaries.v1'
// v2: names made of numbers are no longer kept.
const NAMES = 'bridge.version-names.v3'
const MAX_SAVED = 2000
/** Prompts at least this similar are treated as the same task. Tuned on a handful of prompts; adjust with real stacks. */
export const SAME_TASK = 0.8

let ready: boolean | null = null
const labels: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem(LABELS) ?? '{}') } catch { return {} } })()
const summaries: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem(SUMMARIES) ?? '{}') } catch { return {} } })()
const summaryQueue: { key: string; text: string }[] = []
const names: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem(NAMES) ?? '{}') } catch { return {} } })()
const nameQueue: { key: string; project: string; title: string; about: string }[] = []
const vectors = new Map<string, number[]>()
/**
 * Vectors are kept in Bridge's cache folder (cache.rs), one file per embedding model, so a launch reuses every vector
 * made before instead of asking the model again. They're stored as base64 float32, about 4 KB each.
 */
const vectorFile = () => `vectors-${(chosenModels().embed || 'nomic-embed-text').replace(/[^a-z0-9.-]/gi, '-')}`
const encode = (v: number[]) => { const bytes = new Uint8Array(new Float32Array(v).buffer); let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s) }
const decode = (text: string) => { const s = atob(text); const bytes = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i); return [...new Float32Array(bytes.buffer)] }
let vectorsReady: Promise<void> = Promise.resolve()
function loadVectors() {
  vectorsReady = invoke<string | null>('cache_read', { name: vectorFile() }).then(text => {
    if (!text) return
    const saved = JSON.parse(text) as Record<string, string>
    for (const [key, value] of Object.entries(saved)) if (!vectors.has(key)) vectors.set(key, decode(value))
    for (const key of [...embedQueue.keys()]) if (vectors.has(key)) embedQueue.delete(key)
    changed()
  }).catch(() => undefined)
}
let saveTimer: number | undefined
function saveVectorsSoon() {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    const entries = [...vectors].slice(-20000).map(([key, v]) => [key, encode(v)])
    void invoke('cache_write', { name: vectorFile(), content: JSON.stringify(Object.fromEntries(entries)) }).catch(() => undefined)
  }, 2000)
}
const failed = new Set<string>()
const labelQueue: { key: string; prompt: string }[] = []
const embedQueue = new Map<string, string>()
let labeling = false, embedding = false, embedTimer: number | undefined
let version = 0
const listeners = new Set<() => void>()
function changed() { version++; listeners.forEach(listener => listener()) }

/** Re-renders the caller when new labels or vectors arrive. */
export function useLocalModel() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => version)
}

/** A short stable key for a prompt's text. */
function keyOf(prompt: string) {
  const text = prompt.replace(/\s+/g, ' ').trim()
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** Checks for Ollama once and loads both models, so labels come quickly afterwards. */
/** The models Bridge uses, chosen on the start screen; empty means the default (qwen3:4b, nomic-embed-text). */
export type LocalModels = { chat: string; embed: string }
const MODELS = 'bridge.local-models.v1'
export function chosenModels(): LocalModels {
  try { return { chat: '', embed: '', ...JSON.parse(localStorage.getItem(MODELS) ?? '{}') } } catch { return { chat: '', embed: '' } }
}
/** Switches models and checks again; labels and summaries already made are kept. */
export async function chooseModels(models: LocalModels) {
  const embedChanged = models.embed !== chosenModels().embed
  try { localStorage.setItem(MODELS, JSON.stringify(models)) } catch { /* optional */ }
  // Vectors from another embedding model don't compare with the new one's.
  if (embedChanged) { vectors.clear(); loadVectors() }
  await invoke('local_set_models', models)
  restartLocalModel()
}
/** Checks the local AI again, for example after Ollama was started or a model downloaded. */
export function restartLocalModel() {
  ready = null
  failed.clear()
  changed()
  startLocalModel()
}

let vectorsLoading = false
export function startLocalModel() {
  if (!vectorsLoading) { vectorsLoading = true; loadVectors() }
  if (ready !== null) return
  // Ollama installed but not running (after a restart, say): start it, so memory answers don't quietly fall back.
  const check = () => invoke<boolean>('local_model_ready').catch(() => false)
  void invoke('local_set_models', chosenModels()).catch(() => undefined)
    .then(check).then(async ok => ok || (await invoke<boolean>('local_start').catch(() => false) && await check())).then(ok => {
    ready = Boolean(ok)
    if (ok) { void drainLabels(); scheduleEmbed() } else { labelQueue.length = 0; summaryQueue.length = 0; nameQueue.length = 0; embedQueue.clear() }
    changed()
  })
}

/** The local model's label for a prompt, or undefined while it's on its way or unavailable. */
export function aiLabel(prompt: string): string | undefined {
  const key = keyOf(prompt)
  if (labels[key]) return labels[key]
  if (ready !== false && !failed.has(`l:${key}`) && !labelQueue.some(item => item.key === key)) {
    labelQueue.push({ key, prompt })
    if (ready) void drainLabels()
  }
  return undefined
}

/** A name for a version that says what it does, from what the version is; undefined while it's on its way or unavailable. */
export function aiVersionName(project: string, title: string, about: string): string | undefined {
  const key = keyOf(`${project}\n${title}\n${about}`)
  if (names[key]) return names[key]
  if (ready !== false && about.trim() && !failed.has(`n:${key}`) && !nameQueue.some(item => item.key === key)) {
    nameQueue.push({ key, project, title, about })
    if (ready) void drainLabels()
  }
  return undefined
}

/** Whether the local model answered at start-up: null while checking. */
export function localModelReady() { return ready }

/** The local model's one-sentence summary of a chapter's text, or undefined while it's on its way or unavailable. */
export function aiSummary(text: string): string | undefined {
  const key = keyOf(text)
  if (summaries[key]) return summaries[key]
  if (ready !== false && !failed.has(`s:${key}`) && !summaryQueue.some(item => item.key === key)) {
    summaryQueue.push({ key, text })
    if (ready) void drainLabels()
  }
  return undefined
}

/** Vectors for these texts right now, for filing a new prompt into a chapter; null without the local model. */
/** Resolves to the fallback if the work takes longer than ms; the work still finishes (and caches) in the background. */
export function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise(resolve => {
    const timer = window.setTimeout(() => { timedOut = true; changed(); resolve(fallback) }, ms)
    work.then(value => { window.clearTimeout(timer); resolve(value) }, () => { window.clearTimeout(timer); resolve(fallback) })
  })
}
/** Set when a quick step gave up waiting, so screens can say the local AI was busy. */
let timedOut = false
export function localWasBusy() { return timedOut }

/**
 * Long local-AI jobs (overview, open questions) running now, with when they started. While one runs, Ollama makes
 * quick requests wait, so the sidebar shows it and quick steps don't wait on it.
 */
const jobs = new Map<number, { label: string; started: number }>()
let jobId = 0
let lastUnstick = 0
/** Tracks a long local AI job for the sidebar. A job with several steps gets `step` to say which one it's on. */
export function localJob<T>(label: string, work: Promise<T> | ((step: (label: string) => void) => Promise<T>)): Promise<T> {
  const id = ++jobId
  jobs.set(id, { label, started: Date.now() })
  changed()
  const step = (next: string) => { const job = jobs.get(id); if (job && job.label !== next) { job.label = next; changed() } }
  const running = typeof work === 'function' ? work(step) : work
  return running.finally(() => { jobs.delete(id); if (!jobs.size) timedOut = false; changed() })
}
export const localJobs = () => [...jobs.values()]

/**
 * Vectors for these texts, or null when the local model can't give them within ms (default 5 s). Sending a prompt,
 * searching and "asked before" use this, so they never stall behind a long job; they fall back to keywords instead.
 */
export async function embedNow(texts: string[], ms = 5000): Promise<number[][] | null> {
  if (!ready || !texts.length) return null
  await vectorsReady
  const missing = texts.filter(text => !vectors.has(keyOf(text)))
  if (missing.length) {
    const fetched = invoke<number[][]>('local_embed', { texts: missing }).then(result => {
      missing.forEach((text, i) => { if (result[i]) vectors.set(keyOf(text), result[i]) })
      saveVectorsSoon()
      return true
    }).catch(() => false)
    if (!(await within(fetched, ms, false))) {
      // No long job of ours is running, yet a quick request is stuck: Ollama is wedged. Unloading the writing model
      // clears it; at most once a minute.
      if (!jobs.size && Date.now() - lastUnstick > 60000) { lastUnstick = Date.now(); void invoke('local_unstick').catch(() => undefined) }
      return null
    }
  }
  const all = texts.map(text => vectors.get(keyOf(text)))
  return all.every(Boolean) ? all as number[][] : null
}

/** The prompt's similarity vector, or undefined while it's on its way or unavailable. */
export function vectorOf(prompt: string): number[] | undefined {
  const key = keyOf(prompt)
  const known = vectors.get(key)
  if (known) return known
  if (ready !== false && !failed.has(`e:${key}`) && !embedQueue.has(key)) {
    embedQueue.set(key, prompt)
    if (ready) scheduleEmbed()
  }
  return undefined
}

export function similarity(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

async function drainLabels() {
  if (labeling) return
  labeling = true
  try {
    // One request at a time, labels first: they're short and show on every card. Each takes about a second.
    while (labelQueue.length || nameQueue.length || summaryQueue.length) {
      const label = labelQueue.shift()
      const named = label ? undefined : nameQueue.shift()
      const item = label ?? named ?? summaryQueue.shift()!
      const [store, saveTo, command, arg, mark] = label
        ? [labels, LABELS, 'local_label', { prompt: label.prompt }, 'l'] as const
        : named ? [names, NAMES, 'local_version_name', { project: named.project, title: named.title, about: named.about }, 'n'] as const
        : [summaries, SUMMARIES, 'local_summary', { text: (item as { text: string }).text }, 's'] as const
      try {
        store[item.key] = await invoke<string>(command, arg)
        const keys = Object.keys(store)
        if (keys.length > MAX_SAVED) for (const key of keys.slice(0, keys.length - MAX_SAVED)) delete store[key]
        try { localStorage.setItem(saveTo, JSON.stringify(store)) } catch { /* optional */ }
        changed()
      } catch { failed.add(`${mark}:${item.key}`) }
    }
  } finally { labeling = false }
}

function scheduleEmbed() {
  // Prompts rendered together are compared together, so wait a moment and send them as one batch.
  window.clearTimeout(embedTimer)
  embedTimer = window.setTimeout(() => void drainEmbeds(), 60)
}

async function drainEmbeds() {
  if (embedding || !embedQueue.size) return
  embedding = true
  await vectorsReady
  for (const key of [...embedQueue.keys()]) if (vectors.has(key)) embedQueue.delete(key)
  if (!embedQueue.size) { embedding = false; changed(); return }
  const batch = [...embedQueue].slice(0, 64)
  try {
    const result = await invoke<number[][]>('local_embed', { texts: batch.map(([, prompt]) => prompt) })
    batch.forEach(([key], i) => { if (result[i]) vectors.set(key, result[i]); else failed.add(`e:${key}`) })
    saveVectorsSoon()
    changed()
  } catch { batch.forEach(([key]) => failed.add(`e:${key}`)) } finally {
    batch.forEach(([key]) => embedQueue.delete(key))
    embedding = false
    if (embedQueue.size) scheduleEmbed()
  }
}
