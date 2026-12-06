import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { ArrowLeft, Check, ExternalLink, FileText, Globe, Image as ImageIcon, Maximize2, Minimize2, RotateCw, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent, type ReactNode } from 'react'

/** Something that can open in the panel on the right: a web page, an image or chart, a page preview, or a file. */
export type PaneItem =
  | { kind: 'web'; url: string; title?: string; opened?: number }
  | { kind: 'image'; src: string; title: string; /** Reads the image again, for after the AI redraws it. */ reload?: () => Promise<string>; source?: Source }
  | { kind: 'html'; url: string; title: string; /** Where the page came from, so it can be read again after the AI changes it. */ reload?: () => Promise<string>; source?: Source }
  | { kind: 'file'; workspace: string; draft: string; path: string; line?: number; end?: number; opened?: number }
  | { kind: 'text'; title: string; text: string }

/** The chat file a page or chart was read from, so the panel can notice when it changes. */
export type Source = { workspace: string; draft: string; path: string }

/** The drag type for anything in Bridge that can be dropped on the panel. */
export const paneDragType = 'application/x-bridge-pane'

let current: PaneItem | null = null
let version = 0
const listeners = new Set<() => void>()
const changed = () => { version++; listeners.forEach(listener => listener()) }
/** Each open counts, so clicking a link again goes back to it after you've clicked around inside the page. */
let opens = 0
export function openInPane(item: PaneItem) { current = item.kind === 'web' || item.kind === 'file' ? { ...item, opened: ++opens } : item; changed() }
export function closePane() { current = null; full = false; changed() }
/** Full screen: the panel covers everything but the sidebar and the message box. */
let full = localStorage.getItem('bridge.pane-full') === '1'
export function setPaneFull(on: boolean) { full = on; localStorage.setItem('bridge.pane-full', on ? '1' : '0'); changed() }
/** Shows the open item again as it is now: after a run, the page or file the AI just changed. */
let refreshes = 0
export async function refreshPane() {
  const item = current
  if (!item) return
  if (item.kind === 'web') { await invoke('pane_web_reload').catch(() => undefined); watchWeb(); return }
  if (item.kind === 'html' && item.reload) {
    const url = await item.reload().catch(() => undefined)
    if (url && current === item) { current = { ...item, url }; changed() }
    return
  }
  if (item.kind === 'image' && item.reload) {
    const src = await item.reload().catch(() => undefined)
    if (src && current === item) { current = { ...item, src }; changed() }
    return
  }
  refreshes++; changed()
}

/**
 * While a chat's page, chart or file is open, the panel checks every few seconds whether it changed, whatever
 * changed it (the AI, work from outside, an edit of your own), and shows the new version in place. Checking the
 * file itself, rather than waiting for a run to end, also catches a change made in another chat or window.
 */
function sourceOf(item: PaneItem | null): Source | undefined {
  if (!item) return undefined
  if (item.kind === 'file') return { workspace: item.workspace, draft: item.draft, path: item.path }
  if (item.kind === 'html' || item.kind === 'image') return item.source
  return undefined
}
let lastStamp = ''
let stampFor: PaneItem | null = null
window.setInterval(() => {
  if (document.hidden) return
  const item = current
  const source = sourceOf(item)
  if (!item || !source) { stampFor = null; return }
  void invoke<string>('draft_stamp', source).then(stamp => {
    // The item may have been replaced by its own reload (same source): keep comparing against the same file.
    const same = stampFor === item || (stampFor && JSON.stringify(sourceOf(stampFor)) === JSON.stringify(source))
    if (current !== item) return
    if (!same) { stampFor = item; lastStamp = stamp; return }
    stampFor = item
    if (stamp !== lastStamp) { lastStamp = stamp; void refreshPane() }
  }).catch(() => undefined)
}, 2500)

/**
 * A web page can change after the run that changed it: a deploy finishes minutes later, a dev server rebuilds.
 * For a while after each change, the panel asks the page's server for its version every 20 seconds and reloads
 * when it's new (at most a few times, in case the page changes on every visit).
 */
