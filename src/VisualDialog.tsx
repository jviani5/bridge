import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'

/** A saved chart, image or page, opened over the chat. */
export function VisualDialog({ page, close }: { page?: { url: string; title?: string; image?: boolean }; close: () => void }) {
  return <Dialog.Root open={Boolean(page)} onOpenChange={open => { if (!open) close() }}>
    {page && <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="visual-dialog" aria-describedby={undefined}>
        <header><Dialog.Title>{page.title ?? 'Saved visual'}</Dialog.Title>
          <Dialog.Close className="icon-button" aria-label="Close"><X size={18} /></Dialog.Close>
        </header>
        {page.image ? <img className="saved-visual-image" src={page.url} alt={page.title} /> : <iframe src={page.url} title={page.title ?? 'Saved visual'} sandbox="allow-scripts" />}
      </Dialog.Content>
    </Dialog.Portal>}
  </Dialog.Root>
}
