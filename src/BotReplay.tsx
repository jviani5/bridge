import * as Dialog from '@radix-ui/react-dialog'
import { ChartCandlestick, X } from 'lucide-react'

export type ReplaySpec = { day: string; percent: number; compare?: number }
export type ReplayResult = { url: string; latest: number; fingerprint: string; flagged: number; added: number; removed: number }

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Route supported chart requests locally, before any AI or cloud command. */
export function parseReplay(prompt: string, previous?: ReplaySpec): ReplaySpec | string | null {
  if (previous && /^\s*compare\b/i.test(prompt) && /\b(?:current|prior|previous|old|baseline|eight.flag)\b/i.test(prompt)
      && !/\b\d+\s*%|\b\d{4}-\d{2}-\d{2}\b/.test(prompt)) {
    const compare = /\b(prior|previous|old|eight.flag)\b/i.test(prompt) ? 0 : 20
    return { ...previous, compare }
  }
  if (!/\b(show|preview|replay|chart|compare)\b/i.test(prompt) || !/\bpullback\b/i.test(prompt)) return null
  const percentage = prompt.match(/\b(\d+(?:\.\d+)?)\s*%\s*(?:body[- ]relative\s*)?pullback/i)
  const iso = prompt.match(/\b\d{4}-\d{2}-\d{2}\b/)
  const named = prompt.match(/\b(jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/i)
  const day = iso?.[0] ?? (named && `${named[3] ?? new Date().getFullYear()}-${String(months.indexOf(named[1].slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}-${named[2].padStart(2, '0')}`)
  if (!day || !percentage || !/\bclose(?:[- ]based)?\b/i.test(prompt)) {
    return 'For an offline replay, include a session date and a close pullback percentage. Example: Show Nov 30 with the 20% pullback check on close setups only.'
  }
  const explicit = prompt.match(/\b(?:against|versus|vs\.?)\s+(\d+(?:\.\d+)?)\s*%/i)
  const compare = /\b(compare|versus|vs\.?|against)\b/i.test(prompt)
    ? explicit ? Number(explicit[1]) : /\b(prior|old|previous|eight.flag|no close)\b/i.test(prompt) ? 0 : 20
    : undefined
  return { day, percent: Number(percentage[1]), compare }
}

export function replayRule(spec: ReplaySpec) {
  return `${spec.percent}% body-relative pullback for close setups; $0.40 pullback for wick setups`
}

export function replayTime(minute: number) {
  return `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')} ET`
}

export function ReplayDialog({ replay, close }: { replay?: { url: string; day: string; title?: string; image?: boolean }; close: () => void }) {
  return <Dialog.Root open={Boolean(replay)} onOpenChange={open => { if (!open) close() }}>
    {replay && <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="bot-replay-dialog" aria-describedby={undefined}>
        <header><Dialog.Title>{replay.title ?? `Bot replay · ${replay.day}`}</Dialog.Title>
          <Dialog.Close className="icon-button" aria-label="Close replay"><X size={18} /></Dialog.Close>
        </header>
        {replay.image ? <img className="saved-visual-image" src={replay.url} alt={replay.title} /> : <iframe src={replay.url} title={replay.title ?? "Offline Bot chart"} sandbox="allow-scripts" />}
      </Dialog.Content>
    </Dialog.Portal>}
  </Dialog.Root>
}

export function ReplayReply({ spec, result, open, save }: { spec: ReplaySpec; result: ReplayResult; open: () => void; save: () => void }) {
  return <div className="bubble ai bot-replay-reply">
    <strong>Local Bot replay</strong>
    <p>{spec.day} through {replayTime(result.latest)} · {result.flagged} flagged{spec.compare != null && ` · ${result.added} added · ${result.removed} removed`}</p>
    <p>{replayRule(spec)}.</p>
    <div className="chapter-actions">
      <button type="button" className="button primary" onClick={open}><ChartCandlestick size={15} /> Open chart</button>
      <button type="button" className="button subtle" onClick={save}>Save finding</button>
    </div>
  </div>
}