let watching = 0
function watchWeb() {
  const watch = ++watching
  const item = current
  let last = ''
  let reloads = 0
  const until = Date.now() + 15 * 60_000
  const check = async () => {
    if (watch !== watching || current !== item || Date.now() > until || reloads >= 3) return
    const now = await invoke<string>('pane_web_fingerprint').catch(() => '')
    if (watch !== watching || current !== item) return
    if (now && last && now !== last) { reloads++; await invoke('pane_web_reload').catch(() => undefined) }
    if (now) last = now
    window.setTimeout(() => void check(), 20_000)
  }
  window.setTimeout(() => void check(), 3_000)
}
export function usePane() {
  useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => version)
  return current
}

/**
 * A page Bridge shows. It runs sandboxed, where the browser's own storage is blocked, so Bridge gives it a stand-in
 * that sends each change here; Bridge keeps it with the project (page_state.rs), so typed-in edits last.
 */
export function PageFrame({ url, title, className = 'pane-frame' }: { url: string; title: string; className?: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { bridgePageState?: unknown; token?: unknown } | null
      if (!data || event.source !== frame.current?.contentWindow || typeof data.token !== 'string' || !data.bridgePageState || typeof data.bridgePageState !== 'object') return
      void invoke('save_page_state', { token: data.token, state: data.bridgePageState }).catch(() => undefined)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  return <iframe ref={frame} className={className} src={url} sandbox="allow-scripts" title={title} />
}

/** Props for an element that opens in the panel: click opens it, dragging it onto the right edge does too. */
export function paneHandlers(item: PaneItem) {
  return {
    draggable: true,
    onDragStart: (event: ReactDragEvent) => {
      event.dataTransfer.setData(paneDragType, JSON.stringify(item))
      if (item.kind === 'web') { event.dataTransfer.setData('text/uri-list', item.url); event.dataTransfer.setData('text/plain', item.url) }
      event.dataTransfer.effectAllowed = 'copyLink'
    },
    onClick: (event: { preventDefault: () => void; metaKey?: boolean }) => {
      event.preventDefault()
      // ⌘-click sends a web page to your browser instead.
      if (item.kind === 'web' && event.metaKey) { void openUrl(item.url).catch(() => undefined); return }
      openInPane(item)
    },
  }
}

const titleOf = (item: PaneItem) => item.kind === 'web' ? (item.title || item.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))
  : item.kind === 'file' ? `${item.path}${item.line ? `:${item.line}${item.end && item.end > item.line ? `–${item.end}` : ''}` : ''}` : item.title
const iconOf = (item: PaneItem) => item.kind === 'web' ? <Globe size={13} /> : item.kind === 'image' ? <ImageIcon size={13} /> : <FileText size={13} />

