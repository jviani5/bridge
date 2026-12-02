import type { ProjectMap } from './Components'

// A static overview, so the fictional sample can be explored before the local AI is set up.
export const SAMPLE_ID = 'personal-website'
const CHOICE = 'bridge.sample-kept.v1'
/** Whether you started with the sample: then it stays and is listed like your own projects. */
export const sampleKept = () => { try { return localStorage.getItem(CHOICE) === '1' } catch { return false } }
export const keepSample = () => { try { localStorage.setItem(CHOICE, '1') } catch { /* optional */ } }
export const sampleProjectMap: ProjectMap = {
  at: '2026-11-26T12:00:00Z',
  overview: 'Personal Website is a portfolio site built to show projects and writing to people deciding whether to get in touch [1]. It has a page for each project and a Markdown blog, and the latest version made images smaller and faster: page weight went from 1.9 MB to 0.6 MB and Lighthouse performance from 72 to 96 [2] [3]. It follows the system’s dark mode with CSS only, after a toggle was tried and dropped [4]. Still open: whether a short note under the email link is enough for people who prefer a form [5].',
  sources: ['version:site-v1', 'version:site-v2', 'version:faster-images', 'note:dark-mode', 'note:contact'],
  components: [
    { id: 'pages', name: 'Pages', summary: 'What the site says: the intro, the project pages, the blog and their text.', items: ['version:site-v1', 'version:site-v2'] },
    { id: 'performance', name: 'Performance', summary: 'How fast pages load: image sizes, page weight and Lighthouse scores.', items: ['version:faster-images'] },
    { id: 'design', name: 'Design', summary: 'How the site looks: fonts, colors, layout and dark mode.', items: ['note:dark-mode'] },
    { id: 'contact', name: 'Contact', summary: 'How visitors get in touch: the email link, and whether to add a form.', items: ['note:contact'] },
  ],
  moves: {},
  asks: ['What made the site faster?', 'Why did we drop the dark mode toggle?', 'Did we build a contact form?'],
  questions: [{ id: 'sample-contact', text: 'Is a short note under the email link enough for people who prefer a form?', component: 'contact', status: 'open', at: '2026-11-26T12:00:00Z' }],
}
