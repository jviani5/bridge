import { openUrl } from '@tauri-apps/plugin-opener'
import { invoke } from '@tauri-apps/api/core'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown'

export type VisualSource = { draft: string; path: string; name: string; html: boolean }
const mimeByExtension: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', gif: 'image/gif', webp: 'image/webp' }
export const visualMime = (name: string) => mimeByExtension[name.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream'

/** Drag type for a chart from a reply onto a version in the rail. */
export const visualDragType = 'application/x-bridge-visual'

/** Under a chart: open it, or save it as a finding so search, the overview and future prompts use it. */
function VisualActions({ draft, path, html, label }: { draft: string; path: string; html: boolean; label?: string }) {
  const { saveVisual, openVisual, suggestVersion } = useContext(DraftContext)
  const file = { draft, path, html, name: path.split('/').at(-1) || 'Visual' }
  return <span className="visual-actions">
    {html && openVisual && <button type="button" className="button subtle" title={label} onClick={() => openVisual(file)}>Open full size</button>}
    {saveVisual && <button type="button" className="button subtle" title="Keep this chart with the project's findings" onClick={() => saveVisual(file, suggestVersion?.(file)?.id)}>Save as a finding</button>}
  </span>
}

function ChatImage({ workspace, draft, source, alt }: { workspace: string; draft: string; source?: string; alt: string }) {
  const { streaming } = useContext(DraftContext)
  const [image, setImage] = useState<{ url: string; width: number; height: number; path: string }>()
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    setImage(undefined)
    setUnavailable(false)
    let active = true
    let objectUrl = ''
    async function load() {
      if (!source) throw new Error('Missing image path')
      const localPath = source.startsWith('file:///') ? source.slice('file://'.length) : source
      if (/^[a-z][a-z0-9+.-]*:/i.test(localPath) || localPath.startsWith('//')) throw new Error('Expected a local image path')
      const path = decodeURIComponent(localPath)
      const candidates = /\.html?$/i.test(path) ? ['.svg', '.png'].map(ext => path.replace(/\.html?$/i, ext)) : [path]
      for (const candidate of candidates) {
        if (!active) return
        const bytes = await invoke<ArrayBuffer>('draft_image', { workspace, draft, path: candidate }).catch(() => null)
        if (!active) return
        if (!bytes) continue
        const type = visualMime(candidate)
        objectUrl = URL.createObjectURL(new Blob([bytes], { type }))
        const decoded = new Image()
        decoded.src = objectUrl
        try { await decoded.decode() } catch {
          URL.revokeObjectURL(objectUrl)
          objectUrl = ''
          continue
        }
        if (active) setImage({ url: objectUrl, width: decoded.naturalWidth, height: decoded.naturalHeight, path: candidate })
        return
      }
      throw new Error('No static chart image is available')
    }
    void load().catch(() => { if (active) setUnavailable(true) })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [workspace, draft, source, streaming])

  if (!image || unavailable) return <span className="chat-visual chat-image-status">{alt ? `${alt} · ` : ''}{unavailable ? 'Image unavailable' : 'Loading image…'}</span>
  const file: VisualSource = { draft, path: image.path, html: false, name: image.path.split('/').at(-1) || 'Visual' }
  return <span className="visual-output"><img className="chat-visual" src={image.url} width={image.width} height={image.height} alt={alt} onError={() => setUnavailable(true)}
    draggable onDragStart={event => { event.dataTransfer.setData(visualDragType, JSON.stringify({ ...file, alt })); event.dataTransfer.effectAllowed = 'copy' }} />
    <VisualActions draft={draft} path={image.path} html={false} />
  </span>
}

/** An HTML visual (how a page looks) shown live in the chat, in a sandbox, with Open and Save under it. */
function HtmlVisual({ path, label }: { path: string; label?: string }) {
  const { workspace, draft } = useContext(DraftContext)
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void invoke<string>('draft_visual_preview', { workspace, draft, path }).then(next => { if (active) setUrl(next) }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [workspace, draft, path])
  return <span className="visual-output">
    {url ? <iframe className="chat-page" src={url} sandbox="allow-scripts" title={label || path.split('/').at(-1) || 'Page preview'} loading="lazy" />
      : <span className="chat-visual chat-image-status">{failed ? 'Preview unavailable' : 'Loading preview…'}</span>}
    <VisualActions draft={draft} path={path} html label={label} />
  </span>
}

