import { invoke } from '@tauri-apps/api/core'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown'
import { openUrl } from '@tauri-apps/plugin-opener'
import { openInPane, paneDragType, paneHandlers } from './SidePane'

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
  const [image, setImage] = useState<{ url: string; paneUrl: string; width: number; height: number; path: string }>()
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
        // A second address that outlives this message, for the panel (which may stay open after the chat moves on).
        if (active) setImage({ url: objectUrl, paneUrl: URL.createObjectURL(new Blob([bytes], { type })), width: decoded.naturalWidth, height: decoded.naturalHeight, path: candidate })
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
  // The panel reads the image again after a run, so a chart the AI redrew shows its new version.
  const pane = { kind: 'image' as const, src: image.paneUrl, title: alt || file.name, reload: async () => {
    const bytes = await invoke<ArrayBuffer>('draft_image', { workspace, draft, path: image.path })
    return URL.createObjectURL(new Blob([bytes], { type: visualMime(image.path) }))
  }, source: { workspace, draft, path: image.path } }
  return <span className="visual-output"><img className="chat-visual clickable" src={image.url} width={image.width} height={image.height} alt={alt} onError={() => setUnavailable(true)}
    title="Click to open beside the chat, or drag it to the right" onClick={() => openInPane(pane)}
    draggable onDragStart={event => { event.dataTransfer.setData(visualDragType, JSON.stringify({ ...file, alt })); event.dataTransfer.setData(paneDragType, JSON.stringify(pane)); event.dataTransfer.effectAllowed = 'copy' }} />
    <VisualActions draft={draft} path={image.path} html={false} />
  </span>
}

/** Interactive pages already opened beside the chat on their own, so each opens by itself once. */
const autoOpened = new Set<string>()

/**
 * An HTML visual (an interactive chart, or how a page looks): a card in the chat, and the page itself beside the
 * chat, where there's room to use it. A page made by the reply you're watching opens there on its own when the
 * run finishes, like Claude's artifacts; older ones open with a click.
 */
function HtmlVisual({ path, label }: { path: string; label?: string }) {
  const { workspace, draft, streaming, openVisual, saveVisual, suggestVersion } = useContext(DraftContext)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState('')
  // Seen while the AI was still working: this is the reply you're watching, not one from earlier.
  const live = useRef(Boolean(streaming))
  if (streaming) live.current = true
  useEffect(() => {
    let active = true
    setFailed('')
    // The file may not exist yet while the AI is still writing; it's checked again when the run finishes.
    void invoke<string>('draft_visual_preview', { workspace, draft, path }).then(() => { if (active) setReady(true) })
      .catch(error => { if (active && !streaming) setFailed(String(error)) })
    return () => { active = false }
  }, [workspace, draft, path, streaming])
  const name = label || path.split('/').at(-1)?.replace(/\.html?$/i, '').replace(/[-_]+/g, ' ') || 'Interactive page'
  const file: VisualSource = { draft, path, html: true, name: label || path.split('/').at(-1) || 'Visual' }
  const key = `${workspace}:${draft}:${path}`
  useEffect(() => {
    if (!ready || streaming || !live.current || !openVisual || autoOpened.has(key)) return
    autoOpened.add(key)
    openVisual(file)
  }, [ready, streaming, key])
  if (failed) return <span className="chat-visual chat-image-status" title={failed}>{name} · couldn't show this page{/isn't|unavailable|not found|No such/i.test(failed) ? ': it isn\'t in this chat\'s folder anymore' : ''}</span>
  return <span className="visual-card">
    <button type="button" className="visual-card-open" disabled={!ready || !openVisual} onClick={() => { autoOpened.add(key); openVisual?.(file) }}
      title={ready ? 'Open beside the chat' : 'Getting the page ready…'}>
      <span className="visual-card-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18" /><path d="m7 14 4-4 4 4 5-6" /></svg></span>
      <span className="visual-card-text"><strong>{name}</strong><small>{ready ? 'Interactive · opens beside the chat' : streaming ? 'Being made…' : 'Getting it ready…'}</small></span>
    </button>
    {ready && saveVisual && <button type="button" className="button subtle" title="Keep this chart with the project's findings" onClick={() => saveVisual(file, suggestVersion?.(file)?.id)}>Save as a finding</button>}
  </span>
}

