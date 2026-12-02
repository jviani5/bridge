import type { ProjectMap } from './Components'

// A static overview lets first-time users explore the fictional workspace offline.
export const sampleProjectMap: ProjectMap = {
  at: '2026-11-20T12:00:00Z',
  overview: 'Explore two fictional product ideas for teams working offline. Field Notes narrowed its focus to equipment inspection teams [1]. Customer interviews are planned to learn when teams lose track of equipment [2].',
  sources: ['version:field-v2', 'note:interviews'],
  components: [
    { id: 'field-notes', name: 'Field Notes', summary: 'The product direction and its first pivot.', items: ['version:field-v2'] },
    { id: 'customer-research', name: 'Customer research', summary: 'Questions to ask teams about shared equipment.', items: ['note:interviews'] },
  ],
  moves: {},
  questions: [],
}