/** What a drag carries, when it's something the panel can show. */
async function droppedItem(data: DataTransfer): Promise<PaneItem | null> {
  const own = data.getData(paneDragType)
  if (own) { try { return JSON.parse(own) as PaneItem } catch { return null } }
  const file = data.files[0]
  if (file) {
    if (file.type.startsWith('image/')) return { kind: 'image', src: URL.createObjectURL(file), title: file.name }
    if (file.size <= 2_000_000) {
      const text = await file.text()
      if (!text.includes('\u0000')) return { kind: 'text', title: file.name, text }
    }
    return null
  }
  const link = (data.getData('text/uri-list') || data.getData('text/plain')).split('\n').map(l => l.trim()).find(l => /^https?:\/\//i.test(l))
  return link ? { kind: 'web', url: link } : null
}
const canDrop = (data: DataTransfer | null) => Boolean(data && [...data.types].some(t => t === paneDragType || t === 'Files' || t === 'text/uri-list'))

/** The panel, and the strip on the right edge that takes drops while something is dragged. */
export function SidePane({ status, running }: {
  /** The chat's run progress, shown in the panel while it covers the chat. */
  status?: ReactNode
  /** Whether the chat's AI is working: when it stops, the panel shows the new version of what's open. */
  running?: boolean
} = {}) {
  const item = usePane()
  const wasRunning = useRef(running)
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (wasRunning.current && !running) {
      wasRunning.current = running
      void refreshPane()
      setDone(true)
      const timer = window.setTimeout(() => setDone(false), 5000)
      return () => window.clearTimeout(timer)
    }
    wasRunning.current = running
  }, [running])
  // Full screen covers the chat area: from the sidebar's edge to the right, down to just above the message box.
  const [bounds, setBounds] = useState<{ left: number; bottom: number; bar?: { left: number; width: number } }>()
  useLayoutEffect(() => {
    document.body.classList.toggle('pane-full', Boolean(item && full))
    if (!item || !full) { setBounds(undefined); return }
    const measure = () => {
      const sidebar = document.querySelector('.sidebar')?.getBoundingClientRect()
      // The message box and what sits above it (an approval, "Tried before", a queued message) stay uncovered.
      const tops = [...document.querySelectorAll('.bridge-chat-composer, .bridge-chat-composer > *, .bridge-chat-composer .composer > *')]
        .map(el => el.getBoundingClientRect()).filter(box => box.height > 0).map(box => box.top)
      // The run's progress lines up with the prompt bar, right above it.
      const bar = document.querySelector('.bridge-chat-composer .composer')?.getBoundingClientRect()
      setBounds({ left: sidebar ? sidebar.right : 0, bottom: tops.length ? Math.max(0, window.innerHeight - Math.min(...tops) + 8) : 0,
        bar: bar && bar.width ? { left: bar.left, width: bar.width } : undefined })
    }
    measure()
    const observer = new ResizeObserver(measure)
    document.querySelectorAll('.sidebar, .bridge-chat-composer').forEach(el => observer.observe(el))
    window.addEventListener('resize', measure)
    const timer = window.setInterval(measure, 1000)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); window.clearInterval(timer) }
  }, [item, full])
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [width, setWidth] = useState(() => Number(localStorage.getItem('bridge.pane-width')) || 520)
  // While something is dragged, the message box stays above the drop strip: an image dropped on it attaches to the message.
  useEffect(() => { document.body.classList.toggle('pane-dragging', dragging) }, [dragging])
  useEffect(() => {
    let depth = 0
    const enter = (event: DragEvent) => { if (!canDrop(event.dataTransfer)) return; depth++; setDragging(true) }
    const leave = (event: DragEvent) => { if (!canDrop(event.dataTransfer)) return; depth = Math.max(0, depth - 1); if (!depth) setDragging(false) }
    const end = () => { depth = 0; setDragging(false) }
    window.addEventListener('dragenter', enter); window.addEventListener('dragleave', leave)
    window.addEventListener('dragend', end); window.addEventListener('drop', end)
    return () => { window.removeEventListener('dragenter', enter); window.removeEventListener('dragleave', leave); window.removeEventListener('dragend', end); window.removeEventListener('drop', end) }
  }, [])
  // Esc closes the panel when nothing else is using it.
  useEffect(() => {
    if (!item) return
    // Only when nothing above it (a dialog, menu or the start screen) takes the Esc first.
    // From a text box only when it's empty and didn't use the Esc itself (the message box uses it to stop the AI).
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector(covering)) return
      const target = event.target as HTMLElement | null
      if (target?.closest('[role="dialog"]')) return
      const field = target?.closest<HTMLInputElement | HTMLTextAreaElement>('textarea, input')
      if (field && field.value.trim()) return
      // Full screen steps back to the side first.
      if (full) setPaneFull(false); else closePane()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [item])
  useEffect(() => { if (item?.kind !== 'web') void invoke('pane_web_close').catch(() => undefined) }, [item])
  // Where the page is now (it may have moved on from the link that opened it).
  const [live, setLive] = useState('')
  useEffect(() => {
    setLive('')
    if (item?.kind !== 'web') return
    const off = listen<string>('pane-web-url', event => { if (/^https?:/.test(event.payload)) setLive(event.payload) })
    return () => { void off.then(stop => stop()) }
  }, [item])
  const shown = item?.kind === 'web' && live && live !== item.url ? { ...item, url: live, title: undefined } : item

  const drop = async (event: ReactDragEvent) => {
    event.preventDefault(); event.stopPropagation(); setDragging(false)
    const next = await droppedItem(event.dataTransfer)
    if (next) openInPane(next)
  }
  const resize = (event: React.PointerEvent) => {
    event.preventDefault()
    const start = event.clientX, from = width
    document.body.classList.add('pane-resizing'); setResizing(true)
    // The chat keeps at least 500 points beside the sidebar, the same limit the stylesheet sets.
    const move = (e: PointerEvent) => setWidth(Math.min(Math.max(320, from + start - e.clientX), Math.max(320, window.innerWidth - 236 - 500)))
    const up = () => {
      document.body.classList.remove('pane-resizing'); setResizing(false)
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up)
      setWidth(w => { localStorage.setItem('bridge.pane-width', String(w)); return w })
    }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  return <>
    {dragging && <div className="pane-drop" onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }} onDrop={event => void drop(event)}>
      <span>Drop to open here</span>
    </div>}
    {item && full && <div className="pane-full-backdrop" style={{ left: bounds?.left ?? 236 }} aria-hidden="true" />}
    {item && <aside className={`side-pane${full ? ' full' : ''}`} style={full ? { left: bounds?.left ?? 236, bottom: bounds?.bottom ?? 96 } : { width }} aria-label="Opened item"
      onDragOver={event => { if (canDrop(event.dataTransfer)) event.preventDefault() }} onDrop={event => void drop(event)}>
      <div className="side-pane-resize" onPointerDown={resize} aria-hidden="true" />
      <header>
        {iconOf(item)}<strong title={titleOf(shown ?? item)}>{titleOf(shown ?? item)}</strong>
        {item.kind === 'web' && <WebActions url={item.url} />}
        <button type="button" className="icon-button" aria-label={full ? 'Back to the side' : 'Full screen'} title={full ? 'Back to the side (Esc)' : 'Full screen'}
          onClick={() => setPaneFull(!full)}>{full ? <Minimize2 size={13} /> : <Maximize2 size={13} />}</button>
        <button type="button" className="icon-button" aria-label="Close the panel" title="Close" onClick={closePane}><X size={14} /></button>
      </header>
      <div className="side-pane-body" key={refreshes}>
        {item.kind === 'web' ? <WebView url={item.url} opened={item.opened} hidden={dragging || resizing} />
          : item.kind === 'image' ? <div className="pane-image"><img src={item.src} alt={item.title} onLoad={grow} /></div>
            : item.kind === 'html' ? <PageFrame url={item.url} title={item.title} />
              : item.kind === 'text' ? <CodeText text={item.text} wrap />
                : <FileView key={`${item.draft}:${item.path}`} item={item} />}
      </div>
      {full && (running && status || done) && <div className="pane-status">
        <div className="pane-status-row" style={bounds?.bar ? { marginLeft: bounds.bar.left - (bounds.left ?? 0), width: bounds.bar.width } : undefined}>
          {running && status ? status : <span className="pane-done" role="status"><Check size={13} />Done · showing the new version</span>}
        </div>
      </div>}
    </aside>}
  </>
}