const DraftContext = createContext<{ workspace: string; draft: string; streaming?: boolean; openHistory?: (id: string) => void; openVisual?: (file: VisualSource) => void; saveVisual?: (file: VisualSource, version?: string) => void; suggestVersion?: (file: VisualSource) => { id: string; title: string } | undefined }>({ workspace: '', draft: '' })
const chartPath = /\.(?:png|jpe?g|gif|webp|svg|html?)$/i
const localLink = (url: string) => url.startsWith('file:///') || (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//'))
function chartMarkup(text: string) {
  // The line Claude ends with to ask Bridge for Google Cloud downloads is for Bridge, not you.
  text = text.replace(/^[ \t]*`?BRIDGE_NEEDS_CLOUD`?[ \t]*$/gm, '').trimEnd()
  // A link to an interactive page shows as a card on its own line, so the sentence around it doesn't wrap after it
  // (". I didn't open it…"): the punctuation right after the link goes, and the rest starts a new paragraph.
  text = text.replace(/(\[[^\]\n]+\]\((?![a-z][a-z0-9+.-]*:(?!\/\/\/))[^)\s]+\.html?\))[.,;:]?[ \t]*/gi, '\n\n$1\n\n')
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
/** A project file named in a reply ("styles.css", "src/app.ts:42", "index.html#L13"): its path and line. */
const knownTypes = 'html?|css|scss|js|mjs|cjs|jsx|ts|tsx|json|md|mdx|py|rs|go|swift|kt|java|rb|php|c|h|cpp|hpp|cs|sh|zsh|yml|yaml|toml|ini|txt|csv|sql|svg|png|jpe?g|gif|webp|xml|vue|svelte|lock|env\\.example'
const part = '[\\p{L}\\p{N}_@.+ -]'
const fileName = new RegExp(`^(?!https?:)(?:\\./)?(`
  + `(?:${part}+/)*${part}*[\\p{L}\\p{N}_-]\\.(?:${knownTypes})` // styles.css, café résumé.txt
  + `|(?:${part}+/)+${part}*[\\p{L}\\p{N}_-]\\.[A-Za-z][A-Za-z0-9]{0,9}` // data/blob.bin: any type, inside a folder
  + `|(?:${part}+/)*(?:Dockerfile|Makefile|README|LICENSE))`
  + `(?:(?::|#L)(\\d+)(?:-L?(\\d+)|:\\d+)?)?$`, 'u')
export function projectFile(text: string): { path: string; line?: number; end?: number } | undefined {
  const match = fileName.exec(text.trim())
  if (!match) return undefined
  const path = match[1]
  if (path.split('/').some(piece => piece === '..' || piece !== piece.trim()) || path.startsWith('/')) return undefined
  // Spaces only in a path that starts in a folder ("notes/my notes.md"), not in a command ("cat notes.md").
  if (path.includes(' ') && !path.split(' ')[0].includes('/')) return undefined
  return { path, line: match[2] ? Number(match[2]) : undefined, end: match[3] ? Number(match[3]) : undefined }
}
/** Bare web addresses in a reply become links (outside code). */
function autolink(text: string) {
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => i % 2 ? part
    : part.replace(/(^|[\s(])(https?:\/\/[^\s<>()`\]]+[^\s<>()`\].,;:!?'"])/g, (_m, lead: string, url: string) => `${lead}<${url}>`)).join('')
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
    if (href && /^mailto:/i.test(href)) return <a href={href} className="text-link" title={href.slice(7)} onClick={event => { event.preventDefault(); void openUrl(href).catch(() => undefined) }}>{children}</a>
    if (href && /^https?:\/\//i.test(href)) {
      return <a href={href} className="pane-link" title={`${href}\nClick to open beside the chat · ⌘-click for your browser · or drag it to the right`} {...paneHandlers({ kind: 'web', url: href })}>{children}</a>
    }
    // A link to a file in the project ("[the footer](index.html#L13)") opens it beside the chat.
    const file = href && localLink(href) ? projectFile(decodeURIComponent(href.replace(/^file:\/\//, ''))) : undefined
    if (file && draft) return <a href={href} className="pane-link" title={`${file.path} · click to open beside the chat`} {...paneHandlers({ kind: 'file', workspace, draft, ...file })}>{children}</a>
    return <span>{children}</span>
  },
  pre: function CodeBlock({ children, node }) {
    const [copied, setCopied] = useState(false)
    const code = node?.children?.[0] && 'children' in node.children[0] ? node.children[0].children.map(c => 'value' in c ? c.value : '').join('') : ''
    return <div className="code-block"><pre>{children}</pre>
      {code && <button type="button" className="button subtle code-copy" onClick={() => void navigator.clipboard.writeText(code.replace(/\n$/, '')).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500) }).catch(() => undefined)}>{copied ? 'Copied' : 'Copy'}</button>}
    </div>
  },
  // `index.html:13` in a reply is a file in the project: it opens beside the chat, at that line.
  code: function InlineCode({ children, className }) {
    const { workspace, draft } = useContext(DraftContext)
    const text = typeof children === 'string' ? children : Array.isArray(children) && children.every(c => typeof c === 'string') ? children.join('') : ''
    if (!className && text && /^https?:\/\/\S+$/i.test(text)) return <code className="pane-link" title="Open beside the chat" {...paneHandlers({ kind: 'web', url: text })}>{text}</code>
    const file = !className && text ? projectFile(text) : undefined
    if (file && draft && workspace) return <code className="pane-link" title={`Open ${file.path}${file.line ? ` at line ${file.line}` : ''} beside the chat`} {...paneHandlers({ kind: 'file', workspace, draft, ...file })}>{text}</code>
    return <code className={className}>{children}</code>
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
        ? <Markdown key={i} skipHtml urlTransform={chatUrlTransform} components={markdownComponents}>{autolink(piece.text)}</Markdown>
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
