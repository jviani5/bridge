import { invoke } from '@tauri-apps/api/core'
import { Search as SearchIcon, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { embedNow, localJobs, localModelReady, localWasBusy, similarity, useLocalModel } from './localModel'

/**
 * Search across everything a project remembers: eras from its repository, chat groups, saved versions, notes,
 * and filed evidence. The local model matches by meaning (plus exact words), results are listed newest first, and
 * a short answer up top says whether it was tried and what came of it, citing the results.
 */
export type SearchItem = {
  id: string
  kind: 'era' | 'chat' | 'version' | 'note' | 'evidence' | 'file'
  title: string
  at: string
  status?: string
  text: string
  /** Where clicking it goes: "era:<id>", "chapter:<id>", "version:<node>", "note:<node>", or an evidence id. */
  ref: string
}
type Match = SearchItem & { score: number; snippet: string }
const ANSWERS = 'bridge.search-answers.v1'

const kindWords: Record<SearchItem['kind'], string> = { era: 'Era', chat: 'Chat', version: 'Version', note: 'Note', evidence: 'Evidence', file: 'File' }
const statusWords: Record<string, string> = { current: 'Current', kept: 'Kept', superseded: 'Replaced', rejected: 'Rejected', archived: 'Archived', info: 'Finding' }
const stop = new Set(['the', 'and', 'did', 'we', 'have', 'has', 'what', 'was', 'were', 'with', 'for', 'that', 'this', 'how', 'are', 'any', 'try', 'tried', 'about', 'from', 'our', 'does', 'when'])
const words = (text: string) => (text.toLowerCase().match(/[a-z0-9$.%+-]{3,}/g) ?? []).filter(w => !stop.has(w))
const dateOf = (at: string) => {
  const d = new Date(/^\d{4}-\d{2}$/.test(at) ? `${at}-01T12:00:00` : /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T12:00:00` : at)
  return Number.isNaN(d.getTime()) ? 0 : d.getTime()
}
const when = (at: string) => {
  const t = dateOf(at)
  if (!t) return ''
  return /^\d{4}-\d{2}$/.test(at) ? new Date(t).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Text without markdown marks, for snippets. */
export const plain = (text: string) => text.replace(/(^|\s)#{1,6}\s/g, '$1').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()

/** The sentence that best shows why something matched. */
function snippetFor(text: string, terms: string[]) {
  const sentences = plain(text).split(/(?<=[.!?])\s/)
  const best = sentences.map(s => ({ s, n: terms.filter(t => s.toLowerCase().includes(t)).length })).sort((a, b) => b.n - a.n)[0]
  const text_ = (best?.n ? best.s : sentences[0]) ?? ''
  return text_.length > 220 ? `${text_.slice(0, 217).trimEnd()}…` : text_
}
function highlight(text: string, terms: string[]): ReactNode {
  if (!terms.length) return text
  const pattern = new RegExp(`(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return text.split(pattern).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)
}

const synonyms: Record<string, string[]> = { filter: ['rule'], rule: ['filter'] }
export function rankSearch(items: SearchItem[], query: string, meanings?: number[]) {
  const terms = [...new Set(words(query))]
  const scored = items.flatMap((item, index): Match[] => {
    const text = `${item.title} ${item.text}`.toLowerCase()
    const keyword = terms.length ? terms.reduce((count, term) =>
      count + (text.includes(term) ? 1 : synonyms[term]?.some(word => text.includes(word)) ? 0.75 : 0), 0) / terms.length : 0
    const meaning = meanings?.[index] ?? 0
    if (keyword < 0.75 && meaning < 0.55) return []
    return [{ ...item, score: keyword + meaning * 0.5, snippet: snippetFor(item.text, terms) }]
  })
  // Most relevant first: a word every record shares ("site") shouldn't put the newest work above the answer.
  const ranked = scored.sort((a, b) => b.score - a.score || dateOf(b.at) - dateOf(a.at))
  const top = ranked[0]?.score ?? 0
  return ranked.filter(match => !meanings || match.score >= top * 0.7).slice(0, 12)
}

/**
 * Whether a message reads as a question about the project rather than a request for work. Questions go to the
 * project's memory first (free, on this Mac); "Ask the AI instead" sends them on when memory doesn't cover it.
 */
export function looksLikeQuestion(text: string) {
  const t = text.trim().toLowerCase()
  // Ask answers from the project's record of past work. Questions about the code as it is now
  // ("where is the email defined?", "does the build pass?") need an AI that reads the files.
  const past = /\b(?:did|have|had) (?:we|i|you)\b|\bwe(?:'ve| have| had)\b|\b(?:tried|decided|dropped|chose|picked|reverted|ago|last time|earlier|before|previous(?:ly)?|history|so far|originally|we used to|ever)\b|\bwhy (?:did|was|were|is there)\b|\bwhat (?:came of|happened)\b/
  if (/^(?:remind me|recap|summari[sz]e (?:what|the (?:project|history|work))|what(?:'s| is| has) (?:been )?(?:changed|done|left|open)|where (?:are|did) we|what(?:'s| is) the (?:status|plan)|catch me up)\b/.test(t)) return true
  // "What made it faster?", "when did the font change", "which version was fastest?": past tense right after the question word.
  if (/^(?:what|when|which|who|why|how)\b(?:\s+\w+){0,3}?\s+(?:was|were|did|made|went|got|came|broke|took|\w+ed)\b/.test(t) && !/\b(?:is|are|does|do)\b/.test(t.split(/\s+/).slice(0, 2).join(' '))) return true
  // "What's the Lighthouse score now?", "what is the latest load time?": where a recorded result stands. Not questions
  // about the code itself ("what's the current branch?", "what does this function return now?").
  if (/^(?:what(?:'s|s| is| are)?|which|how (?:fast|slow|big|many|much|good))\b/.test(t) && /\b(?:now|currently|current|latest|at the moment|these days|right now)\b/.test(t)
    && !/\b(?:file|function|component|class|branch|code|defined|import|error|bug|line|does|do)\b/.test(t)) return true
  if (/\bversions?\b|\bv\d+\b/.test(t) && /\?$|^(?:what|which|when|how|did|was|were)\b/.test(t)) return true
  return past.test(t) && /\?$|^(?:did|have|has|had|what|what's|whats|when|why|which|where|who|was|were|is|are|do we|does|show me|find|tell me|how)\b/.test(t)
}

/** Answers a question asked in the bottom bar from the project's saved history. */
export function ProjectSearch({ query, items, overview, open, close, escalate, escalateTo }: {
  query: string; items: SearchItem[]; open: (ref: string) => void; close: () => void
  /** The project overview: where things stand now, so "the latest version" means the latest, not the closest match. */
  overview?: { text: string; at: string }
  /** Sends the question to the chosen AI instead, when memory doesn't answer it. */
  escalate?: (question: string) => void; escalateTo?: string
}) {
  useLocalModel()
  const ready = localModelReady()
  const [results, setResults] = useState<{ query: string; matches: Match[]; byMeaning: boolean } | null>(null)
  const [answer, setAnswer] = useState<{ query: string; text: string; cites?: Match[] } | null>(null)
  const q = query.trim()

  useEffect(() => {
    if (!q) { setResults(null); setAnswer(null); return }
    setAnswer(null)
    let live = true
    const timer = window.setTimeout(() => void (async () => {
      const fallback = rankSearch(items, q)
      const byMeaning = ready === true && items.length > 0
      // Keyword matches show only if the meaning-based ones take more than 1.5 s, so the list doesn't jump.
      if (!byMeaning) { setResults({ query: q, matches: fallback, byMeaning: false }); return }
      // The local AI puts background work (like the overview) aside until this question is answered.
      urgent = true
      void invoke('local_priority', { on: true }).catch(() => undefined)
      const keywordsLater = window.setTimeout(() => { if (live) setResults(current => current?.query === q ? current : { query: q, matches: fallback, byMeaning: false }) }, 1500)

      const docs = items.map(item => `search_document: ${item.title}. ${item.text.slice(0, 1500)}`)
      const vectors: number[][] = []
      const [question] = await embedNow([`search_query: ${q}`]) ?? []
      for (let i = 0; live && question && i < docs.length; i += 32) {
        const batch = await embedNow(docs.slice(i, i + 32))
        if (!batch) break
        vectors.push(...batch)
      }
      window.clearTimeout(keywordsLater)
      if (!live) return
      if (!question || vectors.length !== items.length) { setResults({ query: q, matches: fallback, byMeaning: false }); return }
      const matches = rankSearch(items, q, vectors.map(vector => similarity(question, vector)))
      setResults({ query: q, matches, byMeaning: true })
      if (!matches.length) return
      // The answer reads the most relevant records, not the newest, oldest first so a run of attempts reads in order.
      // A question about history leaves out the project's files, which only show how things are now.
      const history = /\b(?:try|tried|attempt\w*|did we|have we|before|history|changed?|last time|earlier|used to)\b/i.test(q)
      const picked = [...matches].filter(m => !history || m.kind !== 'file').sort((a, b) => b.score - a.score).slice(0, 8)
        .sort((a, b) => dateOf(a.at) - dateOf(b.at))
      // Full dates with the year: given "Dec 2" alone, the small model guesses a year.
      const fullDate = (at: string) => dateOf(at) ? new Date(dateOf(at)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'undated'
      const sources = picked.map(m => ({ title: m.title, date: fullDate(m.at), text: `${m.status ? `${statusWords[m.status] ?? m.status}. ` : ''}${m.text}` }))
      // Last, the overview: a summary of where the project stands now. It isn't a record, so it's never cited.
      const summary = overview?.text.replace(/\s*\[\d+\]/g, '').trim()
      if (summary) sources.push({ title: 'Where the project stands now', date: fullDate(overview!.at), text: summary })
      const records = picked.length
      try {
        // The same question over the same records gets the answer the local AI gave before, at once.
        const cacheKey = JSON.stringify([q.toLowerCase(), sources.map(s => `${s.title}|${s.date}|${s.text.length}`)])
        const answers = (() => { try { return JSON.parse(localStorage.getItem(ANSWERS) ?? '{}') as Record<string, string> } catch { return {} } })()
        const raw = answers[cacheKey] ?? await invoke<string>('local_answer', { question: q, sources })
        // The small model sometimes writes "[1, 3]" or cites a record that wasn't given. Keep the answer: split
        // grouped citations, drop only numbers that don't exist, and show an uncited answer as plain text.
        const text = raw.replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, list: string) => list.split(',').map(n => `[${n.trim()}]`).join(''))
          .replace(/\[(\d+)\]/g, (cite, n: string) => Number(n) >= 1 && Number(n) <= records ? cite : '').trim()
        if (text && !answers[cacheKey]) try {
          const kept = Object.entries({ ...answers, [cacheKey]: raw }).slice(-300)
          localStorage.setItem(ANSWERS, JSON.stringify(Object.fromEntries(kept)))
        } catch { /* optional */ }
        if (live) setAnswer({ query: q, text, cites: picked })
      } catch {
        if (live) setAnswer({ query: q, text: '' })
      }
    })().finally(() => release()), 50)
    let urgent = false
    const release = () => { if (urgent) { urgent = false; void invoke('local_priority', { on: false }).catch(() => undefined) } }
    return () => { live = false; window.clearTimeout(timer); release() }
  }, [q, items, ready, overview?.text])

  const terms = words(q)
  const shown = results?.query === q ? results : null
  const go = (match: Match) => { close(); open(match.ref) }
  if (!q) return null
  return <div className="project-search active">
    <header className="search-asked"><SearchIcon size={15} aria-hidden="true" /><strong>{q}</strong>
      <button type="button" className="icon-button" aria-label="Close the answer" title="Close (Esc)" onClick={close}><X size={14} /></button></header>
    <section className="project-search-results" aria-live="polite">
      {!shown && <p className="muted">Searching…</p>}
      {shown && <>
        {shown.byMeaning && shown.matches.length > 0 && !(answer?.query === q && !answer.text) && <div className="search-answer">
          {answer?.query === q
            ? <p>{answer.text.split(/(\[\d+\])/).map((part, i) => {
              const n = /^\[(\d+)\]$/.exec(part)?.[1]
              const match = n ? (answer.cites ?? shown.matches)[Number(n) - 1] : undefined
              // The number shown is the record's place in the list below, not in the order the AI read them.
              const shownAt = match ? shown.matches.indexOf(match) + 1 : 0
              return match ? <button key={i} type="button" className="cite" title={match.title} onClick={() => go(match)}>{shownAt || n}</button> : part
            })}</p>
            : <p className="muted">Reading what matched…</p>}
        </div>}
        {escalate && <div className="search-escalate">
          <span>{!shown.matches.length || (answer?.query === q && !answer.text) ? 'The project’s memory doesn’t cover this.'
            : !shown.byMeaning ? (localJobs().length || localWasBusy() ? 'The local AI is busy updating the overview, so these are keyword matches for now.' : 'The local AI is off, so these are keyword matches from the project’s memory.')
            : answer?.query === q ? 'Answered from this project’s memory, on this Mac. No AI usage.' : 'Reading the project’s memory on this Mac…'}</span>
          <button type="button" className="button subtle" onClick={() => escalate(q)}>Ask {escalateTo ?? 'the AI'} instead</button>
        </div>}
        {!shown.matches.length && <p className="muted">No matching records in this project’s saved history.</p>}
        <ol className="search-list">{shown.matches.map((match, i) => <li key={match.id}>
          <button type="button" onClick={() => go(match)}>
            <span className="search-n">{i + 1}</span>
            <span className="search-main">
              <span className="search-meta"><b className={`search-kind ${match.kind}`}>{kindWords[match.kind]}</b>
                {match.status && <span className={`search-status status-${match.status}`}>{statusWords[match.status] ?? match.status}</span>}
                <span className="search-when">{when(match.at)}</span></span>
              <span className="search-title">{highlight(match.title, terms)}</span>
              {match.snippet && <span className="search-snippet">{highlight(match.snippet, terms)}</span>}
            </span>
          </button>
        </li>)}</ol>
        {!shown.byMeaning && ready === false && <p className="muted small">Showing keyword matches. Start the local AI to search by meaning.</p>}

      </>}
    </section>
  </div>
}

/** Item vectors, kept so checking a prompt only embeds the prompt itself. */
const itemVectors = new Map<string, number[]>()
const docText = (item: SearchItem) => `search_document: ${item.title}. ${item.text.slice(0, 1500)}`
async function vectorsFor(items: SearchItem[]) {
  const missing = items.filter(item => !itemVectors.has(docText(item)))
  for (let i = 0; i < missing.length; i += 32) {
    const batch = await embedNow(missing.slice(i, i + 32).map(docText))
    if (!batch) return null
    batch.forEach((vector, j) => itemVectors.set(docText(missing[i + j]), vector))
  }
  return items.map(item => itemVectors.get(docText(item))!)
}

export type Related = SearchItem & { score: number }
/** Quoted text is what to write, not what a message is about: "change the intro to “I build small tools”" isn't about size. */
export const unquoted = (text: string) => text.replace(/"[^"]*"|“[^”]*”/g, ' ').replace(/\s+/g, ' ').trim() || text
const generic = new Set(['make', 'change', 'update', 'again', 'test', 'tests', 'backtest', 'check', 'build', 'version', 'project', 'please', 'should', 'could', 'would', 'into', 'more', 'less', 'before', 'after', 'then', 'them', 'there', 'their', 'just', 'like', 'also', 'some', 'only', 'quick', 'question', 'questions', 'code', 'changes', 'sentence', 'report', 'show', 'give', 'want', 'need', 'tell', 'explain'])
export const topicWords = (text: string) => words(text).filter(w => w.length >= 4 && !generic.has(w)).map(w => w.length >= 6 ? w.slice(0, 5) : w)
/**
 * Saved work that looks like a prompt: what was tried before. Inside one project everything is similar in meaning,
 * so a match needs a topic word in common with the record's title as well as a close meaning, or an unusually
 * close meaning on its own (three spreads above the prompt's average).
 */
export async function relatedWork(items: SearchItem[], text: string, limit = 3): Promise<Related[]> {
  if (localModelReady() !== true || !items.length || text.trim().length < 12) return []
  const topic = unquoted(text)
  const [question] = await embedNow([`search_query: ${topic.slice(0, 1000)}`]) ?? []
  const vectors = question && await vectorsFor(items)
  if (!question || !vectors) return []
  const scores = vectors.map(vector => similarity(question, vector))
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length
  const spread = Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length) || 1
  const topics = topicWords(topic).flatMap(w => [w, ...(synonyms[w] ?? [])])
  return items.flatMap((item, i) => {
    const title = topicWords(item.title)
    const hits = topics.filter(t => title.some(w => w.startsWith(t) || t.startsWith(w))).length
    const meaning = scores[i]
    const keep = (hits > 0 && meaning >= 0.55) || (meaning >= 0.6 && meaning >= mean + 3 * spread)
    return keep ? [{ ...item, score: meaning + 0.08 * hits }] : []
  }).sort((a, b) => b.score - a.score).slice(0, limit)
}
export { statusWords as searchStatusWords, when as searchWhen }