function WebActions({ url }: { url: string }) {
  return <>
    <button type="button" className="icon-button" aria-label="Back" title="Back" onClick={() => void invoke('pane_web_back').catch(() => undefined)}><ArrowLeft size={13} /></button>
    <button type="button" className="icon-button" aria-label="Reload" title="Reload" onClick={() => void invoke('pane_web_reload').catch(() => openInPane({ kind: 'web', url }))}><RotateCw size={13} /></button>
    <button type="button" className="icon-button" aria-label="Open in your browser" title="Open in your browser"
      onClick={() => void invoke<string | null>('pane_web_url').then(now => openUrl(now || url)).catch(() => openUrl(url))}><ExternalLink size={13} /></button>
  </>
}

const covering = '[role="dialog"], [aria-modal="true"], .start-screen, .popup, .image-viewer'
function useCovered() {
  const [covered, setCovered] = useState(() => Boolean(document.querySelector(covering)))
  useEffect(() => {
    const check = () => setCovered(Boolean(document.querySelector(covering)))
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])
  return covered
}

/** A web page: a separate browser view placed over this area, kept in step as the panel moves or resizes. */
function WebView({ url, opened, hidden: dragging }: { url: string; opened?: number; hidden: boolean }) {
  const area = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  // The page is drawn above Bridge, so it steps aside while a dialog, menu or the start screen is open.
  const covered = useCovered()
  const hidden = dragging || covered
  const rect = () => {
    const box = area.current?.getBoundingClientRect()
    return box ? { x: box.left, y: box.top, width: hidden ? 0 : box.width, height: hidden ? 0 : box.height } : null
  }
  useLayoutEffect(() => {
    const box = rect()
    if (!box) return
    setError('')
    void invoke('pane_web_open', { url, ...box, width: Math.max(box.width, 1), height: Math.max(box.height, 1) }).catch(e => setError(String(e)))
  }, [url, opened])
  useEffect(() => {
    const place = () => { const box = rect(); if (box) void invoke('pane_web_bounds', box).catch(() => undefined) }
    place()
    const observer = new ResizeObserver(place)
    if (area.current) observer.observe(area.current)
    window.addEventListener('resize', place)
    return () => { observer.disconnect(); window.removeEventListener('resize', place) }
  }, [hidden])
  useEffect(() => () => { void invoke('pane_web_close').catch(() => undefined) }, [])
  // Shown until the page has loaded and covers it.
  return <div ref={area} className="pane-web">{error ? <div className="pane-note"><p className="error-text">{error}</p><button type="button" className="button subtle" onClick={() => openInPane({ kind: 'web', url })}>Try again</button></div> : <p className="pane-note muted">Loading {url.replace(/^https?:\/\/(www\.)?/, '').split('/')[0]}…</p>}</div>
}