const DraftContext = createContext<{ workspace: string; draft: string; streaming?: boolean; openHistory?: (id: string) => void; openVisual?: (file: VisualSource) => void; saveVisual?: (file: VisualSource, version?: string) => void; suggestVersion?: (file: VisualSource) => { id: string; title: string } | undefined }>({ workspace: '', draft: '' })
const chartPath = /\.(?:png|jpe?g|gif|webp|svg|html?)$/i
const localLink = (url: string) => url.startsWith('file:///') || (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//'))
function chartMarkup(text: string) {
  return text.replace(/\uE200visualize\uE202([^\uE201]*)\uE201/g, (_directive, value: string) => {
    try {
      const { path } = JSON.parse(value)
      if (typeof path === 'string' && localLink(path) && chartPath.test(path)) {
        const source = encodeURI(path).replace(/[()#?]/g, char => `%${char.charCodeAt(0).toString(16)}`)
        return `\n\n${/\.html?$/i.test(path) ? '' : '!'}[Chart](${source})\n\n`
      }
    } catch { /* Leave an understandable message for malformed chart references. */ }
    return '\n\nChart unavailable.\n\n'
  })
}
const markdownComponents: Components = {
  a: function DraftLink({ href, children }) {
    const { workspace, draft, openHistory } = useContext(DraftContext)
    const match = /^#bridge-history-([a-zA-Z0-9_-]+)$/.exec(href ?? '')
    if (match && openHistory) return <button className="text-link" onClick={() => openHistory(match[1])}>{children}</button>
    if (href && localLink(href) && /\.html?$/i.test(href)) {
      try { return <HtmlVisual path={decodeURIComponent(href.replace(/^file:\/\//, ''))} label={typeof children === 'string' ? children : undefined} /> }
      catch { return <span>Visual path unavailable</span> }
    }
    if (href && localLink(href) && chartPath.test(href)) {
      return <ChatImage workspace={workspace} draft={draft} source={href} alt={typeof children === 'string' ? children : 'Chart'} />
    }
    if (href && /^https?:\/\//i.test(href)) {
      return <a href={href} onClick={event => { event.preventDefault(); void openUrl(href).catch(() => {}) }}>{children}</a>
    }
    return <span>{children}</span>
  },
  img: function DraftImage({ src, alt }) {
    const { workspace, draft } = useContext(DraftContext)
    return <ChatImage workspace={workspace} draft={draft} source={src} alt={alt ?? ''} />
  },
}
const chatUrlTransform = (url: string, key: string) =>
  (key === 'src' || key === 'href') && url.startsWith('file:///') ? url : defaultUrlTransform(url)

/** METRIC lines are for Bridge, not for reading: they come out of the text and show as a row of results. */
function splitMetrics(text: string) {
  const metrics: { name: string; value: string; unit: string; label?: string }[] = []
  // A short line right above a METRIC line ("Six exams") labels that number; it goes with the chip, not the text.
  const rest = text.replace(/(?:^(?![ \t]*`?METRIC)[ \t]*([^\n`#*|]{1,40}?)[ \t]*\n)?^\s*`?METRIC\s+([^=\n]+?)=(-?[\d.,]+)(?:;([^;\n`(]*?))?(?:;(?:higher|lower))?\s*(?:\(([^)\n]{1,30})\))?`?\s*$/gm,
    (_line, label: string | undefined, name: string, value: string, unit?: string, tag?: string) => {
      const short = label && label.trim().split(/\s+/).length <= 5 && !/[.:!?]$/.test(label.trim()) ? label.trim() : undefined
      // "METRIC score=71;score;higher (v1)": the bracketed tag names which version the number is for.
      metrics.push({ name: name.trim(), value, unit: (unit ?? '').trim(), label: short ?? tag?.trim() })
      return short || !label ? '' : `${label}\n`
    }).replace(/```[a-z]*\s*```/g, '').replace(/\n{3,}/g, '\n\n')
  return { metrics, rest }
}

/** Markdown tables, which the renderer here doesn't support, pulled out to draw as real tables. */
type Piece = { text: string } | { head: string[]; rows: string[][]; align: ('left' | 'right' | 'center' | undefined)[] }
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
function splitTables(text: string): Piece[] {
  const lines = text.split('\n')
  const pieces: Piece[] = []
  let buffer: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const divider = lines[i + 1]
    if (lines[i].includes('|') && divider && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(divider)) {
      if (buffer.length) { pieces.push({ text: buffer.join('\n') }); buffer = [] }
      const head = cells(lines[i])
      const align = cells(divider).map(c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : undefined)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      i--
      pieces.push({ head, rows, align })
    } else buffer.push(lines[i])
  }
  if (buffer.length) pieces.push({ text: buffer.join('\n') })
  return pieces
}
const inline = (cell: string) => <Markdown skipHtml allowedElements={['strong', 'em', 'code', 'p']} unwrapDisallowed components={{ p: ({ children }) => <>{children}</> }}>{cell}</Markdown>

/** Reveal queued text in small steps while keeping the full reply available to the run store. */
function useReplyReveal(text: string, streaming: boolean) {
  const [shown, setShown] = useState(streaming ? '' : text)
  const target = useRef(text)
  target.current = text
  const pending = shown !== text
  useEffect(() => {
    if (!pending) return
    const text = target.current
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !text.startsWith(shown)) {
      setShown(text)
      return
    }
    const timer = window.setTimeout(() => {
      setShown(current => {
        const next = target.current
        if (!next.startsWith(current)) return next
        const pending = Array.from(next.slice(current.length))
        const count = Math.max(3, Math.ceil(pending.length / 9))
        return current + pending.slice(0, count).join('')
      })
    }, 32)
    return () => window.clearTimeout(timer)
  }, [shown, pending])
  return shown
}

export const ChatReply = memo(function ChatReply({ workspace, draft, text, streaming = false, openHistory, openVisual, saveVisual, suggestVersion }: { workspace: string; draft: string; text: string; streaming?: boolean; openHistory?: (id: string) => void; openVisual?: (file: VisualSource) => void; saveVisual?: (file: VisualSource, version?: string) => void; suggestVersion?: (file: VisualSource) => { id: string; title: string } | undefined }) {
  const context = useMemo(() => ({ workspace, draft, streaming, openHistory, openVisual, saveVisual, suggestVersion }), [workspace, draft, streaming, openHistory, openVisual, saveVisual, suggestVersion])
  const visible = useReplyReveal(text, streaming)
  const { metrics, rest } = useMemo(() => splitMetrics(visible), [visible])
  return <DraftContext.Provider value={context}>
    <div className="markdown">
      {splitTables(chartMarkup(rest)).map((piece, i) => 'text' in piece
        ? <Markdown key={i} skipHtml urlTransform={chatUrlTransform} components={markdownComponents}>{piece.text}</Markdown>
        : <div key={i} className="reply-table-wrap"><table className="reply-table">
          <thead><tr>{piece.head.map((h, c) => <th key={c} style={{ textAlign: piece.align[c] ?? (piece.rows.every(row => /^[-~$+]?[\d.,]+\s?\S{0,4}$/.test(row[c] ?? '')) ? 'right' : 'left') }}>{inline(h)}</th>)}</tr></thead>
          <tbody>{piece.rows.map((row, r) => <tr key={r}>{piece.head.map((_, c) => <td key={c} style={{ textAlign: piece.align[c] ?? (piece.rows.every(row => /^[-~$+]?[\d.,]+\s?\S{0,4}$/.test(row[c] ?? '')) ? 'right' : 'left') }}>{inline(row[c] ?? '')}</td>)}</tr>)}</tbody>
        </table></div>)}
    </div>
    {metrics.length > 0 && <div className="reply-metrics" aria-label="Measured results">
      <span>Measured</span>
      {metrics.map((m, i) => <b key={`${m.name}-${i}`}>{m.name}{m.label ? <span className="metric-label"> · {m.label}</span> : null} <em>{Number(m.value.replace(/,/g, '')).toLocaleString(undefined, { maximumFractionDigits: 2 })}{m.unit && !/^days?$/.test(m.unit) ? (m.unit === '%' ? '%' : ` ${m.unit}`) : ''}</em></b>)}
    </div>}
  </DraftContext.Provider>
})