const imageFile = /\.(png|jpe?g|gif|webp|svg)$/i
const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }

function FileView({ item }: { item: Extract<PaneItem, { kind: 'file' }> }) {
  if (imageFile.test(item.path)) return <ImageFile item={item} />
  return <TextFile item={item} />
}

/** An image in the project opens as the picture, not its bytes. */
function ImageFile({ item }: { item: Extract<PaneItem, { kind: 'file' }> }) {
  const [url, setUrl] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    let made = ''
    let live = true
    const type = imageTypes[item.path.split('.').pop()!.toLowerCase()]
    void invoke<ArrayBuffer>('draft_image', { workspace: item.workspace, draft: item.draft, path: item.path })
      .then(bytes => { made = URL.createObjectURL(new Blob([bytes], { type })); if (live) setUrl(made); else URL.revokeObjectURL(made) })
      .catch(e => { if (live) setError(String(e)) })
    return () => { live = false; if (made) URL.revokeObjectURL(made) }
  }, [item.workspace, item.draft, item.path])
  if (error) return <p className="pane-note error-text">{error}</p>
  if (!url) return <p className="pane-note muted">Opening…</p>
  return <div className="pane-image"><img src={url} alt={item.path} onLoad={grow} /></div>
}

/** Tiny images (icons, a 1×1 pixel) are scaled up with sharp pixels, so there's something to see. */
function grow(event: React.SyntheticEvent<HTMLImageElement>) {
  const image = event.currentTarget
  const side = Math.max(image.naturalWidth, image.naturalHeight)
  if (side && side < 96) { image.style.width = `${Math.round(image.naturalWidth * 160 / side)}px`; image.style.imageRendering = 'pixelated' }
}

function TextFile({ item }: { item: Extract<PaneItem, { kind: 'file' }> }) {
  const [text, setText] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    setText(undefined); setError('')
    void invoke<string>('draft_file', { workspace: item.workspace, draft: item.draft, path: item.path }).then(setText).catch(e => setError(String(e)))
  }, [item.workspace, item.draft, item.path])
  if (error) return <p className="pane-note error-text">{error}</p>
  if (text === undefined) return <p className="pane-note muted">Opening…</p>
  return <CodeText text={text} line={item.line} end={item.end} opened={item.opened} />
}

function CodeText({ text, line, end, wrap, opened }: { text: string; line?: number; end?: number; wrap?: boolean; opened?: number }) {
  const target = useRef<HTMLSpanElement>(null)
  // Clicking the same reference again scrolls back to it.
  useEffect(() => { target.current?.scrollIntoView({ block: 'center' }) }, [line, text, opened])
  if (!text) return <p className="pane-note muted">This file is empty.</p>
  const rows = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
  const last = end && line && end > line ? end : line
  const on = (n: number) => line !== undefined && n >= line && n <= (last ?? line)
  return <>{line && line > rows.length && <p className="pane-note muted">Line {line} is past the end: this file has {rows.length} {rows.length === 1 ? 'line' : 'lines'}.</p>}<pre className={`pane-code${wrap ? ' wrap' : ''}`} style={{ '--gutter': `calc(max(44px, ${String(rows.length).length + 1}ch) + 12px)` } as React.CSSProperties}>{rows.map((content, i) =>
    <span key={i} ref={line === i + 1 ? target : undefined} className={on(i + 1) ? 'on' : undefined}><i>{i + 1}</i>{content || ' '}</span>)}</pre></>
}
